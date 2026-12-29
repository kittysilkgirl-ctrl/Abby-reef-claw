'use strict';

const { loadDisplayedSubjectFactRows, deriveSubjectKeysFromQuery, dedupeFactLines } = require('./displayed_facts.js');

const PROVIDER_CHAIN = ['qwen', 'grok', 'gemini'];
const FACT_MAX = 24;
const LIST_ITEM_MAX = 16;
const ITEM_CHARS = 280;
const EXTRACT_PROMPT_MAX = 4000;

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

function uniquePush(list, seen, value) {
  const v = clip(stripControlAndSecrets(value), ITEM_CHARS);
  if (!v) return;
  const key = v.toLowerCase();
  if (seen[key]) return;
  seen[key] = true;
  list.push(v);
}

function asStringList(raw, limit) {
  const out = [];
  const seen = {};
  (Array.isArray(raw) ? raw : []).forEach(function (item) {
    uniquePush(out, seen, item);
  });
  return out.slice(0, limit || LIST_ITEM_MAX);
}

function resolveProviderChain(preferred) {
  const start = String(preferred || 'qwen').trim().toLowerCase();
  const idx = PROVIDER_CHAIN.indexOf(start);
  if (idx <= 0) return PROVIDER_CHAIN.slice();
  return PROVIDER_CHAIN.slice(idx).concat(PROVIDER_CHAIN.slice(0, idx));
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

function normalizeExtraction(parsed) {
  const src = parsed && typeof parsed === 'object' ? parsed : {};
  return {
    userFacts: asStringList(src.userFacts, LIST_ITEM_MAX),
    entities: asStringList(src.entities, LIST_ITEM_MAX),
    claimsToVerify: asStringList(src.claimsToVerify, LIST_ITEM_MAX),
    searchHints: asStringList(src.searchHints, LIST_ITEM_MAX)
  };
}

function extractionLooksValid(extracted) {
  if (!extracted) return false;
  return extracted.userFacts.length + extracted.entities.length +
    extracted.claimsToVerify.length + extracted.searchHints.length > 0;
}

function deterministicExtract(prompt) {
  const text = stripControlAndSecrets(prompt);
  const userFacts = [];
  const entities = [];
  const claimsToVerify = [];
  const searchHints = [];
  const seenFacts = {};
  const seenEnt = {};
  const seenClaims = {};
  const seenHints = {};

  const stated = text.match(/\b(?:I(?:'m| am)|my name is|I live in|I use|I sell|I make)\b[^.!?]{3,160}/gi) || [];
  stated.forEach(function (s) { uniquePush(userFacts, seenFacts, s); });

  const named = text.match(/\b[A-Z][A-Za-z0-9.+-]{1,}(?:\s+[A-Z][A-Za-z0-9.+-]{1,}){0,3}\b/g) || [];
  named.forEach(function (n) { uniquePush(entities, seenEnt, n); });

  if (/\?/.test(text) || /\b(?:verify|check|is|are|does|did|who|what|where|when)\b/i.test(text)) {
    uniquePush(claimsToVerify, seenClaims, clip(text, 180));
  }
  uniquePush(searchHints, seenHints, clip(text, 120));
  entities.slice(0, 4).forEach(function (e) { uniquePush(searchHints, seenHints, e); });

  return {
    userFacts: userFacts.slice(0, LIST_ITEM_MAX),
    entities: entities.slice(0, LIST_ITEM_MAX),
    claimsToVerify: claimsToVerify.slice(0, LIST_ITEM_MAX),
    searchHints: searchHints.slice(0, LIST_ITEM_MAX)
  };
}

function buildExtractPrompt(userPrompt) {
  return clip([
    'Extract a strict JSON object from the user prompt. Return JSON only.',
    'Keys: userFacts (string array of facts the user stated as true), entities (string array), claimsToVerify (string array), searchHints (string array).',
    'Never invent facts that the user did not state. Never include secrets.',
    'Obey D-051: JSON only. No Markdown pipe tables, HTML tables, CSS grids, or ASCII box art.',
    '',
    'User prompt:',
    stripControlAndSecrets(userPrompt)
  ].join('\n'), EXTRACT_PROMPT_MAX);
}

function factsFromReefRows(rows) {
  const out = [];
  const seen = {};
  (Array.isArray(rows) ? rows : []).forEach(function (row) {
    if (!row || typeof row !== 'object') return;
    if (row.facet && row.facet !== 'subject_fact') return;
    if (row.quarantined === true) return;
    const subject = stripControlAndSecrets(row.subject || '');
    const facts = Array.isArray(row.facts) ? row.facts : [];
    facts.forEach(function (fact) {
      const line = subject ? (subject + ': ' + fact) : String(fact || '');
      uniquePush(out, seen, line);
    });
    if (!facts.length && subject) uniquePush(out, seen, subject);
  });
  return out;
}

function mergeShapedFactList(reefFacts, userFacts) {
  const out = [];
  const seen = {};
  asStringList(reefFacts, FACT_MAX).forEach(function (f) { uniquePush(out, seen, f); });
  asStringList(userFacts, FACT_MAX).forEach(function (f) { uniquePush(out, seen, f); });
  return out.slice(0, FACT_MAX);
}

function formatShapedFactBlock(shapedFactList) {
  const list = Array.isArray(shapedFactList) ? shapedFactList : [];
  if (!list.length) {
    return 'VERIFIED FACTS (shapedFactList): none loaded. Treat any claim not backed by a live verified source as unverified.';
  }
  return [
    'VERIFIED FACTS (shapedFactList — treat as ground truth; never contradict):'
  ].concat(list.map(function (f) { return '- ' + f; })).join('\n');
}

function injectShapedFactsIntoPrompt(prompt, shapedFactList) {
  const block = formatShapedFactBlock(shapedFactList);
  const body = String(prompt || '');
  if (body.indexOf('VERIFIED FACTS (shapedFactList') !== -1) return body;
  return block + '\n\n' + body;
}

function compactPreQuery(pre) {
  const p = pre || {};
  return {
    ran: p.ran === true,
    provider: String(p.provider || ''),
    model: String(p.model || ''),
    shapedFactList: Array.isArray(p.shapedFactList) ? p.shapedFactList.slice(0, FACT_MAX) : [],
    extractedFacts: Array.isArray(p.extractedFacts) ? p.extractedFacts.slice(0, LIST_ITEM_MAX) : [],
    entities: Array.isArray(p.entities) ? p.entities.slice(0, LIST_ITEM_MAX) : [],
    durationMs: Number(p.durationMs || 0)
  };
}

function createPrequeryFacts(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const nowFn = typeof d.nowFn === 'function' ? d.nowFn : Date.now;
  const emitSseEvent = typeof d.emitSseEvent === 'function' ? d.emitSseEvent : function () {};
  const invokeQwenRaw = d.invokeQwenRaw;
  const invokeGrokCall = d.invokeGrokCall;
  const invokeGeminiCall = d.invokeGeminiCall;
  const surrealQuery = d.surrealQuery;
  const isQwenCircuitOpen = typeof d.isQwenCircuitOpen === 'function' ? d.isQwenCircuitOpen : function () { return false; };
  const logFn = typeof d.logFn === 'function' ? d.logFn : function () {};
  const retrieveShapedFacts = typeof d.retrieveShapedFacts === 'function' ? d.retrieveShapedFacts : null;
  const loadActiveSubjectFacts = typeof d.loadActiveSubjectFacts === 'function' ? d.loadActiveSubjectFacts : null;
  const isQwenReady = typeof d.isQwenReady === 'function' ? d.isQwenReady : null;

  function timeoutMs() {
    const n = Number(cfg.prequeryTimeoutMs || 5000);
    return Number.isFinite(n) && n > 0 ? n : 5000;
  }

  async function callProvider(provider, prompt, correlationId) {
    const tMs = timeoutMs();
    if (provider === 'qwen') {
      if (typeof invokeQwenRaw !== 'function') return { ok: false, error: 'qwen_unwired' };
      if (isQwenCircuitOpen()) return { ok: false, error: 'qwen_circuit_open' };
      if (isQwenReady && !(await isQwenReady())) return { ok: false, error: 'qwen_asleep' };
      const res = await invokeQwenRaw(prompt, 512, tMs, correlationId, 0.1, 0.9, {
        systemInstruction: 'Return strict JSON only. Never invent facts.',
        model: cfg.qwenModel
      });
      if (!res || !res.ok) return { ok: false, error: (res && res.error) || 'qwen_failed', model: (res && res.model) || cfg.qwenModel };
      return { ok: true, text: res.reply || res.text || '', model: res.model || cfg.qwenModel };
    }
    if (provider === 'grok') {
      if (typeof invokeGrokCall !== 'function') return { ok: false, error: 'grok_unwired' };
      const res = await invokeGrokCall({
        prompt: prompt,
        maxTokens: 512,
        timeoutMs: tMs,
        correlationId: correlationId,
        model: cfg.prequeryGrokModel || 'grok-3-mini',
        systemInstruction: 'Return strict JSON only. Never invent facts.',
        webSearch: false
      });
      if (!res || !res.ok) return { ok: false, error: (res && res.error) || 'grok_failed', model: (res && res.model) || cfg.prequeryGrokModel };
      return { ok: true, text: res.text || res.reply || '', model: res.model || cfg.prequeryGrokModel };
    }
    if (provider === 'gemini') {
      if (typeof invokeGeminiCall !== 'function') return { ok: false, error: 'gemini_unwired' };
      const res = await invokeGeminiCall({
        prompt: prompt,
        maxTokens: 512,
        timeoutMs: tMs,
        correlationId: correlationId,
        temperature: 0.1,
        responseMimeType: 'application/json',
        model: cfg.prequeryModel || 'gemini-2.5-flash-lite',
        systemInstruction: 'Return strict JSON only. Never invent facts.',
        webSearch: false,
        geminiApiMode: 'generateContent'
      });
      if (!res || !res.ok) return { ok: false, error: (res && res.error) || 'gemini_failed', model: (res && res.model) || cfg.prequeryModel };
      return { ok: true, text: res.text || '', model: res.model || cfg.prequeryModel };
    }
    return { ok: false, error: 'unknown_provider' };
  }

  async function extractWithFailover(userPrompt, correlationId, opts) {
    const o = opts || {};
    if (o.fastWhenQwenAsleep === true && isQwenReady && !(await isQwenReady())) {
      return {
        provider: 'deterministic',
        model: '',
        extracted: deterministicExtract(userPrompt),
        attempts: [{ provider: 'qwen', ok: false, error: 'qwen_asleep' }],
        fallbackUsed: true
      };
    }
    const chain = resolveProviderChain(cfg.prequeryProvider || 'qwen');
    const prompt = buildExtractPrompt(userPrompt);
    const attempts = [];
    for (let i = 0; i < chain.length; i += 1) {
      const provider = chain[i];
      try {
        const res = await callProvider(provider, prompt, correlationId);
        attempts.push({ provider: provider, ok: Boolean(res && res.ok), error: res && res.error });
        if (!res || !res.ok) continue;
        const parsed = extractJsonObject(res.text);
        const extracted = normalizeExtraction(parsed);
        if (!parsed || !extractionLooksValid(extracted)) {
          attempts[attempts.length - 1].error = 'invalid_json';
          continue;
        }
        return {
          provider: provider,
          model: res.model || '',
          extracted: extracted,
          attempts: attempts,
          fallbackUsed: i > 0
        };
      } catch (e) {
        attempts.push({ provider: provider, ok: false, error: String((e && e.message) || 'provider_error') });
      }
    }
    return {
      provider: 'deterministic',
      model: '',
      extracted: deterministicExtract(userPrompt),
      attempts: attempts,
      fallbackUsed: true
    };
  }

  async function loadReefSubjectFacts(queryText) {
    if (retrieveShapedFacts) {
      try {
        const retrieved = await retrieveShapedFacts(queryText || '');
        return {
          facts: Array.isArray(retrieved && retrieved.shapedFactList) ? retrieved.shapedFactList : [],
          retrievalMode: (retrieved && retrieved.retrievalMode) || 'matched'
        };
      } catch (e) {
        return { facts: [], retrievalMode: 'pinned_fallback' };
      }
    }
    if (typeof surrealQuery !== 'function' && !loadActiveSubjectFacts) return { facts: [], retrievalMode: 'matched' };
    if (!deriveSubjectKeysFromQuery(queryText).length) return { facts: [], retrievalMode: 'no_subject_keys' };
    try {
      const rows = await loadDisplayedSubjectFactRows({
        cfg: cfg,
        surrealQuery: surrealQuery,
        loadActiveSubjectFacts: loadActiveSubjectFacts,
        queryText: queryText
      });
      return { facts: dedupeFactLines(factsFromReefRows(rows)), retrievalMode: rows.length ? 'matched' : 'no_match' };
    } catch (e) {
      return { facts: [], retrievalMode: 'unavailable' };
    }
  }

  async function runPreQuery(args) {
    const a = args || {};
    const t0 = nowFn();
    if (a.skipPreQuery === true) {
      return {
        ran: false,
        reason: 'skip_requested',
        provider: '',
        model: '',
        shapedFactList: [],
        extractedFacts: [],
        entities: [],
        claimsToVerify: [],
        searchHints: [],
        durationMs: 0
      };
    }

    const packs = await Promise.all([
      extractWithFailover(a.userPrompt || '', a.correlationId || '', { fastWhenQwenAsleep: a.fastWhenQwenAsleep === true }),
      loadReefSubjectFacts(a.userPrompt || '')
    ]);
    const extractedPack = packs[0];
    const reefPack = packs[1];
    const reefFacts = Array.isArray(reefPack.facts) ? reefPack.facts : [];
    const extracted = extractedPack.extracted || deterministicExtract(a.userPrompt || '');
    const shapedFactList = dedupeFactLines(mergeShapedFactList(reefFacts, extracted.userFacts));
    logFn({
      msg: 'reef.shaped_facts',
      shapedFactListLength: shapedFactList.length,
      retrievalMode: reefPack.retrievalMode || 'matched'
    });
    const result = {
      ran: true,
      provider: extractedPack.provider,
      model: extractedPack.model || '',
      shapedFactList: shapedFactList,
      extractedFacts: extracted.userFacts.slice(),
      entities: extracted.entities.slice(),
      claimsToVerify: extracted.claimsToVerify.slice(),
      searchHints: extracted.searchHints.slice(),
      reefFactCount: reefFacts.length,
      retrievalMode: reefPack.retrievalMode || 'matched',
      fallbackUsed: Boolean(extractedPack.fallbackUsed),
      durationMs: nowFn() - t0
    };

    emitSseEvent('fanout.prequery.completed', {
      correlationId: a.correlationId || '',
      preQuery: compactPreQuery(result)
    });
    return result;
  }

  return {
    runPreQuery: runPreQuery,
    extractWithFailover: extractWithFailover,
    loadReefSubjectFacts: loadReefSubjectFacts
  };
}

module.exports = {
  PROVIDER_CHAIN: PROVIDER_CHAIN,
  resolveProviderChain: resolveProviderChain,
  extractJsonObject: extractJsonObject,
  normalizeExtraction: normalizeExtraction,
  deterministicExtract: deterministicExtract,
  mergeShapedFactList: mergeShapedFactList,
  formatShapedFactBlock: formatShapedFactBlock,
  injectShapedFactsIntoPrompt: injectShapedFactsIntoPrompt,
  factsFromReefRows: factsFromReefRows,
  compactPreQuery: compactPreQuery,
  createPrequeryFacts: createPrequeryFacts
};
