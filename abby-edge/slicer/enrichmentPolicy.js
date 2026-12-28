'use strict';

const MAX_SEMANTIC_TERMS = 10;
const DEFAULT_FACT_TIMEOUT_MS = 250;
const ENRICHMENT_STATUS_COMPLETE = 'complete';
const ENRICHMENT_STATUS_FALLBACK = 'fallback';
const ENRICHMENT_STATE_COMPLETE = 'enriched_complete';
const ENRICHMENT_STATE_FALLBACK = 'fallback';

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function asTrimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isGarbageTerm(term) {
  if (!term) return true;
  if (!/[a-z0-9]/i.test(term)) return true;
  return false;
}

function collectRawTerms(input) {
  if (input == null) return [];
  if (typeof input === 'string') return [input];
  if (Array.isArray(input)) {
    const out = [];
    input.forEach(function (item) {
      collectRawTerms(item).forEach(function (term) {
        out.push(term);
      });
    });
    return out;
  }
  if (isPlainObject(input)) {
    if (Array.isArray(input.semantic_facts)) return collectRawTerms(input.semantic_facts);
    if (Array.isArray(input.terms)) return collectRawTerms(input.terms);
    if (typeof input.term === 'string') return [input.term];
    if (typeof input.text === 'string') return [input.text];
  }
  return [];
}

function normalizeSemanticTerms(input) {
  const seen = {};
  const out = [];
  collectRawTerms(input).forEach(function (raw) {
    if (typeof raw !== 'string' && typeof raw !== 'number') return;
    const term = String(raw).trim().toLowerCase().replace(/\s+/g, ' ');
    if (isGarbageTerm(term)) return;
    if (seen[term]) return;
    seen[term] = true;
    if (out.length < MAX_SEMANTIC_TERMS) out.push(term);
  });
  return out;
}

function normalizeHeadword(value, fact) {
  const fromLookup = asTrimmed(value).toLowerCase();
  if (fromLookup) return fromLookup;
  if (isPlainObject(fact) && asTrimmed(fact.subject)) {
    return asTrimmed(fact.subject).toLowerCase();
  }
  return '';
}

function normalizeSense(value, fact) {
  const fromLookup = asTrimmed(value);
  if (fromLookup) return fromLookup;
  if (isPlainObject(fact) && asTrimmed(fact.text)) return asTrimmed(fact.text);
  return '';
}

function normalizePosStructure(value) {
  if (Array.isArray(value)) {
    return value.map(function (item) {
      return asTrimmed(item).toLowerCase();
    }).filter(Boolean).join(' ');
  }
  return asTrimmed(value);
}

function normalizePredicate(value, fact) {
  const fromLookup = asTrimmed(value);
  if (fromLookup) return fromLookup;
  if (isPlainObject(fact) && asTrimmed(fact.text)) return asTrimmed(fact.text);
  return '';
}

function normalizeArguments(value) {
  if (!Array.isArray(value)) {
    if (typeof value === 'string' && asTrimmed(value)) return [asTrimmed(value)];
    return [];
  }
  return value.map(function (item) {
    if (typeof item === 'string') return asTrimmed(item);
    if (isPlainObject(item) && typeof item.text === 'string') return asTrimmed(item.text);
    if (item == null) return '';
    return asTrimmed(String(item));
  }).filter(Boolean);
}

function readDictionaryPayload(payload) {
  const src = isPlainObject(payload) ? payload : {};
  const nested = isPlainObject(src.dictionary) ? src.dictionary : src;
  return {
    headword: nested.headword,
    sense_in_context: nested.sense_in_context || nested.senseInContext || nested.sense
  };
}

function readGrammarPayload(payload) {
  const src = isPlainObject(payload) ? payload : {};
  const nested = isPlainObject(src.grammar) ? src.grammar : src;
  return {
    pos_structure: nested.pos_structure || nested.posStructure || nested.pos,
    predicate: nested.predicate,
    arguments: nested.arguments
  };
}

function preserveFactIdentity(source) {
  const fact = isPlainObject(source) ? cloneJson(source) : {};
  return fact;
}

function buildFallbackFact(fact, reason) {
  const next = preserveFactIdentity(fact);
  next.enrichment_status = ENRICHMENT_STATUS_FALLBACK;
  next.enrichment_state = ENRICHMENT_STATE_FALLBACK;
  next.semantic_facts = Array.isArray(next.semantic_facts)
    ? normalizeSemanticTerms(next.semantic_facts)
    : [];
  next.headword = typeof next.headword === 'string' ? next.headword : '';
  next.sense_in_context = typeof next.sense_in_context === 'string' ? next.sense_in_context : '';
  next.pos_structure = typeof next.pos_structure === 'string' ? next.pos_structure : '';
  next.predicate = typeof next.predicate === 'string' ? next.predicate : '';
  next.arguments = Array.isArray(next.arguments) ? next.arguments.slice() : [];
  if (reason) next.fallback_reason = String(reason);
  return next;
}

