'use strict';

const { firstTailscaleIpv4, redactSecrets } = require('./qwen_provisioner.js');
const { looksLikePythonTraceback, sanitizeColabCliFailure } = require('./colab_cli_env.js');

const QWEN_STATES = {
  STOPPED: 'STOPPED',
  WAKING: 'WAKING',
  ONLINE: 'ONLINE',
  IDLE: 'IDLE',
  STOPPING: 'STOPPING',
  ERROR: 'ERROR'
};

const ACTIVE_MODES = {
  qwen: true,
  hemmingway: true,
  switching: true,
  stopped: true
};

function createQwenLifecycle(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const provisioner = d.provisioner;
  const nowFn = typeof d.nowFn === 'function' ? d.nowFn : Date.now;
  const fetchFn = typeof d.fetchFn === 'function' ? d.fetchFn : fetch;
  const tailscaleStatusFn = typeof d.tailscaleStatusFn === 'function' ? d.tailscaleStatusFn : null;
  const emitSseEvent = typeof d.emitSseEvent === 'function' ? d.emitSseEvent : function () {};
  const logFn = typeof d.logFn === 'function' ? d.logFn : function () {};
  const onAdoptIp = typeof d.onAdoptIp === 'function' ? d.onAdoptIp : function () {};
  const resetCircuit = typeof d.resetCircuit === 'function' ? d.resetCircuit : function () {};
  const getCircuitSnapshot = typeof d.getCircuitSnapshot === 'function' ? d.getCircuitSnapshot : function () { return {}; };
  const hostname = String(cfg.qwenTailscaleHostname || 'colab-qwen-g4');
  const idleTimeoutMs = Number(cfg.qwenIdleTimeoutMs) > 0 ? Number(cfg.qwenIdleTimeoutMs) : 1800000;
  const healthPort = Number(cfg.qwenVllmPort) > 0 ? Number(cfg.qwenVllmPort) : 8000;
  const hemmingwayPort = Number(cfg.hemmingwayVllmPort) > 0 ? Number(cfg.hemmingwayVllmPort) : 8001;
  const modePort = Number(cfg.qwenModeDaemonPort) > 0 ? Number(cfg.qwenModeDaemonPort) : 8792;
  const healthPath = String(cfg.qwenHealthPath || '/health');
  const modeSwitchTimeoutMs = Number(cfg.qwenModeSwitchTimeoutMs) > 0 ? Number(cfg.qwenModeSwitchTimeoutMs) : 900000;
  const initialMode = String(cfg.qwenInitialMode || 'qwen').trim().toLowerCase() === 'hemmingway' ? 'hemmingway' : 'qwen';
  const wakeFailCooldownMs = Number(cfg.qwenWakeFailCooldownMs) > 0 ? Number(cfg.qwenWakeFailCooldownMs) : 300000;

  let state = QWEN_STATES.STOPPED;
  let activeIp = String(cfg.qwenTailscaleIp || '');
  let healthy = false;
  let lastError = '';
  let lastActivityAt = 0;
  let idleDeadline = 0;
  let idleTimer = null;
  let wakeInFlight = null;
  let stopInFlight = null;
  let waking = false;
  let activeMode = 'stopped';
  let modeFlight = null;
  let modeFlightTarget = '';
  let lastWakeFailedAt = 0;
  let lastWake = null;

  function modeToken() {
    return String(cfg.qwenModeDaemonToken || cfg.gpuModeDaemonToken || '');
  }

  function publicErrorText(value) {
    const raw = redactSecrets(value || '');
    if (!raw) return '';
    if (looksLikePythonTraceback(raw)) {
      return sanitizeColabCliFailure({ stderr: raw, exitCode: null }).message;
    }
    if (/oauth|unauthori[sz]ed|sign[- ]?in|login|credentials|auth/i.test(raw)) {
      return 'Colab sign-in needed';
    }
    return raw;
  }

  function stableModeOr(fallback) {
    if (activeMode === 'qwen' || activeMode === 'hemmingway') return activeMode;
    if (fallback === 'qwen' || fallback === 'hemmingway' || fallback === 'stopped') return fallback;
    return 'qwen';
  }

  async function rollbackSwitching(previousMode) {
    try {
      await refreshModeFromDaemon();
    } catch (e) {}
    if (activeMode === 'switching' || activeMode === 'stopped' || !ACTIVE_MODES[activeMode]) {
      activeMode = stableModeOr(previousMode);
    }
    if (activeMode === 'switching') {
      activeMode = stableModeOr(previousMode);
    }
  }

  function snapshot() {
    const now = nowFn();
    const idleRemainingSec = idleDeadline > now ? Math.max(0, Math.ceil((idleDeadline - now) / 1000)) : 0;
    const mode = state === QWEN_STATES.STOPPED ? 'stopped' : (ACTIVE_MODES[activeMode] ? activeMode : 'stopped');
    return {
      backend: provisioner && typeof provisioner.resolveBackendName === 'function' ? provisioner.resolveBackendName() : String(cfg.qwenBackend || 'colab'),
      state: state,
      activeIp: activeIp || '',
      hostname: hostname,
      healthy: Boolean(healthy),
      activeMode: mode,
      circuitBreaker: getCircuitSnapshot(),
      idleRemainingSec: idleRemainingSec,
      idleTimeoutMs: idleTimeoutMs,
      waking: Boolean(waking),
      lastError: lastError ? publicErrorText(lastError) : null,
      lastWake: lastWake ? {
        at: lastWake.at,
        ok: Boolean(lastWake.ok),
        source: lastWake.source || '',
        error: lastWake.error || null
      } : null,
      wakeFailCooldownMs: wakeFailCooldownMs,
      wakeFailCooldownRemainingMs: wakeFailCooldownRemainingMs()
    };
  }

  function wakeFailCooldownRemainingMs() {
    if (!(lastWakeFailedAt > 0) || !(wakeFailCooldownMs > 0)) return 0;
    const remaining = (lastWakeFailedAt + wakeFailCooldownMs) - nowFn();
    return remaining > 0 ? remaining : 0;
  }

  function recordLastWake(ok, source, error) {
    lastWake = {
      at: nowFn(),
      ok: Boolean(ok),
      source: String(source || ''),
      error: error ? publicErrorText(error) : null
    };
  }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    idleDeadline = 0;
  }

  function armIdleTimer() {
    clearIdleTimer();
    if (!(idleTimeoutMs > 0)) return;
    lastActivityAt = nowFn();
    idleDeadline = lastActivityAt + idleTimeoutMs;
    idleTimer = setTimeout(function () {
      idleTimer = null;
      sleep({ reason: 'idle_timeout' }).catch(function (err) {
        lastError = redactSecrets((err && err.message) || 'idle_stop_failed');
        state = QWEN_STATES.ERROR;
      });
    }, idleTimeoutMs);
    if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref();
  }

  function noteActivity() {
    lastActivityAt = nowFn();
    if (state === QWEN_STATES.ONLINE || state === QWEN_STATES.IDLE) {
      state = QWEN_STATES.ONLINE;
      armIdleTimer();
    }
  }

  async function readTailscaleStatus() {
    if (tailscaleStatusFn) return tailscaleStatusFn();
    const { execFile } = require('child_process');
    return new Promise(function (resolve, reject) {
      execFile('tailscale', ['status', '--json'], { timeout: 8000, maxBuffer: 2 * 1024 * 1024 }, function (err, stdout) {
        if (err) {
          reject(err);
          return;
        }
        try {
          resolve(JSON.parse(String(stdout || '{}')));
        } catch (parseErr) {
          reject(parseErr);
        }
      });
    });
  }

  function hostForProbe(ip) {
    return ip || activeIp || hostname;
  }

  async function probeHealth(ip) {
    const host = hostForProbe(ip);
    const url = 'http://' + host + ':' + healthPort + healthPath;
    try {
      const res = await fetchFn(url, { method: 'GET', signal: AbortSignal.timeout(2500) });
      return Boolean(res && res.status === 200);
    } catch (e) {
      return false;
    }
  }

  async function probeHemmingwayHealth(ip) {
    const host = hostForProbe(ip);
    const url = 'http://' + host + ':' + hemmingwayPort + healthPath;
    try {
      const headers = {};
      if (cfg.hemmingwayApiKey) headers.Authorization = 'Bearer ' + cfg.hemmingwayApiKey;
      const res = await fetchFn(url, { method: 'GET', headers: headers, signal: AbortSignal.timeout(2500) });
      return Boolean(res && res.status === 200);
    } catch (e) {
      return false;
    }
  }

  function modeHeaders(json) {
    const headers = {};
    const token = modeToken();
    if (token) headers.Authorization = 'Bearer ' + token;
    if (json) headers['Content-Type'] = 'application/json';
    return headers;
  }

  function modeBaseUrl() {
    return 'http://' + hostForProbe(activeIp) + ':' + modePort;
  }

  async function readJsonSafe(res) {
    if (!res || typeof res.json !== 'function') return null;
    try {
      return await res.json();
    } catch (e) {
      return null;
    }
  }

  async function refreshModeFromDaemon() {
    if (!activeIp && !hostname) return activeMode;
    try {
      const res = await fetchFn(modeBaseUrl() + '/mode', {
        method: 'GET',
        headers: modeHeaders(false),
        signal: AbortSignal.timeout(2500)
      });
      if (!res || res.status !== 200) return activeMode;
      const body = await readJsonSafe(res);
      const mode = String((body && (body.activeMode || body.mode)) || '').trim().toLowerCase();
      if (mode === 'qwen' || mode === 'hemmingway' || mode === 'switching') {
        activeMode = mode;
      }
    } catch (e) {}
    return activeMode;
  }

  async function adoptLiveIp() {
    let statusJson = {};
    try {
      statusJson = await readTailscaleStatus();
    } catch (err) {
      lastError = redactSecrets((err && err.message) || 'tailscale_status_failed');
      return '';
    }
    const ip = firstTailscaleIpv4(statusJson, hostname);
    if (ip) {
      activeIp = ip;
      onAdoptIp(ip);
    }
    return ip;
  }

  async function runWake(source) {
    const wakeSource = String(source || 'wake');
    waking = true;
    state = QWEN_STATES.WAKING;
    activeMode = 'switching';
    lastError = '';
    emitSseEvent('qwen.wake.started', { hostname: hostname, backend: snapshot().backend, source: wakeSource });
    try {
      if (!provisioner || typeof provisioner.provision !== 'function') {
        throw new Error('qwen_provisioner_missing');
      }
      await provisioner.provision();
      const ip = await adoptLiveIp();
      await refreshModeFromDaemon();
      if (activeMode !== 'qwen' && activeMode !== 'hemmingway') {
        activeMode = initialMode;
      }
      if (activeMode === 'hemmingway') {
        healthy = await probeHemmingwayHealth(ip || activeIp);
      } else {
        healthy = await probeHealth(ip || activeIp);
      }
      if (!healthy) {
        throw new Error('qwen_health_not_200');
      }
      resetCircuit();
      state = QWEN_STATES.ONLINE;
      waking = false;
      lastWakeFailedAt = 0;
      recordLastWake(true, wakeSource, '');
      armIdleTimer();
      emitSseEvent('qwen.wake.completed', { hostname: hostname, activeIp: activeIp, healthy: true, activeMode: activeMode });
      logFn({ msg: 'qwen_wake_completed', hostname: hostname, activeIp: activeIp, activeMode: activeMode });
      return snapshot();
    } catch (err) {
      waking = false;
      healthy = false;
      activeMode = 'stopped';
      lastError = publicErrorText((err && err.structured && err.structured.message) || (err && err.message) || 'qwen_wake_failed');
      lastWakeFailedAt = nowFn();
      recordLastWake(false, wakeSource, lastError);
      let hostRunning = false;
      try {
        hostRunning = await probeHealth(activeIp);
      } catch (e) {
        hostRunning = false;
      }
      state = hostRunning ? QWEN_STATES.ERROR : QWEN_STATES.STOPPED;
      emitSseEvent('qwen.wake.failed', { hostname: hostname, error: lastError, state: state });
      throw err;
    } finally {
      waking = false;
      if (activeMode === 'switching') activeMode = 'stopped';
      wakeInFlight = null;
    }
  }

  function wake(opts) {
    const source = (opts && opts.source) || 'manual';
    if (wakeInFlight) return wakeInFlight;
    if (state === QWEN_STATES.ONLINE && healthy) {
      noteActivity();
      recordLastWake(true, source, '');
      return Promise.resolve(snapshot());
    }
    wakeInFlight = runWake(source);
    return wakeInFlight;
  }

  function triggerBackgroundWake() {
    if (cfg.qwenAutoWake === false) return Promise.resolve(snapshot());
    if (waking || wakeInFlight) return wakeInFlight;
    if (state === QWEN_STATES.ONLINE && healthy) return Promise.resolve(snapshot());
    if (wakeFailCooldownRemainingMs() > 0) {
      logFn({
        msg: 'qwen_wake_skipped_fail_cooldown',
        remainingMs: wakeFailCooldownRemainingMs(),
        hostname: hostname
      });
      return Promise.resolve(snapshot());
    }
    const pending = wake({ source: 'background' });
    pending.catch(function () {});
    return pending;
  }

  async function runEnsureMode(target) {
    const want = String(target || '').trim().toLowerCase();
    if (want !== 'qwen' && want !== 'hemmingway') {
      const err = new Error('invalid_mode');
      err.status = 400;
      throw err;
    }
    if (state !== QWEN_STATES.ONLINE || !healthy || !activeIp) {
      await wake();
    } else {
      await adoptLiveIp();
    }
    await refreshModeFromDaemon();
    if (activeMode === want) {
      const ready = want === 'hemmingway' ? await probeHemmingwayHealth(activeIp) : await probeHealth(activeIp);
      if (ready) {
        healthy = true;
        noteActivity();
        return snapshot();
      }
    }
    const previousMode = (activeMode === 'qwen' || activeMode === 'hemmingway') ? activeMode : initialMode;
    activeMode = 'switching';
    emitSseEvent('qwen.mode.switching', { hostname: hostname, to: want, activeIp: activeIp });
    try {
      let res;
      try {
        res = await fetchFn(modeBaseUrl() + '/mode', {
          method: 'POST',
          headers: modeHeaders(true),
          body: JSON.stringify({ mode: want }),
          signal: AbortSignal.timeout(modeSwitchTimeoutMs)
        });
      } catch (e) {
        const err = new Error('qwen_mode_daemon_unreachable');
        err.status = 503;
        err.error = 'qwen_mode_daemon_unreachable';
        err.fallbackEligible = true;
        throw err;
      }
      const body = await readJsonSafe(res);
      if (!res || res.status !== 200) {
        const err = new Error((body && body.error) || ('qwen_mode_http_' + (res && res.status)));
        err.status = res && res.status >= 400 && res.status < 600 ? res.status : 502;
        err.error = (body && body.error) || 'qwen_mode_switch_failed';
        err.fallbackEligible = true;
        throw err;
      }
      const reported = String((body && (body.activeMode || body.mode)) || want).trim().toLowerCase();
      activeMode = reported === 'qwen' || reported === 'hemmingway' ? reported : want;
      healthy = want === 'hemmingway' ? await probeHemmingwayHealth(activeIp) : await probeHealth(activeIp);
      if (!healthy && res.status === 200 && !body) {
        healthy = true;
      }
      if (!healthy) {
        const err = new Error(want + '_health_not_200');
        err.status = 503;
        err.error = want + '_health_not_200';
        err.fallbackEligible = true;
        throw err;
      }
      noteActivity();
      emitSseEvent('qwen.mode.ready', { hostname: hostname, activeMode: activeMode, activeIp: activeIp });
      return snapshot();
    } catch (err) {
      lastError = publicErrorText((err && err.message) || 'qwen_mode_switch_failed');
      await rollbackSwitching(previousMode);
      emitSseEvent('qwen.mode.failed', { hostname: hostname, error: lastError, activeMode: activeMode });
      throw err;
    } finally {
      if (activeMode === 'switching') {
        activeMode = previousMode;
      }
    }
  }

  function ensureMode(target, opts) {
    const want = String(target || '').trim().toLowerCase();
    if (modeFlight && modeFlightTarget === want) return modeFlight;
    if (modeFlight) {
      const prior = modeFlight;
      const chained = prior.then(function () {
        return ensureMode(want, opts);
      }, function () {
        return ensureMode(want, opts);
      });
      return chained;
    }
    modeFlightTarget = want;
    modeFlight = runEnsureMode(want).finally(function () {
      modeFlight = null;
      modeFlightTarget = '';
    });
    return modeFlight;
  }

  function prepareForQwenInference() {
    if (activeMode === 'hemmingway' || activeMode === 'switching' || modeFlight) {
      const pending = ensureMode('qwen');
      pending.catch(function () {});
      return { ready: false, reason: 'switching_to_qwen', activeMode: 'switching' };
    }
    return { ready: true, reason: '', activeMode: activeMode === 'stopped' ? 'qwen' : activeMode };
  }

  async function runSleep(opts) {
    clearIdleTimer();
    const previousMode = (activeMode === 'qwen' || activeMode === 'hemmingway') ? activeMode : 'stopped';
    state = QWEN_STATES.STOPPING;
    waking = false;
    activeMode = 'switching';
    try {
      if (provisioner && typeof provisioner.stop === 'function') {
        await provisioner.stop();
      }
      healthy = false;
      activeIp = '';
      activeMode = 'stopped';
      onAdoptIp('');
      state = QWEN_STATES.STOPPED;
      emitSseEvent('qwen.sleep.completed', { hostname: hostname, reason: (opts && opts.reason) || 'manual' });
      return snapshot();
    } catch (err) {
      state = QWEN_STATES.ERROR;
      lastError = publicErrorText((err && err.message) || 'qwen_sleep_failed');
      activeMode = previousMode === 'stopped' ? 'qwen' : previousMode;
      throw err;
    } finally {
      if (activeMode === 'switching') {
        activeMode = previousMode === 'stopped' ? 'stopped' : previousMode;
      }
      stopInFlight = null;
    }
  }

  function sleep(opts) {
    if (stopInFlight) return stopInFlight;
    if (state === QWEN_STATES.STOPPED) return Promise.resolve(snapshot());
    stopInFlight = runSleep(opts || {});
    return stopInFlight;
  }

  async function refreshHealth() {
    if (state === QWEN_STATES.STOPPED) {
      activeMode = 'stopped';
      healthy = false;
      return snapshot();
    }
    if (state === QWEN_STATES.ERROR) {
      const stillUp = await probeHealth(activeIp);
      if (!stillUp) {
        healthy = false;
        activeMode = 'stopped';
        state = QWEN_STATES.STOPPED;
        return snapshot();
      }
    }
    if (activeIp || hostname) {
      await refreshModeFromDaemon();
      if (activeMode === 'hemmingway') {
        healthy = await probeHemmingwayHealth(activeIp);
      } else if (activeMode === 'switching') {
        healthy = false;
      } else {
        healthy = await probeHealth(activeIp);
        if (healthy && (activeMode === 'stopped' || !activeMode)) activeMode = 'qwen';
      }
      if (healthy && state !== QWEN_STATES.WAKING && state !== QWEN_STATES.STOPPING) {
        state = QWEN_STATES.ONLINE;
      }
    }
    return snapshot();
  }

  function markUnhealthy(error) {
    healthy = false;
    if (error) lastError = publicErrorText(error);
    if (state === QWEN_STATES.ONLINE) state = QWEN_STATES.IDLE;
  }

  function dispose() {
    clearIdleTimer();
  }

  return {
    snapshot: snapshot,
    wake: wake,
    sleep: sleep,
    triggerBackgroundWake: triggerBackgroundWake,
    noteActivity: noteActivity,
    adoptLiveIp: adoptLiveIp,
    refreshHealth: refreshHealth,
    markUnhealthy: markUnhealthy,
    ensureMode: ensureMode,
    prepareForQwenInference: prepareForQwenInference,
    dispose: dispose,
    QWEN_STATES: QWEN_STATES
  };
}

module.exports = {
  createQwenLifecycle: createQwenLifecycle,
  QWEN_STATES: QWEN_STATES
};
