'use strict';

const THINK_BLOCK_RE = /<think\b[^>]*>[\s\S]*?<\/think>/gi;
const THINKING_LEVELS = { off: true, low: true, medium: true, xhigh: true };
const WRITER_MODES = { draft: true, rewrite: true, humanize: true, dialogue: true };
const MODEL_TARGETS = {
  'hemmingway-1.5': { license: 'CC-BY-NC-4.0', served: 'hemmingway-1.5' },
  'gemma-4-31b': { license: 'Apache-2.0', served: 'gemma-4-31b' }
};

function clampTemperature(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1.0;
  if (n < 0.1) return 0.1;
  if (n > 1.5) return 1.5;
  return n;
}

function normaliseThinkingLevel(value) {
  const raw = String(value || 'xhigh').trim().toLowerCase();
  if (raw === 'extra high' || raw === 'extra-high' || raw === 'extrahigh') return 'xhigh';
  return THINKING_LEVELS[raw] ? raw : 'xhigh';
}

function normaliseMode(value) {
  const raw = String(value || 'draft').trim().toLowerCase();
  return WRITER_MODES[raw] ? raw : 'draft';
}

function normaliseModelTarget(value) {
  const raw = String(value || 'hemmingway-1.5').trim().toLowerCase();
  if (raw === 'gemma-4-31b' || raw === 'gemma4-31b' || raw === 'gemma') return 'gemma-4-31b';
  return 'hemmingway-1.5';
}

function stripThinkBlocks(text) {
  return String(text || '').replace(THINK_BLOCK_RE, '').replace(/<\/?think\b[^>]*>/gi, '').trim();
}

function extractThinkBlocks(text) {
  const src = String(text || '');
  const chunks = [];
  src.replace(/<think\b[^>]*>([\s\S]*?)<\/think>/gi, function (_m, inner) {
    const clean = String(inner || '').trim();
    if (clean) chunks.push(clean);
    return '';
  });
  return chunks.join('\n\n').trim();
}

function buildSystemPrompt(mode, voiceNotes) {
  const notes = String(voiceNotes || '').trim();
  const voice = notes ? (' Voice notes from SK: ' + notes) : '';
  if (mode === 'rewrite') {
    return 'You are Hemmingway-1.5, a British English prose rewriter. Rewrite the source text so it reads naturally, keep the original meaning, and return only the rewritten prose.' + voice;
  }
  if (mode === 'humanize') {
    return 'You are Hemmingway-1.5, a British English humaniser. Make the source text sound like a person wrote it, keep the facts, and return only the humanised prose.' + voice;
  }
  if (mode === 'dialogue') {
    return 'You are Hemmingway-1.5, a British English dialogue writer. Write spoken lines that sound natural aloud, and return only the dialogue.' + voice;
  }
  return 'You are Hemmingway-1.5, a British English drafting writer. Write natural prose from the prompt, and return only the finished draft.' + voice;
}

function buildUserPrompt(opts) {
  const mode = opts.mode;
  const prompt = String(opts.prompt || '').trim();
  const source = String(opts.sourceText || '').trim();
  if ((mode === 'rewrite' || mode === 'humanize') && source) {
    return 'Direction:\n' + (prompt || 'Keep the meaning and improve the prose.') + '\n\nSource text:\n' + source;
  }
  if (source && prompt) {
    return prompt + '\n\nSource text:\n' + source;
  }
  return prompt || source;
}

