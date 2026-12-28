'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { presetFor, DEFAULT_NEGATIVE } = require('./prompt_assist.js');

const WORKFLOW_DIR = path.join(__dirname, 'workflows');
const T2V_FILE = path.join(WORKFLOW_DIR, 'wan22_t2v_14b_fp16.json');
const I2V_FILE = path.join(WORKFLOW_DIR, 'wan22_i2v_14b_fp16.json');
const T2I_FILE = path.join(WORKFLOW_DIR, 'wan22_t2i_14b_fp16.json');
const SAFE_NAME_RE = /^[A-Za-z0-9._-]{1,180}$/;
const SAFE_SUBFOLDER_RE = /^[A-Za-z0-9._-]{0,180}$/;
const VALID_TYPES = { input: true, output: true, temp: true };
const PROMPT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function loadWorkflow(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function mintSeed() {
  return crypto.randomInt(0, 2147483647);
}

function bytesToMb(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n > 1024 * 1024) return Math.round(n / (1024 * 1024));
  return Math.round(n);
}

function queueHasPrompt(list, promptId) {
  if (!Array.isArray(list)) return false;
  return list.some(function (item) {
    if (!item) return false;
    if (typeof item === 'string') return item === promptId;
    if (Array.isArray(item)) return item.indexOf(promptId) !== -1 || String(item[1] || '') === promptId;
    return String(item.prompt_id || item.promptId || '') === promptId;
  });
}

function isMp4Name(filename) {
  return /\.mp4$/i.test(String(filename || ''));
}

function isStillName(filename) {
  return /\.(png|jpe?g|webp)$/i.test(String(filename || ''));
}

function mimeForFilename(filename, upstreamType) {
  const upstream = String(upstreamType || '').trim();
  if (upstream && upstream !== 'application/octet-stream') return upstream;
  if (isMp4Name(filename)) return 'video/mp4';
  if (/\.png$/i.test(String(filename || ''))) return 'image/png';
  if (/\.jpe?g$/i.test(String(filename || ''))) return 'image/jpeg';
  if (/\.webp$/i.test(String(filename || ''))) return 'image/webp';
  return 'application/octet-stream';
}

function collectMediaFromOutputs(outputs, mode) {
  const media = [];
  const seen = {};
  if (!outputs || typeof outputs !== 'object') return media;
  Object.keys(outputs).forEach(function (nodeId) {
    const node = outputs[nodeId] || {};
    ['videos', 'gifs', 'images'].forEach(function (key) {
      const arr = node[key];
      if (!Array.isArray(arr)) return;
      arr.forEach(function (item) {
        if (!item || !item.filename) return;
        const entry = {
          filename: String(item.filename),
          subfolder: String(item.subfolder || ''),
          type: String(item.type || 'output')
        };
        const dedupe = (entry.filename + '|' + entry.subfolder + '|' + entry.type).toLowerCase();
        if (seen[dedupe]) return;
        seen[dedupe] = true;
        media.push(entry);
      });
    });
  });
  const stills = media.filter(function (item) { return isStillName(item.filename); });
  const mp4s = media.filter(function (item) { return isMp4Name(item.filename); });
  if (String(mode || '').toLowerCase() === 'image') {
    return stills.length ? stills : media.filter(function (item) { return !isMp4Name(item.filename); });
  }
  return mp4s.length ? mp4s : media;
}

function mediaUrl(item) {
  const q = new URLSearchParams({
    filename: item.filename,
    subfolder: item.subfolder || '',
    type: item.type || 'output'
  });
  return '/api/render/media?' + q.toString();
}

function validateMediaParams(filename, subfolder, type) {
  const file = String(filename || '');
  const folder = String(subfolder || '');
  const kind = String(type || '');
  if (!file || file.indexOf('..') !== -1 || file.indexOf('/') !== -1 || file.indexOf('\\') !== -1 || file.indexOf('\0') !== -1) {
    return { ok: false, error: 'filename_invalid' };
  }
  if (folder.indexOf('..') !== -1 || folder.indexOf('/') !== -1 || folder.indexOf('\\') !== -1 || folder.indexOf('\0') !== -1) {
    return { ok: false, error: 'subfolder_invalid' };
  }
  if (!SAFE_NAME_RE.test(file)) return { ok: false, error: 'filename_invalid' };
  if (folder && !SAFE_SUBFOLDER_RE.test(folder)) return { ok: false, error: 'subfolder_invalid' };
  if (!VALID_TYPES[kind]) return { ok: false, error: 'type_invalid' };
  return { ok: true, filename: file, subfolder: folder, type: kind };
}

