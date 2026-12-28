'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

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
const GCP_LIVE = { RUNNING: true, STAGING: true, PROVISIONING: true, REPAIRING: true };

const DEFAULT_FALLBACK_ZONES = [
  'europe-west1-d',
  'europe-west1-c',
  'europe-west1-b',
  'europe-west2-b',
  'europe-west2-c',
  'europe-north1-a',
  'europe-north1-b',
  'europe-north1-c',
  'europe-west8-b',
  'europe-west8-c',
  'europe-west10-b'
];

const BILLING_SPOT = 'SPOT';
const BILLING_ONDEMAND = 'STANDARD_ON_DEMAND';
const MACHINE_TYPE = 'g4-standard-48';
const ACCELERATOR_TYPE = 'nvidia-rtx-pro-6000';
const HYPERDISK_TYPE = 'hyperdisk-balanced';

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

function parseFallbackZones(raw) {
  const text = String(raw || '').trim();
  const source = text ? text.split(',') : DEFAULT_FALLBACK_ZONES.slice();
  const out = [];
  const seen = {};
  source.forEach(function (item) {
    const zone = String(item || '').trim();
    if (!zone || seen[zone]) return;
    seen[zone] = true;
    out.push(zone);
  });
  return out.length ? out : DEFAULT_FALLBACK_ZONES.slice();
}

function regionFromZone(zone) {
  const raw = String(zone || '');
  const idx = raw.lastIndexOf('-');
  if (idx <= 0) return raw;
  return raw.slice(0, idx);
}

function parseBoolDefaultTrue(value) {
  if (value === undefined || value === null || value === '') return true;
  if (value === false || value === 0) return false;
  const raw = String(value).trim().toLowerCase();
  if (raw === 'false' || raw === '0' || raw === 'no' || raw === 'off') return false;
  return true;
}

function collectErrorText(body) {
  if (!body) return '';
  if (typeof body === 'string') return body;
  const parts = [];
  if (body.error) {
    if (typeof body.error === 'string') parts.push(body.error);
    if (body.error.message) parts.push(String(body.error.message));
    if (Array.isArray(body.error.errors)) {
      body.error.errors.forEach(function (item) {
        if (!item) return;
        if (item.reason) parts.push(String(item.reason));
        if (item.code) parts.push(String(item.code));
        if (item.message) parts.push(String(item.message));
      });
    }
  }
  if (body.message) parts.push(String(body.message));
  if (Array.isArray(body.errors)) {
    body.errors.forEach(function (item) {
      if (!item) return;
      if (item.code) parts.push(String(item.code));
      if (item.message) parts.push(String(item.message));
    });
  }
  try { parts.push(JSON.stringify(body)); } catch (e) {}
  return parts.join(' ');
}

function isCapacityError(status, body) {
  const text = collectErrorText(body).toUpperCase();
  if (text.indexOf('ZONE_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS') !== -1) return true;
  if (text.indexOf('ZONE_RESOURCE_POOL_EXHAUSTED') !== -1) return true;
  if (text.indexOf('RESOURCE_POOL_EXHAUSTED') !== -1) return true;
  if (Number(status) === 503 && (text.indexOf('CAPACITY') !== -1 || text.indexOf('EXHAUST') !== -1 || text.indexOf('STOCKOUT') !== -1)) {
    return true;
  }
  return false;
}

function capacityError(status, body, zone, billingTier) {
  const err = new Error('zone_capacity_exhausted');
  err.status = 503;
  err.capacity = true;
  err.gcpStatus = status;
  err.zone = zone;
  err.billingTier = billingTier;
  err.detail = collectErrorText(body).slice(0, 400);
  return err;
}

function extractInstanceIp(instance) {
  const nics = instance && Array.isArray(instance.networkInterfaces) ? instance.networkInterfaces : [];
  for (let i = 0; i < nics.length; i += 1) {
    const nic = nics[i] || {};
    const access = Array.isArray(nic.accessConfigs) ? nic.accessConfigs : [];
    if (nic.networkIP) return String(nic.networkIP);
    if (access[0] && access[0].natIP) return String(access[0].natIP);
  }
  return '';
}

