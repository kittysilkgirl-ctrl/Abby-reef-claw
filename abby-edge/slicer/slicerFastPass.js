'use strict';

const crypto = require('node:crypto');
const {
  isUuidV4,
  containsBoilerplate,
  looksLikeQuestion,
  looksLikeSmallTalk,
  isRejectedSubject,
  createSlicerSchemaValidator
} = require('./slicerSchemaValidator.js');

const HISTORY_PORT = 8812;
const CACHE_PORT = 8811;
const FAST_PASS_BUDGET_MS = 50;
const TOKEN_ISLAND_SQL = 'CREATE adhesive_token CONTENT $doc;';
const LOAD_ISLAND_SQL = [
  'SELECT * FROM adhesive_token',
  'WHERE facet = $facet',
  'AND port_role = $portRole',
  'AND adhesive_ids.server_id = $serverId',
  'ORDER BY island_state ASC',
  'LIMIT 8;'
].join(' ');

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function surrealCommitFailed(result) {
  if (result == null) return false;
  const statements = Array.isArray(result) ? result : [result];
  return statements.some(function (stmt) {
    return stmt && stmt.status && stmt.status !== 'OK';
  });
}

function lastSurrealRows(stmts) {
  if (!Array.isArray(stmts) || !stmts.length) return [];
  const last = stmts[stmts.length - 1];
  if (last && Array.isArray(last.result)) return last.result;
  if (Array.isArray(last)) return last;
  if (last && last.result && typeof last.result === 'object') return [last.result];
  return [];
}

function islandServerId(island) {
  if (!island || typeof island !== 'object') return '';
  if (typeof island.server_id === 'string' && island.server_id) return island.server_id;
  if (island.adhesive_ids && typeof island.adhesive_ids.server_id === 'string') {
    return island.adhesive_ids.server_id;
  }
  return '';
}

function islandClientId(island) {
  if (!island || typeof island !== 'object') return '';
  if (typeof island.client_id === 'string' && island.client_id) return island.client_id;
  if (island.adhesive_ids && typeof island.adhesive_ids.client_id === 'string') {
    return island.adhesive_ids.client_id;
  }
  return '';
}

function islandTokenId(island, serverId) {
  if (island && typeof island.token_island_id === 'string' && island.token_island_id) {
    return island.token_island_id;
  }
  if (island && typeof island.token_id === 'string' && island.token_id) {
    return island.token_id;
  }
  return 'tok_srv_' + serverId;
}

function stripBoilerplateSpans(text) {
  const lines = String(text || '').split(/\r?\n/);
  const kept = [];
  lines.forEach(function (line) {
    const trimmed = line.trim();
    if (!trimmed) {
      kept.push('');
      return;
    }
    if (containsBoilerplate(trimmed)) return;
    const cleaned = trimmed
      .replace(/GROK VIDEO\s*\[[^\]]*\]/gi, ' ')
      .replace(/\b(?:pr14-smoke|pr15-smoke|pr16-smoke|Spirelight Walk|smoke-test|smoke test|smoketest)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned || containsBoilerplate(cleaned)) return;
    kept.push(cleaned);
  });
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function splitClauses(text) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const parts = raw
    .split(/(?:\r?\n)+|(?<=[.!?])\s+|;\s+(?=[A-Z])/)
    .map(function (part) { return part.trim(); })
    .filter(Boolean);
  return parts.length ? parts : [raw];
}

