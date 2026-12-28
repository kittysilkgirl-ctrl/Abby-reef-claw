'use strict';

const SESSION_ID_RE = /^[A-Za-z0-9._:-]{8,80}$/;
const SESSION_TURN_LIMIT = 24;
const SESSION_TURN_TEXT_MAX = 1200;
const SESSION_FACT_LIMIT = 24;

function clip(text, maxLen) {
  const s = String(text || '');
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 1)).trim() + '…';
}

function normalizeSessionId(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  return SESSION_ID_RE.test(s) ? s : '';
}

function normalizeTurn(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const role = String(raw.role || '').trim().toLowerCase();
  const text = clip(String(raw.text || raw.content || raw.query || raw.reply || '').trim(), SESSION_TURN_TEXT_MAX);
  if (!text) return null;
  if (role !== 'user' && role !== 'assistant' && role !== 'abby') return null;
  return { role: role === 'abby' ? 'assistant' : role, text: text };
}

function normalizeTurns(list) {
  const out = [];
  (Array.isArray(list) ? list : []).forEach(function (item) {
    const turn = normalizeTurn(item);
    if (turn) out.push(turn);
  });
  return out.slice(-SESSION_TURN_LIMIT);
}

function upsertFact(map, key, value) {
  const k = String(key || '').trim().toLowerCase();
  const v = String(value || '').trim();
  if (!k || !v) return;
  map[k] = v;
}

