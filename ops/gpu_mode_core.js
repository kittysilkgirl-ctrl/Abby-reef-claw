'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const MODES = { comfyui: true, hemmingway: true, status: true };
const VRAM_RELEASE_MIB = 2048;
const HEALTH_TIMEOUT_MS = 180000;
const VRAM_WAIT_MS = 120000;
const DEFAULT_ACTIVITY_FILE = '/run/abby-reef/gpu-last-activity';
const DEFAULT_LOCK_FILE = '/run/abby-reef/gpu-mode.lock';

function busyError(queueRunning) {
  const err = new Error('comfy_busy');
  err.status = 409;
  err.queue_running = Number(queueRunning) || 0;
  err.body = {
    ok: false,
    error: 'comfy_busy',
    message: 'ComfyUI is rendering. Retry when the queue is idle, or pass force to interrupt.',
    queue_running: err.queue_running
  };
  return err;
}

function parseNvidiaSmi(text) {
  const line = String(text || '').trim().split(/\r?\n/)[0] || '';
  const parts = line.split(',').map(function (p) { return Number(String(p).trim()); });
  const used = Number.isFinite(parts[0]) ? parts[0] : 0;
  const total = Number.isFinite(parts[1]) ? parts[1] : 0;
  return { vramUsedMiB: used, vramTotalMiB: total };
}

function readActivityIso(filePath, fsImpl) {
  const io = fsImpl || fs;
  try {
    const raw = String(io.readFileSync(filePath, 'utf8') || '').trim();
    if (!raw) return '';
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) {
      return new Date(asNum > 1e12 ? asNum : asNum * 1000).toISOString();
    }
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
    return raw;
  } catch (e) {
    return '';
  }
}

function writeActivity(filePath, nowFn, fsImpl) {
  const io = fsImpl || fs;
  const iso = new Date(nowFn()).toISOString();
  try {
    io.mkdirSync(path.dirname(filePath), { recursive: true });
  } catch (e) {}
  io.writeFileSync(filePath, iso + '\n', { encoding: 'utf8', mode: 0o644 });
  return iso;
}

