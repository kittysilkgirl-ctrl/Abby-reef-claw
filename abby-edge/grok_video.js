'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_GROK_VIDEO_URL = 'https://api.x.ai/v1/videos/generations';
const DEFAULT_GROK_VIDEO_STATUS_URL = 'https://api.x.ai/v1/videos';
const DEFAULT_GROK_VIDEO_MODEL = 'grok-imagine-video';
const DEFAULT_GROK_VIDEO_CONFIG_FILE = '/var/lib/abby-reef/grok-video-config.json';
const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_MAX_PROMPT_CHARS = 4000;
const MODEL_ID_RE = /^[a-zA-Z0-9._:/-]{1,120}$/;
const REQUEST_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

const ALLOWED_ASPECT_RATIOS = new Set([
  '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'
]);
const ALLOWED_RESOLUTIONS = new Set(['480p', '720p']);

const DEFAULT_PROFILE = {
  model: DEFAULT_GROK_VIDEO_MODEL,
  defaultDurationSec: 8,
  defaultAspectRatio: '16:9',
  defaultResolution: '480p',
  subAgentRole: 'Grok Video Director',
  botSystemPrompt: 'Direct a short cinematic clip that follows the spoken brief, keeps motion readable, and avoids on-screen text unless asked.',
  motionGuidance: 'Prefer steady camera moves and clear subject motion.',
  autoSaveToDrive: false,
  filenamePrefix: 'v1-grok-video'
};

class GrokVideoError extends Error {
  constructor(httpStatus, errorCode, detail) {
    super(detail ? (errorCode + ':' + detail) : errorCode);
    this.name = 'GrokVideoError';
    this.httpStatus = httpStatus;
    this.errorCode = errorCode;
    this.detail = detail || null;
  }
}

function redactSecrets(rawText, apiKey) {
  let out = String(rawText || '');
  if (apiKey && apiKey.length >= 6) {
    out = out.split(apiKey).join('[REDACTED]');
  }
  return out
    .replace(/\bxai-[0-9A-Za-z_-]{12,}/g, '[REDACTED]')
    .replace(/Bearer\s+[0-9A-Za-z._~+/=-]+/gi, 'Bearer [REDACTED]')
    .slice(0, 240);
}

function clampInt(raw, fallback, minVal, maxVal) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.trunc(n);
  if (rounded < minVal) return minVal;
  if (rounded > maxVal) return maxVal;
  return rounded;
}

function isValidModelId(raw) {
  return typeof raw === 'string' && MODEL_ID_RE.test(raw);
}

function isValidRequestId(raw) {
  return typeof raw === 'string' && REQUEST_ID_RE.test(raw);
}

function sanitiseFilenamePrefix(raw, fallback) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  const base = cleaned || String(fallback || 'v1-grok-video');
  if (/^v[0-9]/i.test(base)) return base;
  return ('v1-' + base).slice(0, 80);
}

function sanitiseText(raw, maxLen) {
  return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function cloneProfile(src) {
  const s = src || {};
  return {
    model: s.model,
    defaultDurationSec: s.defaultDurationSec,
    defaultAspectRatio: s.defaultAspectRatio,
    defaultResolution: s.defaultResolution,
    subAgentRole: s.subAgentRole,
    botSystemPrompt: s.botSystemPrompt,
    motionGuidance: s.motionGuidance,
    autoSaveToDrive: Boolean(s.autoSaveToDrive),
    filenamePrefix: s.filenamePrefix
  };
}

function validateHttpsUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  let parsed;
  try {
    parsed = new URL(text);
  } catch (e) {
    throw new GrokVideoError(400, 'gkvideo_image_url_invalid');
  }
  if (parsed.protocol !== 'https:') {
    throw new GrokVideoError(400, 'gkvideo_image_url_invalid');
  }
  return parsed.toString();
}

