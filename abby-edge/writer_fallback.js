'use strict';

const {
  normaliseMode,
  normaliseModelTarget,
  normaliseThinkingLevel,
  clampTemperature,
  buildSystemPrompt,
  buildUserPrompt
} = require('./hemmingway_writer.js');

const FALLBACK_UNCONFIGURED_MESSAGE = "Fallback writer isn't configured on claw-vm yet (missing GEMMA_VLLM_URL and GEMINI_API_KEY)";

const SWITCHING_CODES = {
  switching: true,
  qwen_mode_switching: true,
  switching_to_qwen: true,
  switching_to_hemmingway: true,
  gpu_mode_busy: true,
  mode_switching: true,
  qwen_busy: true
};

const FALLBACK_ELIGIBLE_CODES = {
  gemma_not_configured: true,
  hemmingway_not_configured: true,
  hemmingway_unreachable: true,
  writer_primary_unavailable: true,
  qwen_mode_daemon_unreachable: true,
  qwen_health_not_200: true,
  hemmingway_health_not_200: true,
  qwen_wake_failed: true,
  qwen_lifecycle_missing: true,
  colab_cli_failed: true,
  colab_cli_home_unwritable: true,
  switching: true,
  switching_to_qwen: true,
  switching_to_hemmingway: true
};

function errorCode(err) {
  if (!err) return '';
  return String(err.error || err.code || err.message || '').trim();
}

function isSwitchingOrBusy(status, payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const code = String(body.error || body.reason || body.code || '').trim().toLowerCase();
  if (SWITCHING_CODES[code]) return true;
  if (String(body.activeMode || '').toLowerCase() === 'switching') return true;
  if (String(body.gpuMode || '').toLowerCase() === 'switching') return true;
  return Number(status) === 409;
}

function isFallbackEligible(err, modelTarget) {
  const target = normaliseModelTarget(modelTarget);
  const code = errorCode(err).toLowerCase();
  if (target === 'gemma-4-31b' && (code === 'gemma_not_configured' || code === 'writer_primary_unavailable' || !code)) {
    return true;
  }
  if (err && err.fallbackEligible === true) return true;
  if (FALLBACK_ELIGIBLE_CODES[code]) return true;
  if (code.indexOf('switching') !== -1) return true;
  if (code.indexOf('unreachable') !== -1) return true;
  if (code.indexOf('health_not_200') !== -1) return true;
  const status = Number(err && err.status);
  return status === 503 || status === 502;
}

function geminiConfigured(cfg, invokeGeminiCall) {
  return Boolean(cfg && String(cfg.geminiKey || '').trim() && typeof invokeGeminiCall === 'function');
}

function gemmaConfigured(cfg) {
  return Boolean(cfg && String(cfg.gemmaVllmUrl || '').trim());
}

function fallbackUnconfiguredError() {
  const err = new Error(FALLBACK_UNCONFIGURED_MESSAGE);
  err.status = 503;
  err.error = 'writer_fallback_not_configured';
  err.code = 'writer_fallback_not_configured';
  err.structured = {
    ok: false,
    error: 'writer_fallback_not_configured',
    message: FALLBACK_UNCONFIGURED_MESSAGE
  };
  return err;
}

function structuredWriterError(err, fallbackMessage) {
  const structured = err && err.structured && typeof err.structured === 'object' ? err.structured : null;
  const raw = String((structured && (structured.message || structured.error)) || (err && err.message) || fallbackMessage || 'writer_failed');
  const traceback = /Traceback \(most recent call last\)|File "[^"]+", line \d+/.test(raw);
  const error = String((structured && structured.error) || (err && (err.error || err.code)) || (traceback ? 'colab_cli_failed' : raw) || 'writer_failed');
  const message = traceback
    ? 'Colab CLI failed while talking to colab-qwen-g4.'
    : String((structured && structured.message) || (err && err.publicMessage) || raw);
  const body = {
    ok: false,
    error: error === 'gemma_not_configured' ? 'writer_fallback_not_configured' : error,
    message: error === 'gemma_not_configured' ? FALLBACK_UNCONFIGURED_MESSAGE : message
  };
  if (structured && structured.exitCode !== undefined) body.exitCode = structured.exitCode;
  else if (err && err.exitCode !== undefined) body.exitCode = err.exitCode;
  return body;
}

async function writeWithGeminiFallback(spec, deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const invokeGeminiCall = d.invokeGeminiCall;
  if (!geminiConfigured(cfg, invokeGeminiCall)) {
    throw fallbackUnconfiguredError();
  }
  const s = spec || {};
  const mode = normaliseMode(s.mode);
  const thinkingLevel = normaliseThinkingLevel(s.thinkingLevel);
  const temperature = clampTemperature(s.temperature === undefined ? 1.0 : s.temperature);
  const modelTarget = normaliseModelTarget(s.modelTarget);
  const prompt = String(s.prompt || '').trim();
  const sourceText = String(s.sourceText || '').trim();
  if (!prompt && !sourceText) {
    const err = new Error('prompt_required');
    err.status = 400;
    throw err;
  }
  let maxTokens = Number(cfg.hemmingwayMaxTokens) > 0 ? Number(cfg.hemmingwayMaxTokens) : 8192;
  if (s.maxTokens !== undefined && s.maxTokens !== null && s.maxTokens !== '') {
    const n = Number(s.maxTokens);
    if (Number.isFinite(n) && n > 0) maxTokens = Math.min(Math.max(Math.floor(n), 64), 8192);
  }
  const t0 = typeof d.nowFn === 'function' ? d.nowFn() : Date.now();
  const gem = await invokeGeminiCall({
    prompt: buildUserPrompt({ mode: mode, prompt: prompt, sourceText: sourceText }),
    systemInstruction: buildSystemPrompt(mode, s.voiceNotes),
    temperature: temperature,
    maxTokens: maxTokens,
    timeoutMs: Number(cfg.hemmingwayTimeoutMs) > 0 ? Number(cfg.hemmingwayTimeoutMs) : 180000,
    correlationId: s.correlationId || '',
    webSearch: false
  });
  if (!gem || gem.ok === false) {
    const err = new Error(String((gem && gem.error) || 'gemini_fallback_failed'));
    err.status = 503;
    err.error = 'gemini_fallback_failed';
    throw err;
  }
  const text = String(gem.text || gem.reply || '').trim();
  if (!text) {
    const err = new Error('gemini_fallback_empty');
    err.status = 503;
    throw err;
  }
  const now = typeof d.nowFn === 'function' ? d.nowFn() : Date.now();
  return {
    ok: true,
    text: text,
    thinking: '',
    license: 'cloud-fallback',
    modelTarget: modelTarget,
    model: gem.model || cfg.geminiModel || 'gemini',
    mode: mode,
    thinkingLevel: thinkingLevel,
    temperature: temperature,
    maxTokens: maxTokens,
    durationMs: now - t0,
    finishReason: gem.finishReason || 'STOP',
    fallbackUsed: true,
    fallbackProvider: 'gemini',
    fallbackFrom: modelTarget
  };
}

module.exports = {
  FALLBACK_UNCONFIGURED_MESSAGE: FALLBACK_UNCONFIGURED_MESSAGE,
  SWITCHING_CODES: SWITCHING_CODES,
  isSwitchingOrBusy: isSwitchingOrBusy,
  isFallbackEligible: isFallbackEligible,
  geminiConfigured: geminiConfigured,
  gemmaConfigured: gemmaConfigured,
  fallbackUnconfiguredError: fallbackUnconfiguredError,
  structuredWriterError: structuredWriterError,
  writeWithGeminiFallback: writeWithGeminiFallback
};
