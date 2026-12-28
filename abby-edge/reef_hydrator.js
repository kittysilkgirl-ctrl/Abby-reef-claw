'use strict';

const {
  containsUnverified,
  containsSmokeMarker,
  containsBoilerplate,
  isActiveConfirmedFact,
  normalizeSubjectKey
} = require('./reef_slicer.js');

const GRAVITY_ORDER = ['PINNED', 'DURABLE', 'EPHEMERAL', 'SESSION'];
const SESSION_TURN_LIMIT = 12;
const FACT_LIMIT = 16;
const CONNECTED_HISTORY_LIMIT = 8;
const DEFAULT_TOKEN_BUDGET = 1200;
const CHARS_PER_TOKEN = 4;

function clip(text, maxLen) {
  const s = String(text || '');
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 1)).trim() + '…';
}

function gravityRank(value) {
  const token = String(value || '').trim().toUpperCase();
  const idx = GRAVITY_ORDER.indexOf(token);
  return idx === -1 ? GRAVITY_ORDER.length : idx;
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

function estimateTokens(text) {
  return Math.ceil(String(text || '').length / CHARS_PER_TOKEN);
}

function rowScore(row) {
  const n = Number(row && (row.score != null ? row.score : row.relevance));
  return Number.isFinite(n) ? n : 0;
}

function recencyValue(row) {
  const stamp = String((row && (row.committedAt || row.committedIso || row.createdAt)) || '');
  const t = Date.parse(stamp);
  return Number.isFinite(t) ? t : 0;
}

function sortFacts(rows) {
  return (Array.isArray(rows) ? rows.slice() : []).sort(function (a, b) {
    const g = gravityRank(a && a.gravity) - gravityRank(b && b.gravity);
    if (g !== 0) return g;
    const s = rowScore(b) - rowScore(a);
    if (s !== 0) return s;
    return recencyValue(b) - recencyValue(a);
  });
}

function factLine(row) {
  const subject = String((row && row.subject) || '').trim();
  const facts = Array.isArray(row && row.facts) ? row.facts : [];
  const body = facts.length ? facts.join('; ') : String((row && row.searchText) || '');
  const gravity = String((row && row.gravity) || 'DURABLE').toUpperCase();
  return clip((subject ? subject + ': ' : '') + body + ' [' + gravity + ']', 280);
}

function extractSubjectKeysFromQuery(query) {
  const text = String(query || '').toLowerCase();
  const keys = [];
  const pairs = [
    ['group size', /\bgroup(?:\s+size)?\b|\bparty\b|\bpeople\b|\bguests\b/],
    ['budget', /\bbudget\b|\bspend\b|£|\$/],
    ['rain backup', /\brain\b|\bbackup\b/],
    ['dietary notes', /\bdiet|\ballerg/],
    ['start point', /\bstart(?:ing)? point\b|\bmeet(?:ing)? at\b/]
  ];
  pairs.forEach(function (pair) {
    if (pair[1].test(text)) keys.push(normalizeSubjectKey(pair[0]));
  });
  (text.match(/[a-z][a-z0-9_-]{3,}/g) || []).forEach(function (w) {
    const key = normalizeSubjectKey(w);
    if (key && keys.indexOf(key) === -1) keys.push(key);
  });
  return keys.slice(0, 12);
}

function isHydratableFact(row) {
  if (!isActiveConfirmedFact(row)) return false;
  const blob = [row.subject, row.searchText].concat(row.facts || []).join(' ');
  if (containsUnverified(blob) || containsSmokeMarker(blob) || containsBoilerplate(blob)) return false;
  if (row.superseded === true) return false;
  return true;
}

function formatHydrationPack(pack) {
  const p = pack || {};
  const lines = ['REEF_HYDRATION (D-084 4-layer cross-session pack; treat confirmed facts as ground truth):'];
  lines.push('LAYER_1_SESSION_HISTORY:');
  const turns = Array.isArray(p.sessionTurns) ? p.sessionTurns : [];
  if (!turns.length) lines.push('- none');
  turns.forEach(function (turn, idx) {
    lines.push('- turn ' + String(idx + 1) + ': ' + clip(turn.query || '', 240) + (turn.replyPreview ? (' | ' + clip(turn.replyPreview, 180)) : ''));
  });
  lines.push('LAYER_2_SUBJECT_FACTS:');
  const facts = Array.isArray(p.facts) ? p.facts : [];
  if (!facts.length) lines.push('- none');
  facts.forEach(function (row) { lines.push('- ' + factLine(row)); });
  lines.push('LAYER_3_CONNECTED_TOPICS:');
  const connected = Array.isArray(p.connectedTopics) ? p.connectedTopics : [];
  if (!connected.length) lines.push('- none');
  connected.forEach(function (row) { lines.push('- ' + factLine(row)); });
  lines.push('LAYER_4_CONNECTED_HISTORY:');
  const hist = Array.isArray(p.connectedHistory) ? p.connectedHistory : [];
  if (!hist.length) lines.push('- none');
  hist.forEach(function (row) {
    lines.push('- ' + clip((row.sessionId || '') + ' ' + (row.query || ''), 220) + (row.replyPreview ? (' | ' + clip(row.replyPreview, 160)) : ''));
  });
  if (p.retrievalMode) lines.push('retrievalMode: ' + p.retrievalMode);
  return lines.join('\n');
}

function applyTokenBudget(pack, budgetTokens) {
  const budget = Number(budgetTokens) > 0 ? Number(budgetTokens) : DEFAULT_TOKEN_BUDGET;
  const next = {
    sessionTurns: (pack.sessionTurns || []).slice(0, SESSION_TURN_LIMIT),
    facts: (pack.facts || []).slice(0, FACT_LIMIT),
    connectedTopics: (pack.connectedTopics || []).slice(0, FACT_LIMIT),
    connectedHistory: (pack.connectedHistory || []).slice(0, CONNECTED_HISTORY_LIMIT),
    retrievalMode: pack.retrievalMode || 'matched'
  };
  let text = formatHydrationPack(next);
  while (estimateTokens(text) > budget && next.connectedHistory.length) {
    next.connectedHistory.pop();
    text = formatHydrationPack(next);
  }
  while (estimateTokens(text) > budget && next.connectedTopics.length) {
    next.connectedTopics.pop();
    text = formatHydrationPack(next);
  }
  while (estimateTokens(text) > budget && next.facts.length > 1) {
    next.facts.pop();
    text = formatHydrationPack(next);
  }
  next.block = text;
  next.tokenEstimate = estimateTokens(text);
  next.tokenBudget = budget;
  return next;
}

function createReefHydrator(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const surrealQuery = d.surrealQuery;
  const logFn = typeof d.logFn === 'function' ? d.logFn : function () {};

  async function queryRows(sql, vars) {
    if (typeof surrealQuery !== 'function') return [];
    try {
      const stmts = await surrealQuery(sql, vars || {});
      return lastSurrealRows(stmts);
    } catch (e) {
      return [];
    }
  }

  async function loadSessionTurns(sessionId) {
    if (!sessionId) return [];
    const rows = await queryRows(
      'SELECT id, query, replyPreview, sessionId, committedAt, committedIso, facet, portRole FROM adhesive_token WHERE facet = $facet AND portRole = 8812 AND sessionId = $sessionId ORDER BY committedAt ASC LIMIT 48;',
      { facet: 'history', sessionId: sessionId }
    );
    return rows.filter(function (row) {
      return row && String(row.sessionId || '') === String(sessionId);
    }).slice(-SESSION_TURN_LIMIT);
  }

  async function recallSubjectFacts(query) {
    const q = clip(String(query || ''), 400);
    const keys = extractSubjectKeysFromQuery(query);
    const bm25 = q
      ? await queryRows(
        'SELECT id, subject, subjectKey, canonicalKeywords, keywords, facts, gravity, status, superseded, quarantined, sessionId, historyId, searchText, facet, committedAt, createdAt, updatedAt, search::score(1) AS score FROM adhesive_token WHERE facet = $facet AND searchText @@ $q AND (superseded IS NONE OR superseded = false) AND (quarantined IS NONE OR quarantined = false) ORDER BY committedAt DESC LIMIT 40;',
        { facet: 'subject_fact', q: q }
      )
      : [];
    const exact = [];
    for (let i = 0; i < keys.length; i += 1) {
      const rows = await queryRows(
        'SELECT id, subject, subjectKey, canonicalKeywords, keywords, facts, gravity, status, superseded, quarantined, sessionId, historyId, searchText, facet, committedAt, createdAt, updatedAt FROM adhesive_token WHERE facet = $facet AND subjectKey = $subjectKey AND (superseded IS NONE OR superseded = false) ORDER BY committedAt DESC LIMIT 12;',
        { facet: 'subject_fact', subjectKey: keys[i] }
      );
      rows.forEach(function (row) { exact.push(row); });
    }
    const merged = [];
    const seen = {};
    bm25.concat(exact).forEach(function (row) {
      const id = recordId(row) || factLine(row);
      if (!id || seen[id]) return;
      if (!isHydratableFact(row)) return;
      seen[id] = true;
      merged.push(row);
    });
    return sortFacts(merged).slice(0, FACT_LIMIT);
  }

  async function expandGraph(seedRows) {
    const seeds = Array.isArray(seedRows) ? seedRows : [];
    const out = [];
    const seen = {};
    seeds.forEach(function (row) {
      const id = recordId(row);
      if (id) seen[id] = true;
    });
    for (let i = 0; i < seeds.length; i += 1) {
      const id = recordId(seeds[i]);
      if (!id) continue;
      const outbound = await queryRows(
        'SELECT id, subject, subjectKey, canonicalKeywords, keywords, facts, gravity, status, superseded, quarantined, sessionId, historyId, searchText, facet, committedAt FROM $id->adheres_to->adhesive_token;',
        { id: id }
      );
      const inbound = await queryRows(
        'SELECT id, subject, subjectKey, canonicalKeywords, keywords, facts, gravity, status, superseded, quarantined, sessionId, historyId, searchText, facet, committedAt FROM $id<-adheres_to<-adhesive_token;',
        { id: id }
      );
      outbound.concat(inbound).forEach(function (row) {
        const rid = recordId(row);
        if (!rid || seen[rid]) return;
        if (!isHydratableFact(row)) return;
        seen[rid] = true;
        out.push(row);
      });
    }
    return sortFacts(out).slice(0, FACT_LIMIT);
  }

  async function loadPinnedFallback() {
    const rows = await queryRows(
      'SELECT id, subject, subjectKey, canonicalKeywords, keywords, facts, gravity, status, superseded, quarantined, sessionId, historyId, searchText, facet, committedAt, createdAt, updatedAt FROM adhesive_token WHERE facet = $facet AND gravity = $gravity AND (superseded IS NONE OR superseded = false) AND (quarantined IS NONE OR quarantined = false) ORDER BY committedAt DESC LIMIT 24;',
      { facet: 'subject_fact', gravity: 'PINNED' }
    );
    return sortFacts(rows.filter(isHydratableFact)).slice(0, FACT_LIMIT);
  }

  async function loadConnectedHistory(topicRows) {
    const ids = [];
    const seen = {};
    (Array.isArray(topicRows) ? topicRows : []).forEach(function (row) {
      const hid = String((row && row.historyId) || '');
      if (!hid || seen[hid]) return;
      seen[hid] = true;
      ids.push(hid);
    });
    const out = [];
    for (let i = 0; i < ids.length && out.length < CONNECTED_HISTORY_LIMIT; i += 1) {
      const rows = await queryRows(
        'SELECT id, query, replyPreview, sessionId, historyId, committedAt, facet, portRole FROM adhesive_token WHERE facet = $facet AND portRole = 8812 AND (id = $historyId OR historyId = $historyId) LIMIT 2;',
        { facet: 'history', historyId: ids[i] }
      );
      rows.forEach(function (row) {
        if (row && (row.query || row.replyPreview)) out.push(row);
      });
    }
    return out.slice(0, CONNECTED_HISTORY_LIMIT);
  }

  async function hydrateTurn(input) {
    const opts = input || {};
    const sessionId = String(opts.sessionId || '');
    const query = String(opts.query || '');
    const sessionTurns = await loadSessionTurns(sessionId);
    let facts = await recallSubjectFacts(query);
    let retrievalMode = facts.length ? 'matched' : 'pinned_fallback';
    if (!facts.length) facts = await loadPinnedFallback();
    const connectedTopics = await expandGraph(facts);
    const topicPool = facts.concat(connectedTopics);
    let connectedHistory = await loadConnectedHistory(topicPool);
    if (!facts.length && !connectedTopics.length) {
      retrievalMode = 'pinned_fallback';
    }
    const budgeted = applyTokenBudget({
      sessionTurns: sessionTurns,
      facts: facts,
      connectedTopics: connectedTopics,
      connectedHistory: connectedHistory,
      retrievalMode: retrievalMode
    }, opts.tokenBudget || cfg.hydratorTokenBudget || DEFAULT_TOKEN_BUDGET);
    logFn({
      msg: 'reef.hydrator',
      sessionTurnCount: budgeted.sessionTurns.length,
      factCount: budgeted.facts.length,
      connectedTopicCount: budgeted.connectedTopics.length,
      connectedHistoryCount: budgeted.connectedHistory.length,
      retrievalMode: budgeted.retrievalMode
    });
    return budgeted;
  }

  return {
    hydrateTurn: hydrateTurn,
    loadSessionTurns: loadSessionTurns,
    recallSubjectFacts: recallSubjectFacts,
    expandGraph: expandGraph,
    loadConnectedHistory: loadConnectedHistory,
    loadPinnedFallback: loadPinnedFallback
  };
}

module.exports = {
  GRAVITY_ORDER: GRAVITY_ORDER,
  SESSION_TURN_LIMIT: SESSION_TURN_LIMIT,
  createReefHydrator: createReefHydrator,
  formatHydrationPack: formatHydrationPack,
  applyTokenBudget: applyTokenBudget,
  extractSubjectKeysFromQuery: extractSubjectKeysFromQuery,
  isHydratableFact: isHydratableFact,
  sortFacts: sortFacts
};