function billingTierFromInstance(instance, odName) {
  const name = String((instance && instance.name) || '');
  if (odName && name === odName) return BILLING_ONDEMAND;
  const model = String((instance && instance.scheduling && instance.scheduling.provisioningModel) || '').toUpperCase();
  if (model === 'STANDARD') return BILLING_ONDEMAND;
  return BILLING_SPOT;
}

function snapshotResourceUrl(project, snapshotName) {
  return 'projects/' + project + '/global/snapshots/' + snapshotName;
}

function hyperdiskTypeUrl(zone) {
  return 'zones/' + zone + '/diskTypes/' + HYPERDISK_TYPE;
}

function selectGoldenSnapshots(items, prefix) {
  const ready = (Array.isArray(items) ? items : []).filter(function (snap) {
    const name = String((snap && snap.name) || '');
    const status = String((snap && snap.status) || '').toUpperCase();
    return name.indexOf(prefix) === 0 && status === 'READY';
  });
  ready.sort(function (a, b) {
    return String(b.creationTimestamp || '').localeCompare(String(a.creationTimestamp || ''));
  });
  if (!ready.length) return { boot: null, data: [] };
  let boot = ready.filter(function (snap) {
    return String(snap.name || '').toLowerCase().indexOf('boot') !== -1;
  })[0] || ready[0];
  const bootStamp = String(boot.creationTimestamp || '');
  const data = ready.filter(function (snap) {
    if (snap.name === boot.name) return false;
    const name = String(snap.name || '').toLowerCase();
    if (name.indexOf('data') === -1 && name.indexOf('disk') === -1) return false;
    if (bootStamp && String(snap.creationTimestamp || '') !== bootStamp) {
      return String(snap.creationTimestamp || '') >= bootStamp.slice(0, 10);
    }
    return true;
  });
  return { boot: boot, data: data };
}

function buildHyperdiskInsertPayload(opts) {
  const o = opts || {};
  const project = String(o.project || '');
  const zone = String(o.zone || '');
  const name = String(o.name || '');
  const billingTier = o.billingTier === BILLING_ONDEMAND ? BILLING_ONDEMAND : BILLING_SPOT;
  const bootSnap = String(o.bootSnapshot || '');
  const dataSnaps = Array.isArray(o.dataSnapshots) ? o.dataSnapshots : [];
  const network = String(o.network || 'global/networks/default');
  const subnetName = String(o.subnetName || '');
  const region = regionFromZone(zone);
  const disks = [{
    boot: true,
    autoDelete: true,
    type: 'PERSISTENT',
    initializeParams: {
      sourceSnapshot: snapshotResourceUrl(project, bootSnap),
      diskType: hyperdiskTypeUrl(zone)
    }
  }];
  dataSnaps.forEach(function (snapName, idx) {
    disks.push({
      boot: false,
      autoDelete: true,
      type: 'PERSISTENT',
      deviceName: 'data-' + (idx + 1),
      initializeParams: {
        sourceSnapshot: snapshotResourceUrl(project, snapName),
        diskType: hyperdiskTypeUrl(zone)
      }
    });
  });
  const nic = { network: network };
  if (subnetName) {
    nic.subnetwork = 'projects/' + project + '/regions/' + region + '/subnetworks/' + subnetName;
  }
  const scheduling = billingTier === BILLING_ONDEMAND
    ? { provisioningModel: 'STANDARD', onHostMaintenance: 'TERMINATE', automaticRestart: false }
    : { provisioningModel: 'SPOT', instanceTerminationAction: 'STOP', onHostMaintenance: 'TERMINATE' };
  return {
    name: name,
    machineType: 'zones/' + zone + '/machineTypes/' + MACHINE_TYPE,
    scheduling: scheduling,
    disks: disks,
    networkInterfaces: [nic],
    guestAccelerators: [{
      acceleratorType: 'zones/' + zone + '/acceleratorTypes/' + ACCELERATOR_TYPE,
      acceleratorCount: 1
    }]
  };
}