function extractFactsFromText(text, into) {
  const src = String(text || '');
  const facts = into || {};

  const codeword = src.match(/\bcode\s*word\b[^A-Za-z0-9]{0,12}["“']?([A-Za-z][A-Za-z0-9_-]{2,40})/i) ||
    src.match(/\bcodeword\b[^A-Za-z0-9]{0,12}["“']?([A-Za-z][A-Za-z0-9_-]{2,40})/i);
  if (codeword && codeword[1]) upsertFact(facts, 'codeword', codeword[1]);

  const group = src.match(/\b(?:group(?:\s+size)?|party|we(?:'re| are)|there(?:'s| are)|people)\b[^0-9]{0,24}(\d{1,3})\b/i) ||
    src.match(/\b(\d{1,3})\s+(?:people|persons|guests|of us)\b/i);
  if (group && group[1]) upsertFact(facts, 'group_size', group[1]);

  const budget = src.match(/\b(?:budget|spend|cost)\b[^£$0-9]{0,16}([£$]\s?\d+(?:\.\d{1,2})?)/i) ||
    src.match(/([£$]\s?\d+(?:\.\d{1,2})?)/);
  if (budget && budget[1]) upsertFact(facts, 'budget', budget[1].replace(/\s+/g, ''));

  const rain = src.match(/\b(?:rain(?:y)?\s+backup|if it rains|backup(?:\s+plan)?)\b[:\s-]*([A-Za-z][A-Za-z0-9 .'-]{2,60})/i);
  if (rain && rain[1]) upsertFact(facts, 'rain_backup', rain[1].replace(/[.?!].*$/, '').trim());

  const diet = src.match(/\b(?:dietary|diet|allerg(?:y|ies)|cannot eat|can't eat)\b[:\s-]*([A-Za-z][A-Za-z0-9 ,'/+-]{2,80})/i);
  if (diet && diet[1]) upsertFact(facts, 'dietary_notes', diet[1].replace(/[.?!].*$/, '').trim());

  const start = src.match(/\b(?:start(?:ing)?(?:\s+point)?|meet(?:ing)? at|begin at)\b[:\s-]*([A-Za-z][A-Za-z0-9 .'-]{2,60})/i);
  if (start && start[1]) upsertFact(facts, 'start_point', start[1].replace(/[.?!].*$/, '').trim());

  const stopTwo = src.match(/\b(?:stop\s*two|second stop|stop 2)\b[:\s-]*([A-Za-z][A-Za-z0-9 .'-]{2,60})/i);
  if (stopTwo && stopTwo[1]) upsertFact(facts, 'stop_two', stopTwo[1].replace(/[.?!].*$/, '').trim());

  return facts;
}

function extractLatestSessionFacts(turns) {
  const facts = {};
  normalizeTurns(turns).forEach(function (turn) {
    if (turn.role === 'user') extractFactsFromText(turn.text, facts);
  });
  return facts;
}

function formatLatestFactsBlock(facts) {
  const src = facts || {};
  const keys = Object.keys(src);
  const lines = [
    'LATEST_SESSION_FACTS (last-write-wins from this chat; treat as ground truth for this session):'
  ];
  if (!keys.length) {
    lines.push('- none recorded yet');
    return lines.join('\n');
  }
  keys.slice(0, SESSION_FACT_LIMIT).forEach(function (key) {
    lines.push('- ' + key + ': ' + src[key]);
  });
  return lines.join('\n');
}

function formatSessionHistoryBlock(turns) {
  const list = normalizeTurns(turns);
  const lines = [
    'SESSION_HISTORY (prior turns in this chat, oldest first; recall every fact and honour the latest update):'
  ];
  if (!list.length) {
    lines.push('- none recorded yet');
    return lines.join('\n');
  }
  list.forEach(function (turn, idx) {
    lines.push('- turn ' + String(idx + 1) + ' ' + turn.role + ': ' + turn.text);
  });
  return lines.join('\n');
}

function createChatSessionStore() {
  const sessions = new Map();

  function get(sessionId) {
    const id = normalizeSessionId(sessionId);
    if (!id) return { sessionId: '', turns: [], facts: {} };
    if (!sessions.has(id)) sessions.set(id, { sessionId: id, turns: [], facts: {} });
    return sessions.get(id);
  }

  function replaceTurns(sessionId, turns) {
    const rec = get(sessionId);
    if (!rec.sessionId) return rec;
    rec.turns = normalizeTurns(turns);
    rec.facts = extractLatestSessionFacts(rec.turns);
    return rec;
  }

  function appendTurn(sessionId, turn) {
    const rec = get(sessionId);
    if (!rec.sessionId) return rec;
    const norm = normalizeTurn(turn);
    if (!norm) return rec;
    rec.turns = normalizeTurns(rec.turns.concat([norm]));
    rec.facts = extractLatestSessionFacts(rec.turns);
    return rec;
  }

  function mergeClientTurns(sessionId, clientTurns) {
    const rec = get(sessionId);
    if (!rec.sessionId) return rec;
    const incoming = normalizeTurns(clientTurns);
    if (!rec.turns.length && incoming.length) {
      rec.turns = incoming;
      rec.facts = extractLatestSessionFacts(rec.turns);
    }
    return rec;
  }

  function clear(sessionId) {
    const id = normalizeSessionId(sessionId);
    if (id) sessions.delete(id);
  }

  return {
    get: get,
    replaceTurns: replaceTurns,
    appendTurn: appendTurn,
    mergeClientTurns: mergeClientTurns,
    clear: clear
  };
}

function buildOpenClawMessages(turns, currentUserContent) {
  const messages = [];
  normalizeTurns(turns).forEach(function (turn) {
    messages.push({
      role: turn.role === 'assistant' ? 'assistant' : 'user',
      content: turn.text
    });
  });
  messages.push({ role: 'user', content: String(currentUserContent || '') });
  return messages;
}

module.exports = {
  SESSION_ID_RE: SESSION_ID_RE,
  SESSION_TURN_LIMIT: SESSION_TURN_LIMIT,
  normalizeSessionId: normalizeSessionId,
  normalizeTurns: normalizeTurns,
  extractLatestSessionFacts: extractLatestSessionFacts,
  extractFactsFromText: extractFactsFromText,
  formatLatestFactsBlock: formatLatestFactsBlock,
  formatSessionHistoryBlock: formatSessionHistoryBlock,
  createChatSessionStore: createChatSessionStore,
  buildOpenClawMessages: buildOpenClawMessages
};
