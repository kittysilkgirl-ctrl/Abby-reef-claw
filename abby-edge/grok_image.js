'use strict';

const DEFAULT_GROK_IMAGE_URL = 'https://api.x.ai/v1/images/generations';
const DEFAULT_GROK_IMAGE_MODEL = 'grok-imagine-image';
const LEGACY_FALLBACK_MODEL = 'grok-2-image';
const DEFAULT_MAX_PROMPT_CHARS = 4000;
const DEFAULT_TIMEOUT_MS = 60000;

const ALLOWED_ASPECT_RATIOS = new Set([
  'auto', '1:1', '16:9', '9:16', '4:3', '3:4',
  '3:2', '2:3', '2:1', '1:2', '19.5:9', '9:19.5', '20:9', '9:20'
]);

const ALLOWED_RESOLUTIONS = new Set(['1k', '2k']);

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
    if (!/^[A-Za-z0-9._-]{3,64}$/.test(cleanModel)) {
      throw new GrokImageError(400, 'gkimage_model_invalid');
    }
    explicitModel = cleanModel;
  }

  return {
    prompt: prompt,
    aspectRatio: aspectRatio,
    resolution: resolution,
    explicitModel: explicitModel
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

  async function generateImage(rawReq) {
    const startedAt = nowFn();
    const apiKey = getApiKey();
    if (!apiKey) {
      throw new GrokImageError(503, 'xai_key_missing');
    }

    const checked = validateGrokImageRequest(rawReq, maxPromptChars);
    const correlationId = String((rawReq && rawReq.correlationId) || '');
    const chosenModel = checked.explicitModel || defaultModel;

    const payload = {
      model: chosenModel,
      prompt: checked.prompt,
      n: 1,
      response_format: 'url'
    };
    if (checked.aspectRatio) payload.aspect_ratio = checked.aspectRatio;
    if (checked.resolution) payload.resolution = checked.resolution;

    let attempt = await postGeneration(apiKey, payload, correlationId);
    let activeModel = chosenModel;

    if (
      !attempt.ok &&
      !checked.explicitModel &&
      chosenModel !== LEGACY_FALLBACK_MODEL &&
      (attempt.status === 400 || attempt.status === 404) &&
      /model/i.test(attempt.rawBody)
    ) {
      activeModel = LEGACY_FALLBACK_MODEL;
      attempt = await postGeneration(apiKey, {
        model: LEGACY_FALLBACK_MODEL,
        prompt: checked.prompt,
        n: 1,
        response_format: 'url'
      }, correlationId);
    }

    if (!attempt.ok) {
      const upstreamMsg = attempt.parsed && attempt.parsed.error
        ? (attempt.parsed.error.message || attempt.parsed.error.code || attempt.parsed.error)
        : attempt.rawBody;
      const safeDetail = redactSecrets(upstreamMsg, apiKey);
      const mappedStatus = (attempt.status === 400 || attempt.status === 422) ? 422 : 502;
      throw new GrokImageError(mappedStatus, 'gkimage_upstream_http_' + attempt.status, safeDetail);
    }

    const firstItem = attempt.parsed && Array.isArray(attempt.parsed.data) ? attempt.parsed.data[0] : null;
    const rawUrl = firstItem && typeof firstItem.url === 'string' ? firstItem.url.trim() : '';
    if (!rawUrl) {
      throw new GrokImageError(502, 'gkimage_missing_url');
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl);
    } catch (e) {
      throw new GrokImageError(502, 'gkimage_invalid_url');
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      throw new GrokImageError(502, 'gkimage_invalid_url_scheme');
    }

    return {
      ok: true,
      model: activeModel,
      url: parsedUrl.toString(),
      mimeType: (firstItem && typeof firstItem.mime_type === 'string' && firstItem.mime_type.trim())
        ? firstItem.mime_type.trim()
        : 'image/jpeg',
      aspectRatio: checked.aspectRatio || 'auto',
      resolution: checked.resolution || 'default',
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
  ALLOWED_ASPECT_RATIOS: ALLOWED_ASPECT_RATIOS,
  ALLOWED_RESOLUTIONS: ALLOWED_RESOLUTIONS,
  validateGrokImageRequest: validateGrokImageRequest,
  createGrokImageService: createGrokImageService
};
