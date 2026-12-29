'use strict';

const fs = require('fs');
const path = require('path');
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
  stopped: true,
  coresident: true
};

const DEFAULT_REWAKE_BACKOFF_MS = [60000, 120000, 300000, 600000, 900000];
const INTENT_FILE_NAME = 'qwen-runtime-intent.json';

function parseG4Layout(value) {
  const raw = String(value === undefined || value === null ? 'coresident' : value).trim().toLowerCase();
  return raw === 'exclusive' ? 'exclusive' : 'coresident';
}

function parseEnvFlag(value, defaultTrue) {
  if (value === undefined || value === null || value === '') return Boolean(defaultTrue);
  return !/^(0|false|no|off)$/i.test(String(value));
}

function parseBackoffMs(raw) {
  if (Array.isArray(raw) && raw.length) {
    return raw.map(function (n) { return Number(n); }).filter(function (n) { return n > 0; });
  }
  const text = String(raw || '').trim();
  if (!text) return DEFAULT_REWAKE_BACKOFF_MS.slice();
  const parts = text.split(/[,\s]+/).map(function (p) { return Number(p); }).filter(function (n) { return n > 0; });
  return parts.length ? parts : DEFAULT_REWAKE_BACKOFF_MS.slice();
}

function createQwenLifecycle(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const provisioner = d.provisioner;
  const nowFn = typeof d.nowFn === 'function' ? d.nowFn : Date.now;
  const fetchFn = typeof d.fetchFn === 'function' ? d.fetchFn : fetch;
  const tailscaleStatusFn = typeof d.tailscaleStatusFn === 'function' ? d.tailscaleStatusFn : null;
  const listSessionsFn = typeof d.listSessionsFn === 'function'
    ? d.listSessionsFn
    : (provisioner && typeof provisioner.listSessions === 'function'
      ? function () { return provisioner.listSessions(); }
      : null);
  const emitSseEvent = typeof d.emitSseEvent === 'function' ? d.emitSseEvent : function () {};
  const logFn = typeof d.logFn === 'function' ? d.logFn : function () {};
  const onAdoptIp = typeof d.onAdoptIp === 'function' ? d.onAdoptIp : function () {};
  const resetCircuit = typeof d.resetCircuit === 'function' ? d.resetCircuit : function () {};
  const getCircuitSnapshot = typeof d.getCircuitSnapshot === 'function' ? d.getCircuitSnapshot : function () { return {}; };
  const hostname = String(cfg.qwenTailscaleHostname || 'colab-qwen-g4');
  const sessionName = String(cfg.colabSessionName || 'colab-qwen-g4');
  const idleTimeoutMs = Number(cfg.qwenIdleTimeoutMs) > 0 ? Number(cfg.qwenIdleTimeoutMs) : 1800000;
  const healthPort = Number(cfg.qwenVllmPort) > 0 ? Number(cfg.qwenVllmPort) : 8000;
  const hemmingwayPort = Number(cfg.hemmingwayVllmPort) > 0 ? Number(cfg.hemmingwayVllmPort) : 8001;
  const modePort = Number(cfg.qwenModeDaemonPort) > 0 ? Number(cfg.qwenModeDaemonPort) : 8792;
  const healthPath = String(cfg.qwenHealthPath || '/health');
  const modeSwitchTimeoutMs = Number(cfg.qwenModeSwitchTimeoutMs) > 0 ? Number(cfg.qwenModeSwitchTimeoutMs) : 900000;
  const initialMode = String(cfg.qwenInitialMode || 'qwen').trim().toLowerCase() === 'hemmingway' ? 'hemmingway' : 'qwen';
  const wakeFailCooldownMs = Number(cfg.qwenWakeFailCooldownMs) > 0 ? Number(cfg.qwenWakeFailCooldownMs) : 300000;
  const configuredLayout = parseG4Layout(cfg.qwenG4Layout);
  let layout = configuredLayout;
  let coresident = layout === 'coresident';
  const configuredCoresident = configuredLayout === 'coresident';
  const autoRewake = cfg.qwenAutoRewake !== undefined ? Boolean(cfg.qwenAutoRewake) : true;
  const watchdogIntervalMs = Number(cfg.qwenWatchdogIntervalMs) > 0 ? Number(cfg.qwenWatchdogIntervalMs) : 60000;
  const rewakeBackoffMs = parseBackoffMs(cfg.qwenRewakeBackoffMs);
  const stateDir = String(cfg.qwenStateDir || cfg.abbyEdgeStateDir || '/var/lib/abby-edge');
  const intentPath = String(cfg.qwenIntentPath || path.join(stateDir, INTENT_FILE_NAME));
  const persistIntent = cfg.qwenPersistIntent === true
    || Boolean(cfg.qwenIntentPath || cfg.qwenStateDir || cfg.abbyEdgeStateDir);

  let state = QWEN_STATES.STOPPED;
  let activeIp = String(cfg.qwenTailscaleIp || '');
  let healthy = false;
  let qwenHealthy = false;
  let hemmingwayHealthy = false;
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
  let assignedGpu = String(cfg.colabGpu || 'G4');
  let shouldBeUp = false;
  let lastLossReason = '';
  let lastRewakeAt = 0;
  let lastRewakeReason = '';
  let rewakeAttempt = 0;
  let nextRewakeAt = 0;
  let watchdogTimer = null;
  let watchdogInFlight = null;
  let started = false;

  function modeToken() {
    return String(cfg.qwenModeDaemonToken || cfg.gpuModeDaemonToken || '');
  }

  function publicErrorText(value) {
    const raw = redactSecrets(value || '');
    if (!raw) return '';
    if (/capacity_unavailable/i.test(raw) || /\/tun\/m\/assign|no g4|tos not accepted/i.test(raw)) {
      return 'capacity_unavailable';
    }
    if (looksLikePythonTraceback(raw)) {
      return sanitizeColabCliFailure({ stderr: raw, exitCode: null }).message;
    }
    if (/oauth|unauthori[sz]ed|sign[- ]?in|login|credentials|auth/i.test(raw)) {
      return 'Colab sign-in needed';
    }
    return raw;
  }

  function applyProvisionResult(result) {
    const reported = result && result.layout ? parseG4Layout(result.layout) : configuredLayout;
    layout = reported;
    coresident = layout === 'coresident';
  }

  function stableModeOr(fallback) {
    if (activeMode === 'qwen' || activeMode === 'hemmingway' || activeMode === 'coresident') return activeMode;
    if (fallback === 'qwen' || fallback === 'hemmingway' || fallback === 'stopped' || fallback === 'coresident') return fallback;
    return coresident ? 'coresident' : 'qwen';
  }

  function readIntent() {
    if (!persistIntent) return;
    try {
      const raw = fs.readFileSync(intentPath, 'utf8');
      const parsed = JSON.parse(raw);
      shouldBeUp = Boolean(parsed && parsed.shouldBeUp);
      lastLossReason = String((parsed && parsed.lastLossReason) || '');
      lastRewakeAt = Number((parsed && parsed.lastRewakeAt) || 0) || 0;
      lastRewakeReason = String((parsed && parsed.lastRewakeReason) || '');
    } catch (e) {
      shouldBeUp = false;
    }
  }

  function writeIntent() {
    if (!persistIntent) return;
    try {
      fs.mkdirSync(path.dirname(intentPath), { recursive: true });
      const payload = {
        shouldBeUp: Boolean(shouldBeUp),
        lastLossReason: lastLossReason || '',
        lastRewakeAt: lastRewakeAt || 0,
        lastRewakeReason: lastRewakeReason || '',
        layout: layout
      };
      fs.writeFileSync(intentPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o640 });
    } catch (e) {
      logFn({ msg: 'qwen_intent_persist_failed', error: publicErrorText((e && e.message) || 'persist_failed') });
    }
  }

  function setShouldBeUp(value, reason) {
    shouldBeUp = Boolean(value);
    if (!shouldBeUp) {
      lastLossReason = reason || 'deliberate_stop';
      nextRewakeAt = 0;
      rewakeAttempt = 0;
    }
    writeIntent();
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
    const idleRemainingSec = (!coresident && idleDeadline > now) ? Math.max(0, Math.ceil((idleDeadline - now) / 1000)) : 0;
    let mode = 'stopped';
    if (state !== QWEN_STATES.STOPPED) {
      if (coresident) {
        mode = activeMode === 'switching' ? 'switching' : 'coresident';
      } else {
        mode = ACTIVE_MODES[activeMode] ? activeMode : 'stopped';
      }
    }
    return {
      backend: provisioner && typeof provisioner.resolveBackendName === 'function' ? provisioner.resolveBackendName() : String(cfg.qwenBackend || 'colab'),
      state: state,
      activeIp: activeIp || '',
      hostname: hostname,
      healthy: Boolean(healthy),
      qwenHealthy: Boolean(qwenHealthy),
      hemmingwayHealthy: Boolean(hemmingwayHealthy),
      layout: layout,
      alwaysOn: Boolean(configuredCoresident),
      idleSleepEnabled: Boolean(!configuredCoresident),
      activeMode: mode,
      circuitBreaker: getCircuitSnapshot(),
      idleRemainingSec: idleRemainingSec,
      idleTimeoutMs: configuredCoresident ? 0 : idleTimeoutMs,
      waking: Boolean(waking),
      lastError: lastError ? publicErrorText(lastError) : null,
      lastErrorCode: lastError && /capacity_unavailable/i.test(String(lastError)) ? 'capacity_unavailable' : (lastError ? 'wake_failed' : null),
      assignedGpu: assignedGpu || '',
      lastWake: lastWake ? {
        at: lastWake.at,
        ok: Boolean(lastWake.ok),
        source: lastWake.source || '',
        error: lastWake.error || null
      } : null,
      wakeFailCooldownMs: wakeFailCooldownMs,
      wakeFailCooldownRemainingMs: wakeFailCooldownRemainingMs(),
      shouldBeUp: Boolean(shouldBeUp),
      autoRewake: Boolean(configuredCoresident && autoRewake),
      lastLossReason: lastLossReason || '',
      lastRewakeAt: lastRewakeAt || 0,
      lastRewakeReason: lastRewakeReason || '',
      nextRewakeAt: nextRewakeAt || 0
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
    if (configuredCoresident) return;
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

  async function probeBoth(ip) {
    qwenHealthy = await probeHealth(ip);
    hemmingwayHealthy = await probeHemmingwayHealth(ip);
    if (coresident) {
      healthy = Boolean(qwenHealthy && hemmingwayHealthy);
    }
    return { qwenHealthy: qwenHealthy, hemmingwayHealthy: hemmingwayHealthy };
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
    if (coresident) {
      if (state !== QWEN_STATES.STOPPED) activeMode = 'coresident';
      return activeMode;
    }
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

  async function sessionLooksPresent() {
    if (!listSessionsFn) return null;
    try {
      const listed = await listSessionsFn();
      const text = typeof listed === 'string' ? listed : JSON.stringify(listed || '');
      return text.toLowerCase().indexOf(String(sessionName).toLowerCase()) !== -1;
    } catch (e) {
      return null;
    }
  }

  async function runWake(source) {
    const wakeSource = String(source || 'wake');
    waking = true;
    state = QWEN_STATES.WAKING;
    activeMode = coresident ? 'coresident' : 'switching';
    lastError = '';
    setShouldBeUp(true);
    emitSseEvent('qwen.wake.started', { hostname: hostname, backend: snapshot().backend, source: wakeSource, layout: layout });
    try {
      if (!provisioner || typeof provisioner.provision !== 'function') {
        throw new Error('qwen_provisioner_missing');
      }
      const provisioned = await provisioner.provision();
      applyProvisionResult(provisioned);
      if (provisioned && provisioned.gpu) assignedGpu = String(provisioned.gpu);
      const ip = await adoptLiveIp();
      await refreshModeFromDaemon();
      if (coresident) {
        await probeBoth(ip || activeIp);
        healthy = Boolean(qwenHealthy && hemmingwayHealthy);
        if (!qwenHealthy && !hemmingwayHealthy) {
          throw new Error('qwen_health_not_200');
        }
        activeMode = 'coresident';
      } else {
        if (activeMode !== 'qwen' && activeMode !== 'hemmingway') {
          activeMode = initialMode;
        }
        if (activeMode === 'hemmingway') {
          hemmingwayHealthy = await probeHemmingwayHealth(ip || activeIp);
          qwenHealthy = false;
          healthy = hemmingwayHealthy;
        } else {
          qwenHealthy = await probeHealth(ip || activeIp);
          hemmingwayHealthy = false;
          healthy = qwenHealthy;
        }
        if (!healthy) {
          throw new Error('qwen_health_not_200');
        }
      }
      resetCircuit();
      state = QWEN_STATES.ONLINE;
      waking = false;
      lastWakeFailedAt = 0;
      recordLastWake(true, wakeSource, '');
      setShouldBeUp(true);
      if (wakeSource === 'auto_rewake' || wakeSource === 'startup_restore') {
        lastRewakeAt = nowFn();
        lastRewakeReason = lastLossReason || wakeSource;
        rewakeAttempt = 0;
        nextRewakeAt = 0;
        writeIntent();
      }
      armIdleTimer();
      emitSseEvent('qwen.wake.completed', { hostname: hostname, activeIp: activeIp, healthy: healthy, activeMode: activeMode, layout: layout });
      logFn({ msg: 'qwen_wake_completed', hostname: hostname, activeIp: activeIp, activeMode: activeMode, layout: layout });
      return snapshot();
    } catch (err) {
      waking = false;
      healthy = false;
      qwenHealthy = false;
      hemmingwayHealthy = false;
      activeMode = 'stopped';
      lastError = publicErrorText(
        (err && (err.error || err.code)) === 'capacity_unavailable'
          ? 'capacity_unavailable'
          : ((err && err.structured && err.structured.message) || (err && err.message) || 'qwen_wake_failed')
      );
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
      if (!coresident && activeMode === 'switching') activeMode = 'stopped';
      wakeInFlight = null;
    }
  }

  function wake(opts) {
    const source = (opts && opts.source) || 'manual';
    if (wakeInFlight) return wakeInFlight;
    if (state === QWEN_STATES.ONLINE && (coresident ? (qwenHealthy || hemmingwayHealthy) : healthy)) {
      noteActivity();
      recordLastWake(true, source, '');
      setShouldBeUp(true);
      return Promise.resolve(snapshot());
    }
    wakeInFlight = runWake(source);
    return wakeInFlight;
  }

  function triggerBackgroundWake() {
    if (cfg.qwenAutoWake === false) return Promise.resolve(snapshot());
    if (waking || wakeInFlight) return wakeInFlight;
    if (state === QWEN_STATES.ONLINE && (coresident ? qwenHealthy : healthy)) return Promise.resolve(snapshot());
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
    if (coresident) {
      if (state !== QWEN_STATES.ONLINE || !(qwenHealthy || hemmingwayHealthy) || !activeIp) {
        await wake();
      } else {
        await adoptLiveIp();
      }
      await probeBoth(activeIp);
      activeMode = 'coresident';
      const ready = want === 'hemmingway' ? hemmingwayHealthy : qwenHealthy;
      if (!ready) {
        const err = new Error(want + '_health_not_200');
        err.status = 503;
        err.error = want + '_health_not_200';
        err.fallbackEligible = true;
        throw err;
      }
      healthy = Boolean(qwenHealthy && hemmingwayHealthy);
      noteActivity();
      return snapshot();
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
        if (want === 'hemmingway') {
          hemmingwayHealthy = true;
          qwenHealthy = false;
        } else {
          qwenHealthy = true;
          hemmingwayHealthy = false;
        }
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
      if (want === 'hemmingway') {
        hemmingwayHealthy = healthy;
        qwenHealthy = false;
      } else {
        qwenHealthy = healthy;
        hemmingwayHealthy = false;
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
    if (coresident) {
      return { ready: true, reason: '', activeMode: state === QWEN_STATES.STOPPED ? 'stopped' : 'coresident' };
    }
    if (activeMode === 'hemmingway' || activeMode === 'switching' || modeFlight) {
      const pending = ensureMode('qwen');
      pending.catch(function () {});
      return { ready: false, reason: 'switching_to_qwen', activeMode: 'switching' };
    }
    return { ready: true, reason: '', activeMode: activeMode === 'stopped' ? 'qwen' : activeMode };
  }

  async function runSleep(opts) {
    clearIdleTimer();
    const reason = String((opts && opts.reason) || 'manual');
    const previousMode = (activeMode === 'qwen' || activeMode === 'hemmingway' || activeMode === 'coresident') ? activeMode : 'stopped';
    state = QWEN_STATES.STOPPING;
    waking = false;
    activeMode = coresident ? 'coresident' : 'switching';
    try {
      if (provisioner && typeof provisioner.stop === 'function') {
        await provisioner.stop();
      }
      healthy = false;
      qwenHealthy = false;
      hemmingwayHealthy = false;
      activeIp = '';
      activeMode = 'stopped';
      onAdoptIp('');
      state = QWEN_STATES.STOPPED;
      if (reason !== 'idle_timeout') {
        setShouldBeUp(false, 'deliberate_stop');
      } else {
        setShouldBeUp(false, 'idle_timeout');
      }
      emitSseEvent('qwen.sleep.completed', { hostname: hostname, reason: reason });
      return snapshot();
    } catch (err) {
      state = QWEN_STATES.ERROR;
      lastError = publicErrorText((err && err.message) || 'qwen_sleep_failed');
      activeMode = previousMode === 'stopped' ? (coresident ? 'coresident' : 'qwen') : previousMode;
      throw err;
    } finally {
      if (!coresident && activeMode === 'switching') {
        activeMode = previousMode === 'stopped' ? 'stopped' : previousMode;
      }
      stopInFlight = null;
    }
  }

  function sleep(opts) {
    if (stopInFlight) return stopInFlight;
    if (state === QWEN_STATES.STOPPED) {
      setShouldBeUp(false, 'deliberate_stop');
      return Promise.resolve(snapshot());
    }
    stopInFlight = runSleep(opts || {});
    return stopInFlight;
  }

  async function refreshHealth() {
    if (state === QWEN_STATES.STOPPED) {
      activeMode = 'stopped';
      healthy = false;
      qwenHealthy = false;
      hemmingwayHealthy = false;
      return snapshot();
    }
    if (state === QWEN_STATES.ERROR) {
      const stillUp = coresident
        ? ((await probeHealth(activeIp)) || (await probeHemmingwayHealth(activeIp)))
        : await probeHealth(activeIp);
      if (!stillUp) {
        healthy = false;
        qwenHealthy = false;
        hemmingwayHealthy = false;
        activeMode = 'stopped';
        state = QWEN_STATES.STOPPED;
        return snapshot();
      }
    }
    if (activeIp || hostname) {
      if (coresident) {
        await probeBoth(activeIp);
        activeMode = 'coresident';
        healthy = Boolean(qwenHealthy && hemmingwayHealthy);
      } else {
        await refreshModeFromDaemon();
        if (activeMode === 'hemmingway') {
          hemmingwayHealthy = await probeHemmingwayHealth(activeIp);
          qwenHealthy = false;
          healthy = hemmingwayHealthy;
        } else if (activeMode === 'switching') {
          healthy = false;
        } else {
          qwenHealthy = await probeHealth(activeIp);
          hemmingwayHealthy = false;
          healthy = qwenHealthy;
          if (healthy && (activeMode === 'stopped' || !activeMode)) activeMode = 'qwen';
        }
      }
      if ((healthy || (coresident && (qwenHealthy || hemmingwayHealthy))) && state !== QWEN_STATES.WAKING && state !== QWEN_STATES.STOPPING) {
        state = QWEN_STATES.ONLINE;
      }
    }
    return snapshot();
  }

  function markUnhealthy(error) {
    healthy = false;
    if (!coresident) qwenHealthy = false;
    if (error) lastError = publicErrorText(error);
    if (state === QWEN_STATES.ONLINE) state = QWEN_STATES.IDLE;
  }

  function backoffDelayMs(attempt) {
    const idx = Math.max(0, Math.min(attempt, rewakeBackoffMs.length - 1));
    return rewakeBackoffMs[idx];
  }

  function scheduleRewake(reason) {
    lastLossReason = reason || 'lost';
    lastRewakeReason = lastLossReason;
    writeIntent();
    if (!(nextRewakeAt > 0)) {
      nextRewakeAt = nowFn() + backoffDelayMs(rewakeAttempt);
    }
  }

  async function runWatchdogTick() {
    if (!configuredCoresident || !autoRewake) return snapshot();
    if (waking || wakeInFlight || stopInFlight) return snapshot();
    if (!shouldBeUp) return snapshot();
    await adoptLiveIp();
    await probeBoth(activeIp);
    const sessionPresent = await sessionLooksPresent();
    const runtimeUp = Boolean(qwenHealthy || hemmingwayHealthy);
    if (runtimeUp) {
      healthy = Boolean(qwenHealthy && hemmingwayHealthy);
      if (state !== QWEN_STATES.WAKING && state !== QWEN_STATES.STOPPING) {
        state = QWEN_STATES.ONLINE;
        activeMode = 'coresident';
      }
      rewakeAttempt = 0;
      nextRewakeAt = 0;
      return snapshot();
    }
    const capacityRetry = lastError === 'capacity_unavailable' || lastLossReason === 'capacity_unavailable';
    const reason = capacityRetry ? 'capacity_unavailable' : (sessionPresent === false ? 'recycled' : 'lost');
    healthy = false;
    qwenHealthy = false;
    hemmingwayHealthy = false;
    if (state !== QWEN_STATES.WAKING && state !== QWEN_STATES.STOPPING) {
      state = QWEN_STATES.STOPPED;
      activeMode = 'stopped';
    }
    scheduleRewake(reason);
    if (nowFn() < nextRewakeAt) return snapshot();
    try {
      await wake({ source: 'auto_rewake' });
      lastRewakeAt = nowFn();
      lastRewakeReason = reason;
      rewakeAttempt = 0;
      nextRewakeAt = 0;
      writeIntent();
    } catch (err) {
      rewakeAttempt += 1;
      nextRewakeAt = nowFn() + backoffDelayMs(rewakeAttempt);
      lastError = publicErrorText(
        (err && (err.error || err.code)) === 'capacity_unavailable'
          ? 'capacity_unavailable'
          : ((err && err.message) || 'qwen_rewake_failed')
      );
      if (lastError === 'capacity_unavailable') lastLossReason = 'capacity_unavailable';
      writeIntent();
    }
    return snapshot();
  }

  function watchdogTick() {
    if (watchdogInFlight) return watchdogInFlight;
    watchdogInFlight = runWatchdogTick().finally(function () {
      watchdogInFlight = null;
    });
    return watchdogInFlight;
  }

  function startWatchdog() {
    if (!configuredCoresident || !autoRewake) return;
    if (watchdogTimer) return;
    watchdogTimer = setInterval(function () {
      watchdogTick().catch(function () {});
    }, watchdogIntervalMs);
    if (watchdogTimer && typeof watchdogTimer.unref === 'function') watchdogTimer.unref();
  }

  async function start() {
    if (started) return snapshot();
    started = true;
    readIntent();
    if (configuredCoresident && autoRewake && shouldBeUp) {
      await adoptLiveIp();
      await probeBoth(activeIp);
      if (!(qwenHealthy || hemmingwayHealthy)) {
        lastLossReason = lastLossReason || 'lost';
        try {
          await wake({ source: 'startup_restore' });
        } catch (e) {
          scheduleRewake(lastLossReason || 'lost');
        }
      } else {
        state = QWEN_STATES.ONLINE;
        activeMode = 'coresident';
        healthy = Boolean(qwenHealthy && hemmingwayHealthy);
      }
    }
    startWatchdog();
    return snapshot();
  }

  function dispose() {
    clearIdleTimer();
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  }

  readIntent();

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
    start: start,
    watchdogTick: watchdogTick,
    dispose: dispose,
    QWEN_STATES: QWEN_STATES
  };
}

module.exports = {
  createQwenLifecycle: createQwenLifecycle,
  QWEN_STATES: QWEN_STATES,
  parseG4Layout: parseG4Layout,
  parseEnvFlag: parseEnvFlag,
  parseBackoffMs: parseBackoffMs,
  DEFAULT_REWAKE_BACKOFF_MS: DEFAULT_REWAKE_BACKOFF_MS
};
