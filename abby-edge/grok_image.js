'use strict';

const DEFAULT_GROK_IMAGE_URL = 'https://api.x.ai/v1/images/generations';
const DEFAULT_GROK_IMAGE_MODEL = 'grok-imagine-image';
const LEGACY_FALLBACK_MODEL = 'grok-2-image';
const DEFAULT_MAX_PROMPT_CHARS = 4000;
const DEFAULT_TIMEOUT_MS = 60000;
const MODEL_ID_RE = /^[a-zA-Z0-9._:/-]{1,120}$/;

const ALLOWED_ASPECT_RATIOS = new Set([
  'auto', '1:1', '16:9', '9:16', '4:3', '3:4',
  '3:2', '2:3', '2:1', '1:2', '19.5:9', '9:19.5', '20:9', '9:20'
]);

const ALLOWED_RESOLUTIONS = new Set(['1k', '2k']);
const ALLOWED_RESPONSE_FORMATS = new Set(['b64_json', 'url']);
const ALLOWED_QUALITIES = new Set(['standard', 'hd', 'high', 'medium', 'low']);
const ALLOWED_STYLES = new Set(['natural', 'vivid']);

class GrokImageError extends Error {
  constructor(httpStatus, errorCode, detail) {
    super(detail ? (errorCode + ':' + detail) : errorCode);
    this.name = 'GrokImageError';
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

function sanitiseFilenamePrefix(raw, fallback) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  const base = cleaned || String(fallback || 'v1-grok-image');
  if (/^v[0-9]/i.test(base)) return base;
  return ('v1-' + base).slice(0, 80);
}

function validateGrokImageRequest(rawReq, maxPromptChars) {
  if (!rawReq || typeof rawReq !== 'object' || Array.isArray(rawReq)) {
    throw new GrokImageError(400, 'gkimage_request_invalid');
  }
  const cap = Number(maxPromptChars) > 0 ? Number(maxPromptChars) : DEFAULT_MAX_PROMPT_CHARS;
  const prompt = typeof rawReq.prompt === 'string' ? rawReq.prompt.trim() : '';
  if (!prompt) {
    throw new GrokImageError(400, 'gkimage_prompt_empty');
  }
  if (prompt.length > cap) {
    throw new GrokImageError(400, 'gkimage_prompt_too_long');
  }

  let aspectRatio = null;
  const rawAspect = rawReq.aspectRatio !== undefined ? rawReq.aspectRatio : rawReq.aspect_ratio;
  if (rawAspect !== undefined && rawAspect !== null && String(rawAspect).trim() !== '') {
    const cleanAspect = String(rawAspect).trim().toLowerCase();
    if (!ALLOWED_ASPECT_RATIOS.has(cleanAspect)) {
      throw new GrokImageError(400, 'gkimage_aspect_invalid');
    }
    aspectRatio = cleanAspect;
  }

  let resolution = null;
  if (rawReq.resolution !== undefined && rawReq.resolution !== null && String(rawReq.resolution).trim() !== '') {
    const cleanRes = String(rawReq.resolution).trim().toLowerCase();
    if (!ALLOWED_RESOLUTIONS.has(cleanRes)) {
      throw new GrokImageError(400, 'gkimage_resolution_invalid');
    }
    resolution = cleanRes;
  }

  let explicitModel = null;
  if (rawReq.model !== undefined && rawReq.model !== null && String(rawReq.model).trim() !== '') {
    const cleanModel = String(rawReq.model).trim();
    if (!MODEL_ID_RE.test(cleanModel)) {
      throw new GrokImageError(400, 'invalid_model_id');
    }
    explicitModel = cleanModel;
  }

  const n = rawReq.n !== undefined && rawReq.n !== null && rawReq.n !== ''
    ? clampInt(rawReq.n, 1, 1, 10)
    : 1;

  let responseFormat = 'url';
  const rawFormat = rawReq.response_format !== undefined ? rawReq.response_format : rawReq.responseFormat;
  if (rawFormat !== undefined && rawFormat !== null && String(rawFormat).trim() !== '') {
    const cleanFormat = String(rawFormat).trim().toLowerCase();
    if (!ALLOWED_RESPONSE_FORMATS.has(cleanFormat)) {
      throw new GrokImageError(400, 'gkimage_response_format_invalid');
    }
    responseFormat = cleanFormat;
  }

  let quality = null;
  if (rawReq.quality !== undefined && rawReq.quality !== null && String(rawReq.quality).trim() !== '') {
    const cleanQuality = String(rawReq.quality).trim().toLowerCase();
    if (!ALLOWED_QUALITIES.has(cleanQuality)) {
      throw new GrokImageError(400, 'gkimage_quality_invalid');
    }
    quality = cleanQuality;
  }

  let style = null;
  if (rawReq.style !== undefined && rawReq.style !== null && String(rawReq.style).trim() !== '') {
    const cleanStyle = String(rawReq.style).trim().toLowerCase();
    if (!ALLOWED_STYLES.has(cleanStyle)) {
      throw new GrokImageError(400, 'gkimage_style_invalid');
    }
    style = cleanStyle;
  }

  const saveToDrive = rawReq.saveToDrive === true || (rawReq.saveToDrive && typeof rawReq.saveToDrive === 'object');
  const filenamePrefix = rawReq.filenamePrefix !== undefined
    ? sanitiseFilenamePrefix(rawReq.filenamePrefix, 'v1-grok-image')
    : '';

  return {
    prompt: prompt,
    aspectRatio: aspectRatio,
    resolution: resolution,
    explicitModel: explicitModel,
    n: n,
    responseFormat: responseFormat,
    quality: quality,
    style: style,
    saveToDrive: saveToDrive,
    filenamePrefix: filenamePrefix
  };
}

function createGrokImageService(opts) {
  const o = opts || {};
  const fetchFn = o.fetchFn || fetch;
  const nowFn = o.nowFn || Date.now;
  const endpointUrl = o.endpointUrl || DEFAULT_GROK_IMAGE_URL;
  const defaultModel = o.defaultModel || DEFAULT_GROK_IMAGE_MODEL;
  const maxPromptChars = Number(o.maxPromptChars) > 0 ? Number(o.maxPromptChars) : DEFAULT_MAX_PROMPT_CHARS;
  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const getApiKey = typeof o.getApiKey === 'function'
    ? o.getApiKey
    : function () { return String(o.apiKey || '').trim(); };

  function isConfigured() {
    return Boolean(getApiKey());
  }

  async function postGeneration(apiKey, payload, correlationId) {
    let resp;
    try {
      resp = await fetchFn(endpointUrl, {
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
      if (isTimeout) {
        throw new GrokImageError(504, 'gkimage_upstream_timeout');
      }
      throw new GrokImageError(502, 'gkimage_upstream_unreachable');
    }

    let rawBody = '';
    try {
      rawBody = await resp.text();
    } catch (e) {
      rawBody = '';
    }

    let parsed = null;
    if (rawBody) {
      try {
        parsed = JSON.parse(rawBody);
      } catch (e) {
        parsed = null;
      }
    }
    return { status: resp.status, ok: resp.ok, parsed: parsed, rawBody: rawBody };
  }

  function buildPayload(model, checked, includeOptional) {
    const payload = {
      model: model,
      prompt: checked.prompt,
      n: checked.n,
      response_format: checked.responseFormat
    };
    if (checked.aspectRatio) payload.aspect_ratio = checked.aspectRatio;
    if (checked.resolution) payload.resolution = checked.resolution;
    if (includeOptional) {
      if (checked.quality) payload.quality = checked.quality;
      if (checked.style) payload.style = checked.style;
    }
    return payload;
  }

  function collectImages(parsed, responseFormat) {
    const items = parsed && Array.isArray(parsed.data) ? parsed.data : [];
    const images = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i] || {};
      const mimeType = (typeof item.mime_type === 'string' && item.mime_type.trim())
        ? item.mime_type.trim()
        : 'image/jpeg';
      if (responseFormat === 'b64_json') {
        const b64 = typeof item.b64_json === 'string' ? item.b64_json.trim() : '';
        if (!b64) continue;
        images.push({ b64_json: b64, mimeType: mimeType, url: '' });
        continue;
      }
      const rawUrl = typeof item.url === 'string' ? item.url.trim() : '';
      if (!rawUrl) continue;
      let parsedUrl;
      try {
        parsedUrl = new URL(rawUrl);
      } catch (e) {
        throw new GrokImageError(502, 'gkimage_invalid_url');
      }
      if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
        throw new GrokImageError(502, 'gkimage_invalid_url_scheme');
      }
      images.push({ url: parsedUrl.toString(), mimeType: mimeType, b64_json: '' });
    }
    return images;
  }