function createHemmingwayWriter(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const fetchFn = typeof d.fetchFn === 'function' ? d.fetchFn : fetch;
  const nowFn = typeof d.nowFn === 'function' ? d.nowFn : Date.now;
  const qwenLifecycle = d.qwenLifecycle || null;
  const defaultUrl = String(cfg.hemmingwayVllmUrl || 'http://colab-qwen-g4:8001/v1/chat/completions');
  const gemmaUrl = String(cfg.gemmaVllmUrl || '');
  const timeoutMs = Number(cfg.hemmingwayTimeoutMs) > 0 ? Number(cfg.hemmingwayTimeoutMs) : 180000;
  const defaultMaxTokens = Number(cfg.hemmingwayMaxTokens) > 0 ? Number(cfg.hemmingwayMaxTokens) : 32768;
  const hemmingwayPort = Number(cfg.hemmingwayVllmPort) > 0 ? Number(cfg.hemmingwayVllmPort) : 8001;

  function adoptedQwenIp() {
    if (!qwenLifecycle || typeof qwenLifecycle.snapshot !== 'function') return '';
    const snap = qwenLifecycle.snapshot() || {};
    return String(snap.activeIp || '').trim();
  }

  function hostIsManaged(hostname) {
    const host = String(hostname || '').toLowerCase();
    return host === 'colab-qwen-g4' || host === 'comfy-render-1' || host.indexOf('comfy-render-1') === 0;
  }

  function liveQwenUrl(url) {
    const raw = String(url || '');
    const ip = adoptedQwenIp();
    if (!raw) {
      return ip ? ('http://' + ip + ':' + hemmingwayPort + '/v1/chat/completions') : defaultUrl.replace('comfy-render-1', 'colab-qwen-g4');
    }
    try {
      const parsed = new URL(raw);
      if (hostIsManaged(parsed.hostname)) {
        parsed.hostname = ip || 'colab-qwen-g4';
        if (!parsed.port) parsed.port = String(hemmingwayPort);
        return parsed.toString();
      }
    } catch (e) {}
    if (raw.indexOf('comfy-render-1') !== -1) {
      return raw.split('comfy-render-1').join(ip || 'colab-qwen-g4');
    }
    return raw;
  }

  function resolveEndpoint(modelTarget) {
    if (modelTarget === 'gemma-4-31b') {
      return gemmaUrl;
    }
    return liveQwenUrl(defaultUrl);
  }

  function healthUrlFromChat(chatUrl) {
    try {
      const parsed = new URL(chatUrl);
      return parsed.origin + '/health';
    } catch (e) {
      return '';
    }
  }

  function isConfigured() {
    return Boolean(String(cfg.hemmingwayVllmUrl || defaultUrl || '').trim());
  }

  async function probeHealth() {
    const configuredHealth = String(cfg.hemmingwayHealthUrl || '');
    const healthUrl = configuredHealth
      ? liveQwenUrl(configuredHealth.indexOf('/health') !== -1 ? configuredHealth : (configuredHealth.replace(/\/+$/, '') + '/health'))
      : liveQwenUrl('').replace(/\/v1\/chat\/completions$/, '/health');
    if (!healthUrl) return { ok: false, status: 0 };
    try {
      const headers = {};
      if (cfg.hemmingwayApiKey) headers.Authorization = 'Bearer ' + cfg.hemmingwayApiKey;
      const res = await fetchFn(healthUrl, {
        method: 'GET',
        headers: headers,
        signal: AbortSignal.timeout(3000)
      });
      return { ok: Boolean(res && res.ok), status: res ? res.status : 0 };
    } catch (e) {
      return { ok: false, status: 0 };
    }
  }

  function splitReasoning(message) {
    const msg = message || {};
    let thinking = '';
    if (typeof msg.reasoning_content === 'string' && msg.reasoning_content.trim()) {
      thinking = msg.reasoning_content.trim();
    } else if (typeof msg.reasoning === 'string' && msg.reasoning.trim()) {
      thinking = msg.reasoning.trim();
    }
    const rawContent = typeof msg.content === 'string' ? msg.content : '';
    if (!thinking) thinking = extractThinkBlocks(rawContent);
    const text = stripThinkBlocks(rawContent);
    return { text: text, thinking: stripThinkBlocks(thinking) };
  }

  async function write(spec) {
    const s = spec || {};
    const mode = normaliseMode(s.mode);
    const thinkingLevel = normaliseThinkingLevel(s.thinkingLevel);
    const temperature = clampTemperature(s.temperature === undefined ? 1.0 : s.temperature);
    const modelTarget = normaliseModelTarget(s.modelTarget);
    const license = MODEL_TARGETS[modelTarget].license;
    const served = MODEL_TARGETS[modelTarget].served;
    const prompt = String(s.prompt || '').trim();
    const sourceText = String(s.sourceText || '').trim();
    if (!prompt && !sourceText) {
      const err = new Error('prompt_required');
      err.status = 400;
      throw err;
    }
    const endpoint = resolveEndpoint(modelTarget);
    if (!endpoint) {
      const err = new Error('writer_primary_unavailable');
      err.status = 503;
      err.error = 'writer_primary_unavailable';
      err.code = 'writer_primary_unavailable';
      err.fallbackEligible = true;
      err.modelTarget = modelTarget;
      throw err;
    }
    let maxTokens = defaultMaxTokens;
    if (s.maxTokens !== undefined && s.maxTokens !== null && s.maxTokens !== '') {
      const n = Number(s.maxTokens);
      if (Number.isFinite(n) && n > 0) maxTokens = Math.min(Math.max(Math.floor(n), 64), 65536);
    }
    const payload = {
      model: served,
      temperature: temperature,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: buildSystemPrompt(mode, s.voiceNotes) },
        { role: 'user', content: buildUserPrompt({ mode: mode, prompt: prompt, sourceText: sourceText }) }
      ]
    };
    if (thinkingLevel === 'off') {
      payload.reasoning_effort = 'off';
      payload.chat_template_kwargs = { enable_thinking: false };
    } else {
      payload.reasoning_effort = thinkingLevel;
    }
    const headers = { 'Content-Type': 'application/json' };
    const apiKey = modelTarget === 'gemma-4-31b'
      ? String(cfg.gemmaApiKey || cfg.hemmingwayApiKey || '')
      : String(cfg.hemmingwayApiKey || '');
    if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
    const t0 = nowFn();
    let res;
    try {
      res = await fetchFn(endpoint, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (e) {
      const err = new Error('hemmingway_unreachable');
      err.status = 503;
      throw err;
    }
    let body = {};
    try { body = await res.json(); } catch (e) { body = {}; }
    if (!res.ok) {
      const err = new Error('hemmingway_http_' + res.status);
      err.status = res.status >= 400 && res.status < 600 ? res.status : 502;
      throw err;
    }
    const choice = body && Array.isArray(body.choices) ? body.choices[0] : null;
    const message = choice && choice.message ? choice.message : {};
    const split = splitReasoning(message);
    return {
      ok: true,
      text: split.text,
      thinking: split.thinking,
      license: license,
      modelTarget: modelTarget,
      model: served,
      mode: mode,
      thinkingLevel: thinkingLevel,
      temperature: temperature,
      maxTokens: maxTokens,
      durationMs: nowFn() - t0,
      finishReason: (choice && choice.finish_reason) || ''
    };
  }

  return {
    write: write,
    probeHealth: probeHealth,
    isConfigured: isConfigured,
    clampTemperature: clampTemperature,
    normaliseThinkingLevel: normaliseThinkingLevel,
    stripThinkBlocks: stripThinkBlocks,
    splitReasoning: splitReasoning
  };
}

module.exports = {
  createHemmingwayWriter: createHemmingwayWriter,
  clampTemperature: clampTemperature,
  normaliseThinkingLevel: normaliseThinkingLevel,
  normaliseMode: normaliseMode,
  normaliseModelTarget: normaliseModelTarget,
  stripThinkBlocks: stripThinkBlocks,
  extractThinkBlocks: extractThinkBlocks,
  buildSystemPrompt: buildSystemPrompt,
  buildUserPrompt: buildUserPrompt
};
