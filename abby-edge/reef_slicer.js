'use strict';

const GRAVITY_VALUES = ['PINNED', 'DURABLE', 'EPHEMERAL', 'SESSION'];
const FACT_MAX = 8;
const KEYWORD_MAX = 12;
const SUBJECT_MAX = 80;
const TEXT_MAX = 280;
const EXTRACT_PROMPT_MAX = 4000;
const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_ACTIVE_FACT_LIMIT = 500;
const MAX_ACTIVE_FACT_LIMIT = 5000;

const SMOKE_MARKERS = [
  'pr14-smoke',
  'pr15-smoke',
  'pr16-smoke',
  'spirelight walk',
  'smoke-test',
  'smoke test',
  'smoketest'
];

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

function normalizeSubjectKey(subject) {
  return stripControlAndSecrets(subject)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
}

function normalizeKeyword(raw) {
  return stripControlAndSecrets(raw)
    .toLowerCase()
    .replace(/[^a-z0-9£$._-]+/g, '')
    .slice(0, 40);
}

function uniqueStrings(list, limit, mapper) {
  const out = [];
  const seen = {};
  (Array.isArray(list) ? list : []).forEach(function (item) {
    const v = mapper ? mapper(item) : stripControlAndSecrets(item);
    if (!v) return;
    const key = v.toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    out.push(v);
  });
  return out.slice(0, limit);
}

function containsSmokeMarker(text) {
  const low = String(text || '').toLowerCase();
  return SMOKE_MARKERS.some(function (marker) { return low.indexOf(marker) !== -1; });
}

function containsBoilerplate(text) {
  const s = String(text || '');
  return /\bDIRECTIVES\s*:/i.test(s) ||
    /\bCR WORKFLOW\b/i.test(s) ||
    /\bCONSTRAINTS\s*:/i.test(s) && /\bTL;DR\b/i.test(s);
}

function containsUnverified(text) {
  const s = String(text || '');
  return /\bunverified\b/i.test(s) ||
    /\bi don't know\b/i.test(s) ||
    /\bi do not know\b/i.test(s) ||
    /\bcannot verify\b/i.test(s) ||
    /\bcan't verify\b/i.test(s) ||
    /\bnot verified\b/i.test(s);
}

function looksLikeQuestion(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (/\?\s*$/.test(s)) return true;
  return /^(who|what|when|where|why|how|is|are|do|does|did|can|could|would|will|should|may|might)\b/i.test(s);
}

function hasConfirmedAssertion(text) {
  const s = String(text || '');
  if (containsUnverified(s) || containsBoilerplate(s) || containsSmokeMarker(s)) return false;
  if (/\b(?:is|are|was|were|will be|costs?|budget(?: is)?|group(?: size)?(?: is)?)\b/i.test(s) && /\d/.test(s)) return true;
  if (/\b(?:my|our|we|i)\b.+\b(?:is|are|use|live|sell|prefer|need)\b/i.test(s)) return true;
  if (/[£$]\s?\d+/.test(s) && !looksLikeQuestion(s)) return true;
  if (/\b(?:remember|note that|confirmed|please store)\b/i.test(s)) return true;
  return false;
}