function defaultExecFile(cmd, args, opts) {
  return new Promise(function (resolve, reject) {
    execFile(cmd, args, Object.assign({ timeout: 15000, maxBuffer: 1024 * 1024 }, opts || {}), function (err, stdout, stderr) {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function createGpuModeController(deps) {
  const d = deps || {};
  const fetchFn = typeof d.fetchFn === 'function' ? d.fetchFn : fetch;
  const execFileFn = typeof d.execFileFn === 'function' ? d.execFileFn : defaultExecFile;
  const nowFn = typeof d.nowFn === 'function' ? d.nowFn : Date.now;
  const sleepFn = typeof d.sleepFn === 'function'
    ? d.sleepFn
    : function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };
  const fsImpl = d.fsImpl || fs;
  const logFn = typeof d.logFn === 'function' ? d.logFn : function () {};
  const comfyUrl = String(d.comfyUrl || 'http://127.0.0.1:8188').replace(/\/+$/, '');
  const hemmingwayHealthUrl = String(d.hemmingwayHealthUrl || 'http://127.0.0.1:8001/health');
  const activityFile = String(d.activityFile || DEFAULT_ACTIVITY_FILE);
  const lockFile = String(d.lockFile || DEFAULT_LOCK_FILE);
  const vramReleaseMiB = Number(d.vramReleaseMiB) > 0 ? Number(d.vramReleaseMiB) : VRAM_RELEASE_MIB;
  const healthTimeoutMs = Number(d.healthTimeoutMs) > 0 ? Number(d.healthTimeoutMs) : HEALTH_TIMEOUT_MS;
  const vramWaitMs = Number(d.vramWaitMs) > 0 ? Number(d.vramWaitMs) : VRAM_WAIT_MS;
  const pollMs = Number(d.pollMs) > 0 ? Number(d.pollMs) : 1000;
  const comfyService = String(d.comfyService || 'comfyui.service');
  const hemmingwayService = String(d.hemmingwayService || 'hemmingway-vllm.service');
  const skipLock = Boolean(d.skipLock);

  async function httpJson(url, timeoutMs) {
    try {
      const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs || 3000) });
      let body = null;
      try { body = await res.json(); } catch (e) { body = null; }
      return { ok: Boolean(res && res.ok), status: res ? res.status : 0, body: body };
    } catch (e) {
      return { ok: false, status: 0, body: null };
    }
  }

  async function httpOk(url, timeoutMs) {
    const hit = await httpJson(url, timeoutMs);
    return Boolean(hit.ok);
  }

  async function readVram() {
    try {
      const out = await execFileFn('nvidia-smi', [
        '--query-gpu=memory.used,memory.total',
        '--format=csv,noheader,nounits'
      ]);
      return parseNvidiaSmi(out && out.stdout);
    } catch (e) {
      return { vramUsedMiB: 0, vramTotalMiB: 0 };
    }
  }

  async function serviceActive(unit) {
    try {
      const out = await execFileFn('systemctl', ['is-active', unit]);
      return String((out && out.stdout) || '').trim() === 'active';
    } catch (e) {
      return false;
    }
  }

  async function systemctl(action, unit) {
    await execFileFn('systemctl', [action, unit]);
  }

  async function readComfyQueue() {
    const hit = await httpJson(comfyUrl + '/api/queue', 3000);
    if (!hit.ok || !hit.body) {
      const legacy = await httpJson(comfyUrl + '/queue', 3000);
      if (!legacy.ok || !legacy.body) return { reachable: false, running: 0, pending: 0 };
      const running = Array.isArray(legacy.body.queue_running) ? legacy.body.queue_running.length : 0;
      const pending = Array.isArray(legacy.body.queue_pending) ? legacy.body.queue_pending.length : 0;
      return { reachable: true, running: running, pending: pending };
    }
    const running = Array.isArray(hit.body.queue_running) ? hit.body.queue_running.length : 0;
    const pending = Array.isArray(hit.body.queue_pending) ? hit.body.queue_pending.length : 0;
    return { reachable: true, running: running, pending: pending };
  }

  async function waitForVramRelease() {
    const deadline = nowFn() + vramWaitMs;
    let last = await readVram();
    while (nowFn() < deadline) {
      last = await readVram();
      if (last.vramUsedMiB < vramReleaseMiB) return last;
      await sleepFn(pollMs);
    }
    const err = new Error('vram_release_timeout');
    err.status = 504;
    err.vramUsedMiB = last.vramUsedMiB;
    throw err;
  }

  async function waitForHttp(url, timeoutMs) {
    const deadline = nowFn() + timeoutMs;
    while (nowFn() < deadline) {
      if (await httpOk(url, 3000)) return true;
      await sleepFn(pollMs);
    }
    const err = new Error('health_timeout');
    err.status = 504;
    err.url = url;
    throw err;
  }

  function acquireLock() {
    if (skipLock) return { release: function () {} };
    try { fsImpl.mkdirSync(path.dirname(lockFile), { recursive: true }); } catch (e) {}
    let fd;
    try {
      fd = fsImpl.openSync(lockFile, 'wx');
    } catch (e) {
      const err = new Error('gpu_mode_locked');
      err.status = 409;
      throw err;
    }
    try {
      fsImpl.writeSync(fd, String(process.pid) + '\n');
    } catch (e) {}
    return {
      release: function () {
        try { fsImpl.closeSync(fd); } catch (e) {}
        try { fsImpl.unlinkSync(lockFile); } catch (e) {}
      }
    };
  }

  async function detectActiveMode(comfyHealthy, hemmingwayHealthy) {
    if (hemmingwayHealthy) return 'hemmingway';
    if (comfyHealthy) return 'comfyui';
    const hemmingwayActive = await serviceActive(hemmingwayService);
    if (hemmingwayActive) return 'hemmingway';
    const comfyActive = await serviceActive(comfyService);
    if (comfyActive) return 'comfyui';
    return 'idle';
  }

  async function status() {
    const vram = await readVram();
    const comfyHealthy = await httpOk(comfyUrl + '/api/system_stats', 3000)
      || await httpOk(comfyUrl + '/system_stats', 3000);
    const hemmingwayHealthy = await httpOk(hemmingwayHealthUrl, 3000);
    const activeMode = await detectActiveMode(comfyHealthy, hemmingwayHealthy);
    return {
      activeMode: activeMode,
      vramUsedMiB: vram.vramUsedMiB,
      vramTotalMiB: vram.vramTotalMiB,
      comfyHealthy: Boolean(comfyHealthy),
      hemmingwayHealthy: Boolean(hemmingwayHealthy),
      lastActivityIso: readActivityIso(activityFile, fsImpl)
    };
  }

  async function switchToHemmingway(force) {
    const queue = await readComfyQueue();
    if (!force && queue.reachable && queue.running > 0) {
      throw busyError(queue.running);
    }
    const current = await status();
    if (current.activeMode === 'hemmingway' && current.hemmingwayHealthy) {
      writeActivity(activityFile, nowFn, fsImpl);
      return Object.assign({ ok: true, switched: false }, await status());
    }
    if (await serviceActive(comfyService) || current.comfyHealthy) {
      logFn({ msg: 'gpu_mode_stop_comfy' });
      try { await systemctl('stop', comfyService); } catch (e) {}
    }
    await waitForVramRelease();
    logFn({ msg: 'gpu_mode_start_hemmingway' });
    await systemctl('start', hemmingwayService);
    await waitForHttp(hemmingwayHealthUrl, healthTimeoutMs);
    writeActivity(activityFile, nowFn, fsImpl);
    return Object.assign({ ok: true, switched: true }, await status());
  }

  async function switchToComfy() {
    const current = await status();
    if (current.activeMode === 'comfyui' && current.comfyHealthy) {
      writeActivity(activityFile, nowFn, fsImpl);
      return Object.assign({ ok: true, switched: false }, await status());
    }
    if (await serviceActive(hemmingwayService) || current.hemmingwayHealthy) {
      logFn({ msg: 'gpu_mode_stop_hemmingway' });
      try { await systemctl('stop', hemmingwayService); } catch (e) {}
    }
    await waitForVramRelease();
    logFn({ msg: 'gpu_mode_start_comfy' });
    await systemctl('start', comfyService);
    const statsUrl = comfyUrl + '/api/system_stats';
    try {
      await waitForHttp(statsUrl, healthTimeoutMs);
    } catch (e) {
      await waitForHttp(comfyUrl + '/system_stats', healthTimeoutMs);
    }
    writeActivity(activityFile, nowFn, fsImpl);
    return Object.assign({ ok: true, switched: true }, await status());
  }

  async function switchMode(mode, opts) {
    const target = String(mode || '').trim().toLowerCase();
    if (target === 'status') return status();
    if (!MODES[target] || target === 'status') {
      const err = new Error('invalid_mode');
      err.status = 400;
      throw err;
    }
    const lock = acquireLock();
    try {
      if (target === 'hemmingway') return await switchToHemmingway(Boolean(opts && opts.force));
      return await switchToComfy();
    } finally {
      lock.release();
    }
  }

  function noteActivity() {
    return writeActivity(activityFile, nowFn, fsImpl);
  }

  return {
    status: status,
    switchMode: switchMode,
    noteActivity: noteActivity,
    readComfyQueue: readComfyQueue,
    waitForVramRelease: waitForVramRelease,
    parseNvidiaSmi: parseNvidiaSmi
  };
}

function watchdogShouldStayAwake(opts) {
  const o = opts || {};
  const now = typeof o.nowMs === 'number' ? o.nowMs : Date.now();
  const idleWindowMs = Number(o.idleWindowMs) > 0 ? Number(o.idleWindowMs) : 900000;
  const queueRunning = Number(o.queueRunning) || 0;
  const queuePending = Number(o.queuePending) || 0;
  if (queueRunning > 0 || queuePending > 0) {
    return { stayAwake: true, reason: 'comfy_queue_busy' };
  }
  const lastIso = String(o.lastActivityIso || '');
  const lastMs = Date.parse(lastIso);
  if (Number.isFinite(lastMs) && (now - lastMs) < idleWindowMs) {
    return { stayAwake: true, reason: 'recent_gpu_activity' };
  }
  return { stayAwake: false, reason: 'idle' };
}

module.exports = {
  createGpuModeController: createGpuModeController,
  parseNvidiaSmi: parseNvidiaSmi,
  readActivityIso: readActivityIso,
  writeActivity: writeActivity,
  watchdogShouldStayAwake: watchdogShouldStayAwake,
  busyError: busyError,
  VRAM_RELEASE_MIB: VRAM_RELEASE_MIB,
  HEALTH_TIMEOUT_MS: HEALTH_TIMEOUT_MS
};