function rewriteGpuServiceUrl(url, activeIp) {
  const raw = String(url || '');
  const ip = String(activeIp || '');
  if (!raw || !ip) return raw.replace(/\/+$/, '');
  try {
    const parsed = new URL(raw);
    const host = String(parsed.hostname || '');
    if (host === 'comfy-render-1' || host === 'comfy-render-1-od' || host.indexOf('comfy-render-1') === 0) {
      parsed.hostname = ip;
      return parsed.toString().replace(/\/+$/, '');
    }
  } catch (e) {}
  return raw.replace(/\/+$/, '');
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
  const defaultZone = String(cfg.gcpZone || 'europe-west1-b');
  const vmName = String(cfg.gcpVmName || 'comfy-render-1');
  const odVmName = vmName + '-od';
  const metadataUrl = String(cfg.gcpMetadataTokenUrl || 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token');
  const computeBase = String(cfg.gcpComputeBase || 'https://compute.googleapis.com/compute/v1').replace(/\/+$/, '');
  const cooldownMs = Number(cfg.gpuIdleCooldownMs) > 0 ? Number(cfg.gpuIdleCooldownMs) : 900000;
  const wakeTimeoutMs = Number(cfg.gpuWakeTimeoutMs) > 0 ? Number(cfg.gpuWakeTimeoutMs) : 180000;
  const wakePollMs = Number(cfg.gpuWakePollMs) > 0 ? Number(cfg.gpuWakePollMs) : 2000;
  const idlePollMs = Number(cfg.gpuIdlePollMs) > 0 ? Number(cfg.gpuIdlePollMs) : 15000;
  const gcpTimeoutMs = Number(cfg.gcpTimeoutMs) > 0 ? Number(cfg.gcpTimeoutMs) : 4000;
  const fallbackZones = parseFallbackZones(cfg.comfyFallbackZones);
  const allowOndemand = parseBoolDefaultTrue(cfg.comfyAllowOndemandFallback);
  const snapshotPrefix = String(cfg.comfyGoldenSnapshotPrefix || 'comfy-render-golden-snap');
  const comfyNetwork = String(cfg.comfyNetwork || 'global/networks/default');
  const comfySubnetName = String(cfg.comfySubnetName || '');
  const runtimeStateFile = String(cfg.gpuRuntimeStateFile || '');
  const configuredComfyUrl = String(cfg.comfyRenderUrl || '').replace(/\/+$/, '');
  const configuredGpuModeUrl = String(cfg.gpuModeDaemonUrl || '').replace(/\/+$/, '');
  const configuredHemmingwayHealthUrl = String(cfg.hemmingwayHealthUrl || '').replace(/\/+$/, '');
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

  let runtimeState = {
    activeZone: defaultZone,
    activeInstanceName: vmName,
    activeIp: '',
    billingTier: BILLING_SPOT,
    lastKnownZone: defaultZone
  };

  function loadRuntimeState() {
    if (!runtimeStateFile) return;
    try {
      const raw = fs.readFileSync(runtimeStateFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        runtimeState.activeZone = String(parsed.activeZone || runtimeState.activeZone);
        runtimeState.activeInstanceName = String(parsed.activeInstanceName || runtimeState.activeInstanceName);
        runtimeState.activeIp = String(parsed.activeIp || '');
        runtimeState.billingTier = parsed.billingTier === BILLING_ONDEMAND ? BILLING_ONDEMAND : BILLING_SPOT;
        runtimeState.lastKnownZone = String(parsed.lastKnownZone || runtimeState.activeZone);
      }
    } catch (e) {}
  }

  function persistRuntimeState() {
    if (!runtimeStateFile) return;
    try {
      fs.mkdirSync(path.dirname(runtimeStateFile), { recursive: true });
      const tmp = runtimeStateFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(runtimeState), { mode: 0o600 });
      fs.renameSync(tmp, runtimeStateFile);
    } catch (e) {}
  }

  loadRuntimeState();

  function currentComfyUrl() {
    return rewriteGpuServiceUrl(configuredComfyUrl, runtimeState.activeIp) || configuredComfyUrl;
  }

  function currentGpuModeUrl() {
    return rewriteGpuServiceUrl(configuredGpuModeUrl, runtimeState.activeIp) || configuredGpuModeUrl;
  }

  function currentHemmingwayHealthUrl() {
    return rewriteGpuServiceUrl(configuredHemmingwayHealthUrl, runtimeState.activeIp) || configuredHemmingwayHealthUrl;
  }

  function adoptInstance(zone, instance, billingTier) {
    runtimeState.activeZone = zone;
    runtimeState.activeInstanceName = String((instance && instance.name) || runtimeState.activeInstanceName);
    runtimeState.activeIp = extractInstanceIp(instance) || runtimeState.activeIp;
    runtimeState.billingTier = billingTier || billingTierFromInstance(instance, odVmName);
    runtimeState.lastKnownZone = zone;
    persistRuntimeState();
  }

  function instanceUrl(zone, name, suffix) {
    return computeBase + '/projects/' + encodeURIComponent(project)
      + '/zones/' + encodeURIComponent(zone)
      + '/instances/' + encodeURIComponent(name)
      + (suffix || '');
  }

  function zoneInstancesUrl(zone) {
    return computeBase + '/projects/' + encodeURIComponent(project)
      + '/zones/' + encodeURIComponent(zone)
      + '/instances';
  }

  function snapshotsUrl() {
    return computeBase + '/projects/' + encodeURIComponent(project) + '/global/snapshots';
  }

  let cachedGpuMode = 'unknown';
  let cachedHemmingwayHealthy = false;
  let cachedHemmingwayConfigured = Boolean(configuredHemmingwayHealthUrl || cfg.hemmingwayVllmUrl);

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
      hemmingwayHealthy: cachedHemmingwayHealthy,
      activeZone: runtimeState.activeZone,
      activeInstanceName: runtimeState.activeInstanceName,
      activeIp: runtimeState.activeIp,
      billingTier: runtimeState.billingTier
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

  async function readBody(res) {
    try {
      return await res.json();
    } catch (e) {
      return {};
    }
  }

  async function gcpCall(method, url, bodyObj) {
    const token = await fetchMetadataToken();
    const headers = {
      Authorization: 'Bearer ' + token,
      Accept: 'application/json'
    };
    const opts = {
      method: method,
      headers: headers,
      signal: AbortSignal.timeout(gcpTimeoutMs)
    };
    if (bodyObj !== undefined) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(bodyObj);
    }
    let res;
    try {
      res = await fetchFn(url, opts);
    } catch (e) {
      throw unknownOutcomeError('gcp_compute_unreachable');
    }
    const body = await readBody(res);
    return { res: res, status: res.status, ok: res.ok, body: body };
  }

  async function gcpRequest(method, suffix) {
    const zone = runtimeState.activeZone || defaultZone;
    const name = runtimeState.activeInstanceName || vmName;
    const result = await gcpCall(method, instanceUrl(zone, name, suffix));
    if (result.status >= 500 && !isCapacityError(result.status, result.body)) {
      throw unknownOutcomeError('gcp_compute_5xx');
    }
    return {
      ok: result.ok,
      status: result.status,
      json: async function () { return result.body; }
    };
  }

  function scanZones() {
    const zones = [];
    const seen = {};
    [runtimeState.lastKnownZone, runtimeState.activeZone, defaultZone].concat(fallbackZones).forEach(function (zone) {
      const z = String(zone || '').trim();
      if (!z || seen[z]) return;
      seen[z] = true;
      zones.push(z);
    });
    return zones;
  }

  async function getInstance(zone, name) {
    const result = await gcpCall('GET', instanceUrl(zone, name, ''));
    if (result.status === 404) return null;
    if (result.status >= 500 && !isCapacityError(result.status, result.body)) {
      throw unknownOutcomeError('gcp_compute_5xx');
    }
    if (!result.ok) return null;
    return result.body || null;
  }

  async function listLiveGpuInstances() {
    const zones = scanZones();
    const names = [vmName, odVmName];
    const found = [];
    const jobs = [];
    zones.forEach(function (zone) {
      names.forEach(function (name) {
        jobs.push((async function () {
          try {
            const inst = await getInstance(zone, name);
            if (!inst) return;
            const status = String(inst.status || '').toUpperCase();
            found.push({
              zone: zone,
              name: name,
              instance: inst,
              status: status,
              billingTier: billingTierFromInstance(inst, odVmName)
            });
          } catch (e) {
            if (e && e.outcome === 'unknown') throw e;
          }
        })());
      });
    });
    await Promise.all(jobs);
    return found;
  }

  async function stopNamedInstance(zone, name) {
    const result = await gcpCall('POST', instanceUrl(zone, name, '/stop'));
    if (result.status >= 500 && !isCapacityError(result.status, result.body)) {
      throw unknownOutcomeError('gcp_stop_5xx');
    }
    return result;
  }

  async function enforceSingleRunningGuard(live) {
    const running = (live || []).filter(function (item) {
      return GCP_LIVE[item.status];
    });
    if (running.length <= 1) return running[0] || null;
    running.sort(function (a, b) {
      if (a.zone === runtimeState.lastKnownZone && b.zone !== runtimeState.lastKnownZone) return -1;
      if (b.zone === runtimeState.lastKnownZone && a.zone !== runtimeState.lastKnownZone) return 1;
      if (a.status === 'RUNNING' && b.status !== 'RUNNING') return -1;
      if (b.status === 'RUNNING' && a.status !== 'RUNNING') return 1;
      return 0;
    });
    const keeper = running[0];
    for (let i = 1; i < running.length; i += 1) {
      try {
        await stopNamedInstance(running[i].zone, running[i].name);
      } catch (e) {
        logFn({ msg: 'gpu_duplicate_stop_failed', zone: running[i].zone, name: running[i].name });
      }
    }
    return keeper;
  }

  async function discoverRunning() {
    const live = await listLiveGpuInstances();
    const keeper = await enforceSingleRunningGuard(live);
    if (!keeper) return null;
    adoptInstance(keeper.zone, keeper.instance, keeper.billingTier);
    gcpStatus = keeper.status;
    if (keeper.status === 'RUNNING') {
      const comfy = await probeComfy();
      setState(comfy.online ? LIFECYCLE_STATES.ONLINE : LIFECYCLE_STATES.STARTING);
    } else {
      setState(LIFECYCLE_STATES.STARTING);
    }
    lastError = '';
    return keeper;
  }

  async function refreshGcpStatus() {
    try {
      const adopted = await discoverRunning();
      if (adopted) return gcpStatus;
      const zone = runtimeState.activeZone || defaultZone;
      const name = runtimeState.activeInstanceName || vmName;
      const inst = await getInstance(zone, name);
      if (!inst) {
        gcpStatus = 'UNKNOWN';
        lastError = 'gcp_instance_not_found';
        return gcpStatus;
      }
      gcpStatus = String(inst.status || 'UNKNOWN').toUpperCase();
      if (inst) adoptInstance(zone, inst, billingTierFromInstance(inst, odVmName));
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
    const healthUrl = currentHemmingwayHealthUrl();
    if (!healthUrl) return { online: false };
    try {
      const res = await gpuFetchFn(healthUrl, {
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
    const modeUrl = currentGpuModeUrl();
    if (!modeUrl) return { online: false, status: null };
    try {
      const res = await gpuFetchFn(modeUrl + '/status', {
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
    const comfyUrl = currentComfyUrl();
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

  function emitWakeAttempt(phase, extra) {
    emitSseEvent('WAKING_GPU', Object.assign({
      phase: phase,
      lifecycle_state: lifecycleState,
      zone: runtimeState.activeZone,
      billingTier: runtimeState.billingTier,
      activeInstanceName: runtimeState.activeInstanceName
    }, extra || {}));
  }

  async function resolveGoldenSnapshots() {
    const result = await gcpCall('GET', snapshotsUrl());
    if (result.status >= 500) throw unknownOutcomeError('gcp_snapshots_5xx');
    const items = result.body && Array.isArray(result.body.items) ? result.body.items : [];
    const selected = selectGoldenSnapshots(items, snapshotPrefix);
    if (!selected.boot) {
      const err = new Error('golden_snapshot_missing');
      err.status = 503;
      throw err;
    }
    return selected;
  }

  async function startNamedInstance(zone, name, billingTier) {
    emitWakeAttempt('attempting', {
      zone: zone,
      billingTier: billingTier,
      instance: name,
      action: 'start'
    });
    const result = await gcpCall('POST', instanceUrl(zone, name, '/start'));
    if (isCapacityError(result.status, result.body)) {
      emitWakeAttempt('failover', {
        zone: zone,
        billingTier: billingTier,
        instance: name,
        reason: 'ZONE_RESOURCE_POOL_EXHAUSTED',
        action: 'start'
      });
      throw capacityError(result.status, result.body, zone, billingTier);
    }
    if (result.status >= 500) throw unknownOutcomeError('gcp_start_5xx');
    if (result.status === 409 || result.status === 400) {
      const inst = await getInstance(zone, name);
      if (inst && GCP_LIVE[String(inst.status || '').toUpperCase()]) {
        adoptInstance(zone, inst, billingTier);
        gcpStatus = String(inst.status || 'STAGING').toUpperCase();
        return { started: false, gcp_status: gcpStatus };
      }
    }
    if (!result.ok && result.status !== 200) {
      const err = new Error('gcp_start_failed');
      err.status = 502;
      throw err;
    }
    const inst = await getInstance(zone, name);
    adoptInstance(zone, inst || { name: name }, billingTier);
    gcpStatus = 'STAGING';
    setState(LIFECYCLE_STATES.STARTING);
    return { started: true, gcp_status: gcpStatus };
  }

  async function insertNamedInstance(zone, name, billingTier) {
    const snaps = await resolveGoldenSnapshots();
    const payload = buildHyperdiskInsertPayload({
      project: project,
      zone: zone,
      name: name,
      billingTier: billingTier,
      bootSnapshot: snaps.boot.name,
      dataSnapshots: snaps.data.map(function (snap) { return snap.name; }),
      network: comfyNetwork,
      subnetName: comfySubnetName
    });
    emitWakeAttempt('attempting', {
      zone: zone,
      billingTier: billingTier,
      instance: name,
      action: 'insert'
    });
    const result = await gcpCall('POST', zoneInstancesUrl(zone), payload);
    if (isCapacityError(result.status, result.body)) {
      emitWakeAttempt('failover', {
        zone: zone,
        billingTier: billingTier,
        instance: name,
        reason: 'ZONE_RESOURCE_POOL_EXHAUSTED',
        action: 'insert'
      });
      throw capacityError(result.status, result.body, zone, billingTier);
    }
    if (result.status >= 500) throw unknownOutcomeError('gcp_insert_5xx');
    if (result.status === 409) {
      const inst = await getInstance(zone, name);
      if (inst) {
        const status = String(inst.status || '').toUpperCase();
        if (GCP_LIVE[status]) {
          adoptInstance(zone, inst, billingTier);
          gcpStatus = status;
          return { started: false, gcp_status: gcpStatus };
        }
        if (GCP_STOPPED[status]) {
          return startNamedInstance(zone, name, billingTier);
        }
      }
    }
    if (!result.ok && result.status !== 200) {
      const err = new Error('gcp_insert_failed');
      err.status = 502;
      throw err;
    }
    adoptInstance(zone, { name: name }, billingTier);
    gcpStatus = 'STAGING';
    setState(LIFECYCLE_STATES.STARTING);
    return { started: true, gcp_status: gcpStatus };
  }

  async function tryZone(zone, billingTier, instanceName) {
    const existing = await getInstance(zone, instanceName);
    if (existing) {
      const status = String(existing.status || '').toUpperCase();
      if (GCP_LIVE[status]) {
        adoptInstance(zone, existing, billingTier);
        gcpStatus = status;
        return { started: false, gcp_status: gcpStatus };
      }
      if (GCP_STOPPED[status] || GCP_STOPPING[status]) {
        return startNamedInstance(zone, instanceName, billingTier);
      }
    }
    return insertNamedInstance(zone, instanceName, billingTier);
  }

  async function runSpotFailover(skipZone) {
    let lastCapacity = null;
    for (let i = 0; i < fallbackZones.length; i += 1) {
      const zone = fallbackZones[i];
      if (skipZone && zone === skipZone) continue;
      try {
        const result = await tryZone(zone, BILLING_SPOT, vmName);
        emitWakeAttempt('online_pending', {
          zone: zone,
          billingTier: BILLING_SPOT,
          instance: vmName,
          winner: true
        });
        return result;
      } catch (e) {
        if (e && e.capacity) {
          lastCapacity = e;
          continue;
        }
        throw e;
      }
    }
    if (lastCapacity) throw lastCapacity;
    const err = new Error('spot_zones_exhausted');
    err.status = 503;
    err.capacity = true;
    throw err;
  }

  async function runOndemandFallback() {
    let lastCapacity = null;
    for (let i = 0; i < fallbackZones.length; i += 1) {
      const zone = fallbackZones[i];
      try {
        const result = await tryZone(zone, BILLING_ONDEMAND, odVmName);
        emitWakeAttempt('online_pending', {
          zone: zone,
          billingTier: BILLING_ONDEMAND,
          instance: odVmName,
          winner: true
        });
        return result;
      } catch (e) {
        if (e && e.capacity) {
          lastCapacity = e;
          continue;
        }
        throw e;
      }
    }
    if (lastCapacity) throw lastCapacity;
    const err = new Error('ondemand_zones_exhausted');
    err.status = 503;
    throw err;
  }

  async function startVmIdempotent() {
    const adopted = await discoverRunning();
    if (adopted) {
      return { started: false, gcp_status: gcpStatus, adopted: true };
    }
    if (startInFlight) return startInFlight;
    startInFlight = (async function () {
      setState(LIFECYCLE_STATES.STARTING);
      const lastZone = runtimeState.lastKnownZone || runtimeState.activeZone || defaultZone;
      try {
        const existing = await getInstance(lastZone, vmName);
        if (existing && GCP_STOPPED[String(existing.status || '').toUpperCase()]) {
          try {
            return await startNamedInstance(lastZone, vmName, BILLING_SPOT);
          } catch (e) {
            if (!(e && e.capacity)) throw e;
          }
        } else if (existing && GCP_LIVE[String(existing.status || '').toUpperCase()]) {
          adoptInstance(lastZone, existing, BILLING_SPOT);
          gcpStatus = String(existing.status).toUpperCase();
          return { started: false, gcp_status: gcpStatus };
        }
        try {
          return await runSpotFailover(existing ? lastZone : '');
        } catch (e) {
          if (!(e && e.capacity)) throw e;
          if (!allowOndemand) throw e;
          emitWakeAttempt('tier2', {
            reason: 'all_eu_spot_zones_exhausted',
            billingTier: BILLING_ONDEMAND
          });
          return await runOndemandFallback();
        }
      } catch (e) {
        setState(LIFECYCLE_STATES.ERROR);
        lastError = String((e && e.message) || 'wake_failed');
        throw e;
      }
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
          lifecycle_state: lifecycleState,
          zone: runtimeState.activeZone,
          billingTier: runtimeState.billingTier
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
        pending_wake_jobs: pendingWakeJobs.length,
        zone: runtimeState.activeZone,
        billingTier: runtimeState.billingTier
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
        pending_wake_jobs: pendingWakeJobs.length,
        zone: runtimeState.activeZone,
        billingTier: runtimeState.billingTier,
        activeInstanceName: runtimeState.activeInstanceName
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

  async function findStopTargets() {
    const live = await listLiveGpuInstances();
    const targets = live.filter(function (item) {
      return GCP_LIVE[item.status] || GCP_STARTING[item.status] || item.status === 'RUNNING';
    });
    if (targets.length) return targets;
    const zone = runtimeState.activeZone || defaultZone;
    const name = runtimeState.activeInstanceName || vmName;
    const inst = await getInstance(zone, name);
    if (inst) {
      return [{
        zone: zone,
        name: name,
        instance: inst,
        status: String(inst.status || '').toUpperCase(),
        billingTier: billingTierFromInstance(inst, odVmName)
      }];
    }
    return [];
  }

  async function stopVmIdempotent() {
    const targets = await findStopTargets();
    const active = targets.filter(function (item) {
      return !GCP_STOPPED[item.status] && !GCP_STOPPING[item.status];
    });
    if (!active.length) {
      const anyStopping = targets.some(function (item) { return GCP_STOPPING[item.status]; });
      gcpStatus = anyStopping ? 'STOPPING' : 'TERMINATED';
      setState(anyStopping ? LIFECYCLE_STATES.STOPPING : LIFECYCLE_STATES.STOPPED);
      return { stopped: false, gcp_status: gcpStatus };
    }
    if (stopInFlight) return stopInFlight;
    stopInFlight = (async function () {
      setState(LIFECYCLE_STATES.STOPPING);
      clearCooldown();
      for (let i = 0; i < active.length; i += 1) {
        const target = active[i];
        const result = await gcpCall('POST', instanceUrl(target.zone, target.name, '/stop'));
        if (result.status === 409 || result.status === 400) continue;
        if (!result.ok) {
          if (result.status >= 500) throw unknownOutcomeError('gcp_stop_5xx');
          const err = new Error('gcp_stop_failed');
          err.status = 502;
          throw err;
        }
        adoptInstance(target.zone, target.instance, target.billingTier);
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
    const targets = await findStopTargets();
    const stillLive = targets.some(function (item) {
      return GCP_LIVE[item.status] || item.status === 'RUNNING' || GCP_STARTING[item.status];
    });
    if (!stillLive) {
      const stopping = targets.some(function (item) { return GCP_STOPPING[item.status]; });
      gcpStatus = stopping ? 'STOPPING' : (targets.length ? 'TERMINATED' : gcpStatus);
      if (GCP_STOPPED[gcpStatus] || !stillLive) {
        setState(stopping ? LIFECYCLE_STATES.STOPPING : LIFECYCLE_STATES.STOPPED);
      }
      return Object.assign({ ok: true, idempotent: true }, snapshot());
    }
    if ((lifecycleState === LIFECYCLE_STATES.STOPPED || lifecycleState === LIFECYCLE_STATES.STOPPING) && gcpStatus !== 'RUNNING' && !GCP_STARTING[gcpStatus] && !stillLive) {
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
      lifecycle_state: lifecycleState,
      zone: runtimeState.activeZone,
      billingTier: runtimeState.billingTier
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
    cachedHemmingwayConfigured = Boolean(configuredHemmingwayHealthUrl || cfg.hemmingwayVllmUrl || configuredGpuModeUrl);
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
    const modeUrl = currentGpuModeUrl();
    if (!modeUrl) return;
    try {
      await gpuFetchFn(modeUrl + '/activity', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, gpuAuthHeaders()),
        body: '{}',
        signal: AbortSignal.timeout(3000)
      });
    } catch (e) {}
  }

  async function ensureGpuMode(targetMode, opts) {
    const target = String(targetMode || '').trim().toLowerCase();
    if (target === 'hemmingway') {
      const err = new Error('hemmingway_not_on_comfy');
      err.status = 409;
      throw err;
    }
    if (target !== 'comfyui') {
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
        lifecycle_state: LIFECYCLE_STATES.STARTING,
        zone: runtimeState.activeZone,
        billingTier: runtimeState.billingTier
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
        lifecycle_state: LIFECYCLE_STATES.ONLINE,
        zone: runtimeState.activeZone,
        billingTier: runtimeState.billingTier,
        activeInstanceName: runtimeState.activeInstanceName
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

    const modeUrl = currentGpuModeUrl();
    if (modeUrl) {
      let res;
      try {
        res = await gpuFetchFn(modeUrl + '/mode', {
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
    getActiveComfyUrl: currentComfyUrl,
    rewriteGpuServiceUrl: function (url) { return rewriteGpuServiceUrl(url, runtimeState.activeIp); },
    LIFECYCLE_STATES: LIFECYCLE_STATES,
    _internal: {
      pendingWakeJobs: pendingWakeJobs,
      wakeJobs: wakeJobs,
      getTokenCache: function () { return { expiresAt: tokenCache.expiresAt, hasToken: Boolean(tokenCache.accessToken) }; },
      setLifecycleState: setState,
      getLifecycleState: function () { return lifecycleState; },
      setGcpStatus: function (s) { gcpStatus = s; },
      setCooldownDeadline: function (ts) { cooldownDeadline = ts; },
      getRuntimeState: function () { return Object.assign({}, runtimeState); }
    }
  };
}

module.exports = {
  createGpuLifecycle: createGpuLifecycle,
  unknownOutcomeError: unknownOutcomeError,
  mapGcpToLifecycle: mapGcpToLifecycle,
  LIFECYCLE_STATES: LIFECYCLE_STATES,
  mintWakeId: mintWakeId,
  parseFallbackZones: parseFallbackZones,
  regionFromZone: regionFromZone,
  isCapacityError: isCapacityError,
  buildHyperdiskInsertPayload: buildHyperdiskInsertPayload,
  selectGoldenSnapshots: selectGoldenSnapshots,
  rewriteGpuServiceUrl: rewriteGpuServiceUrl,
  DEFAULT_FALLBACK_ZONES: DEFAULT_FALLBACK_ZONES,
  BILLING_SPOT: BILLING_SPOT,
  BILLING_ONDEMAND: BILLING_ONDEMAND
};