function normaliseProfile(raw, defaults) {
  const base = Object.assign({}, DEFAULT_PROFILE, defaults || {});
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const out = cloneProfile(base);

  if (src.model !== undefined && src.model !== null && String(src.model).trim() !== '') {
    const model = String(src.model).trim();
    if (!isValidModelId(model)) throw new GrokVideoError(400, 'invalid_model_id');
    out.model = model;
  } else if (!isValidModelId(out.model)) {
    out.model = DEFAULT_GROK_VIDEO_MODEL;
  }

  if (src.defaultDurationSec !== undefined && src.defaultDurationSec !== null && src.defaultDurationSec !== '') {
    out.defaultDurationSec = clampInt(src.defaultDurationSec, out.defaultDurationSec, 1, 15);
  } else {
    out.defaultDurationSec = clampInt(out.defaultDurationSec, 8, 1, 15);
  }

  if (src.defaultAspectRatio !== undefined && src.defaultAspectRatio !== null && String(src.defaultAspectRatio).trim() !== '') {
    const aspect = String(src.defaultAspectRatio).trim();
    if (!ALLOWED_ASPECT_RATIOS.has(aspect)) throw new GrokVideoError(400, 'gkvideo_aspect_invalid');
    out.defaultAspectRatio = aspect;
  }

  if (src.defaultResolution !== undefined && src.defaultResolution !== null && String(src.defaultResolution).trim() !== '') {
    const resolution = String(src.defaultResolution).trim().toLowerCase();
    if (!ALLOWED_RESOLUTIONS.has(resolution)) throw new GrokVideoError(400, 'gkvideo_resolution_invalid');
    out.defaultResolution = resolution;
  }

  if (src.subAgentRole !== undefined) out.subAgentRole = sanitiseText(src.subAgentRole, 160) || out.subAgentRole;
  if (src.botSystemPrompt !== undefined) out.botSystemPrompt = sanitiseText(src.botSystemPrompt, 2000);
  if (src.motionGuidance !== undefined) out.motionGuidance = sanitiseText(src.motionGuidance, 800);
  if (src.autoSaveToDrive !== undefined) out.autoSaveToDrive = src.autoSaveToDrive === true;
  if (src.filenamePrefix !== undefined) out.filenamePrefix = sanitiseFilenamePrefix(src.filenamePrefix, 'v1-grok-video');
  else out.filenamePrefix = sanitiseFilenamePrefix(out.filenamePrefix, 'v1-grok-video');

  return out;
}

function applySubAgentGuidance(prompt, profile, enabled) {
  const cleanPrompt = String(prompt || '').trim();
  if (!enabled) return cleanPrompt;
  const bits = [];
  if (profile.subAgentRole) bits.push('Role: ' + profile.subAgentRole);
  if (profile.botSystemPrompt) bits.push(profile.botSystemPrompt);
  if (profile.motionGuidance) bits.push('Motion: ' + profile.motionGuidance);
  if (!bits.length) return cleanPrompt;
  return bits.join('\n') + '\n\n' + cleanPrompt;
}

