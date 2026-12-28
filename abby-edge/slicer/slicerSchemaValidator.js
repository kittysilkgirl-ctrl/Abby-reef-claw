'use strict';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ISLAND_STATES = Object.freeze([
  'raw_queued',
  'sliced_ready',
  'enriched_complete',
  'responses_attached'
]);

const ENRICHMENT_STATUSES = Object.freeze([
  'pending',
  'complete',
  'fallback'
]);

const REJECTED_SUBJECTS = Object.freeze([
  'start',
  'whole',
  'two',
  'group',
  'budget',
  'size',
  'quick',
  'give',
  'general_turn',
  'user_stated_fact'
]);

const STOPWORD_SUBJECTS = Object.freeze([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'of', 'to', 'in', 'on', 'at',
  'for', 'from', 'with', 'by', 'as', 'is', 'are', 'was', 'were', 'be',
  'this', 'that', 'these', 'those', 'it', 'its', 'my', 'our', 'your',
  'i', 'we', 'you', 'they', 'he', 'she', 'me', 'us', 'them'
]);

const SMOKE_MARKERS = Object.freeze([
  'pr14-smoke',
  'pr15-smoke',
  'pr16-smoke',
  'spirelight walk',
  'smoke-test',
  'smoke test',
  'smoketest'
]);

const SMALL_TALK_PATTERNS = Object.freeze([
  /^(hi|hello|hey|yo|hiya|howdy)([\s,!.?]|$)/i,
  /^(thanks|thank you|cheers|ta)([\s,!.?]|$)/i,
  /^(good\s+(morning|afternoon|evening|night))([\s,!.?]|$)/i,
  /^(how are you|how's it going|hows it going|what's up|whats up)([\s,!.?]|$)/i,
  /^(who are you|what are you|who is this)([\s,!.?]|$)/i,
  /^(ok|okay|cool|nice|great|lol|haha)([\s,!.?]|$)/i,
  /^(bye|goodbye|see you|see ya)([\s,!.?]|$)/i
]);

const ISLAND_STATE_SET = toSet(ISLAND_STATES);
const ENRICHMENT_SET = toSet(ENRICHMENT_STATUSES);
const REJECTED_SUBJECT_SET = toSet(REJECTED_SUBJECTS);
const STOPWORD_SET = toSet(STOPWORD_SUBJECTS);

function toSet(list) {
  return list.reduce(function (acc, item) {
    acc[item] = true;
    return acc;
  }, {});
}

