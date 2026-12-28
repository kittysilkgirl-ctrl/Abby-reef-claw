'use strict';

const { firstTailscaleIpv4, redactSecrets } = require('./qwen_provisioner.js');

const QWEN_STATES = {
  STOPPED: 'STOPPED',
  WAKING: 'WAKING',
  ONLINE: 'ONLINE',
  IDLE: 'IDLE',
  STOPPING: 'STOPPING',
  ERROR: 'ERROR'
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
  const healthPath = String(cfg.qwenHealthPath || '/health');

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

  function snapshot() {
    const now = nowFn();
    const idleRemainingSec = idleDeadline > now ? Math.max(0, Math.ceil((idleDeadline - now) / 1000)) : 0;
    return {
      backend: provisioner && typeof provisioner.resolveBackendName === 'function' ? provisioner.resolveBackendName() : String(cfg.qwenBackend || 'colab'),
      state: state,
      activeIp: activeIp || '',
      hostname: hostname,
      healthy: Boolean(healthy),
      circuitBreaker: getCircuitSnapshot(),
      idleRemainingSec: idleRemainingSec,
      idleTimeoutMs: idleTimeoutMs,
      waking: Boolean(waking),
      lastError: lastError ? redactSecrets(lastError) : null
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

  async function probeHealth(ip) {
    const host = ip || activeIp || hostname;
    const url = 'http://' + host + ':' + healthPort + healthPath;
    try {
      const res = await fetchFn(url, { method: 'GET', signal: AbortSignal.timeout(2500) });
      return Boolean(res && res.status === 200);
    } catch (e) {
      return false;
    }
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

  async function runWake() {
    waking = true;
    state = QWEN_STATES.WAKING;
    lastError = '';
    emitSseEvent('qwen.wake.started', { hostname: hostname, backend: snapshot().backend });
    try {
      if (!provisioner || typeof provisioner.provision !== 'function') {
        throw new Error('qwen_provisioner_missing');
      }
      await provisioner.provision();
      const ip = await adoptLiveIp();
      healthy = await probeHealth(ip || activeIp);
      if (!healthy) {
        throw new Error('qwen_health_not_200');
      }
      resetCircuit();
      state = QWEN_STATES.ONLINE;
      waking = false;
      armIdleTimer();
      emitSseEvent('qwen.wake.completed', { hostname: hostname, activeIp: activeIp, healthy: true });
      logFn({ msg: 'qwen_wake_completed', hostname: hostname, activeIp: activeIp });
      return snapshot();
    } catch (err) {
      waking = false;
      healthy = false;
      state = QWEN_STATES.ERROR;
      lastError = redactSecrets((err && err.message) || 'qwen_wake_failed');
      emitSseEvent('qwen.wake.failed', { hostname: hostname, error: lastError });
      throw err;
    } finally {
      wakeInFlight = null;
    }
  }

  function wake() {
    if (wakeInFlight) return wakeInFlight;
    if (state === QWEN_STATES.ONLINE && healthy) {
      noteActivity();
      return Promise.resolve(snapshot());
    }
    wakeInFlight = runWake();
    return wakeInFlight;
  }

  function triggerBackgroundWake() {
    if (cfg.qwenAutoWake === false) return Promise.resolve(snapshot());
    if (waking || wakeInFlight) return wakeInFlight;
    if (state === QWEN_STATES.ONLINE && healthy) return Promise.resolve(snapshot());
    const pending = wake();
    pending.catch(function () {});
    return pending;
  }

  async function runSleep(opts) {
    clearIdleTimer();
    state = QWEN_STATES.STOPPING;
    waking = false;
    try {
      if (provisioner && typeof provisioner.stop === 'function') {
        await provisioner.stop();
      }
      healthy = false;
      activeIp = '';
      onAdoptIp('');
      state = QWEN_STATES.STOPPED;
      emitSseEvent('qwen.sleep.completed', { hostname: hostname, reason: (opts && opts.reason) || 'manual' });
      return snapshot();
    } catch (err) {
      state = QWEN_STATES.ERROR;
      lastError = redactSecrets((err && err.message) || 'qwen_sleep_failed');
      throw err;
    } finally {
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
    if (activeIp || hostname) {
      healthy = await probeHealth(activeIp);
      if (healthy && state !== QWEN_STATES.WAKING && state !== QWEN_STATES.STOPPING) {
        state = QWEN_STATES.ONLINE;
      }
    }
    return snapshot();
  }

  function markUnhealthy(error) {
    healthy = false;
    if (error) lastError = redactSecrets(error);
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
    dispose: dispose,
    QWEN_STATES: QWEN_STATES
  };
}

module.exports = {
  createQwenLifecycle: createQwenLifecycle,
  QWEN_STATES: QWEN_STATES
};
