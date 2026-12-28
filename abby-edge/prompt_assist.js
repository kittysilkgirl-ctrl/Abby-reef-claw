'use strict';

const PRESETS = {
  draft: { width: 832, height: 480, frames: 49, steps: 8 },
  master: { width: 1280, height: 720, frames: 81, steps: 20 }
};

const IMAGE_PRESETS = {
  draft: { width: 832, height: 480, frames: 5, steps: 8 },
  master: { width: 1280, height: 720, frames: 5, steps: 20 }
};

const DEFAULT_NEGATIVE = 'blurry, watermark, extra limbs, deformed anatomy, jitter, flicker, text overlay, low quality';

function normaliseMode(raw) {
  const mode = String(raw || '').trim().toLowerCase();
  if (mode === 't2v' || mode === 'i2v' || mode === 'image') return mode;
  return '';
}

function presetFor(mode, preset) {
  const key = preset === 'master' ? 'master' : 'draft';
  const table = mode === 'image' ? IMAGE_PRESETS : PRESETS;
  return Object.assign({ preset: key }, table[key]);
}

function buildSystemPrompt(mode) {
  const shared = [
    'You are the Abby Reef Prompt Director for Wan 2.2 on a private ComfyUI box.',
    'Reply in British English.',
    'Always return a JSON object with keys reply and ready_command.',
    'ready_command must include mode, preset, prompt, negative_prompt, width, height, frames, and steps.',
    'preset is draft unless SK asks for master.',
    'Never call or mention external image or video billing APIs.',
    'Never invent personal facts.'
  ];
  if (mode === 'i2v') {
    shared.push('Wan 2.2 I2V rule: do NOT re-describe static details already visible in the reference image.');
    shared.push('The prompt must contain only Subject + One Action + Explicit Camera Move (or static camera) + Pace/Mood.');
  } else if (mode === 'image') {
    shared.push('Still-image rule: describe subject, scene, lighting, colour tone, and style. Keep motion language out.');
  } else {
    shared.push('Wan 2.2 T2V rule: structure the prompt cleanly in this order: Subject, Scene, Single Continuous Motion, Shot Size + Angle + One Camera Move, Lighting + Colour Tone, Style.');
    shared.push('Demand one continuous motion, never a slideshow.');
  }
  return shared.join(' ');
}

function extractJsonObject(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {}
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch (e2) {
    return null;
  }
}

function deterministicPrompt(mode, userIdea, currentPrompt) {
  const idea = String(currentPrompt || userIdea || '').trim() || 'A quiet scene';
  if (mode === 'i2v') {
    return idea + '. One continuous action. Camera holds static unless a single move is named. Pace is calm.';
  }
  if (mode === 'image') {
    return 'Subject: ' + idea + '. Scene as described. Lighting is natural. Colour tone is muted. Style is photographic.';
  }
  return [
    'Subject: ' + idea,
    'Scene: as described by SK',
    'Single Continuous Motion: one unbroken action',
    'Shot Size + Angle + One Camera Move: medium shot, eye level, slow push-in',
    'Lighting + Colour Tone: natural light, muted colour',
    'Style: cinematic photographic'
  ].join('. ');
}

function buildReadyCommand(mode, parsed, fallbackPrompt) {
  const src = parsed && typeof parsed === 'object' ? parsed : {};
  const presetName = src.preset === 'master' ? 'master' : 'draft';
  const dims = presetFor(mode, presetName);
  const prompt = String(src.prompt || fallbackPrompt || '').trim() || fallbackPrompt;
  const negative = String(src.negative_prompt || src.negativePrompt || DEFAULT_NEGATIVE).trim() || DEFAULT_NEGATIVE;
  return {
    mode: mode,
    preset: dims.preset,
    prompt: prompt,
    negative_prompt: negative,
    width: Number(src.width) > 0 ? Number(src.width) : dims.width,
    height: Number(src.height) > 0 ? Number(src.height) : dims.height,
    frames: Number(src.frames) > 0 ? Number(src.frames) : dims.frames,
    steps: Number(src.steps) > 0 ? Number(src.steps) : dims.steps
  };
}