function pushError(errors, code, message, path) {
  errors.push({
    code: code,
    message: message,
    path: path || ''
  });
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function isUuidV4(value) {
  return typeof value === 'string' && UUID_V4_RE.test(value);
}

function asTrimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeKey(value) {
  return asTrimmed(value).toLowerCase().replace(/[\s-]+/g, '_');
}

function containsSmokeMarker(text) {
  const low = String(text || '').toLowerCase();
  return SMOKE_MARKERS.some(function (marker) {
    return low.indexOf(marker) !== -1;
  });
}

function containsBoilerplate(text) {
  const s = String(text || '');
  if (!s) return false;
  if (/\bDIRECTIVES\s*:/i.test(s)) return true;
  if (/\bCR WORKFLOW\b/i.test(s)) return true;
  if (/\bSTEP_FAILED\b/i.test(s)) return true;
  if (/\bGROK VIDEO\s*\[/i.test(s)) return true;
  if (/\bWORKFLOW\s*:/i.test(s)) return true;
  if (/(^|\n)\s*WORKFLOW\b/i.test(s)) return true;
  if (/\bFACTS\s*:/i.test(s)) return true;
  if (/(^|\n)\s*FACTS\b/i.test(s)) return true;
  if (/\bCONSTRAINTS\s*:/i.test(s) && /\bTL;DR\b/i.test(s)) return true;
  return containsSmokeMarker(s);
}

function looksLikeQuestion(text) {
  const s = asTrimmed(text);
  if (!s) return false;
  if (/\?\s*$/.test(s)) return true;
  return /^(who|what|when|where|why|how|is|are|do|does|did|can|could|would|will|should|may|might)\b/i.test(s);
}

function looksLikeSmallTalk(text) {
  const s = asTrimmed(text);
  if (!s) return false;
  if (/^who are you\b/i.test(s)) return true;
  return SMALL_TALK_PATTERNS.some(function (re) {
    return re.test(s);
  });
}

function looksLikeUnverified(text) {
  return /\bunverified\b/i.test(String(text || ''));
}

function looksLikeGarbledFragment(text) {
  const s = String(text || '');
  if (!s) return false;
  if (/^[;,:.\-–—]+\s*/.test(s) && /[A-Za-z]/.test(s)) return true;
  if (/^;\s*SK\b/i.test(s.trim())) return true;
  return false;
}

function looksLikeMarkdownBullet(text) {
  return /^\s*([-*+]|\d+[.)])\s+\S/.test(String(text || ''));
}

function subjectTokens(subject) {
  return asTrimmed(subject).split(/[\s_]+/).filter(Boolean);
}

function isRejectedSubject(subject) {
  const raw = asTrimmed(subject);
  if (!raw) return true;
  const key = normalizeKey(raw);
  if (REJECTED_SUBJECT_SET[key] || REJECTED_SUBJECT_SET[raw.toLowerCase()]) return true;
  const tokens = subjectTokens(raw);
  if (tokens.length === 0) return true;
  if (tokens.length === 1) return true;
  if (tokens.every(function (token) { return STOPWORD_SET[token.toLowerCase()]; })) return true;
  if (REJECTED_SUBJECT_SET[tokens[0].toLowerCase()] && tokens.length < 2) return true;
  return false;
}

function factAtom(fact) {
  if (typeof fact === 'string') return fact;
  if (!isPlainObject(fact)) return '';
  if (typeof fact.text === 'string') return fact.text;
  if (typeof fact.atom === 'string') return fact.atom;
  if (typeof fact.fact === 'string') return fact.fact;
  if (typeof fact.span === 'string') return fact.span;
  return '';
}

function factSubject(fact) {
  if (!isPlainObject(fact)) return '';
  return typeof fact.subject === 'string' ? fact.subject : '';
}

function factAdhesiveId(fact) {
  if (!isPlainObject(fact)) return '';
  if (typeof fact.adhesive_id === 'string') return fact.adhesive_id;
  return '';
}

function factEnrichmentStatus(fact) {
  if (!isPlainObject(fact)) return '';
  if (typeof fact.enrichment_status === 'string') return fact.enrichment_status;
  return '';
}

function parseCandidate(input) {
  if (typeof input === 'string') {
    try {
      return { ok: true, value: JSON.parse(input) };
    } catch (err) {
      return { ok: false, errors: [{ code: 'malformed_json', message: 'Token Island JSON is malformed.', path: '' }] };
    }
  }
  if (input == null) {
    return { ok: false, errors: [{ code: 'malformed_json', message: 'Token Island payload is missing.', path: '' }] };
  }
  if (!isPlainObject(input)) {
    return { ok: false, errors: [{ code: 'malformed_json', message: 'Token Island payload must be a JSON object.', path: '' }] };
  }
  return { ok: true, value: input };
}

function readDualIds(island) {
  const adhesive = isPlainObject(island.adhesive_ids) ? island.adhesive_ids : {};
  const serverId = island.server_id || adhesive.server_id || '';
  const clientId = island.client_id || adhesive.client_id || '';
  return {
    serverId: serverId,
    clientId: clientId,
    adhesiveServerId: adhesive.server_id,
    adhesiveClientId: adhesive.client_id
  };
}

function readTokenIslandId(island) {
  if (typeof island.token_island_id === 'string' && island.token_island_id) return island.token_island_id;
  if (typeof island.token_id === 'string' && island.token_id) return island.token_id;
  return '';
}

function validateFactRecord(fact, index, errors, seenAdhesive, seenAtoms, islandIds) {
  const path = 'facts[' + index + ']';
  if (typeof fact === 'string') {
    pushError(errors, 'empty_atom', 'Fact records must be objects with an atom and adhesive_id.', path);
    return { atom: fact, subject: '', question: looksLikeQuestion(fact) };
  }
  if (!isPlainObject(fact)) {
    pushError(errors, 'malformed_fact', 'Fact record is malformed.', path);
    return { atom: '', subject: '', question: false };
  }

  const atom = factAtom(fact);
  const subject = factSubject(fact);
  const adhesiveId = factAdhesiveId(fact);
  const enrichment = factEnrichmentStatus(fact);

  if (!asTrimmed(atom)) {
    pushError(errors, 'empty_atom', 'Fact atom is empty.', path + '.text');
  }
  if (!asTrimmed(subject)) {
    pushError(errors, 'empty_subject', 'Fact subject is empty.', path + '.subject');
  } else if (isRejectedSubject(subject)) {
    pushError(errors, 'rejected_subject', 'Fact subject is truncated, single-word, or a stopword.', path + '.subject');
  }

  if (!adhesiveId) {
    pushError(errors, 'missing_adhesive_id', 'Fact is missing adhesive_id.', path + '.adhesive_id');
  } else if (seenAdhesive[adhesiveId]) {
    pushError(errors, 'duplicate_adhesive_id', 'adhesive_id values must be unique within the Token Island.', path + '.adhesive_id');
  } else {
    seenAdhesive[adhesiveId] = true;
  }

  if (!enrichment) {
    pushError(errors, 'missing_enrichment_status', 'Fact is missing enrichment_status.', path + '.enrichment_status');
  } else if (!ENRICHMENT_SET[enrichment]) {
    pushError(errors, 'invalid_enrichment_status', 'Fact enrichment_status is not a locked enum value.', path + '.enrichment_status');
  }

  if (fact.server_id && islandIds.serverId && fact.server_id !== islandIds.serverId) {
    pushError(errors, 'adhesive_id_mismatch', 'Fact server_id does not match the Token Island.', path + '.server_id');
  }
  if (fact.client_id && islandIds.clientId && fact.client_id !== islandIds.clientId) {
    pushError(errors, 'adhesive_id_mismatch', 'Fact client_id does not match the Token Island.', path + '.client_id');
  }

  const blob = [subject, atom].join(' ');
  if (containsBoilerplate(blob) || containsBoilerplate(subject) || containsBoilerplate(atom)) {
    pushError(errors, 'boilerplate_fact', 'Fact contains workflow, directive, or prompt boilerplate.', path);
  }
  if (looksLikeUnverified(blob)) {
    pushError(errors, 'unverified_fact', 'Fact contains an Unverified reply.', path);
  }
  if (looksLikeGarbledFragment(atom) || looksLikeGarbledFragment(subject)) {
    pushError(errors, 'garbled_fragment', 'Fact contains a garbled leading punctuation fragment.', path);
  }
  if (looksLikeQuestion(atom) || looksLikeSmallTalk(atom) || looksLikeSmallTalk(subject) || /^who are you\b/i.test(asTrimmed(atom))) {
    pushError(errors, 'question_or_smalltalk', 'Questions and conversational small talk must not be stored as facts.', path);
  }

  const atomKey = asTrimmed(atom).toLowerCase();
  if (atomKey) {
    if (seenAtoms[atomKey]) {
      pushError(errors, 'duplicate_atom', 'Duplicate atoms are not allowed within the same Token Island.', path);
    } else {
      seenAtoms[atomKey] = true;
    }
  }

  return {
    atom: atom,
    subject: subject,
    question: looksLikeQuestion(atom)
  };
}

function validateSubjects(subjects, factsLength, errors) {
  if (!Array.isArray(subjects)) {
    pushError(errors, 'missing_subjects', 'subjects[] is required.', 'subjects');
    return;
  }
  if (factsLength > 0 && subjects.length === 0) {
    pushError(errors, 'empty_subjects', 'subjects[] must not be empty when facts[] is populated.', 'subjects');
  }
  subjects.forEach(function (subject, index) {
    const path = 'subjects[' + index + ']';
    if (typeof subject !== 'string' || !asTrimmed(subject)) {
      pushError(errors, 'empty_subject', 'Subject is empty.', path);
      return;
    }
    if (isRejectedSubject(subject)) {
      pushError(errors, 'rejected_subject', 'Subject is truncated, single-word, or a stopword.', path);
    }
    if (containsBoilerplate(subject)) {
      pushError(errors, 'boilerplate_subject', 'Subject contains workflow, directive, or prompt boilerplate.', path);
    }
  });
}

function validateSubqueries(subqueries, islandIds, errors) {
  if (!Array.isArray(subqueries)) {
    pushError(errors, 'missing_subqueries', 'subqueries[] is required.', 'subqueries');
    return;
  }
  subqueries.forEach(function (item, index) {
    const path = 'subqueries[' + index + ']';
    if (!isPlainObject(item)) {
      pushError(errors, 'malformed_subquery', 'Subquery token is malformed.', path);
      return;
    }
    const adhesive = isPlainObject(item.adhesive_ids) ? item.adhesive_ids : {};
    const serverId = item.server_id || adhesive.server_id;
    const clientId = item.client_id || adhesive.client_id;
    if (!isUuidV4(serverId) || serverId !== islandIds.serverId) {
      pushError(errors, 'subquery_adhesive_mismatch', 'Subquery token must carry the island server_id.', path + '.server_id');
    }
    if (!isUuidV4(clientId) || clientId !== islandIds.clientId) {
      pushError(errors, 'subquery_adhesive_mismatch', 'Subquery token must carry the island client_id.', path + '.client_id');
    }
    if (!asTrimmed(item.text) && !asTrimmed(item.query)) {
      pushError(errors, 'empty_atom', 'Subquery token text is empty.', path + '.text');
    }
  });
}

function validateTokenIsland(input) {
  const parsed = parseCandidate(input);
  if (!parsed.ok) return parsed;

  const island = parsed.value;
  const errors = [];
  const ids = readDualIds(island);
  const tokenIslandId = readTokenIslandId(island);

  if (!isUuidV4(ids.serverId)) {
    pushError(errors, 'invalid_server_id', 'server_id is missing or not a UUIDv4 adhesive ID.', 'server_id');
  }
  if (!isUuidV4(ids.clientId)) {
    pushError(errors, 'invalid_client_id', 'client_id is missing or not a UUIDv4 adhesive ID.', 'client_id');
  }
  if (!isPlainObject(island.adhesive_ids)) {
    pushError(errors, 'missing_adhesive_ids', 'adhesive_ids { server_id, client_id } is required.', 'adhesive_ids');
  } else {
    if (ids.adhesiveServerId !== ids.serverId) {
      pushError(errors, 'adhesive_id_mismatch', 'adhesive_ids.server_id must match server_id.', 'adhesive_ids.server_id');
    }
    if (ids.adhesiveClientId !== ids.clientId) {
      pushError(errors, 'adhesive_id_mismatch', 'adhesive_ids.client_id must match client_id.', 'adhesive_ids.client_id');
    }
  }

  if (!tokenIslandId) {
    pushError(errors, 'missing_token_island_id', 'token_island_id is missing.', 'token_island_id');
  } else if (isUuidV4(ids.serverId) && tokenIslandId !== 'tok_srv_' + ids.serverId) {
    pushError(errors, 'invalid_token_island_id', 'token_island_id must equal tok_srv_<server_id>.', 'token_island_id');
  }
  if (island.token_id && tokenIslandId && island.token_id !== tokenIslandId) {
    pushError(errors, 'invalid_token_island_id', 'token_id must match token_island_id.', 'token_id');
  }

  if (island.facet && island.facet !== 'token_island') {
    pushError(errors, 'invalid_facet', 'facet must be token_island.', 'facet');
  }
  if (island.port_role != null && Number(island.port_role) !== 8812) {
    pushError(errors, 'invalid_port_role', 'Token Island writes must use History port_role 8812.', 'port_role');
  }
  if (island.island_state && !ISLAND_STATE_SET[island.island_state]) {
    pushError(errors, 'invalid_island_state', 'island_state is not a locked enum value.', 'island_state');
  }
  if (typeof island.raw_query !== 'string') {
    pushError(errors, 'missing_raw_query', 'raw_query must be the verbatim raw query string.', 'raw_query');
  }

  if (!Array.isArray(island.facts)) {
    pushError(errors, 'missing_facts', 'facts[] is required.', 'facts');
  }

  const facts = Array.isArray(island.facts) ? island.facts : [];
  validateSubjects(island.subjects, facts.length, errors);

  const seenAdhesive = {};
  const seenAtoms = {};
  const inspected = facts.map(function (fact, index) {
    return validateFactRecord(fact, index, errors, seenAdhesive, seenAtoms, ids);
  });

  if (inspected.length >= 2 && inspected[0].question && (asTrimmed(inspected[1].atom) || looksLikeMarkdownBullet(inspected[1].atom))) {
    pushError(
      errors,
      'question_answer_pair',
      'A question in facts[0] paired with an answer or Markdown bullet in facts[1] is rejected.',
      'facts'
    );
  }

  if (island.island_state === 'sliced_ready' || island.island_state === 'raw_queued' || !island.island_state) {
    validateSubqueries(island.subqueries == null ? [] : island.subqueries, ids, errors);
  } else if (island.subqueries != null) {
    validateSubqueries(island.subqueries, ids, errors);
  }

  if (Array.isArray(island.branch_responses) === false && island.branch_responses != null) {
    pushError(errors, 'malformed_branch_responses', 'branch_responses[] must be an array.', 'branch_responses');
  }

  if (errors.length) {
    return { ok: false, errors: errors };
  }

  return {
    ok: true,
    value: island
  };
}

function createSlicerSchemaValidator() {
  return {
    validate: validateTokenIsland,
    validateTokenIsland: validateTokenIsland
  };
}

module.exports = {
  UUID_V4_RE: UUID_V4_RE,
  ISLAND_STATES: ISLAND_STATES,
  ENRICHMENT_STATUSES: ENRICHMENT_STATUSES,
  REJECTED_SUBJECTS: REJECTED_SUBJECTS,
  isUuidV4: isUuidV4,
  containsBoilerplate: containsBoilerplate,
  looksLikeQuestion: looksLikeQuestion,
  looksLikeSmallTalk: looksLikeSmallTalk,
  isRejectedSubject: isRejectedSubject,
  validateTokenIsland: validateTokenIsland,
  createSlicerSchemaValidator: createSlicerSchemaValidator
};