function createGrokVideoService(opts) {
  const o = opts || {};
  const fetchFn = o.fetchFn || fetch;
  const nowFn = o.nowFn || Date.now;
  const generateUrl = o.generateUrl || DEFAULT_GROK_VIDEO_URL;
  const statusUrlBase = String(o.statusUrl || DEFAULT_GROK_VIDEO_STATUS_URL).replace(/\/+$/, '');
  const defaultModel = o.defaultModel || DEFAULT_GROK_VIDEO_MODEL;
  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const maxPromptChars = Number(o.maxPromptChars) > 0 ? Number(o.maxPromptChars) : DEFAULT_MAX_PROMPT_CHARS;
  const configFile = o.configFile !== undefined ? o.configFile : DEFAULT_GROK_VIDEO_CONFIG_FILE;
  const getApiKey = typeof o.getApiKey === 'function'
    ? o.getApiKey
    : function () { return String(o.apiKey || '').trim(); };

  let memoryProfile = normaliseProfile({}, { model: defaultModel });
  let persistMode = 'memory';

  function isConfigured() {
    return Boolean(getApiKey());
  }

  function readConfigFromDisk() {
    if (!configFile) return null;
    try {
      const raw = fs.readFileSync(configFile, 'utf8');
      const parsed = JSON.parse(raw);
      return normaliseProfile(parsed, { model: defaultModel });
    } catch (e) {
      return null;
    }
  }

  function loadProfile() {
    const disk = readConfigFromDisk();
    if (disk) {
      memoryProfile = disk;
      persistMode = 'disk';
      return cloneProfile(memoryProfile);
    }
    persistMode = persistMode === 'disk' ? 'memory' : persistMode;
    return cloneProfile(memoryProfile);
  }

  function persistProfile(profile) {
    memoryProfile = cloneProfile(profile);
    if (!configFile) {
      persistMode = 'memory';
      return { persisted: false, persistMode: persistMode, profile: cloneProfile(memoryProfile) };
    }
    try {
      const dir = path.dirname(configFile);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = configFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(memoryProfile, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, configFile);
      try { fs.chmodSync(configFile, 0o600); } catch (e) {}
      persistMode = 'disk';
      return { persisted: true, persistMode: persistMode, profile: cloneProfile(memoryProfile) };
    } catch (e) {
      persistMode = 'memory';
      return { persisted: false, persistMode: persistMode, profile: cloneProfile(memoryProfile) };
    }
  }

  function getConfig() {
    const profile = loadProfile();
    return {
      ok: true,
      persistMode: persistMode,
      config: profile
    };
  }

  function saveConfig(raw) {
    const current = loadProfile();
    const next = normaliseProfile(Object.assign({}, current, raw || {}), { model: defaultModel });
    const saved = persistProfile(next);
    return {
      ok: true,
      persistMode: saved.persistMode,
      persisted: saved.persisted,
      config: saved.profile
    };
  }

  async function postJson(url, apiKey, payload, correlationId) {
    let resp;
    try {
      resp = await fetchFn(url, {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + apiKey,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'X-Correlation-Id': String(correlationId || '')
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (err) {
      const isTimeout = Boolean(err && (err.name === 'TimeoutError' || err.name === 'AbortError'));
      if (isTimeout) throw new GrokVideoError(504, 'gkvideo_upstream_timeout');
      throw new GrokVideoError(502, 'gkvideo_upstream_unreachable');
    }
    let rawBody = '';
    try { rawBody = await resp.text(); } catch (e) { rawBody = ''; }
    let parsed = null;
    if (rawBody) {
      try { parsed = JSON.parse(rawBody); } catch (e) { parsed = null; }
    }
    return { status: resp.status, ok: resp.ok, parsed: parsed, rawBody: rawBody };
  }

  async function getJson(url, apiKey, correlationId) {
    let resp;
    try {
      resp = await fetchFn(url, {
        method: 'GET',
        headers: {
          'Authorization': 'Bearer ' + apiKey,
          'Accept': 'application/json',
          'X-Correlation-Id': String(correlationId || '')
        },
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (err) {
      const isTimeout = Boolean(err && (err.name === 'TimeoutError' || err.name === 'AbortError'));
      if (isTimeout) throw new GrokVideoError(504, 'gkvideo_upstream_timeout');
      throw new GrokVideoError(502, 'gkvideo_upstream_unreachable');
    }
    let rawBody = '';
    try { rawBody = await resp.text(); } catch (e) { rawBody = ''; }
    let parsed = null;
    if (rawBody) {
      try { parsed = JSON.parse(rawBody); } catch (e) { parsed = null; }
    }
    return { status: resp.status, ok: resp.ok, parsed: parsed, rawBody: rawBody };
  }

  function resolveGenerateSpec(rawReq) {
    if (!rawReq || typeof rawReq !== 'object' || Array.isArray(rawReq)) {
      throw new GrokVideoError(400, 'gkvideo_request_invalid');
    }
    const profile = loadProfile();
    const prompt = typeof rawReq.prompt === 'string' ? rawReq.prompt.trim() : '';
    if (!prompt) throw new GrokVideoError(400, 'gkvideo_prompt_empty');
    if (prompt.length > maxPromptChars) throw new GrokVideoError(400, 'gkvideo_prompt_too_long');

    let model = profile.model || defaultModel;
    if (rawReq.model !== undefined && rawReq.model !== null && String(rawReq.model).trim() !== '') {
      model = String(rawReq.model).trim();
      if (!isValidModelId(model)) throw new GrokVideoError(400, 'invalid_model_id');
    }

    const duration = rawReq.duration !== undefined && rawReq.duration !== null && rawReq.duration !== ''
      ? clampInt(rawReq.duration, profile.defaultDurationSec, 1, 15)
      : profile.defaultDurationSec;

    let aspectRatio = profile.defaultAspectRatio;
    const rawAspect = rawReq.aspect_ratio !== undefined ? rawReq.aspect_ratio : rawReq.aspectRatio;
    if (rawAspect !== undefined && rawAspect !== null && String(rawAspect).trim() !== '') {
      aspectRatio = String(rawAspect).trim();
      if (!ALLOWED_ASPECT_RATIOS.has(aspectRatio)) throw new GrokVideoError(400, 'gkvideo_aspect_invalid');
    }

    let resolution = profile.defaultResolution;
    if (rawReq.resolution !== undefined && rawReq.resolution !== null && String(rawReq.resolution).trim() !== '') {
      resolution = String(rawReq.resolution).trim().toLowerCase();
      if (!ALLOWED_RESOLUTIONS.has(resolution)) throw new GrokVideoError(400, 'gkvideo_resolution_invalid');
    }

    const imageUrl = rawReq.image_url !== undefined ? validateHttpsUrl(rawReq.image_url)
      : (rawReq.imageUrl !== undefined ? validateHttpsUrl(rawReq.imageUrl) : '');

    const applyProfile = rawReq.subAgentProfile === true
      || rawReq.subAgentProfile === 'default'
      || (typeof rawReq.subAgentProfile === 'string' && rawReq.subAgentProfile.trim() !== '');

    const appliedConfig = cloneProfile(profile);
    appliedConfig.model = model;
    appliedConfig.defaultDurationSec = duration;
    appliedConfig.defaultAspectRatio = aspectRatio;
    appliedConfig.defaultResolution = resolution;
    appliedConfig.subAgentApplied = Boolean(applyProfile);

    return {
      prompt: prompt,
      guidedPrompt: applySubAgentGuidance(prompt, profile, applyProfile),
      model: model,
      duration: duration,
      aspectRatio: aspectRatio,
      resolution: resolution,
      imageUrl: imageUrl,
      appliedConfig: appliedConfig
    };
  }

  async function generateVideo(rawReq) {
    const startedAt = nowFn();
    const apiKey = getApiKey();
    if (!apiKey) throw new GrokVideoError(503, 'xai_key_missing');
    // Always resolve from the live request body. Never reuse a previous prompt,
    // requestId, or image_url stored on this service.
    const liveReq = (rawReq && typeof rawReq === 'object' && !Array.isArray(rawReq))
      ? Object.assign({}, rawReq)
      : rawReq;
    if (liveReq && typeof liveReq === 'object') {
      delete liveReq.requestId;
      delete liveReq.request_id;
    }
    const spec = resolveGenerateSpec(liveReq);
    const payload = {
      model: spec.model,
      prompt: spec.guidedPrompt,
      duration: spec.duration,
      aspect_ratio: spec.aspectRatio,
      resolution: spec.resolution
    };
    if (spec.imageUrl) {
      payload.image = { url: spec.imageUrl };
    }
    const correlationId = String((liveReq && liveReq.correlationId) || '');
    const attempt = await postJson(generateUrl, apiKey, payload, correlationId);
    if (!attempt.ok) {
      const upstreamMsg = attempt.parsed && attempt.parsed.error
        ? (attempt.parsed.error.message || attempt.parsed.error.code || attempt.parsed.error)
        : attempt.rawBody;
      const safeDetail = redactSecrets(upstreamMsg, apiKey);
      const mappedStatus = (attempt.status === 400 || attempt.status === 422) ? 422 : 502;
      throw new GrokVideoError(mappedStatus, 'gkvideo_upstream_http_' + attempt.status, safeDetail);
    }
    const requestId = String(
      (attempt.parsed && (attempt.parsed.request_id || attempt.parsed.requestId || attempt.parsed.id)) || ''
    ).trim();
    if (!isValidRequestId(requestId)) {
      throw new GrokVideoError(502, 'gkvideo_missing_request_id');
    }
    const status = String((attempt.parsed && attempt.parsed.status) || 'pending');
    return {
      ok: true,
      requestId: requestId,
      status: status,
      model: spec.model,
      appliedConfig: spec.appliedConfig,
      durationMs: nowFn() - startedAt
    };
  }

  async function pollStatus(requestId, correlationId) {
    const apiKey = getApiKey();
    if (!apiKey) throw new GrokVideoError(503, 'xai_key_missing');
    const id = String(requestId || '').trim();
    if (!isValidRequestId(id)) throw new GrokVideoError(400, 'gkvideo_request_id_invalid');
    const attempt = await getJson(statusUrlBase + '/' + encodeURIComponent(id), apiKey, correlationId);
    if (!attempt.ok) {
      const upstreamMsg = attempt.parsed && attempt.parsed.error
        ? (attempt.parsed.error.message || attempt.parsed.error.code || attempt.parsed.error)
        : attempt.rawBody;
      const safeDetail = redactSecrets(upstreamMsg, apiKey);
      const mappedStatus = attempt.status === 404 ? 404 : ((attempt.status === 400 || attempt.status === 422) ? 422 : 502);
      throw new GrokVideoError(mappedStatus, 'gkvideo_upstream_http_' + attempt.status, safeDetail);
    }
    const parsed = attempt.parsed || {};
    const video = parsed.video && typeof parsed.video === 'object' ? parsed.video : {};
    const videoUrl = typeof video.url === 'string' ? video.url.trim()
      : (typeof parsed.video_url === 'string' ? parsed.video_url.trim()
        : (typeof parsed.url === 'string' ? parsed.url.trim() : ''));
    const duration = video.duration !== undefined ? video.duration
      : (parsed.duration !== undefined ? parsed.duration : null);
    return {
      ok: true,
      requestId: id,
      status: String(parsed.status || 'pending'),
      videoUrl: videoUrl,
      duration: duration,
      model: String(parsed.model || loadProfile().model || defaultModel)
    };
  }

  loadProfile();

  return {
    defaultModel: defaultModel,
    isConfigured: isConfigured,
    getConfig: getConfig,
    saveConfig: saveConfig,
    generateVideo: generateVideo,
    pollStatus: pollStatus,
    getPersistMode: function () { return persistMode; }
  };
}

module.exports = {
  GrokVideoError: GrokVideoError,
  MODEL_ID_RE: MODEL_ID_RE,
  REQUEST_ID_RE: REQUEST_ID_RE,
  ALLOWED_ASPECT_RATIOS: ALLOWED_ASPECT_RATIOS,
  ALLOWED_RESOLUTIONS: ALLOWED_RESOLUTIONS,
  DEFAULT_PROFILE: DEFAULT_PROFILE,
  sanitiseFilenamePrefix: sanitiseFilenamePrefix,
  isValidModelId: isValidModelId,
  isValidRequestId: isValidRequestId,
  createGrokVideoService: createGrokVideoService
};