  async function generateImage(rawReq) {
    const startedAt = nowFn();
    const apiKey = getApiKey();
    if (!apiKey) {
      throw new GrokImageError(503, 'xai_key_missing');
    }

    const checked = validateGrokImageRequest(rawReq, maxPromptChars);
    const correlationId = String((rawReq && rawReq.correlationId) || '');
    const chosenModel = checked.explicitModel || defaultModel;
    const hadOptional = Boolean(checked.quality || checked.style);

    let payload = buildPayload(chosenModel, checked, true);
    let attempt = await postGeneration(apiKey, payload, correlationId);
    let activeModel = chosenModel;
    let strippedOptional = false;

    if (!attempt.ok && hadOptional && (attempt.status === 400 || attempt.status === 422)) {
      strippedOptional = true;
      payload = buildPayload(chosenModel, checked, false);
      attempt = await postGeneration(apiKey, payload, correlationId);
    }

    if (
      !attempt.ok &&
      !checked.explicitModel &&
      chosenModel !== LEGACY_FALLBACK_MODEL &&
      (attempt.status === 400 || attempt.status === 404) &&
      /model/i.test(attempt.rawBody)
    ) {
      activeModel = LEGACY_FALLBACK_MODEL;
      attempt = await postGeneration(apiKey, buildPayload(LEGACY_FALLBACK_MODEL, checked, false), correlationId);
    }

    if (!attempt.ok) {
      const upstreamMsg = attempt.parsed && attempt.parsed.error
        ? (attempt.parsed.error.message || attempt.parsed.error.code || attempt.parsed.error)
        : attempt.rawBody;
      const safeDetail = redactSecrets(upstreamMsg, apiKey);
      const mappedStatus = (attempt.status === 400 || attempt.status === 422) ? 422 : 502;
      throw new GrokImageError(mappedStatus, 'gkimage_upstream_http_' + attempt.status, safeDetail);
    }

    const images = collectImages(attempt.parsed, checked.responseFormat);
    if (!images.length) {
      throw new GrokImageError(502, checked.responseFormat === 'b64_json' ? 'gkimage_missing_b64' : 'gkimage_missing_url');
    }

    const first = images[0];
    return {
      ok: true,
      model: activeModel,
      url: first.url || '',
      b64_json: first.b64_json || '',
      images: images,
      n: checked.n,
      mimeType: first.mimeType || 'image/jpeg',
      aspectRatio: checked.aspectRatio || 'auto',
      resolution: checked.resolution || 'default',
      response_format: checked.responseFormat,
      quality: strippedOptional ? null : checked.quality,
      style: strippedOptional ? null : checked.style,
      strippedOptional: strippedOptional,
      saveToDrive: checked.saveToDrive,
      filenamePrefix: checked.filenamePrefix,
      durationMs: nowFn() - startedAt
    };
  }

  return {
    defaultModel: defaultModel,
    maxPromptChars: maxPromptChars,
    isConfigured: isConfigured,
    generateImage: generateImage
  };
}

module.exports = {
  GrokImageError: GrokImageError,
  MODEL_ID_RE: MODEL_ID_RE,
  ALLOWED_ASPECT_RATIOS: ALLOWED_ASPECT_RATIOS,
  ALLOWED_RESOLUTIONS: ALLOWED_RESOLUTIONS,
  ALLOWED_RESPONSE_FORMATS: ALLOWED_RESPONSE_FORMATS,
  ALLOWED_QUALITIES: ALLOWED_QUALITIES,
  ALLOWED_STYLES: ALLOWED_STYLES,
  sanitiseFilenamePrefix: sanitiseFilenamePrefix,
  validateGrokImageRequest: validateGrokImageRequest,
  createGrokImageService: createGrokImageService
};
