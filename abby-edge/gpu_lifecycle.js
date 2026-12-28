'use strict';

const crypto = require('crypto');

const LIFECYCLE_STATES = {
  STOPPED: 'STOPPED',
  STARTING: 'STARTING',
  ONLINE: 'ONLINE',
  IDLE_COOLDOWN: 'IDLE_COOLDOWN',
  STOPPING: 'STOPPING',
  ERROR: 'ERROR',
  UNKNOWN: 'UNKNOWN'
};

const GCP_STOPPED = { TERMINATED: true, STOPPED: true, SUSPENDED: true };
const GCP_STARTING = { STAGING: true, PROVISIONING: true, REPAIRING: true };
const GCP_STOPPING = { STOPPING: true, SUSPENDING: true };

function unknownOutcomeError(detail) {
  const err = new Error('unknown_outcome');
  err.status = 502;
  err.outcome = 'unknown';
  err.retryable = true;
  err.detail = String(detail || 'gcp_or_comfy_5xx');
  return err;
}

function mintWakeId() {
  return 'wake-' + crypto.randomBytes(8).toString('hex');
}

function mapGcpToLifecycle(gcpStatus, comfyOnline) {
  const status = String(gcpStatus || '').toUpperCase();
  if (GCP_STOPPING[status]) return LIFECYCLE_STATES.STOPPING;
  if (GCP_STOPPED[status]) return LIFECYCLE_STATES.STOPPED;
  if (GCP_STARTING[status]) return LIFECYCLE_STATES.STARTING;
  if (status === 'RUNNING') return comfyOnline ? LIFECYCLE_STATES.ONLINE : LIFECYCLE_STATES.STARTING;
  if (!status) return comfyOnline ? LIFECYCLE_STATES.ONLINE : LIFECYCLE_STATES.UNKNOWN;
  return LIFECYCLE_STATES.UNKNOWN;
}

