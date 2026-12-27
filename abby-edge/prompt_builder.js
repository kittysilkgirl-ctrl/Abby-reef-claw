'use strict';

const PROVIDER_CHAIN = ['qwen', 'grok', 'gemini'];
const MODES = ['image', 'film'];
const TARGETS = ['grok-image', 'grok-video', 'seedance', 'general'];
const BRIEF_MAX = 8000;
const PROMPT_MAX = 12000;
const NOTES_MAX = 4000;
const TITLE_MAX = 160;

const SECRET_PATTERNS = [
  /AIza[0-9A-Za-z_-]{20,}/g,
  /xai-[0-9A-Za-z_-]{16,}/g,
  /\bsk-(?!test-)[0-9A-Za-z_-]{20,}/g,
  /ya29\.[0-9A-Za-z._-]{20,}/g,
  /\bgh[pousr]_[0-9A-Za-z]{20,}/g
];

function stripControlAndSecrets(text) {
  let out = String(text || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ');
  SECRET_PATTERNS.forEach(function (re) {
    out = out.replace(re, ' ');
  });
  return out.replace(/\s+/g, ' ').trim();
}

function clip(text, maxLen) {
  const s = String(text || '');
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 1)).trim() + '…';
}

function extractJsonObject(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch (e) {
    return null;
  }
}

function normaliseMode(raw) {
  const s = String(raw || 'image').trim().toLowerCase();
  if (s === 'video' || s === 'film / video' || s === 'film/video') return 'film';
  return MODES.indexOf(s) !== -1 ? s : '';
}

function normaliseTarget(raw, mode) {
  const s = String(raw || '').trim().toLowerCase().replace(/_/g, '-');
  if (TARGETS.indexOf(s) !== -1) return s;
  if (mode === 'film') return 'grok-video';
  return 'grok-image';
}

function normaliseProvider(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || s === 'auto' || s === 'default' || s === 'qwen-first') return 'qwen';
  if (s === 'qwen' || s === 'grok' || s === 'gemini') return s;
  return '';
}

function resolveProviderChain(preferred, explicitOverride) {
  const start = normaliseProvider(preferred) || 'qwen';
  if (explicitOverride && start !== 'qwen') return [start];
  const idx = PROVIDER_CHAIN.indexOf(start);
  if (idx <= 0) return PROVIDER_CHAIN.slice();
  return PROVIDER_CHAIN.slice(idx).concat(PROVIDER_CHAIN.slice(0, idx));
}

function defaultTargetForMode(mode) {
  return mode === 'film' ? 'grok-video' : 'grok-image';
}

function coerceBool(raw) {
  return raw === true || raw === 'true' || raw === 1 || raw === '1';
}

function validateBuildRequest(parsed) {
  const src = parsed && typeof parsed === 'object' ? parsed : {};
  const mode = normaliseMode(src.mode);
  if (!mode) return { ok: false, error: 'invalid_mode' };
  const target = normaliseTarget(src.target, mode);
  if (mode === 'image' && (target === 'grok-video' || target === 'seedance')) {
    return { ok: false, error: 'target_mode_mismatch' };
  }
  if (mode === 'film' && target === 'grok-image') {
    return { ok: false, error: 'target_mode_mismatch' };
  }
  const brief = clip(stripControlAndSecrets(src.brief || src.idea || src.prompt || ''), BRIEF_MAX);
  const previousPrompt = clip(String(src.previousPrompt || '').trim(), PROMPT_MAX);
  const refinementInstruction = clip(stripControlAndSecrets(src.refinementInstruction || src.refine || ''), BRIEF_MAX);
  if (!brief && !(previousPrompt && refinementInstruction)) {
    return { ok: false, error: 'brief_required' };
  }
  const requested = src.provider || src.modelOverride || src.engine;
  let provider = 'qwen';
  let explicitOverride = false;
  if (requested !== undefined && requested !== null && String(requested).trim()) {
    const normalised = normaliseProvider(requested);
    if (!normalised) return { ok: false, error: 'invalid_provider' };
    provider = normalised;
    explicitOverride = normalised !== 'qwen';
  }
  return {
    ok: true,
    mode: mode,
    target: target,
    brief: brief,
    previousPrompt: previousPrompt,
    refinementInstruction: refinementInstruction,
    style: clip(stripControlAndSecrets(src.style || ''), 240),
    mood: clip(stripControlAndSecrets(src.mood || ''), 240),
    aspectRatio: clip(stripControlAndSecrets(src.aspectRatio || src.aspect_ratio || ''), 32),
    durationSec: (function () {
      const n = Number(src.durationSec || src.duration || 0);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return Math.max(1, Math.min(30, Math.round(n)));
    })(),
    traumaInformed: coerceBool(src.traumaInformed),
    provider: provider,
    explicitOverride: explicitOverride,
    iterative: Boolean(previousPrompt && refinementInstruction)
  };
}