function tidyAtom(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function ensureSentence(text) {
  const s = tidyAtom(text);
  if (!s) return '';
  if (/[.!?]$/.test(s)) return s;
  return s + '.';
}

function titleSubject(text) {
  return tidyAtom(text).replace(/\s+/g, ' ');
}

function extractCandidateFacts(clause) {
  const text = tidyAtom(clause);
  const out = [];
  if (!text) return out;
  if (containsBoilerplate(text) || looksLikeQuestion(text) || looksLikeSmallTalk(text)) {
    return out;
  }
  if (/\bunverified\b/i.test(text)) return out;
  if (/^[;,:.\-–—]/.test(text)) return out;

  const group = text.match(/\b(?:group(?:\s+size)?|party(?:\s+size)?)\b[^0-9]{0,24}(\d{1,3})\b/i) ||
    text.match(/\b(\d{1,3})\s+(?:people|persons|guests|of us)\b/i);
  if (group && group[1]) {
    out.push({ subject: 'group size', text: 'Group size is ' + group[1] + '.' });
  }

  const budget = text.match(/\b(?:budget|spend|cost)\b[^£$0-9]{0,16}([£$]\s?\d+(?:\.\d{1,2})?)/i) ||
    text.match(/([£$]\s?\d+(?:\.\d{1,2})?)/);
  if (budget && budget[1] && /\b(?:budget|spend|cost|£|\$)\b/i.test(text)) {
    out.push({
      subject: 'budget amount',
      text: 'Budget amount is ' + budget[1].replace(/\s+/g, '') + '.'
    });
  }

  const start = text.match(/\b(?:start(?:ing)?(?:\s+point)?|meet(?:ing)? at|begin at)\b[:\s-]*([A-Za-z][A-Za-z0-9 .'-]{2,60})/i);
  if (start && start[1]) {
    out.push({
      subject: 'start point',
      text: 'Start point is ' + start[1].replace(/[.?!].*$/, '').trim() + '.'
    });
  }

  const rain = text.match(/\b(?:rain(?:y)?\s+backup|if it rains|backup(?:\s+plan)?)\b[:\s-]*([A-Za-z][A-Za-z0-9 .'-]{2,60})/i);
  if (rain && rain[1]) {
    out.push({
      subject: 'rain backup',
      text: 'Rain backup is ' + rain[1].replace(/[.?!].*$/, '').trim() + '.'
    });
  }

  const diet = text.match(/\b(?:dietary|diet|allerg(?:y|ies)|cannot eat|can't eat)\b[:\s-]*([A-Za-z][A-Za-z0-9 ,'/+-]{2,80})/i);
  if (diet && diet[1]) {
    out.push({
      subject: 'dietary notes',
      text: 'Dietary notes: ' + diet[1].replace(/[.?!].*$/, '').trim() + '.'
    });
  }

  const live = text.match(/\b(?:I live in|we live in|based in)\s+([A-Za-z][A-Za-z .'-]{1,60})/i);
  if (live && live[1]) {
    out.push({
      subject: 'home location',
      text: ensureSentence(text)
    });
  }

  const named = text.match(/\b(?:my name is|I am|I'm)\s+([A-Za-z][A-Za-z .'-]{1,60})/i);
  if (named && named[1] && !looksLikeQuestion(text)) {
    out.push({
      subject: 'user name',
      text: ensureSentence(text)
    });
  }

  const possess = text.match(/\b(?:my|our)\s+([A-Za-z][A-Za-z0-9]+(?:\s+[A-Za-z][A-Za-z0-9]+){0,3})\s+(?:is|are)\s+([^.!?]{2,120})/i);
  if (possess && possess[1] && possess[2]) {
    const subject = titleSubject(possess[1]);
    if (!isRejectedSubject(subject)) {
      out.push({
        subject: subject,
        text: ensureSentence(subject + ' is ' + possess[2].trim())
      });
    } else {
      out.push({
        subject: titleSubject('stated ' + possess[1]),
        text: ensureSentence(text)
      });
    }
  }

  const assertion = text.match(/\b([A-Z][A-Za-z0-9'-]+(?:\s+[A-Za-z][A-Za-z0-9'-]+)+)\s+(?:is|are)\s+([^.!?]{2,120})/);
  if (assertion && assertion[1] && assertion[2]) {
    const subject = titleSubject(assertion[1]);
    if (!isRejectedSubject(subject)) {
      out.push({
        subject: subject,
        text: ensureSentence(subject + ' is ' + assertion[2].trim())
      });
    }
  }

  const labelled = text.match(/^([A-Za-z][A-Za-z0-9]+(?:\s+[A-Za-z][A-Za-z0-9]+)+)\s*[:\-]\s*(.{2,160})$/);
  if (labelled && labelled[1] && labelled[2] && !looksLikeQuestion(text)) {
    const subject = titleSubject(labelled[1]);
    if (!isRejectedSubject(subject)) {
      out.push({
        subject: subject,
        text: ensureSentence(subject + ' is ' + labelled[2].trim())
      });
    }
  }

  if (!out.length && /\b(?:is|are|was|were)\b/i.test(text) && text.split(/\s+/).length >= 4) {
    const words = text.replace(/[.!?]+$/, '').split(/\s+/);
    const subject = titleSubject(words.slice(0, 2).join(' '));
    if (!isRejectedSubject(subject) && !containsBoilerplate(subject)) {
      out.push({ subject: subject, text: ensureSentence(text) });
    }
  }

  return out;
}

function uniqueFacts(candidates) {
  const out = [];
  const seenAtoms = {};
  (Array.isArray(candidates) ? candidates : []).forEach(function (item) {
    const subject = titleSubject(item && item.subject);
    const text = ensureSentence(item && item.text);
    if (!subject || !text) return;
    if (isRejectedSubject(subject)) return;
    if (containsBoilerplate(subject) || containsBoilerplate(text)) return;
    if (looksLikeQuestion(text) || looksLikeSmallTalk(text)) return;
    const atomKey = text.toLowerCase();
    if (seenAtoms[atomKey]) return;
    seenAtoms[atomKey] = true;
    out.push({ subject: subject, text: text });
  });
  return out;
}

function mintAdhesiveId(uuidFn) {
  return 'adh_' + uuidFn();
}

function mintSubqueryId(uuidFn) {
  return 'sq_' + uuidFn();
}

function buildSubqueryToken(input) {
  return {
    subquery_token_id: input.subqueryTokenId,
    text: input.text,
    server_id: input.serverId,
    client_id: input.clientId,
    adhesive_ids: {
      server_id: input.serverId,
      client_id: input.clientId
    }
  };
}

function buildFactRecord(input) {
  return {
    adhesive_id: input.adhesiveId,
    subject: input.subject,
    text: input.text,
    enrichment_status: 'pending',
    enrichment_state: 'pending',
    server_id: input.serverId,
    client_id: input.clientId,
    token_island_id: input.tokenIslandId,
    adhesive_ids: {
      server_id: input.serverId,
      client_id: input.clientId
    }
  };
}

function sliceStructure(rawQuery, ids, uuidFn) {
  const verbatim = rawQuery;
  const working = stripBoilerplateSpans(verbatim);
  const clauses = splitClauses(working);
  const subqueryClauses = [];
  const factCandidates = [];

  clauses.forEach(function (clause) {
    if (!clause || containsBoilerplate(clause)) return;
    subqueryClauses.push(clause);
    extractCandidateFacts(clause).forEach(function (fact) {
      factCandidates.push(fact);
    });
  });

  if (!subqueryClauses.length && working && !containsBoilerplate(working) && !looksLikeSmallTalk(working)) {
    subqueryClauses.push(working);
  }

  const facts = uniqueFacts(factCandidates);
  const subjects = [];
  const seenSubjects = {};
  facts.forEach(function (fact) {
    const key = fact.subject.toLowerCase();
    if (seenSubjects[key]) return;
    seenSubjects[key] = true;
    subjects.push(fact.subject);
  });

  const tokenIslandId = 'tok_srv_' + ids.serverId;
  const factRecords = facts.map(function (fact) {
    return buildFactRecord({
      adhesiveId: mintAdhesiveId(uuidFn),
      subject: fact.subject,
      text: fact.text,
      serverId: ids.serverId,
      clientId: ids.clientId,
      tokenIslandId: tokenIslandId
    });
  });

  const subqueries = subqueryClauses.map(function (clause) {
    return buildSubqueryToken({
      subqueryTokenId: mintSubqueryId(uuidFn),
      text: clause,
      serverId: ids.serverId,
      clientId: ids.clientId
    });
  });

  return {
    subjects: subjects,
    facts: factRecords,
    subqueries: subqueries
  };
}

function buildSlicedTokenIsland(source, sliced) {
  const serverId = islandServerId(source);
  const clientId = islandClientId(source);
  const tokenIslandId = islandTokenId(source, serverId);
  const island = {
    token_id: tokenIslandId,
    token_island_id: tokenIslandId,
    facet: 'token_island',
    port_role: HISTORY_PORT,
    server_id: serverId,
    client_id: clientId,
    adhesive_ids: {
      server_id: serverId,
      client_id: clientId
    },
    raw_query: source.raw_query,
    query_sha256: source.query_sha256 || sha256Hex(source.raw_query),
    island_state: 'sliced_ready',
    subjects: sliced.subjects.slice(),
    facts: sliced.facts.map(cloneJson),
    subqueries: sliced.subqueries.map(cloneJson),
    branch_responses: []
  };
  if (source.session_id) island.session_id = source.session_id;
  if (source.sessionId) island.session_id = source.sessionId;
  if (source.session_metadata && typeof source.session_metadata === 'object') {
    island.session_metadata = cloneJson(source.session_metadata);
  }
  return island;
}

function SlicerFastPass(deps) {
  const d = deps || {};
  this.auditLog = d.auditLog;
  this.validator = d.validator || d.slicerSchemaValidator || createSlicerSchemaValidator();
  this.surrealQuery = d.surrealQuery;
  this.loadTokenIsland = d.loadTokenIsland;
  this.uuidFn = typeof d.uuidFn === 'function' ? d.uuidFn : function () { return crypto.randomUUID(); };
  this.nowFn = typeof d.nowFn === 'function' ? d.nowFn : Date.now;
  this.historyPort = d.historyPort == null ? HISTORY_PORT : Number(d.historyPort);
  this.budgetMs = Number(d.budgetMs) > 0 ? Number(d.budgetMs) : FAST_PASS_BUDGET_MS;

  if (!this.auditLog || typeof this.auditLog.updateStatus !== 'function') {
    throw new Error('invalid_audit_log');
  }
  if (!this.validator || typeof this.validator.validate !== 'function') {
    throw new Error('invalid_validator');
  }
  if (this.historyPort !== HISTORY_PORT) {
    throw new Error('invalid_history_port');
  }
}

SlicerFastPass.prototype.markFailed = function (serverId, code) {
  if (!serverId || typeof this.auditLog.completeTurn !== 'function') return null;
  try {
    return this.auditLog.completeTurn({
      serverId: serverId,
      status: 'failed',
      fullResponse: code
    });
  } catch (err) {
    return null;
  }
};

SlicerFastPass.prototype.resolveIsland = async function (input) {
  const payload = input || {};
  if (payload.tokenIsland && typeof payload.tokenIsland === 'object') {
    return cloneJson(payload.tokenIsland);
  }
  if (payload.island && typeof payload.island === 'object') {
    return cloneJson(payload.island);
  }
  if (payload.raw_query && (payload.server_id || payload.serverId)) {
    return cloneJson(payload);
  }

  const serverId = payload.serverId || payload.server_id;
  if (!serverId) return null;

  if (typeof this.loadTokenIsland === 'function') {
    const loaded = await this.loadTokenIsland(serverId);
    return loaded ? cloneJson(loaded) : null;
  }

  if (typeof this.surrealQuery !== 'function') return null;
  const result = await this.surrealQuery(LOAD_ISLAND_SQL, {
    facet: 'token_island',
    portRole: HISTORY_PORT,
    serverId: serverId
  });
  const rows = lastSurrealRows(result);
  const rawQueued = rows.filter(function (row) {
    return row && row.island_state === 'raw_queued';
  });
  if (rawQueued.length) return cloneJson(rawQueued[rawQueued.length - 1]);
  if (rows.length) return cloneJson(rows[rows.length - 1]);
  return null;
};

SlicerFastPass.prototype.persistHistory = async function (island) {
  if (typeof this.surrealQuery !== 'function') {
    throw new Error('surreal_unconfigured');
  }
  if (Number(island.port_role) !== HISTORY_PORT) {
    throw new Error('history_port_required');
  }
  const commitResult = await this.surrealQuery(TOKEN_ISLAND_SQL, {
    doc: island,
    port: HISTORY_PORT,
    portRole: HISTORY_PORT
  });
  if (surrealCommitFailed(commitResult)) {
    throw new Error('surreal_slice_error');
  }
  return commitResult;
};

SlicerFastPass.prototype.slice = async function (input) {
  const started = Number(this.nowFn());
  const payload = input || {};
  let island;
  try {
    island = await this.resolveIsland(payload);
  } catch (err) {
    island = null;
  }

  const serverId = islandServerId(island) || payload.serverId || payload.server_id || '';
  const clientId = islandClientId(island) || payload.clientId || payload.client_id || '';
  const auditRow = serverId && typeof this.auditLog.findByServerId === 'function'
    ? this.auditLog.findByServerId(serverId)
    : null;
  const verbatimRequest = auditRow && typeof auditRow.full_request === 'string'
    ? auditRow.full_request
    : (island && typeof island.raw_query === 'string' ? island.raw_query : '');

  if (!island || !isUuidV4(serverId) || !isUuidV4(clientId) || typeof island.raw_query !== 'string') {
    if (serverId) this.markFailed(serverId, 'island_missing');
    return {
      ok: false,
      code: 'island_missing',
      serverId: serverId || null,
      clientId: clientId || null,
      fullRequest: verbatimRequest
    };
  }

  if (island.island_state && island.island_state !== 'raw_queued') {
    this.markFailed(serverId, 'island_not_raw_queued');
    return {
      ok: false,
      code: 'island_not_raw_queued',
      serverId: serverId,
      clientId: clientId,
      fullRequest: verbatimRequest
    };
  }

  if (auditRow && auditRow.client_id && auditRow.client_id !== clientId) {
    this.markFailed(serverId, 'adhesive_id_mismatch');
    return {
      ok: false,
      code: 'adhesive_id_mismatch',
      serverId: serverId,
      clientId: clientId,
      fullRequest: verbatimRequest
    };
  }

  this.auditLog.updateStatus(serverId, 'slicing');

  const sliced = sliceStructure(island.raw_query, { serverId: serverId, clientId: clientId }, this.uuidFn);
  const slicedIsland = buildSlicedTokenIsland(island, sliced);
  slicedIsland.raw_query = island.raw_query;

  if (slicedIsland.raw_query !== island.raw_query) {
    this.markFailed(serverId, 'raw_query_mutated');
    return {
      ok: false,
      code: 'raw_query_mutated',
      serverId: serverId,
      clientId: clientId,
      fullRequest: verbatimRequest
    };
  }

  const verdict = this.validator.validate(slicedIsland);
  if (!verdict || verdict.ok !== true) {
    this.markFailed(serverId, 'validator_rejected');
    return {
      ok: false,
      code: 'validator_rejected',
      errors: verdict && Array.isArray(verdict.errors) ? verdict.errors : [{ code: 'validator_rejected', message: 'Schema validator rejected the Token Island.' }],
      serverId: serverId,
      clientId: clientId,
      fullRequest: verbatimRequest
    };
  }

  try {
    await this.persistHistory(verdict.value || slicedIsland);
  } catch (err) {
    this.markFailed(serverId, 'surreal_slice_error');
    return {
      ok: false,
      code: 'surreal_slice_error',
      serverId: serverId,
      clientId: clientId,
      fullRequest: verbatimRequest
    };
  }

  const elapsed = Number(this.nowFn()) - started;
  const handoff = {
    serverId: serverId,
    clientId: clientId,
    tokenIslandId: slicedIsland.token_island_id,
    subqueries: slicedIsland.subqueries.map(cloneJson)
  };

  return {
    ok: true,
    code: 'SLICED_READY',
    serverId: serverId,
    clientId: clientId,
    tokenIslandId: slicedIsland.token_island_id,
    islandState: 'sliced_ready',
    status: 'slicing',
    tokenIsland: slicedIsland,
    handoff: handoff,
    durationMs: elapsed,
    withinBudget: elapsed <= this.budgetMs,
    fullRequest: verbatimRequest
  };
};

function createSlicerFastPass(deps) {
  return new SlicerFastPass(deps);
}

module.exports = {
  HISTORY_PORT: HISTORY_PORT,
  CACHE_PORT: CACHE_PORT,
  FAST_PASS_BUDGET_MS: FAST_PASS_BUDGET_MS,
  TOKEN_ISLAND_SQL: TOKEN_ISLAND_SQL,
  sha256Hex: sha256Hex,
  stripBoilerplateSpans: stripBoilerplateSpans,
  splitClauses: splitClauses,
  sliceStructure: sliceStructure,
  buildSlicedTokenIsland: buildSlicedTokenIsland,
  SlicerFastPass: SlicerFastPass,
  createSlicerFastPass: createSlicerFastPass
};