function historyBlock(history) {
  if (!Array.isArray(history) || !history.length) return '';
  return history.slice(-12).map(function (turn) {
    const role = String((turn && turn.role) || 'user');
    const content = String((turn && turn.content) || '').slice(0, 2000);
    return role + ': ' + content;
  }).join('\n');
}

function createPromptAssist(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const invokeQwenRaw = d.invokeQwenRaw;
  const isQwenCircuitOpen = typeof d.isQwenCircuitOpen === 'function' ? d.isQwenCircuitOpen : function () { return false; };

  async function assist(parsed, correlationId) {
    const body = parsed || {};
    const mode = normaliseMode(body.mode);
    if (!mode) return { ok: false, error: 'mode_invalid' };
    const userIdea = String(body.user_idea || body.userIdea || '').trim();
    if (!userIdea && !String(body.current_prompt || '').trim()) {
      return { ok: false, error: 'user_idea_required' };
    }
    const currentPrompt = String(body.current_prompt || body.currentPrompt || '').trim();
    const fallbackPrompt = deterministicPrompt(mode, userIdea, currentPrompt);
    const fallback = {
      ok: true,
      reply: 'Qwen is offline, so this is a deterministic Wan prompt built from your notes. Edit it before sending to the render box.',
      ready_command: buildReadyCommand(mode, { preset: 'draft', prompt: fallbackPrompt }, fallbackPrompt),
      provider: 'deterministic',
      qwenOnline: false
    };

    if (typeof invokeQwenRaw !== 'function' || isQwenCircuitOpen()) {
      return fallback;
    }

    const userBits = [
      'Mode: ' + mode,
      'SK idea: ' + (userIdea || '(none)'),
      currentPrompt ? ('Current prompt: ' + currentPrompt) : '',
      historyBlock(body.history) ? ('History:\n' + historyBlock(body.history)) : '',
      'Return JSON only: {"reply":"...","ready_command":{"mode":"' + mode + '","preset":"draft","prompt":"...","negative_prompt":"...","width":832,"height":480,"frames":49,"steps":8}}'
    ].filter(Boolean);

    const timeoutMs = Number(cfg.promptAssistTimeoutMs || cfg.llmTimeoutMs || 30000);
    const res = await invokeQwenRaw(userBits.join('\n'), 2048, timeoutMs, correlationId, 0.4, 0.9, {
      systemInstruction: buildSystemPrompt(mode),
      model: cfg.qwenModel
    });
    if (!res || !res.ok) {
      fallback.qwenError = (res && res.error) || 'qwen_failed';
      return fallback;
    }
    const parsedJson = extractJsonObject(res.reply || res.text || '');
    const readySrc = parsedJson && parsedJson.ready_command && typeof parsedJson.ready_command === 'object'
      ? parsedJson.ready_command
      : {};
    const reply = String((parsedJson && parsedJson.reply) || res.reply || '').trim()
      || 'Here is a Wan prompt built from your notes.';
    const promptText = String(readySrc.prompt || fallbackPrompt).trim() || fallbackPrompt;
    return {
      ok: true,
      reply: reply,
      ready_command: buildReadyCommand(mode, Object.assign({ prompt: promptText }, readySrc), promptText),
      provider: 'qwen',
      model: res.model || cfg.qwenModel,
      qwenOnline: true
    };
  }

  return {
    assist: assist,
    buildSystemPrompt: buildSystemPrompt,
    presetFor: presetFor
  };
}

module.exports = {
  PRESETS: PRESETS,
  IMAGE_PRESETS: IMAGE_PRESETS,
  DEFAULT_NEGATIVE: DEFAULT_NEGATIVE,
  normaliseMode: normaliseMode,
  presetFor: presetFor,
  buildSystemPrompt: buildSystemPrompt,
  extractJsonObject: extractJsonObject,
  deterministicPrompt: deterministicPrompt,
  buildReadyCommand: buildReadyCommand,
  createPromptAssist: createPromptAssist
};