function imageSystemPrompt() {
  return [
    'You are Abby Reef\'s Image Prompt Builder for SK.',
    'Write in British English.',
    'Expand rough notes into a rich, ready-to-use still-image prompt.',
    'Cover subject, framing and lens, lighting, colour palette, mood, aspect ratio, style, and negative constraints.',
    'If SK references her own photos, keep those exact people, pets, rooms, and objects. Never substitute generic lookalikes.',
    'Return JSON only with keys: title, prompt, negativePrompt, technicalNotes.',
    'Obey D-051: JSON only. No Markdown pipe tables, HTML tables, CSS grids, or ASCII box art.'
  ].join(' ');
}

function filmSystemPrompt(target, traumaInformed) {
  const lines = [
    'You are Abby Reef\'s Film Prompt Builder for SK.',
    'Write in British English.',
    'Expand rough notes into a rich moving-video prompt with real continuous motion and proper transitions.',
    'Never describe a slideshow, still montage, or Ken Burns pan over frozen frames.',
    'Include shot-by-shot camera movement, lighting continuity, pacing, and audible mid-range sound cues between 300 Hz and 2 kHz so the clip stays intelligible on Android phone speakers.',
    'Return JSON only with keys: title, prompt, negativePrompt, technicalNotes.',
    'Obey D-051: JSON only. No Markdown pipe tables, HTML tables, CSS grids, or ASCII box art.'
  ];
  if (target === 'seedance') {
    lines.push('Target is Seedance. Include loads of detailed, complex guidance: camera choreography, motion vectors, physics, texture, lighting continuity, and temporal stability.');
  } else if (target === 'grok-video') {
    lines.push('Target is Grok Video. Keep the prompt vivid, continuous, and generation-ready.');
  }
  if (traumaInformed) {
    lines.push('Trauma-informed gentle mode is ON: use gentle dissolves or dip-to-dark fades, soften luminance glare, forbid flashing or strobing, and keep a locked caption zone with calm readable placement.');
  }
  return lines.join(' ');
}

function buildSystemPrompt(req) {
  if (req.mode === 'film') return filmSystemPrompt(req.target, req.traumaInformed);
  return imageSystemPrompt();
}

function buildUserPrompt(req) {
  const lines = [
    'Mode: ' + req.mode,
    'Target: ' + req.target
  ];
  if (req.style) lines.push('Style: ' + req.style);
  if (req.mood) lines.push('Mood: ' + req.mood);
  if (req.aspectRatio) lines.push('Aspect ratio: ' + req.aspectRatio);
  if (req.durationSec) lines.push('Duration seconds: ' + String(req.durationSec));
  if (req.mode === 'film') {
    lines.push('Trauma-informed gentle mode: ' + (req.traumaInformed ? 'on' : 'off'));
  }
  if (req.iterative) {
    lines.push('This is an iterative refinement round.');
    lines.push('Previous prompt:');
    lines.push(req.previousPrompt);
    lines.push('Refinement instruction:');
    lines.push(req.refinementInstruction);
    if (req.brief) {
      lines.push('Original brief:');
      lines.push(req.brief);
    }
  } else {
    lines.push('Rough notes / brief:');
    lines.push(req.brief);
  }
  lines.push('If the brief mentions SK\'s own photos, keep those exact likenesses and do not invent generic lookalikes.');
  return lines.join('\n');
}