function buildEnrichedFact(fact, payloads) {
  const next = preserveFactIdentity(fact);
  const data = payloads || {};
  const dictionary = readDictionaryPayload(data.dictionary || data);
  const grammar = readGrammarPayload(data.grammar || data);
  next.semantic_facts = normalizeSemanticTerms(data.semantic_facts || data.semanticLookup || []);
  next.headword = normalizeHeadword(dictionary.headword, next);
  next.sense_in_context = normalizeSense(dictionary.sense_in_context, next);
  next.pos_structure = normalizePosStructure(grammar.pos_structure);
  next.predicate = normalizePredicate(grammar.predicate, next);
  next.arguments = normalizeArguments(grammar.arguments);
  next.enrichment_status = ENRICHMENT_STATUS_COMPLETE;
  next.enrichment_state = ENRICHMENT_STATE_COMPLETE;
  if (next.fallback_reason) delete next.fallback_reason;
  return next;
}

function isPendingFact(fact) {
  if (!isPlainObject(fact)) return false;
  const status = typeof fact.enrichment_status === 'string' ? fact.enrichment_status : '';
  const state = typeof fact.enrichment_state === 'string' ? fact.enrichment_state : '';
  if (status === ENRICHMENT_STATUS_COMPLETE || status === ENRICHMENT_STATUS_FALLBACK) return false;
  if (state === ENRICHMENT_STATE_COMPLETE || state === ENRICHMENT_STATE_FALLBACK) return false;
  return status === 'pending' || state === 'pending' || (!status && !state);
}

function isSettledFact(fact) {
  if (!isPlainObject(fact)) return false;
  const status = fact.enrichment_status;
  const state = fact.enrichment_state;
  return status === ENRICHMENT_STATUS_COMPLETE ||
    status === ENRICHMENT_STATUS_FALLBACK ||
    state === ENRICHMENT_STATE_COMPLETE ||
    state === ENRICHMENT_STATE_FALLBACK;
}

function allFactsSettled(facts) {
  const list = Array.isArray(facts) ? facts : [];
  if (!list.length) return true;
  return list.every(isSettledFact);
}

function isTimeoutError(err) {
  if (!err) return false;
  if (err.code === 'fact_timeout' || err.name === 'AbortError' || err.name === 'TimeoutError') return true;
  const message = String(err.message || err);
  return /fact_timeout|aborted|timeout/i.test(message);
}

function runWithTimeout(taskFn, timeoutMs) {
  const budget = Number(timeoutMs);
  const ms = Number.isFinite(budget) && budget > 0 ? budget : DEFAULT_FACT_TIMEOUT_MS;
  const controller = new AbortController();
  let timer = null;
  let timedOut = false;

  const workPromise = Promise.resolve().then(function () {
    return taskFn(controller.signal);
  });

  const timeoutPromise = new Promise(function (_, reject) {
    timer = setTimeout(function () {
      timer = null;
      timedOut = true;
      try {
        controller.abort();
      } catch (err) {
        /* abort is best-effort */
      }
      const timeoutErr = new Error('fact_timeout');
      timeoutErr.code = 'fact_timeout';
      reject(timeoutErr);
    }, ms);
  });

  return Promise.race([workPromise, timeoutPromise]).then(function (value) {
    return { ok: true, timedOut: false, value: value };
  }).catch(function (err) {
    return {
      ok: false,
      timedOut: timedOut || isTimeoutError(err),
      error: err
    };
  }).finally(function () {
    if (timer != null) {
      clearTimeout(timer);
      timer = null;
    }
    workPromise.catch(function () {
      /* swallow late provider rejection after timeout */
    });
  });
}

function createEnrichmentPolicy(options) {
  const opts = options || {};
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_FACT_TIMEOUT_MS;
  const maxSemanticTerms = MAX_SEMANTIC_TERMS;

  return {
    timeoutMs: timeoutMs,
    maxSemanticTerms: maxSemanticTerms,
    normalizeSemanticTerms: normalizeSemanticTerms,
    buildFallbackFact: buildFallbackFact,
    buildEnrichedFact: buildEnrichedFact,
    isPendingFact: isPendingFact,
    isSettledFact: isSettledFact,
    allFactsSettled: allFactsSettled,
    isTimeoutError: isTimeoutError,
    runWithTimeout: function (taskFn, overrideMs) {
      const budget = Number(overrideMs) > 0 ? Number(overrideMs) : timeoutMs;
      return runWithTimeout(taskFn, budget);
    }
  };
}

module.exports = {
  MAX_SEMANTIC_TERMS: MAX_SEMANTIC_TERMS,
  DEFAULT_FACT_TIMEOUT_MS: DEFAULT_FACT_TIMEOUT_MS,
  ENRICHMENT_STATUS_COMPLETE: ENRICHMENT_STATUS_COMPLETE,
  ENRICHMENT_STATUS_FALLBACK: ENRICHMENT_STATUS_FALLBACK,
  ENRICHMENT_STATE_COMPLETE: ENRICHMENT_STATE_COMPLETE,
  ENRICHMENT_STATE_FALLBACK: ENRICHMENT_STATE_FALLBACK,
  normalizeSemanticTerms: normalizeSemanticTerms,
  buildFallbackFact: buildFallbackFact,
  buildEnrichedFact: buildEnrichedFact,
  isPendingFact: isPendingFact,
  isSettledFact: isSettledFact,
  allFactsSettled: allFactsSettled,
  isTimeoutError: isTimeoutError,
  runWithTimeout: runWithTimeout,
  createEnrichmentPolicy: createEnrichmentPolicy
};