function decodeImagePayload(payload) {
  const p = payload || {};
  const raw = p.image_base64 || p.imageBase64 || p.image || '';
  if (!raw || typeof raw !== 'string') return null;
  let b64 = raw.trim();
  let mime = String(p.image_mime || p.imageMime || 'image/png');
  const dataMatch = b64.match(/^data:([^;]+);base64,(.+)$/);
  if (dataMatch) {
    mime = dataMatch[1];
    b64 = dataMatch[2];
  }
  try {
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) return null;
    const ext = mime.indexOf('jpeg') !== -1 || mime.indexOf('jpg') !== -1 ? 'jpg' : (mime.indexOf('webp') !== -1 ? 'webp' : 'png');
    return { buffer: buf, mime: mime, filename: 'wan22_i2v_source.' + ext };
  } catch (e) {
    return null;
  }
}

function applyCommon(graph, spec) {
  const g = graph;
  const prompt = String(spec.prompt || '');
  const negative = String(spec.negative_prompt || spec.negativePrompt || DEFAULT_NEGATIVE);
  const seed = Number(spec.seed);
  const width = Number(spec.width);
  const height = Number(spec.height);
  const frames = Number(spec.frames);
  const steps = Number(spec.steps);
  const half = Math.max(1, Math.floor(steps / 2));
  const isI2v = Boolean(g['5'] && g['5'].class_type === 'LoadImage');

  if (isI2v) {
    g['6'].inputs.text = prompt;
    g['7'].inputs.text = negative;
    g['8'].inputs.width = width;
    g['8'].inputs.height = height;
    g['8'].inputs.length = frames;
    g['11'].inputs.noise_seed = seed;
    g['11'].inputs.steps = steps;
    g['11'].inputs.start_at_step = 0;
    g['11'].inputs.end_at_step = half;
    g['12'].inputs.noise_seed = seed;
    g['12'].inputs.steps = steps;
    g['12'].inputs.start_at_step = half;
    g['12'].inputs.end_at_step = steps;
  } else {
    g['5'].inputs.text = prompt;
    g['6'].inputs.text = negative;
    g['7'].inputs.width = width;
    g['7'].inputs.height = height;
    g['7'].inputs.length = frames;
    g['10'].inputs.noise_seed = seed;
    g['10'].inputs.steps = steps;
    g['10'].inputs.start_at_step = 0;
    g['10'].inputs.end_at_step = half;
    g['11'].inputs.noise_seed = seed;
    g['11'].inputs.steps = steps;
    g['11'].inputs.start_at_step = half;
    g['11'].inputs.end_at_step = steps;
  }
  return g;
}