function parseBuiltPrompt(text, req) {
  const parsed = extractJsonObject(text);
  if (parsed && typeof parsed === 'object') {
    const prompt = clip(String(parsed.prompt || parsed.imagePrompt || parsed.videoPrompt || '').trim(), PROMPT_MAX);
    if (prompt) {
      return {
        title: clip(stripControlAndSecrets(parsed.title || defaultTitle(req)), TITLE_MAX),
        prompt: prompt,
        negativePrompt: clip(String(parsed.negativePrompt || parsed.negative || '').trim(), NOTES_MAX),
        technicalNotes: clip(String(parsed.technicalNotes || parsed.notes || '').trim(), NOTES_MAX)
      };
    }
  }
  const prose = clip(String(text || '').trim(), PROMPT_MAX);
  if (!prose) return null;
  return {
    title: defaultTitle(req),
    prompt: prose,
    negativePrompt: '',
    technicalNotes: ''
  };
}

function defaultTitle(req) {
  if (req.mode === 'film' && req.target === 'seedance') return 'Seedance film prompt';
  if (req.mode === 'film') return 'Film prompt';
  return 'Image prompt';
}

function localFallbackBuild(req) {
  const bits = [];
  if (req.iterative) {
    bits.push(req.previousPrompt);
    bits.push('Refinement: ' + req.refinementInstruction);
  } else {
    bits.push(req.brief);
  }
  if (req.style) bits.push('Style: ' + req.style + '.');
  if (req.mood) bits.push('Mood: ' + req.mood + '.');
  if (req.aspectRatio) bits.push('Aspect ratio: ' + req.aspectRatio + '.');
  if (req.mode === 'image') {
    bits.push('Ready-to-use still image. Describe subject, framing and lens, lighting, colour palette, mood, aspect ratio, style, and negative constraints.');
    bits.push('If this references SK\'s own photos, keep those exact likenesses and do not substitute generic lookalikes.');
    return {
      title: defaultTitle(req),
      prompt: bits.join(' '),
      negativePrompt: 'generic lookalikes, extra limbs, watermark, unreadable text, distorted faces',
      technicalNotes: 'Local fallback image prompt in British English. Prefer the live Qwen, Grok, or Gemini builder when available.'
    };
  }
  bits.push('Continuous moving video with real motion and proper transitions, never a slideshow.');
  bits.push('Shot-by-shot camera movement, lighting continuity, pacing, and audible mid-range sound cues from 300 Hz to 2 kHz for Android phone speakers.');
  if (req.durationSec) bits.push('Duration about ' + req.durationSec + ' seconds.');
  if (req.target === 'seedance') {
    bits.push('Seedance guidance: camera choreography, motion vectors, physics, texture, lighting continuity, and temporal stability.');
  }
  if (req.traumaInformed) {
    bits.push('Trauma-informed gentle mode: gentle dissolves or dip-to-dark fades, softened luminance glare, no flashing, locked caption zone.');
  }
  return {
    title: defaultTitle(req),
    prompt: bits.join(' '),
    negativePrompt: 'slideshow, frozen frames, jump cuts without transition, flashing lights, harsh strobing, muffled audio',
    technicalNotes: 'Local fallback film prompt in British English. Prefer the live Qwen, Grok, or Gemini builder when available.'
  };
}

function formatGrokBotBrief(payload) {
  const p = payload || {};
  const ts = p.timestamp || new Date().toISOString();
  return [
    'Grok Bot handoff — Abby Reef Prompt Builder',
    'Title: ' + String(p.title || 'Untitled prompt'),
    'Mode: ' + String(p.mode || ''),
    'Target: ' + String(p.target || ''),
    'Timestamp: ' + ts,
    '',
    'Prompt:',
    String(p.prompt || ''),
    '',
    'Negative prompt:',
    String(p.negativePrompt || '(none)'),
    '',
    'Technical notes:',
    String(p.technicalNotes || '(none)')
  ].join('\n');
}

function validateWebhookUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return { ok: false, error: 'empty' };
  let parsed;
  try {
    parsed = new URL(s);
  } catch (e) {
    return { ok: false, error: 'invalid_url' };
  }
  const host = String(parsed.hostname || '').toLowerCase();
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (parsed.protocol === 'https:') return { ok: true, url: parsed.toString() };
  if (parsed.protocol === 'http:' && loopback) return { ok: true, url: parsed.toString() };
  return { ok: false, error: 'webhook_url_rejected' };
}

function healthSnapshot(cfg) {
  const c = cfg || {};
  return {
    available: true,
    defaultProvider: 'qwen',
    failoverChain: PROVIDER_CHAIN.slice(),
    modes: MODES.slice(),
    targets: TARGETS.slice(),
    defaultModels: {
      qwen: c.qwenModel || 'qwen4-35b-a3b',
      grok: c.promptBuilderGrokModel || 'grok-3-mini',
      gemini: c.promptBuilderGeminiModel || 'gemini-2.5-flash-lite',
      geminiFallback: c.promptBuilderGeminiFallbackModel || 'gemini-2.5-flash'
    },
    grokBotWebhookConfigured: Boolean(c.grokBotWebhookUrl)
  };
}

function createPromptBuilder(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const nowFn = typeof d.nowFn === 'function' ? d.nowFn : Date.now;
  const invokeQwenRaw = d.invokeQwenRaw;
  const invokeGrokCall = d.invokeGrokCall;
  const invokeGeminiCall = d.invokeGeminiCall;
  const isQwenCircuitOpen = typeof d.isQwenCircuitOpen === 'function' ? d.isQwenCircuitOpen : function () { return false; };
  const fetchFn = typeof d.fetchFn === 'function' ? d.fetchFn : fetch;

  function timeoutMs() {
    const n = Number(cfg.promptBuilderTimeoutMs || cfg.llmTimeoutMs || 30000);
    return Number.isFinite(n) && n > 0 ? n : 30000;
  }

  function grokModel() {
    return cfg.promptBuilderGrokModel || 'grok-3-mini';
  }

  function geminiModels() {
    const primary = cfg.promptBuilderGeminiModel || 'gemini-2.5-flash-lite';
    const fallback = cfg.promptBuilderGeminiFallbackModel || 'gemini-2.5-flash';
    return primary === fallback ? [primary] : [primary, fallback];
  }

  async function callProvider(provider, systemPrompt, userPrompt, correlationId) {
    const tMs = timeoutMs();
    if (provider === 'qwen') {
      if (typeof invokeQwenRaw !== 'function') return { ok: false, error: 'qwen_unwired' };
      if (isQwenCircuitOpen()) return { ok: false, error: 'qwen_circuit_open', model: cfg.qwenModel };
      const res = await invokeQwenRaw(userPrompt, 2048, tMs, correlationId, 0.4, 0.9, {
        systemInstruction: systemPrompt,
        model: cfg.qwenModel
      });
      if (!res || !res.ok) {
        return { ok: false, error: (res && res.error) || 'qwen_failed', model: (res && res.model) || cfg.qwenModel };
      }
      return { ok: true, text: res.reply || res.text || '', model: res.model || cfg.qwenModel };
    }
    if (provider === 'grok') {
      if (typeof invokeGrokCall !== 'function') return { ok: false, error: 'grok_unwired' };
      const res = await invokeGrokCall({
        prompt: userPrompt,
        maxTokens: 2048,
        timeoutMs: tMs,
        correlationId: correlationId,
        model: grokModel(),
        systemInstruction: systemPrompt,
        webSearch: false
      });
      if (!res || !res.ok) {
        return { ok: false, error: (res && res.error) || 'grok_failed', model: (res && res.model) || grokModel() };
      }
      return { ok: true, text: res.text || res.reply || '', model: res.model || grokModel() };
    }
    if (provider === 'gemini') {
      if (typeof invokeGeminiCall !== 'function') return { ok: false, error: 'gemini_unwired' };
      const models = geminiModels();
      let lastError = 'gemini_failed';
      let lastModel = models[0];
      for (let i = 0; i < models.length; i += 1) {
        lastModel = models[i];
        const res = await invokeGeminiCall({
          prompt: userPrompt,
          maxTokens: 2048,
          timeoutMs: tMs,
          correlationId: correlationId,
          temperature: 0.4,
          responseMimeType: 'application/json',
          model: lastModel,
          systemInstruction: systemPrompt,
          webSearch: false,
          geminiApiMode: 'generateContent'
        });
        if (res && res.ok) {
          return { ok: true, text: res.text || '', model: res.model || lastModel };
        }
        lastError = (res && res.error) || 'gemini_failed';
      }
      return { ok: false, error: lastError, model: lastModel };
    }
    return { ok: false, error: 'unknown_provider' };
  }

  async function buildPrompt(parsed, correlationId) {
    const checked = validateBuildRequest(parsed);
    if (!checked.ok) return checked;
    const systemPrompt = buildSystemPrompt(checked);
    const userPrompt = buildUserPrompt(checked);
    const chain = resolveProviderChain(checked.provider, checked.explicitOverride);
    const attempts = [];
    let failoverReason = '';

    for (let i = 0; i < chain.length; i += 1) {
      const provider = chain[i];
      try {
        const res = await callProvider(provider, systemPrompt, userPrompt, correlationId);
        attempts.push({
          provider: provider,
          ok: Boolean(res && res.ok),
          error: res && res.error ? String(res.error) : '',
          model: (res && res.model) || ''
        });
        if (!res || !res.ok) {
          if (!failoverReason) failoverReason = provider + ':' + String((res && res.error) || 'failed');
          continue;
        }
        const built = parseBuiltPrompt(res.text, checked);
        if (!built) {
          attempts[attempts.length - 1].ok = false;
          attempts[attempts.length - 1].error = 'empty_or_unparseable';
          if (!failoverReason) failoverReason = provider + ':empty_or_unparseable';
          continue;
        }
        const usedFailover = i > 0;
        return {
          ok: true,
          title: built.title,
          mode: checked.mode,
          target: checked.target,
          prompt: built.prompt,
          negativePrompt: built.negativePrompt,
          technicalNotes: built.technicalNotes,
          traumaInformed: checked.traumaInformed,
          iterative: checked.iterative,
          provider: provider,
          model: res.model || '',
          usedFailover: usedFailover,
          failoverReason: usedFailover ? failoverReason : '',
          attempts: attempts
        };
      } catch (e) {
        const err = String((e && e.message) || 'provider_error');
        attempts.push({ provider: provider, ok: false, error: err, model: '' });
        if (!failoverReason) failoverReason = provider + ':' + err;
      }
    }

    const local = localFallbackBuild(checked);
    return {
      ok: true,
      title: local.title,
      mode: checked.mode,
      target: checked.target,
      prompt: local.prompt,
      negativePrompt: local.negativePrompt,
      technicalNotes: local.technicalNotes,
      traumaInformed: checked.traumaInformed,
      iterative: checked.iterative,
      provider: 'local',
      model: 'deterministic-fallback',
      usedFailover: true,
      failoverReason: failoverReason || 'all_providers_unavailable',
      attempts: attempts
    };
  }

  function buildHandoffPayload(parsed) {
    const src = parsed && typeof parsed === 'object' ? parsed : {};
    const prompt = clip(String(src.prompt || '').trim(), PROMPT_MAX);
    if (!prompt) return { ok: false, error: 'prompt_required' };
    const mode = normaliseMode(src.mode) || 'image';
    const target = normaliseTarget(src.target, mode);
    const timestamp = new Date(nowFn()).toISOString();
    const payload = {
      title: clip(stripControlAndSecrets(src.title || defaultTitle({ mode: mode, target: target })), TITLE_MAX),
      mode: mode,
      target: target,
      prompt: prompt,
      negativePrompt: clip(String(src.negativePrompt || '').trim(), NOTES_MAX),
      technicalNotes: clip(String(src.technicalNotes || '').trim(), NOTES_MAX),
      timestamp: timestamp
    };
    payload.formattedBrief = formatGrokBotBrief(payload);
    return { ok: true, payload: payload };
  }

  async function sendToGrokBot(parsed) {
    const built = buildHandoffPayload(parsed);
    if (!built.ok) return built;
    const payload = built.payload;
    const webhook = validateWebhookUrl(cfg.grokBotWebhookUrl || '');
    if (!webhook.ok) {
      return {
        ok: true,
        relayed: false,
        reason: 'no_webhook_configured',
        formattedBrief: payload.formattedBrief,
        title: payload.title,
        mode: payload.mode,
        target: payload.target,
        prompt: payload.prompt,
        negativePrompt: payload.negativePrompt,
        technicalNotes: payload.technicalNotes,
        timestamp: payload.timestamp
      };
    }
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.grokBotWebhookToken) headers.Authorization = 'Bearer ' + cfg.grokBotWebhookToken;
    try {
      const res = await fetchFn(webhook.url, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify({
          title: payload.title,
          mode: payload.mode,
          target: payload.target,
          prompt: payload.prompt,
          negativePrompt: payload.negativePrompt,
          technicalNotes: payload.technicalNotes,
          timestamp: payload.timestamp,
          formattedBrief: payload.formattedBrief
        }),
        signal: AbortSignal.timeout(Number(cfg.promptBuilderWebhookTimeoutMs || 8000))
      });
      if (!res || res.status < 200 || res.status >= 300) {
        return {
          ok: false,
          relayed: false,
          reason: 'webhook_http_' + String((res && res.status) || 'error'),
          formattedBrief: payload.formattedBrief,
          title: payload.title,
          mode: payload.mode,
          target: payload.target,
          prompt: payload.prompt,
          negativePrompt: payload.negativePrompt,
          technicalNotes: payload.technicalNotes,
          timestamp: payload.timestamp
        };
      }
      return {
        ok: true,
        relayed: true,
        formattedBrief: payload.formattedBrief,
        title: payload.title,
        mode: payload.mode,
        target: payload.target,
        prompt: payload.prompt,
        negativePrompt: payload.negativePrompt,
        technicalNotes: payload.technicalNotes,
        timestamp: payload.timestamp
      };
    } catch (e) {
      return {
        ok: false,
        relayed: false,
        reason: 'webhook_unreachable',
        formattedBrief: payload.formattedBrief,
        title: payload.title,
        mode: payload.mode,
        target: payload.target,
        prompt: payload.prompt,
        negativePrompt: payload.negativePrompt,
        technicalNotes: payload.technicalNotes,
        timestamp: payload.timestamp
      };
    }
  }

  return {
    buildPrompt: buildPrompt,
    sendToGrokBot: sendToGrokBot,
    buildHandoffPayload: buildHandoffPayload,
    healthSnapshot: function () { return healthSnapshot(cfg); }
  };
}

module.exports = {
  PROVIDER_CHAIN: PROVIDER_CHAIN,
  MODES: MODES,
  TARGETS: TARGETS,
  resolveProviderChain: resolveProviderChain,
  extractJsonObject: extractJsonObject,
  validateBuildRequest: validateBuildRequest,
  buildSystemPrompt: buildSystemPrompt,
  buildUserPrompt: buildUserPrompt,
  parseBuiltPrompt: parseBuiltPrompt,
  localFallbackBuild: localFallbackBuild,
  formatGrokBotBrief: formatGrokBotBrief,
  validateWebhookUrl: validateWebhookUrl,
  healthSnapshot: healthSnapshot,
  createPromptBuilder: createPromptBuilder
};