function quarantineTurn(input) {
  const query = stripControlAndSecrets(input && input.query);
  const reply = stripControlAndSecrets(input && input.reply);
  const combined = [query, reply].filter(Boolean).join('\n');
  if (!query && !reply) return { skip: true, reason: 'empty' };
  if (containsSmokeMarker(combined)) return { skip: true, reason: 'smoke_test' };
  if (containsBoilerplate(query) || containsBoilerplate(reply)) return { skip: true, reason: 'boilerplate' };
  if (containsUnverified(reply) || containsUnverified(query)) return { skip: true, reason: 'unverified' };
  if (looksLikeQuestion(query) && !hasConfirmedAssertion(query)) return { skip: true, reason: 'question' };
  return { skip: false, reason: '' };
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

function normalizeGravity(raw) {
  const g = String(raw || '').trim().toUpperCase();
  return GRAVITY_VALUES.indexOf(g) === -1 ? 'DURABLE' : g;
}

function inferGravity(subject, facts, explicit) {
  if (explicit) return normalizeGravity(explicit);
  const blob = [subject].concat(facts || []).join(' ').toLowerCase();
  if (/\b(pin|pinned|always|legal name|nhs|insulin)\b/.test(blob)) return 'PINNED';
  if (/\b(today|tonight|this session|for now|temporary)\b/.test(blob)) return 'SESSION';
  if (/\b(maybe|draft|tentative)\b/.test(blob)) return 'EPHEMERAL';
  return 'DURABLE';
}

function normalizeSlicedFact(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const subject = clip(stripControlAndSecrets(src.subject || ''), SUBJECT_MAX);
  const facts = uniqueStrings(src.facts, FACT_MAX, function (item) {
    return clip(stripControlAndSecrets(item), TEXT_MAX);
  }).filter(function (fact) {
    return fact && !containsUnverified(fact) && !containsBoilerplate(fact) && !containsSmokeMarker(fact);
  });
  if (!subject || !facts.length) return null;
  if (looksLikeQuestion(subject) || facts.every(looksLikeQuestion)) return null;
  const keywords = uniqueStrings(
    [].concat(src.canonicalKeywords || [], src.keywords || [], subject.split(/\s+/), facts.join(' ').split(/\s+/)),
    KEYWORD_MAX,
    normalizeKeyword
  ).filter(function (w) { return w.length >= 3; });
  const subjectKey = normalizeSubjectKey(src.subjectKey || subject);
  if (!subjectKey) return null;
  return {
    subject: subject,
    subjectKey: subjectKey,
    canonicalKeywords: keywords,
    facts: facts,
    gravity: inferGravity(subject, facts, src.gravity),
    status: 'confirmed',
    superseded: false
  };
}

function normalizeSlicePayload(parsed) {
  const src = parsed && typeof parsed === 'object' ? parsed : {};
  const list = Array.isArray(src.facts) ? src.facts : (Array.isArray(src.subjectFacts) ? src.subjectFacts : []);
  const out = [];
  const seen = {};
  list.forEach(function (item) {
    const fact = normalizeSlicedFact(item);
    if (!fact) return;
    if (seen[fact.subjectKey]) return;
    seen[fact.subjectKey] = true;
    out.push(fact);
  });
  return out.slice(0, FACT_MAX);
}

function sliceLooksValid(facts) {
  return Array.isArray(facts) && facts.length > 0;
}

function pushFact(out, seen, subject, factLine, gravity) {
  const normalized = normalizeSlicedFact({
    subject: subject,
    facts: [factLine],
    gravity: gravity,
    canonicalKeywords: String(subject + ' ' + factLine).split(/\s+/)
  });
  if (!normalized) return;
  if (seen[normalized.subjectKey]) {
    const existing = out.find(function (row) { return row.subjectKey === normalized.subjectKey; });
    if (existing) {
      normalized.facts.forEach(function (f) {
        if (existing.facts.indexOf(f) === -1) existing.facts.push(f);
      });
    }
    return;
  }
  seen[normalized.subjectKey] = true;
  out.push(normalized);
}

function overlapsExtractedFacts(line, extracted) {
  const low = String(line || '').toLowerCase();
  if (!low) return false;
  return (Array.isArray(extracted) ? extracted : []).some(function (fact) {
    const subject = String((fact && fact.subject) || '').toLowerCase();
    if (subject && low.indexOf(subject) !== -1) return true;
    const key = String((fact && fact.subjectKey) || '').replace(/_/g, ' ').toLowerCase();
    if (key && low.indexOf(key) !== -1) return true;
    return (fact && Array.isArray(fact.facts) ? fact.facts : []).some(function (item) {
      const body = String(item || '').toLowerCase().replace(/[.]+$/, '');
      return body && low.indexOf(body) !== -1;
    });
  });
}

function attachTurnKeywords(facts, query) {
  const turnKeys = uniqueStrings(String(query || '').split(/\s+/), KEYWORD_MAX, normalizeKeyword)
    .filter(function (w) { return w.length >= 3; });
  return (Array.isArray(facts) ? facts : []).map(function (fact) {
    const merged = uniqueStrings([].concat(fact.canonicalKeywords || [], turnKeys), KEYWORD_MAX, normalizeKeyword)
      .filter(function (w) { return w.length >= 3; });
    return Object.assign({}, fact, { canonicalKeywords: merged });
  });
}

function deterministicSlice(query, reply) {
  const text = stripControlAndSecrets(query);
  const out = [];
  const seen = {};
  if (!text || quarantineTurn({ query: query, reply: reply }).skip) return out;

  const group = text.match(/\b(?:group(?:\s+size)?|party(?:\s+size)?|we(?:'re| are)|there(?:'s| are)|people)\b[^0-9]{0,24}(\d{1,3})\b/i) ||
    text.match(/\b(\d{1,3})\s+(?:people|persons|guests|of us)\b/i);
  if (group && group[1]) {
    pushFact(out, seen, 'group size', 'Group size is ' + group[1] + '.', 'DURABLE');
  }

  const budget = text.match(/\b(?:budget|spend|cost)\b[^£$0-9]{0,16}([£$]\s?\d+(?:\.\d{1,2})?)/i) ||
    (!looksLikeQuestion(text) ? text.match(/([£$]\s?\d+(?:\.\d{1,2})?)/) : null);
  if (budget && budget[1]) {
    pushFact(out, seen, 'budget', 'Budget is ' + budget[1].replace(/\s+/g, '') + '.', 'DURABLE');
  }

  const rain = text.match(/\b(?:rain(?:y)?\s+backup|if it rains|backup(?:\s+plan)?)\b[:\s-]*([A-Za-z][A-Za-z0-9 .'-]{2,60})/i);
  if (rain && rain[1]) {
    pushFact(out, seen, 'rain backup', 'Rain backup is ' + rain[1].replace(/[.?!].*$/, '').trim() + '.', 'DURABLE');
  }

  const diet = text.match(/\b(?:dietary|diet|allerg(?:y|ies)|cannot eat|can't eat)\b[:\s-]*([A-Za-z][A-Za-z0-9 ,'/+-]{2,80})/i);
  if (diet && diet[1]) {
    pushFact(out, seen, 'dietary notes', 'Dietary notes: ' + diet[1].replace(/[.?!].*$/, '').trim() + '.', 'DURABLE');
  }

  const start = text.match(/\b(?:start(?:ing)?(?:\s+point)?|meet(?:ing)? at|begin at)\b[:\s-]*([A-Za-z][A-Za-z0-9 .'-]{2,60})/i);
  if (start && start[1]) {
    pushFact(out, seen, 'start point', 'Start point is ' + start[1].replace(/[.?!].*$/, '').trim() + '.', 'DURABLE');
  }

  const assertion = text.match(/\b([A-Z][A-Za-z0-9 .'-]{2,40})\s+(?:is|are)\s+([^.!?]{2,120})/);
  if (assertion && assertion[1] && assertion[2] && !looksLikeQuestion(text)) {
    const assertionLine = assertion[1].trim() + ' is ' + assertion[2].trim() + '.';
    if (!overlapsExtractedFacts(assertionLine, out) && !overlapsExtractedFacts(assertion[1], out)) {
      pushFact(out, seen, assertion[1].trim(), assertionLine, 'DURABLE');
    }
  }

  const stated = text.match(/\b(?:I(?:'m| am)|my name is|I live in|I use|we are|our)\b[^.!?]{3,160}/gi) || [];
  stated.forEach(function (line) {
    if (looksLikeQuestion(line)) return;
    if (overlapsExtractedFacts(line, out)) return;
    pushFact(out, seen, line.split(/\s+/).slice(0, 3).join(' '), line, 'DURABLE');
  });

  return out.slice(0, FACT_MAX);
}

function buildSlicePrompt(query, reply) {
  return clip([
    'Extract confirmed subject facts from the conversation turn. Return JSON only.',
    'Schema: {"facts":[{"subject":"string","subjectKey":"lowercase_key","canonicalKeywords":["string"],"facts":["string"],"gravity":"PINNED|DURABLE|EPHEMERAL|SESSION"}]}',
    'Save only confirmed assertions. Never save questions, Unverified replies, DIRECTIVES or CR WORKFLOW boilerplate, or smoke tests.',
    'Never invent facts. Never include secrets.',
    'If nothing is confirmed, return {"facts":[]}.',
    '',
    'User:',
    stripControlAndSecrets(query),
    '',
    'Assistant:',
    stripControlAndSecrets(reply)
  ].join('\n'), EXTRACT_PROMPT_MAX);
}

function lastSurrealRows(stmts) {
  if (!Array.isArray(stmts) || !stmts.length) return [];
  const last = stmts[stmts.length - 1];
  if (last && Array.isArray(last.result)) return last.result;
  if (Array.isArray(last)) return last;
  return [];
}

function recordId(row) {
  if (!row) return '';
  if (typeof row === 'string') return row;
  if (row.id) return String(row.id);
  return '';
}

function edgeRecordId(table, fromId, toId) {
  const clean = function (v) {
    return String(v || '').replace(/[^A-Za-z0-9]/g, '_').slice(0, 80);
  };
  return table + ':' + clean(fromId) + '__' + clean(toId);
}

function sharedKeywordCount(a, b) {
  const left = {};
  (Array.isArray(a) ? a : []).forEach(function (k) {
    const n = normalizeKeyword(k);
    if (n) left[n] = true;
  });
  let n = 0;
  (Array.isArray(b) ? b : []).forEach(function (k) {
    const key = normalizeKeyword(k);
    if (key && left[key]) n += 1;
  });
  return n;
}

function isActiveConfirmedFact(row) {
  if (!row || row.facet !== 'subject_fact') return false;
  if (row.superseded === true) return false;
  if (row.quarantined === true) return false;
  const status = String(row.status || 'confirmed').toLowerCase();
  if (status && status !== 'confirmed') return false;
  const blob = [row.subject, row.searchText].concat(row.facts || []).join(' ');
  if (containsUnverified(blob) || containsSmokeMarker(blob) || containsBoilerplate(blob)) return false;
  return true;
}

function resolveActiveFactLimit(raw, fallback) {
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return Math.min(Math.floor(n), MAX_ACTIVE_FACT_LIMIT);
  const d = Number(fallback);
  if (Number.isFinite(d) && d > 0) return Math.min(Math.floor(d), MAX_ACTIVE_FACT_LIMIT);
  return DEFAULT_ACTIVE_FACT_LIMIT;
}

function collectSubjectKeys(scope) {
  const src = scope || {};
  const keys = [];
  const seen = {};
  function pushKey(raw) {
    const key = normalizeSubjectKey(raw);
    if (!key || seen[key]) return;
    seen[key] = true;
    keys.push(key);
  }
  if (src.subjectKey) pushKey(src.subjectKey);
  (Array.isArray(src.subjectKeys) ? src.subjectKeys : []).forEach(pushKey);
  (Array.isArray(src.subjects) ? src.subjects : []).forEach(pushKey);
  return keys;
}

function normalizeLoadScope(scope, cfg) {
  const src = scope || {};
  return {
    subjectKeys: collectSubjectKeys(src),
    serverId: String(src.serverId || src.server_id || '').trim(),
    clientId: String(src.clientId || src.client_id || '').trim(),
    sessionId: String(src.sessionId || '').trim(),
    limit: resolveActiveFactLimit(src.limit, cfg && cfg.slicerActiveFactLimit)
  };
}

function factRecencyValue(row) {
  const stamp = String((row && (row.updatedAt || row.committedAt || row.createdAt || row.committedIso)) || '');
  const t = Date.parse(stamp);
  return Number.isFinite(t) ? t : 0;
}

function sortFactsNewestFirst(rows) {
  return (Array.isArray(rows) ? rows.slice() : []).sort(function (a, b) {
    const recency = factRecencyValue(b) - factRecencyValue(a);
    if (recency !== 0) return recency;
    return String(recordId(b)).localeCompare(String(recordId(a)));
  });
}

function rowMatchesLoadScope(row, scope) {
  if (!row) return false;
  const scoped = scope || {};
  if (scoped.subjectKeys && scoped.subjectKeys.length) {
    const key = normalizeSubjectKey(row.subjectKey || row.subject);
    if (scoped.subjectKeys.indexOf(key) === -1) return false;
  }
  if (scoped.serverId) {
    const server = String(row.serverId || row.server_id || row.correlationId || '');
    if (server !== scoped.serverId) return false;
  }
  if (scoped.clientId) {
    const client = String(row.clientId || row.client_id || '');
    if (client !== scoped.clientId) return false;
  }
  if (scoped.sessionId && String(row.sessionId || '') !== scoped.sessionId) return false;
  return true;
}

function typedSubjectFactDoc(fact, meta) {
  const m = meta || {};
  const normalized = normalizeSlicedFact(fact) || fact;
  const searchText = [normalized.subject]
    .concat(normalized.canonicalKeywords || [], normalized.facts || [])
    .join(' ')
    .slice(0, 2000);
  const committedAt = m.committedAt || new Date().toISOString();
  const serverId = String(m.serverId || m.server_id || m.correlationId || '');
  const clientId = String(m.clientId || m.client_id || '');
  return {
    facet: 'subject_fact',
    portRole: 8811,
    sequence: m.sequence || 3,
    correlationId: m.correlationId || '',
    historyId: m.historyId || '',
    sessionId: m.sessionId || '',
    serverId: serverId,
    clientId: clientId,
    querySha256: m.querySha256 || '',
    subject: normalized.subject,
    subjectKey: normalized.subjectKey,
    canonicalKeywords: normalized.canonicalKeywords || [],
    keywords: normalized.canonicalKeywords || [],
    facts: normalized.facts || [],
    gravity: normalizeGravity(normalized.gravity),
    status: 'confirmed',
    superseded: false,
    searchText: searchText,
    assetKeys: m.assetKeys || [],
    mediaPointers: m.mediaPointers || [],
    committedAt: committedAt,
    createdAt: m.createdAt || committedAt,
    updatedAt: m.updatedAt || committedAt,
    source: m.source || 'reef_slicer'
  };
}

function createReefSlicer(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const nowFn = typeof d.nowFn === 'function' ? d.nowFn : Date.now;
  const surrealQuery = d.surrealQuery;
  const invokeGeminiCall = d.invokeGeminiCall;
  const invokeGrokCall = d.invokeGrokCall;
  const emitSseEvent = typeof d.emitSseEvent === 'function' ? d.emitSseEvent : function () {};
  const logFn = typeof d.logFn === 'function' ? d.logFn : function () {};

  function timeoutMs() {
    const n = Number(cfg.slicerTimeoutMs || DEFAULT_TIMEOUT_MS);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
  }

  async function callGemini(prompt, correlationId) {
    if (typeof invokeGeminiCall !== 'function') return { ok: false, error: 'gemini_unwired' };
    const res = await invokeGeminiCall({
      prompt: prompt,
      maxTokens: 512,
      timeoutMs: timeoutMs(),
      correlationId: correlationId,
      temperature: 0.1,
      responseMimeType: 'application/json',
      model: cfg.slicerGeminiModel || cfg.prequeryModel || 'gemini-2.5-flash-lite',
      systemInstruction: 'Return strict JSON only. Never invent facts.',
      webSearch: false,
      geminiApiMode: 'generateContent'
    });
    if (!res || !res.ok) return { ok: false, error: (res && res.error) || 'gemini_failed' };
    return { ok: true, text: res.text || res.reply || '', provider: 'gemini' };
  }

  async function callGrok(prompt, correlationId) {
    if (typeof invokeGrokCall !== 'function') return { ok: false, error: 'grok_unwired' };
    const res = await invokeGrokCall({
      prompt: prompt,
      maxTokens: 512,
      timeoutMs: timeoutMs(),
      correlationId: correlationId,
      model: cfg.slicerGrokModel || cfg.prequeryGrokModel || 'grok-3-mini',
      systemInstruction: 'Return strict JSON only. Never invent facts.',
      webSearch: false
    });
    if (!res || !res.ok) return { ok: false, error: (res && res.error) || 'grok_failed' };
    return { ok: true, text: res.text || res.reply || '', provider: 'grok' };
  }

  async function extractStructuredFacts(query, reply, correlationId) {
    const gate = quarantineTurn({ query: query, reply: reply });
    if (gate.skip) return { facts: [], skipped: true, reason: gate.reason, provider: 'quarantine' };
    const prompt = buildSlicePrompt(query, reply);
    const attempts = [];
    const chain = [
      { name: 'gemini', run: callGemini },
      { name: 'grok', run: callGrok }
    ];
    for (let i = 0; i < chain.length; i += 1) {
      try {
        const res = await chain[i].run(prompt, correlationId);
        attempts.push({ provider: chain[i].name, ok: Boolean(res && res.ok) });
        if (!res || !res.ok) continue;
        const parsed = extractJsonObject(res.text);
        const facts = normalizeSlicePayload(parsed);
        if (sliceLooksValid(facts) || (parsed && Array.isArray(parsed.facts))) {
          return { facts: attachTurnKeywords(facts, query), skipped: false, reason: '', provider: chain[i].name, attempts: attempts };
        }
      } catch (e) {
        attempts.push({ provider: chain[i].name, ok: false, error: String((e && e.message) || e).slice(0, 80) });
      }
    }
    return {
      facts: attachTurnKeywords(deterministicSlice(query, reply), query),
      skipped: false,
      reason: 'deterministic_fallback',
      provider: 'deterministic',
      attempts: attempts
    };
  }

  async function loadSupersedeTargetIds() {
    const ids = {};
    if (typeof surrealQuery !== 'function') return ids;
    try {
      const stmts = await surrealQuery('SELECT in, out FROM supersedes;', {});
      lastSurrealRows(stmts).forEach(function (edge) {
        const outId = recordId(edge && (edge.out || edge.outId));
        if (outId) ids[outId] = true;
      });
    } catch (e) {}
    return ids;
  }

  async function loadActiveSubjectFacts(scope) {
    if (typeof surrealQuery !== 'function') return [];
    const scoped = normalizeLoadScope(scope, cfg);
    const vars = {
      facet: 'subject_fact',
      limit: scoped.limit
    };
    let sql = 'SELECT id, subject, subjectKey, canonicalKeywords, keywords, facts, gravity, status, superseded, quarantined, sessionId, historyId, searchText, facet, committedAt, createdAt, updatedAt, correlationId, serverId, clientId, server_id, client_id FROM adhesive_token WHERE facet = $facet AND (superseded IS NONE OR superseded = false) AND (quarantined IS NONE OR quarantined = false)';
    if (scoped.subjectKeys.length) {
      sql += ' AND subjectKey IN $subjectKeys';
      vars.subjectKeys = scoped.subjectKeys;
    }
    if (scoped.serverId) {
      sql += ' AND (serverId = $serverId OR server_id = $serverId OR correlationId = $serverId)';
      vars.serverId = scoped.serverId;
    }
    if (scoped.clientId) {
      sql += ' AND (clientId = $clientId OR client_id = $clientId)';
      vars.clientId = scoped.clientId;
    }
    if (scoped.sessionId) {
      sql += ' AND sessionId = $sessionId';
      vars.sessionId = scoped.sessionId;
    }
    sql += ' AND id NOT IN (SELECT VALUE out FROM supersedes)';
    sql += ' ORDER BY updatedAt DESC, committedAt DESC, createdAt DESC';
    sql += ' LIMIT ' + String(scoped.limit) + ';';
    let rows = [];
    try {
      const stmts = await surrealQuery(sql, vars);
      rows = lastSurrealRows(stmts);
    } catch (e) {
      const fallbackSql = sql.replace(' AND id NOT IN (SELECT VALUE out FROM supersedes)', '');
      const stmts = await surrealQuery(fallbackSql, vars);
      rows = lastSurrealRows(stmts);
    }
    const supersededTargets = await loadSupersedeTargetIds();
    return sortFactsNewestFirst(rows.filter(function (row) {
      if (!isActiveConfirmedFact(row)) return false;
      if (!rowMatchesLoadScope(row, scoped)) return false;
      const id = recordId(row);
      if (id && supersededTargets[id]) return false;
      return true;
    })).slice(0, scoped.limit);
  }

  async function relateIdempotent(table, fromId, toId) {
    if (!fromId || !toId || fromId === toId) return { linked: false, reason: 'invalid_ids' };
    const edgeId = edgeRecordId(table, fromId, toId);
    try {
      const existing = await surrealQuery(
        'SELECT id FROM ' + table + ' WHERE in = $fromId AND out = $toId LIMIT 1;',
        { fromId: fromId, toId: toId }
      );
      if (lastSurrealRows(existing).length) return { linked: true, existed: true, edgeId: edgeId };
    } catch (e) {}
    try {
      await surrealQuery(
        'RELATE $fromId->' + table + '->$toId SET createdAt = $createdAt;',
        { fromId: fromId, toId: toId, createdAt: new Date(nowFn()).toISOString() }
      );
      return { linked: true, existed: false, edgeId: edgeId };
    } catch (relErr) {
      try {
        await surrealQuery(
          'UPDATE ' + edgeId + ' SET createdAt = createdAt ?? $createdAt;',
          { createdAt: new Date(nowFn()).toISOString() }
        );
        return { linked: true, existed: true, edgeId: edgeId };
      } catch (e2) {
        return { linked: false, reason: String((relErr && relErr.message) || 'relate_failed').slice(0, 120) };
      }
    }
  }

  async function persistSlicedFacts(facts, meta) {
    const written = [];
    const superseded = [];
    const links = [];
    if (typeof surrealQuery !== 'function' || !Array.isArray(facts) || !facts.length) {
      return { written: written, superseded: superseded, links: links };
    }
    const subjectKeys = collectSubjectKeys({
      subjectKeys: facts.map(function (fact) { return fact && (fact.subjectKey || fact.subject); })
    });
    const existing = await loadActiveSubjectFacts({ subjectKeys: subjectKeys });
    const graphPool = await loadActiveSubjectFacts({});
    for (let i = 0; i < facts.length; i += 1) {
      const doc = typedSubjectFactDoc(facts[i], Object.assign({}, meta, { sequence: 3 + i }));
      const created = await surrealQuery('CREATE adhesive_token CONTENT $doc;', { doc: doc });
      const rec = lastSurrealRows(created)[0] || {};
      const newId = recordId(rec);
      if (!newId) continue;
      written.push({ id: newId, subjectKey: doc.subjectKey, facts: doc.facts });

      const sameKey = existing.filter(function (row) {
        const key = normalizeSubjectKey(row.subjectKey || row.subject);
        return key && key === doc.subjectKey && recordId(row) !== newId;
      });
      for (let s = 0; s < sameKey.length; s += 1) {
        const oldId = recordId(sameKey[s]);
        await surrealQuery('UPDATE $oldId SET superseded = true, supersededAt = $ts, supersededBy = $newId, updatedAt = $ts;', {
          oldId: oldId,
          ts: new Date(nowFn()).toISOString(),
          newId: newId
        });
        const rel = await relateIdempotent('supersedes', newId, oldId);
        superseded.push({ oldId: oldId, newId: newId, linked: rel.linked });
      }

      const pool = graphPool.concat(existing).concat(written.map(function (w, idx) {
        return {
          id: w.id,
          subjectKey: facts[idx] && facts[idx].subjectKey,
          canonicalKeywords: facts[idx] && facts[idx].canonicalKeywords
        };
      })).filter(function (row) { return recordId(row) && recordId(row) !== newId; });

      for (let p = 0; p < pool.length; p += 1) {
        const match = pool[p];
        const matchId = recordId(match);
        const sameSubject = normalizeSubjectKey(match.subjectKey || match.subject) === doc.subjectKey;
        const overlap = sharedKeywordCount(doc.canonicalKeywords, match.canonicalKeywords || match.keywords);
        if (!sameSubject && overlap < 2) continue;
        const rel = await relateIdempotent('adheres_to', newId, matchId);
        links.push({ from: newId, to: matchId, linked: rel.linked, overlap: overlap });
        const back = await relateIdempotent('adheres_to', matchId, newId);
        links.push({ from: matchId, to: newId, linked: back.linked, overlap: overlap });
      }
      const liveRow = {
        id: newId,
        subject: doc.subject,
        subjectKey: doc.subjectKey,
        canonicalKeywords: doc.canonicalKeywords,
        facts: doc.facts,
        status: 'confirmed',
        superseded: false,
        facet: 'subject_fact',
        committedAt: doc.committedAt,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
        sessionId: doc.sessionId,
        serverId: doc.serverId,
        clientId: doc.clientId
      };
      existing.push(liveRow);
      graphPool.push(liveRow);
    }
    return { written: written, superseded: superseded, links: links };
  }

  async function sliceAndPersist(input) {
    const payload = input || {};
    const extracted = await extractStructuredFacts(payload.query, payload.reply, payload.correlationId);
    if (extracted.skipped || !extracted.facts.length) {
      logFn({
        msg: 'reef.slicer.skipped',
        reason: extracted.reason || 'no_facts',
        provider: extracted.provider || ''
      });
      return {
        ok: true,
        skipped: true,
        reason: extracted.reason || 'no_facts',
        provider: extracted.provider,
        written: [],
        superseded: [],
        links: []
      };
    }
    const persisted = await persistSlicedFacts(extracted.facts, payload);
    emitSseEvent('reef.slicer.committed', {
      correlationId: payload.correlationId || '',
      historyId: payload.historyId || '',
      written: persisted.written.length,
      superseded: persisted.superseded.length
    });
    return {
      ok: true,
      skipped: false,
      reason: extracted.reason || '',
      provider: extracted.provider,
      facts: extracted.facts,
      written: persisted.written,
      superseded: persisted.superseded,
      links: persisted.links
    };
  }

  function scheduleSliceAfterTurn(input) {
    const payload = input || {};
    setImmediate(function () {
      sliceAndPersist(payload).catch(function (err) {
        logFn({
          msg: 'reef.slicer.error',
          error: String((err && err.message) || err).slice(0, 160)
        });
      });
    });
  }

  return {
    extractStructuredFacts: extractStructuredFacts,
    persistSlicedFacts: persistSlicedFacts,
    sliceAndPersist: sliceAndPersist,
    scheduleSliceAfterTurn: scheduleSliceAfterTurn,
    relateIdempotent: relateIdempotent,
    loadActiveSubjectFacts: loadActiveSubjectFacts
  };
}

const REEF_D084_INDEX_STATEMENTS = [
  'DEFINE INDEX IF NOT EXISTS idx_subject_key ON TABLE adhesive_token FIELDS subjectKey;',
  'DEFINE INDEX IF NOT EXISTS idx_gravity ON TABLE adhesive_token FIELDS gravity;',
  'DEFINE INDEX IF NOT EXISTS idx_superseded ON TABLE adhesive_token FIELDS superseded;',
  'DEFINE INDEX IF NOT EXISTS idx_session ON TABLE adhesive_token FIELDS sessionId;',
  'DEFINE TABLE IF NOT EXISTS supersedes TYPE RELATION IN adhesive_token OUT adhesive_token;',
  'DEFINE TABLE IF NOT EXISTS adheres_to TYPE RELATION IN adhesive_token OUT adhesive_token;'
];

module.exports = {
  GRAVITY_VALUES: GRAVITY_VALUES,
  SMOKE_MARKERS: SMOKE_MARKERS,
  DEFAULT_ACTIVE_FACT_LIMIT: DEFAULT_ACTIVE_FACT_LIMIT,
  MAX_ACTIVE_FACT_LIMIT: MAX_ACTIVE_FACT_LIMIT,
  REEF_D084_INDEX_STATEMENTS: REEF_D084_INDEX_STATEMENTS,
  resolveActiveFactLimit: resolveActiveFactLimit,
  collectSubjectKeys: collectSubjectKeys,
  normalizeLoadScope: normalizeLoadScope,
  sortFactsNewestFirst: sortFactsNewestFirst,
  quarantineTurn: quarantineTurn,
  looksLikeQuestion: looksLikeQuestion,
  containsUnverified: containsUnverified,
  containsBoilerplate: containsBoilerplate,
  containsSmokeMarker: containsSmokeMarker,
  hasConfirmedAssertion: hasConfirmedAssertion,
  normalizeSubjectKey: normalizeSubjectKey,
  normalizeSlicePayload: normalizeSlicePayload,
  deterministicSlice: deterministicSlice,
  attachTurnKeywords: attachTurnKeywords,
  overlapsExtractedFacts: overlapsExtractedFacts,
  typedSubjectFactDoc: typedSubjectFactDoc,
  isActiveConfirmedFact: isActiveConfirmedFact,
  sharedKeywordCount: sharedKeywordCount,
  extractJsonObject: extractJsonObject,
  createReefSlicer: createReefSlicer
};