function createComfyRender(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const fetchFn = typeof d.fetchFn === 'function' ? d.fetchFn : fetch;
  const gpuLifecycle = d.gpuLifecycle || null;
  const jobs = new Map();
  const t2vTemplate = d.t2vTemplate || loadWorkflow(T2V_FILE);
  const i2vTemplate = d.i2vTemplate || loadWorkflow(I2V_FILE);
  const t2iTemplate = d.t2iTemplate || loadWorkflow(T2I_FILE);

  function baseUrl() {
    if (gpuLifecycle && typeof gpuLifecycle.getActiveComfyUrl === 'function') {
      const live = gpuLifecycle.getActiveComfyUrl();
      if (live) return live;
    }
    return String(cfg.comfyRenderUrl || '').replace(/\/+$/, '');
  }

  function configured() {
    return Boolean(baseUrl());
  }

  async function comfyFetch(pathname, opts) {
    const url = baseUrl() + pathname;
    return fetchFn(url, opts || {});
  }

  async function lifecycleFields() {
    if (!gpuLifecycle || typeof gpuLifecycle.getPublicSnapshot !== 'function') {
      return {
        gcp_status: 'UNKNOWN',
        lifecycle_state: 'UNKNOWN',
        cooldown_remaining_sec: 0,
        pending_wake_jobs: 0
      };
    }
    try {
      return await gpuLifecycle.getPublicSnapshot();
    } catch (e) {
      const snap = typeof gpuLifecycle.snapshot === 'function' ? gpuLifecycle.snapshot() : {};
      return {
        gcp_status: snap.gcp_status || 'UNKNOWN',
        lifecycle_state: snap.lifecycle_state || 'UNKNOWN',
        cooldown_remaining_sec: snap.cooldown_remaining_sec || 0,
        pending_wake_jobs: snap.pending_wake_jobs || 0
      };
    }
  }

  async function getStatus() {
    const life = await lifecycleFields();
    if (!configured()) return Object.assign({ online: false }, life);
    try {
      const timeout = { signal: AbortSignal.timeout(3000) };
      const statsRes = await comfyFetch('/api/system_stats', timeout);
      const queueRes = await comfyFetch('/api/queue', timeout);
      if (!statsRes.ok || !queueRes.ok) return Object.assign({ online: false }, life);
      const stats = await statsRes.json();
      const queue = await queueRes.json();
      const device = Array.isArray(stats.devices) && stats.devices[0] ? stats.devices[0] : {};
      const gpuName = String(device.name || stats.gpu_name || 'RTX PRO 6000');
      return Object.assign({
        online: true,
        gpu_name: gpuName,
        vram_total_mb: bytesToMb(device.vram_total || device.vramTotal || stats.vram_total),
        vram_free_mb: bytesToMb(device.vram_free || device.vramFree || stats.vram_free),
        queue_running: Array.isArray(queue.queue_running) ? queue.queue_running.length : 0,
        queue_pending: Array.isArray(queue.queue_pending) ? queue.queue_pending.length : 0
      }, life);
    } catch (e) {
      return Object.assign({ online: false }, life);
    }
  }

  async function uploadImage(image, correlationId) {
    const form = new FormData();
    const blob = new Blob([image.buffer], { type: image.mime || 'image/png' });
    form.append('image', blob, image.filename);
    form.append('type', 'input');
    form.append('overwrite', 'true');
    const res = await comfyFetch('/api/upload/image', {
      method: 'POST',
      headers: correlationId ? { 'X-Correlation-Id': correlationId } : {},
      body: form,
      signal: AbortSignal.timeout(30000)
    });
    if (!res.ok) {
      const err = new Error('comfy_upload_failed');
      err.status = 502;
      throw err;
    }
    const body = await res.json();
    return String((body && (body.name || body.filename)) || image.filename);
  }

  function resolveSpec(action, payload) {
    const p = payload || {};
    const mode = String(p.mode || 't2v').toLowerCase();
    const preset = (action === 'promote_master' || p.preset === 'master') ? 'master' : 'draft';
    const dims = presetFor(mode === 'image' ? 'image' : mode, preset);
    let seed;
    if (action === 'promote_master') {
      seed = Number(p.seed);
      if (!Number.isFinite(seed)) {
        const err = new Error('seed_required');
        err.status = 400;
        throw err;
      }
    } else if (action === 'reroll') {
      seed = mintSeed();
    } else if (p.seed !== undefined && p.seed !== null && p.seed !== '') {
      seed = Number(p.seed);
      if (!Number.isFinite(seed)) seed = mintSeed();
    } else {
      seed = mintSeed();
    }
    return {
      mode: mode === 'i2v' || mode === 'image' ? mode : 't2v',
      preset: preset,
      prompt: String(p.prompt || '').trim(),
      negative_prompt: String(p.negative_prompt || p.negativePrompt || DEFAULT_NEGATIVE),
      width: Number(p.width) > 0 ? Number(p.width) : dims.width,
      height: Number(p.height) > 0 ? Number(p.height) : dims.height,
      frames: Number(p.frames) > 0 ? Number(p.frames) : dims.frames,
      steps: Number(p.steps) > 0 ? Number(p.steps) : dims.steps,
      seed: Math.trunc(seed),
      image: decodeImagePayload(p)
    };
  }

  async function dispatchPrompt(graph, correlationId) {
    const res = await comfyFetch('/api/prompt', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Correlation-Id': correlationId || ''
      },
      body: JSON.stringify({ prompt: graph, client_id: correlationId || 'abby-edge' }),
      signal: AbortSignal.timeout(30000)
    });
    if (!res.ok) {
      const err = new Error('comfy_prompt_failed');
      err.status = 502;
      throw err;
    }
    const body = await res.json();
    const promptId = String((body && (body.prompt_id || body.promptId)) || '');
    if (!promptId) {
      const err = new Error('comfy_prompt_id_missing');
      err.status = 502;
      throw err;
    }
    return promptId;
  }

  async function comfyOnline() {
    if (!configured()) return false;
    try {
      const statsRes = await comfyFetch('/api/system_stats', { signal: AbortSignal.timeout(3000) });
      return Boolean(statsRes && statsRes.ok);
    } catch (e) {
      return false;
    }
  }

  function workflowForMode(mode) {
    if (mode === 'i2v') return i2vTemplate;
    if (mode === 'image') return t2iTemplate;
    return t2vTemplate;
  }

  async function dispatchResolved(action, spec, correlationId) {
    const useI2v = spec.mode === 'i2v';
    const graph = cloneJson(workflowForMode(spec.mode));
    if (useI2v) {
      if (!spec.image) {
        const err = new Error('i2v_image_required');
        err.status = 400;
        throw err;
      }
      const uploaded = await uploadImage(spec.image, correlationId);
      graph['5'].inputs.image = uploaded;
    }
    applyCommon(graph, spec);
    const promptId = await dispatchPrompt(graph, correlationId);
    jobs.set(promptId, {
      seed: spec.seed,
      preset: spec.preset,
      mode: spec.mode,
      createdAt: Date.now()
    });
    if (gpuLifecycle && typeof gpuLifecycle.noteActivity === 'function') {
      gpuLifecycle.noteActivity();
    }
    return {
      prompt_id: promptId,
      seed: spec.seed,
      preset: spec.preset,
      mode: spec.mode,
      status: 'queued'
    };
  }

  async function runCommand(action, payload, correlationId, opts) {
    if (!configured()) {
      const err = new Error('comfy_render_unconfigured');
      err.status = 503;
      throw err;
    }
    if (action === 'interrupt') {
      const res = await comfyFetch('/api/interrupt', {
        method: 'POST',
        headers: correlationId ? { 'X-Correlation-Id': correlationId } : {},
        signal: AbortSignal.timeout(5000)
      });
      return { ok: true, action: 'interrupt', status: res.ok ? 'interrupted' : 'interrupt_failed' };
    }
    if (action !== 'render' && action !== 'reroll' && action !== 'promote_master') {
      const err = new Error('action_invalid');
      err.status = 400;
      throw err;
    }
    const spec = resolveSpec(action, payload);
    if (!spec.prompt) {
      const err = new Error('prompt_required');
      err.status = 400;
      throw err;
    }
    if (spec.mode === 'i2v' && !spec.image) {
      const err = new Error('i2v_image_required');
      err.status = 400;
      throw err;
    }
    const skipWake = Boolean(opts && opts.skipWake);
    if (!skipWake && gpuLifecycle && typeof gpuLifecycle.parkAndWake === 'function') {
      const online = await comfyOnline();
      if (!online) {
        return gpuLifecycle.parkAndWake({
          action: action,
          payload: payload || {},
          correlationId: correlationId,
          seed: spec.seed,
          preset: spec.preset,
          mode: spec.mode
        });
      }
    }
    return dispatchResolved(action, spec, correlationId);
  }

  async function getJob(promptId) {
    if (!PROMPT_ID_RE.test(String(promptId || ''))) {
      const err = new Error('prompt_id_invalid');
      err.status = 400;
      throw err;
    }
    if (gpuLifecycle && typeof gpuLifecycle.getWakeJob === 'function' && String(promptId).indexOf('wake-') === 0) {
      const parked = gpuLifecycle.getWakeJob(promptId);
      if (parked && parked.dispatched && parked.prompt_id) {
        const real = await getJob(parked.prompt_id);
        return Object.assign({}, real, {
          wake_id: parked.wake_id,
          prompt_id: parked.prompt_id
        });
      }
      if (parked) return parked;
    }
    const meta = jobs.get(promptId) || { seed: null, preset: null, mode: null };
    if (!configured()) {
      return { state: 'failed', seed: meta.seed, preset: meta.preset, mode: meta.mode, media: [] };
    }
    let history = {};
    let queue = {};
    try {
      const histRes = await comfyFetch('/api/history/' + encodeURIComponent(promptId), { signal: AbortSignal.timeout(8000) });
      if (histRes.ok) history = await histRes.json();
    } catch (e) {}
    try {
      const queueRes = await comfyFetch('/api/queue', { signal: AbortSignal.timeout(3000) });
      if (queueRes.ok) queue = await queueRes.json();
    } catch (e) {}

    const entry = history && history[promptId] ? history[promptId] : null;
    if (entry) {
      const statusStr = String((entry.status && (entry.status.status_str || entry.status.status)) || '').toLowerCase();
      if (statusStr === 'error' || (entry.status && entry.status.completed === false && statusStr === 'failed')) {
        return { state: 'failed', seed: meta.seed, preset: meta.preset, mode: meta.mode, media: [] };
      }
      let jobMode = meta.mode;
      if (!jobMode) {
        const stillProbe = collectMediaFromOutputs(entry.outputs, 'image');
        const videoProbe = collectMediaFromOutputs(entry.outputs);
        const hasStill = stillProbe.some(function (item) { return isStillName(item.filename); });
        const hasMp4 = videoProbe.some(function (item) { return isMp4Name(item.filename); });
        if (hasStill && !hasMp4) jobMode = 'image';
      }
      const media = collectMediaFromOutputs(entry.outputs, jobMode).map(function (item) {
        return Object.assign({}, item, { url: mediaUrl(item) });
      });
      if (media.length || statusStr === 'success' || (entry.status && entry.status.completed === true)) {
        return { state: 'completed', seed: meta.seed, preset: meta.preset, mode: jobMode, media: media };
      }
    }
    if (queueHasPrompt(queue.queue_running, promptId)) {
      return { state: 'running', seed: meta.seed, preset: meta.preset, mode: meta.mode, media: [] };
    }
    if (queueHasPrompt(queue.queue_pending, promptId)) {
      return { state: 'queued', seed: meta.seed, preset: meta.preset, mode: meta.mode, media: [] };
    }
    return { state: entry ? 'running' : 'queued', seed: meta.seed, preset: meta.preset, mode: meta.mode, media: [] };
  }

  async function fetchMediaBuffer(query) {
    const checked = validateMediaParams(query.filename, query.subfolder, query.type);
    if (!checked.ok) {
      const err = new Error(checked.error);
      err.status = 400;
      throw err;
    }
    if (!configured()) {
      const err = new Error('comfy_render_unconfigured');
      err.status = 503;
      throw err;
    }
    const q = new URLSearchParams({
      filename: checked.filename,
      subfolder: checked.subfolder,
      type: checked.type
    });
    const upstream = await comfyFetch('/api/view?' + q.toString(), {
      signal: AbortSignal.timeout(120000)
    });
    if (!upstream.ok) {
      const err = new Error('comfy_view_failed');
      err.status = 502;
      throw err;
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    return {
      buffer: buf,
      mimeType: mimeForFilename(checked.filename, upstream.headers.get('content-type')),
      filename: checked.filename
    };
  }

  async function streamMedia(req, res, query) {
    const checked = validateMediaParams(query.filename, query.subfolder, query.type);
    if (!checked.ok) {
      return { ok: false, status: 400, error: checked.error };
    }
    if (!configured()) {
      return { ok: false, status: 503, error: 'comfy_render_unconfigured' };
    }
    const q = new URLSearchParams({
      filename: checked.filename,
      subfolder: checked.subfolder,
      type: checked.type
    });
    const headers = {};
    if (req.headers.range) headers.Range = req.headers.range;
    const upstream = await comfyFetch('/api/view?' + q.toString(), {
      headers: headers,
      signal: AbortSignal.timeout(120000)
    });
    const outHeaders = {
      'Cache-Control': 'no-store'
    };
    ['content-type', 'content-length', 'accept-ranges', 'content-range'].forEach(function (name) {
      const value = upstream.headers.get(name);
      if (value) outHeaders[name] = value;
    });
    if (!outHeaders['content-type'] || outHeaders['content-type'] === 'application/octet-stream') {
      outHeaders['content-type'] = mimeForFilename(checked.filename, outHeaders['content-type']);
    }
    res.writeHead(upstream.status, outHeaders);
    if (!upstream.body) {
      res.end();
      return { ok: true, streamed: true };
    }
    const { Readable } = require('stream');
    await new Promise(function (resolve, reject) {
      const nodeStream = Readable.fromWeb(upstream.body);
      nodeStream.on('error', reject);
      res.on('error', reject);
      res.on('finish', resolve);
      nodeStream.pipe(res);
    });
    return { ok: true, streamed: true };
  }

  return {
    configured: configured,
    getStatus: getStatus,
    runCommand: runCommand,
    dispatchResolved: dispatchResolved,
    getJob: getJob,
    comfyOnline: comfyOnline,
    streamMedia: streamMedia,
    fetchMediaBuffer: fetchMediaBuffer,
    validateMediaParams: validateMediaParams,
    workflowForMode: workflowForMode,
    jobs: jobs
  };
}

module.exports = {
  createComfyRender: createComfyRender,
  validateMediaParams: validateMediaParams,
  collectMediaFromOutputs: collectMediaFromOutputs,
  mediaUrl: mediaUrl,
  mintSeed: mintSeed,
  isMp4Name: isMp4Name,
  isStillName: isStillName,
  mimeForFilename: mimeForFilename
};