function createGpuLifecycle(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const fetchFn = typeof d.fetchFn === 'function' ? d.fetchFn : fetch;
  const comfyFetchFn = typeof d.comfyFetch === 'function' ? d.comfyFetch : fetchFn;
  const nowFn = typeof d.nowFn === 'function' ? d.nowFn : Date.now;
  const emitSseEvent = typeof d.emitSseEvent === 'function' ? d.emitSseEvent : function () {};
  const logFn = typeof d.logFn === 'function' ? d.logFn : function () {};

  const project = String(cfg.gcpProject || 'heroic-grove-515423-t1');
  const zone = String(cfg.gcpZone || 'europe-west1-b');
  const vmName = String(cfg.gcpVmName || 'comfy-render-1');
  const metadataUrl = String(cfg.gcpMetadataTokenUrl || 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token');
  const computeBase = String(cfg.gcpComputeBase || 'https://compute.googleapis.com/compute/v1').replace(/\/+$/, '');
  const cooldownMs = Number(cfg.gpuIdleCooldownMs) > 0 ? Number(cfg.gpuIdleCooldownMs) : 900000;
  const wakeTimeoutMs = Number(cfg.gpuWakeTimeoutMs) > 0 ? Number(cfg.gpuWakeTimeoutMs) : 180000;
  const wakePollMs = Number(cfg.gpuWakePollMs) > 0 ? Number(cfg.gpuWakePollMs) : 2000;
  const idlePollMs = Number(cfg.gpuIdlePollMs) > 0 ? Number(cfg.gpuIdlePollMs) : 15000;
  const gcpTimeoutMs = Number(cfg.gcpTimeoutMs) > 0 ? Number(cfg.gcpTimeoutMs) : 4000;
  const comfyUrl = String(cfg.comfyRenderUrl || '').replace(/\/+$/, '');
  const gpuModeUrl = String(cfg.gpuModeDaemonUrl || '').replace(/\/+$/, '');
  const hemmingwayHealthUrl = String(cfg.hemmingwayHealthUrl || '').replace(/\/+$/, '');
  const hemmingwayApiKey = String(cfg.hemmingwayApiKey || '');
  const gpuFetchFn = typeof d.gpuFetch === 'function' ? d.gpuFetch : fetchFn;

  let tokenCache = { accessToken: '', expiresAt: 0 };
  let lifecycleState = LIFECYCLE_STATES.UNKNOWN;
  let gcpStatus = 'UNKNOWN';
  let cooldownDeadline = 0;
  let cooldownTimer = null;
  let idleMonitor = null;
  let startInFlight = null;
  let stopInFlight = null;
  let wakeLoop = null;
  let lastError = '';
  const pendingWakeJobs = [];
  const wakeJobs = new Map();
  const idempotency = new Map();

  function instanceUrl(suffix) {
    return computeBase + '/projects/' + encodeURIComponent(project)
      + '/zones/' + encodeURIComponent(zone)
      + '/instances/' + encodeURIComponent(vmName)
      + (suffix || '');
  }

  let cachedGpuMode = 'unknown';
  let cachedHemmingwayHealthy = false;
  let cachedHemmingwayConfigured = Boolean(hemmingwayHealthUrl || cfg.hemmingwayVllmUrl);

  function snapshot() {
    const remainingMs = cooldownDeadline > nowFn() ? (cooldownDeadline - nowFn()) : 0;
    return {
      gcp_status: gcpStatus,
      lifecycle_state: lifecycleState,
      cooldown_remaining_sec: remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0,
      pending_wake_jobs: pendingWakeJobs.length,
      last_error: lastError || undefined,
      gpuMode: cachedGpuMode,
      hemmingwayConfigured: cachedHemmingwayConfigured,
      hemmingwayHealthy: cachedHemmingwayHealthy
    };
  }

  function rememberIdempotent(key, value) {
    if (!key) return;
    idempotency.set(String(key), { at: nowFn(), value: value });
    if (idempotency.size > 64) {
      const first = idempotency.keys().next().value;
      idempotency.delete(first);
    }
  }

  function recallIdempotent(key) {
    if (!key) return null;
    const hit = idempotency.get(String(key));
    if (!hit) return null;
    if (nowFn() - hit.at > 120000) {
      idempotency.delete(String(key));
      return null;
    }
    return hit.value;
  }

  async function fetchMetadataToken() {
    const now = nowFn();
    if (tokenCache.accessToken && now < (tokenCache.expiresAt - 60000)) {
      return tokenCache.accessToken;
    }
    let res;
    try {
      res = await fetchFn(metadataUrl, {
        method: 'GET',
        headers: { 'Metadata-Flavor': 'Google' },
        signal: AbortSignal.timeout(gcpTimeoutMs)
      });
    } catch (e) {
      throw unknownOutcomeError('metadata_token_unreachable');
    }
    if (!res.ok) {
      if (res.status >= 500) throw unknownOutcomeError('metadata_token_5xx');
      const err = new Error('metadata_token_failed');
      err.status = 503;
      throw err;
    }
    let body = {};
    try { body = await res.json(); } catch (e) { body = {}; }
    const token = String((body && body.access_token) || '');
    const expiresIn = Number((body && body.expires_in) || 0);
    if (!token) {
      const err = new Error('metadata_token_missing');
      err.status = 503;
      throw err;
    }
    tokenCache = {
      accessToken: token,
      expiresAt: nowFn() + (expiresIn > 0 ? expiresIn * 1000 : 300000)
    };
    return tokenCache.accessToken;
  }

  async function gcpRequest(method, suffix) {
    const token = await fetchMetadataToken();
    let res;
    try {
      res = await fetchFn(instanceUrl(suffix), {
        method: method,
        headers: {
          Authorization: 'Bearer ' + token,
          Accept: 'application/json'
        },
        signal: AbortSignal.timeout(gcpTimeoutMs)
      });
    } catch (e) {
      throw unknownOutcomeError('gcp_compute_unreachable');
    }
    if (res.status >= 500) throw unknownOutcomeError('gcp_compute_5xx');
    return res;
  }

  async function refreshGcpStatus() {
    try {
      const res = await gcpRequest('GET', '');
      if (res.status === 404) {
        gcpStatus = 'UNKNOWN';
        lastError = 'gcp_instance_not_found';
        return gcpStatus;
      }
      if (!res.ok) {
        gcpStatus = 'UNKNOWN';
        lastError = 'gcp_status_http_' + res.status;
        return gcpStatus;
      }
      const body = await res.json();
      gcpStatus = String((body && body.status) || 'UNKNOWN').toUpperCase();
      lastError = '';
      return gcpStatus;
    } catch (e) {
      if (e && e.outcome === 'unknown') {
        gcpStatus = gcpStatus || 'UNKNOWN';
        lastError = e.detail || 'unknown_outcome';
        return gcpStatus;
      }
      gcpStatus = 'UNKNOWN';
      lastError = String((e && e.message) || 'gcp_status_failed');
      return gcpStatus;
    }
  }

  function gpuAuthHeaders() {
    const headers = { Accept: 'application/json' };
    if (hemmingwayApiKey) headers.Authorization = 'Bearer ' + hemmingwayApiKey;
    return headers;
  }

  async function probeHemmingway() {
    if (!hemmingwayHealthUrl) return { online: false };
    try {
      const res = await gpuFetchFn(hemmingwayHealthUrl, {
        method: 'GET',
        headers: gpuAuthHeaders(),
        signal: AbortSignal.timeout(3000)
      });
      return { online: Boolean(res && res.ok) };
    } catch (e) {
      return { online: false };
    }
  }

  async function probeGpuModeDaemon() {
    if (!gpuModeUrl) return { online: false, status: null };
    try {
      const res = await gpuFetchFn(gpuModeUrl + '/status', {
        method: 'GET',
        headers: gpuAuthHeaders(),
        signal: AbortSignal.timeout(3000)
      });
      if (!res || !res.ok) return { online: false, status: null };
      let body = null;
      try { body = await res.json(); } catch (e) { body = null; }
      return { online: true, status: body };
    } catch (e) {
      return { online: false, status: null };
    }
  }

  async function probeGpuBox() {
    const comfy = await probeComfy();
    const hemmingway = await probeHemmingway();
    const daemon = await probeGpuModeDaemon();
    return {
      online: Boolean(comfy.online || hemmingway.online || daemon.online),
      comfy: comfy,
      hemmingway: hemmingway,
      daemon: daemon
    };
  }

  async function probeComfy() {
    if (!comfyUrl) return { online: false, queue_running: 0, queue_pending: 0 };
    try {
      const timeout = { signal: AbortSignal.timeout(3000) };
      const statsRes = await comfyFetchFn(comfyUrl + '/api/system_stats', timeout);
      if (!statsRes.ok) return { online: false, queue_running: 0, queue_pending: 0 };
      let queue_running = 0;
      let queue_pending = 0;
      try {
        const queueRes = await comfyFetchFn(comfyUrl + '/api/queue', timeout);
        if (queueRes.ok) {
          const queue = await queueRes.json();
          queue_running = Array.isArray(queue.queue_running) ? queue.queue_running.length : 0;
          queue_pending = Array.isArray(queue.queue_pending) ? queue.queue_pending.length : 0;
        }
      } catch (e) {}
      return { online: true, queue_running: queue_running, queue_pending: queue_pending };
    } catch (e) {
      return { online: false, queue_running: 0, queue_pending: 0 };
    }
  }

  function clearCooldown() {
    cooldownDeadline = 0;
    if (cooldownTimer) {
      clearTimeout(cooldownTimer);
      cooldownTimer = null;
    }
  }

  function setState(next) {
    lifecycleState = next;
  }

  async function syncStateFromReality() {
    const comfy = await probeComfy();
    await refreshGcpStatus();
    if (lifecycleState === LIFECYCLE_STATES.IDLE_COOLDOWN && comfy.online) {
      return snapshot();
    }
    if (lifecycleState === LIFECYCLE_STATES.STOPPING && (GCP_STOPPING[gcpStatus] || GCP_STOPPED[gcpStatus])) {
      if (GCP_STOPPED[gcpStatus]) setState(LIFECYCLE_STATES.STOPPED);
      return snapshot();
    }
    if (lifecycleState === LIFECYCLE_STATES.STARTING && !comfy.online) {
      return snapshot();
    }
    const mapped = mapGcpToLifecycle(gcpStatus, comfy.online);
    if (mapped === LIFECYCLE_STATES.ONLINE && lifecycleState === LIFECYCLE_STATES.IDLE_COOLDOWN) {
      return snapshot();
    }
    if (lifecycleState !== LIFECYCLE_STATES.ERROR) setState(mapped);
    return snapshot();
  }

  async function startVmIdempotent() {
    await refreshGcpStatus();
    if (gcpStatus === 'RUNNING' || GCP_STARTING[gcpStatus]) {
      if (gcpStatus === 'RUNNING') {
        const comfy = await probeComfy();
        setState(comfy.online ? LIFECYCLE_STATES.ONLINE : LIFECYCLE_STATES.STARTING);
      } else {
        setState(LIFECYCLE_STATES.STARTING);
      }
      return { started: false, gcp_status: gcpStatus };
    }
    if (startInFlight) return startInFlight;
    startInFlight = (async function () {
      setState(LIFECYCLE_STATES.STARTING);
      const res = await gcpRequest('POST', '/start');
      if (res.status === 409 || res.status === 400) {
        await refreshGcpStatus();
        return { started: false, gcp_status: gcpStatus };
      }
      if (!res.ok && res.status !== 200) {
        if (res.status >= 500) throw unknownOutcomeError('gcp_start_5xx');
        const err = new Error('gcp_start_failed');
        err.status = 502;
        throw err;
      }
      gcpStatus = 'STAGING';
      setState(LIFECYCLE_STATES.STARTING);
      return { started: true, gcp_status: gcpStatus };
    })();
    try {
      return await startInFlight;
    } finally {
      startInFlight = null;
    }
  }

  async function waitForComfyOnline() {
    const deadline = nowFn() + wakeTimeoutMs;
    while (nowFn() < deadline) {
      const comfy = await probeComfy();
      if (comfy.online) {
        setState(LIFECYCLE_STATES.ONLINE);
        gcpStatus = gcpStatus === 'UNKNOWN' ? 'RUNNING' : gcpStatus;
        return true;
      }
      await new Promise(function (resolve) { setTimeout(resolve, wakePollMs); });
    }
    setState(LIFECYCLE_STATES.ERROR);
    lastError = 'wake_timeout';
    return false;
  }

  async function waitForGpuBoxOnline() {
    const deadline = nowFn() + wakeTimeoutMs;
    while (nowFn() < deadline) {
      const box = await probeGpuBox();
      if (box.online) {
        setState(LIFECYCLE_STATES.ONLINE);
        gcpStatus = gcpStatus === 'UNKNOWN' ? 'RUNNING' : gcpStatus;
        return box;
      }
      await new Promise(function (resolve) { setTimeout(resolve, wakePollMs); });
    }
    setState(LIFECYCLE_STATES.ERROR);
    lastError = 'wake_timeout';
    return { online: false };
  }

  async function dispatchPendingJobs() {
    const dispatchFn = d.dispatchParked;
    while (pendingWakeJobs.length) {
      const job = pendingWakeJobs.shift();
      const record = wakeJobs.get(job.wakeId);
      try {
        if (typeof dispatchFn !== 'function') {
          throw new Error('dispatch_unconfigured');
        }
        const result = await dispatchFn(job);
        if (record) {
          record.state = 'dispatched';
          record.prompt_id = result && result.prompt_id;
          record.result = result;
        }
        emitSseEvent('WAKING_GPU', {
          phase: 'dispatched',
          wake_id: job.wakeId,
          prompt_id: result && result.prompt_id,
          lifecycle_state: lifecycleState
        });
      } catch (e) {
        if (record) {
          record.state = 'failed';
          record.error = String((e && e.message) || 'dispatch_failed');
        }
        emitSseEvent('WAKING_GPU', {
          phase: 'failed',
          wake_id: job.wakeId,
          error: String((e && e.message) || 'dispatch_failed')
        });
      }
    }
  }

  async function runWakeLoop() {
    if (wakeLoop) return wakeLoop;
    wakeLoop = (async function () {
      clearCooldown();
      emitSseEvent('WAKING_GPU', {
        phase: 'starting',
        lifecycle_state: LIFECYCLE_STATES.STARTING,
        pending_wake_jobs: pendingWakeJobs.length
      });
      await startVmIdempotent();
      const ready = await waitForComfyOnline();
      if (!ready) {
        pendingWakeJobs.forEach(function (job) {
          const record = wakeJobs.get(job.wakeId);
          if (record) {
            record.state = 'failed';
            record.error = 'wake_timeout';
          }
        });
        pendingWakeJobs.length = 0;
        emitSseEvent('WAKING_GPU', { phase: 'timeout', lifecycle_state: lifecycleState });
        return false;
      }
      emitSseEvent('WAKING_GPU', {
        phase: 'online',
        lifecycle_state: LIFECYCLE_STATES.ONLINE,
        pending_wake_jobs: pendingWakeJobs.length
      });
      await dispatchPendingJobs();
      noteActivity();
      return true;
    })();
    try {
      return await wakeLoop;
    } finally {
      wakeLoop = null;
    }
  }

  function noteActivity() {
    clearCooldown();
    if (lifecycleState === LIFECYCLE_STATES.IDLE_COOLDOWN) {
      setState(LIFECYCLE_STATES.ONLINE);
    }
  }

  async function maybeStartCooldown() {
    if (pendingWakeJobs.length) return snapshot();
    const comfy = await probeComfy();
    if (!comfy.online) {
      await refreshGcpStatus();
      if (GCP_STOPPED[gcpStatus]) setState(LIFECYCLE_STATES.STOPPED);
      return snapshot();
    }
    if (comfy.queue_running > 0 || comfy.queue_pending > 0) {
      noteActivity();
      setState(LIFECYCLE_STATES.ONLINE);
      return snapshot();
    }
    if (lifecycleState === LIFECYCLE_STATES.STOPPING || lifecycleState === LIFECYCLE_STATES.STOPPED) {
      return snapshot();
    }
    if (lifecycleState !== LIFECYCLE_STATES.IDLE_COOLDOWN) {
      setState(LIFECYCLE_STATES.IDLE_COOLDOWN);
      cooldownDeadline = nowFn() + cooldownMs;
      if (cooldownTimer) clearTimeout(cooldownTimer);
      cooldownTimer = setTimeout(function () {
        finishCooldown().catch(function (e) {
          logFn({ msg: 'gpu_cooldown_failed', error: String((e && e.message) || e) });
        });
      }, cooldownMs);
      if (cooldownTimer && typeof cooldownTimer.unref === 'function') cooldownTimer.unref();
    }
    return snapshot();
  }

  async function finishCooldown() {
    cooldownTimer = null;
    if (pendingWakeJobs.length) {
      noteActivity();
      return;
    }
    const comfy = await probeComfy();
    if (comfy.queue_running > 0 || comfy.queue_pending > 0) {
      noteActivity();
      setState(LIFECYCLE_STATES.ONLINE);
      return;
    }
    await sleepInternal({ force: false, source: 'idle_cooldown' });
  }

  async function stopVmIdempotent() {
    await refreshGcpStatus();
    if (GCP_STOPPED[gcpStatus] || GCP_STOPPING[gcpStatus]) {
      setState(GCP_STOPPED[gcpStatus] ? LIFECYCLE_STATES.STOPPED : LIFECYCLE_STATES.STOPPING);
      return { stopped: false, gcp_status: gcpStatus };
    }
    if (stopInFlight) return stopInFlight;
    stopInFlight = (async function () {
      setState(LIFECYCLE_STATES.STOPPING);
      clearCooldown();
      const res = await gcpRequest('POST', '/stop');
      if (res.status === 409 || res.status === 400) {
        await refreshGcpStatus();
        return { stopped: false, gcp_status: gcpStatus };
      }
      if (!res.ok) {
        if (res.status >= 500) throw unknownOutcomeError('gcp_stop_5xx');
        const err = new Error('gcp_stop_failed');
        err.status = 502;
        throw err;
      }
      gcpStatus = 'STOPPING';
      setState(LIFECYCLE_STATES.STOPPING);
      return { stopped: true, gcp_status: gcpStatus };
    })();
    try {
      return await stopInFlight;
    } finally {
      stopInFlight = null;
    }
  }

  async function sleepInternal(opts) {
    const force = Boolean(opts && opts.force);
    const comfy = await probeComfy();
    if (!force && comfy.online && comfy.queue_running > 0) {
      const err = new Error('queue_running');
      err.status = 409;
      err.queue_running = comfy.queue_running;
      throw err;
    }
    await refreshGcpStatus();
    if (GCP_STOPPED[gcpStatus] || GCP_STOPPING[gcpStatus]) {
      setState(GCP_STOPPED[gcpStatus] ? LIFECYCLE_STATES.STOPPED : LIFECYCLE_STATES.STOPPING);
      return Object.assign({ ok: true, idempotent: true }, snapshot());
    }
    if ((lifecycleState === LIFECYCLE_STATES.STOPPED || lifecycleState === LIFECYCLE_STATES.STOPPING) && gcpStatus !== 'RUNNING' && !GCP_STARTING[gcpStatus]) {
      return Object.assign({ ok: true, idempotent: true }, snapshot());
    }
    await stopVmIdempotent();
    return Object.assign({ ok: true, idempotent: false }, snapshot());
  }

  async function wake(opts) {
    const key = opts && (opts.clientRequestId || opts.correlationId);
    const cached = recallIdempotent('wake:' + key);
    if (cached) return cached;
    clearCooldown();
    const comfy = await probeComfy();
    await refreshGcpStatus();
    if (comfy.online) {
      setState(LIFECYCLE_STATES.ONLINE);
      const body = Object.assign({ ok: true, idempotent: true, waking: false }, snapshot());
      rememberIdempotent('wake:' + key, body);
      return body;
    }
    if (lifecycleState === LIFECYCLE_STATES.STARTING || GCP_STARTING[gcpStatus] || startInFlight || wakeLoop) {
      const body = Object.assign({ ok: true, idempotent: true, waking: true }, snapshot());
      rememberIdempotent('wake:' + key, body);
      runWakeLoop().catch(function () {});
      return body;
    }
    const started = await startVmIdempotent();
    runWakeLoop().catch(function () {});
    const body = Object.assign({
      ok: true,
      idempotent: !started.started,
      waking: true
    }, snapshot());
    rememberIdempotent('wake:' + key, body);
    return body;
  }

  async function sleep(opts) {
    const key = opts && (opts.clientRequestId || opts.correlationId);
    const cached = recallIdempotent('sleep:' + key);
    if (cached) return cached;
    const body = await sleepInternal({ force: Boolean(opts && opts.force), source: 'manual' });
    rememberIdempotent('sleep:' + key, body);
    return body;
  }

  async function parkAndWake(jobSpec) {
    noteActivity();
    const wakeId = mintWakeId();
    const record = {
      wake_id: wakeId,
      state: 'waking',
      seed: jobSpec.seed,
      preset: jobSpec.preset,
      mode: jobSpec.mode,
      createdAt: nowFn()
    };
    wakeJobs.set(wakeId, record);
    pendingWakeJobs.push(Object.assign({ wakeId: wakeId }, jobSpec));
    setState(LIFECYCLE_STATES.STARTING);
    emitSseEvent('WAKING_GPU', {
      phase: 'parked',
      wake_id: wakeId,
      pending_wake_jobs: pendingWakeJobs.length,
      lifecycle_state: lifecycleState
    });
    runWakeLoop().catch(function (e) {
      lastError = String((e && e.message) || 'wake_failed');
      setState(LIFECYCLE_STATES.ERROR);
    });
    return {
      prompt_id: wakeId,
      seed: jobSpec.seed,
      preset: jobSpec.preset,
      status: 'waking',
      lifecycle_state: lifecycleState
    };
  }

  function getWakeJob(promptId) {
    const record = wakeJobs.get(String(promptId || ''));
    if (!record) return null;
    if (record.state === 'failed') {
      return { state: 'failed', seed: record.seed, preset: record.preset, media: [], wake_id: record.wake_id, error: record.error };
    }
    if (record.state === 'dispatched' && record.prompt_id) {
      return {
        state: 'queued',
        seed: record.seed,
        preset: record.preset,
        media: [],
        wake_id: record.wake_id,
        prompt_id: record.prompt_id,
        dispatched: true
      };
    }
    return {
      state: 'queued',
      seed: record.seed,
      preset: record.preset,
      media: [],
      wake_id: record.wake_id,
      lifecycle_state: lifecycleState,
      status: 'waking'
    };
  }

  async function refreshGpuModeCache() {
    const daemon = await probeGpuModeDaemon();
    const hemmingway = await probeHemmingway();
    const comfy = await probeComfy();
    cachedHemmingwayHealthy = Boolean(hemmingway.online || (daemon.status && daemon.status.hemmingwayHealthy));
    cachedHemmingwayConfigured = Boolean(hemmingwayHealthUrl || cfg.hemmingwayVllmUrl || gpuModeUrl);
    if (daemon.status && daemon.status.activeMode) {
      cachedGpuMode = String(daemon.status.activeMode);
    } else if (hemmingway.online) {
      cachedGpuMode = 'hemmingway';
    } else if (comfy.online) {
      cachedGpuMode = 'comfyui';
    } else if (GCP_STOPPED[gcpStatus] || lifecycleState === LIFECYCLE_STATES.STOPPED) {
      cachedGpuMode = 'idle';
    }
    return snapshot();
  }

  async function getGpuModeSnapshot() {
    await syncStateFromReality();
    await refreshGpuModeCache();
    return snapshot();
  }

  async function noteHemmingwayActivity() {
    noteActivity();
    if (!gpuModeUrl) return;
    try {
      await gpuFetchFn(gpuModeUrl + '/activity', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, gpuAuthHeaders()),
        body: '{}',
        signal: AbortSignal.timeout(3000)
      });
    } catch (e) {}
  }

  async function ensureGpuMode(targetMode, opts) {
    const target = String(targetMode || '').trim().toLowerCase();
    if (target !== 'comfyui' && target !== 'hemmingway') {
      const err = new Error('invalid_mode');
      err.status = 400;
      throw err;
    }
    const force = Boolean(opts && (opts.forceModeSwitch || opts.force));
    clearCooldown();
    await refreshGcpStatus();
    let box = await probeGpuBox();
    if (!box.online) {
      emitSseEvent('WAKING_GPU', {
        phase: 'starting',
        target_mode: target,
        lifecycle_state: LIFECYCLE_STATES.STARTING
      });
      await startVmIdempotent();
      box = await waitForGpuBoxOnline();
      if (!box.online) {
        const err = new Error('wake_timeout');
        err.status = 504;
        throw err;
      }
      emitSseEvent('WAKING_GPU', {
        phase: 'online',
        target_mode: target,
        lifecycle_state: LIFECYCLE_STATES.ONLINE
      });
    }

    await refreshGpuModeCache();
    const currentMode = cachedGpuMode;
    const alreadyReady = (target === 'hemmingway' && (currentMode === 'hemmingway' || box.hemmingway.online))
      || (target === 'comfyui' && (currentMode === 'comfyui' || box.comfy.online) && !box.hemmingway.online);
    if (alreadyReady && currentMode === target) {
      noteActivity();
      return Object.assign({ ok: true, switched: false, gpuMode: target }, snapshot());
    }

    emitSseEvent('SWITCHING_GPU_MODE', {
      phase: 'starting',
      from: currentMode,
      to: target,
      force: force
    });

    if (gpuModeUrl) {
      let res;
      try {
        res = await gpuFetchFn(gpuModeUrl + '/mode', {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json' }, gpuAuthHeaders()),
          body: JSON.stringify({ mode: target, force: force }),
          signal: AbortSignal.timeout(Math.max(wakeTimeoutMs, 180000))
        });
      } catch (e) {
        const err = new Error('gpu_mode_daemon_unreachable');
        err.status = 503;
        throw err;
      }
      let body = {};
      try { body = await res.json(); } catch (e) { body = {}; }
      if (res.status === 409 && !force) {
        const err = new Error('comfy_busy');
        err.status = 409;
        err.queue_running = body && body.queue_running;
        emitSseEvent('SWITCHING_GPU_MODE', { phase: 'busy', to: target, status: 409 });
        throw err;
      }
      if (!res.ok) {
        const err = new Error((body && body.error) || ('gpu_mode_http_' + res.status));
        err.status = res.status >= 400 && res.status < 600 ? res.status : 502;
        throw err;
      }
    } else if (target === 'comfyui') {
      const ready = await waitForComfyOnline();
      if (!ready) {
        const err = new Error('comfy_wake_timeout');
        err.status = 504;
        throw err;
      }
    } else {
      const deadline = nowFn() + wakeTimeoutMs;
      let healthy = false;
      while (nowFn() < deadline) {
        const probe = await probeHemmingway();
        if (probe.online) {
          healthy = true;
          break;
        }
        await new Promise(function (resolve) { setTimeout(resolve, wakePollMs); });
      }
      if (!healthy) {
        const err = new Error('hemmingway_health_timeout');
        err.status = 504;
        throw err;
      }
    }

    cachedGpuMode = target;
    if (target === 'hemmingway') cachedHemmingwayHealthy = true;
    noteActivity();
    emitSseEvent('SWITCHING_GPU_MODE', {
      phase: 'ready',
      to: target,
      gpuMode: target
    });
    await refreshGpuModeCache();
    return Object.assign({ ok: true, switched: true, gpuMode: cachedGpuMode }, snapshot());
  }

  async function getPublicSnapshot() {
    await syncStateFromReality();
    await refreshGpuModeCache();
    const comfy = await probeComfy();
    const hemmingway = await probeHemmingway();
    if (hemmingway.online) {
      noteActivity();
      if (lifecycleState !== LIFECYCLE_STATES.STARTING) setState(LIFECYCLE_STATES.ONLINE);
      return snapshot();
    }
    if (comfy.online && comfy.queue_running === 0 && comfy.queue_pending === 0 && pendingWakeJobs.length === 0) {
      if (lifecycleState === LIFECYCLE_STATES.ONLINE) await maybeStartCooldown();
    } else if (comfy.online && (comfy.queue_running > 0 || comfy.queue_pending > 0 || pendingWakeJobs.length > 0)) {
      noteActivity();
      if (lifecycleState !== LIFECYCLE_STATES.STARTING) setState(LIFECYCLE_STATES.ONLINE);
    }
    return snapshot();
  }

  function startIdleMonitor() {
    if (idleMonitor) return;
    idleMonitor = setInterval(function () {
      maybeStartCooldown().catch(function () {});
    }, idlePollMs);
    if (idleMonitor && typeof idleMonitor.unref === 'function') idleMonitor.unref();
  }

  function stop() {
    clearCooldown();
    if (idleMonitor) {
      clearInterval(idleMonitor);
      idleMonitor = null;
    }
  }

  startIdleMonitor();

  return {
    snapshot: snapshot,
    getPublicSnapshot: getPublicSnapshot,
    getGpuModeSnapshot: getGpuModeSnapshot,
    refreshGcpStatus: refreshGcpStatus,
    probeComfy: probeComfy,
    probeHemmingway: probeHemmingway,
    probeGpuBox: probeGpuBox,
    ensureGpuMode: ensureGpuMode,
    noteHemmingwayActivity: noteHemmingwayActivity,
    wake: wake,
    sleep: sleep,
    parkAndWake: parkAndWake,
    getWakeJob: getWakeJob,
    noteActivity: noteActivity,
    maybeStartCooldown: maybeStartCooldown,
    finishCooldown: finishCooldown,
    startVmIdempotent: startVmIdempotent,
    stop: stop,
    fetchMetadataToken: fetchMetadataToken,
    LIFECYCLE_STATES: LIFECYCLE_STATES,
    _internal: {
      pendingWakeJobs: pendingWakeJobs,
      wakeJobs: wakeJobs,
      getTokenCache: function () { return { expiresAt: tokenCache.expiresAt, hasToken: Boolean(tokenCache.accessToken) }; },
      setLifecycleState: setState,
      getLifecycleState: function () { return lifecycleState; },
      setGcpStatus: function (s) { gcpStatus = s; },
      setCooldownDeadline: function (ts) { cooldownDeadline = ts; }
    }
  };
}

module.exports = {
  createGpuLifecycle: createGpuLifecycle,
  unknownOutcomeError: unknownOutcomeError,
  mapGcpToLifecycle: mapGcpToLifecycle,
  LIFECYCLE_STATES: LIFECYCLE_STATES,
  mintWakeId: mintWakeId
};
