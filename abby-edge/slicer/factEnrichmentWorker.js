'use strict';

const {
  createEnrichmentPolicy,
  isTimeoutError
} = require('./enrichmentPolicy.js');
const { createSlicerSchemaValidator } = require('./slicerSchemaValidator.js');

const HISTORY_PORT = 8812;
const CACHE_PORT = 8811;
const TOKEN_ISLAND_SQL = 'CREATE adhesive_token CONTENT $doc;';
const LOAD_ISLAND_SQL = [
  'SELECT * FROM adhesive_token',
  'WHERE facet = $facet',
  'AND port_role = $portRole',
  'AND adhesive_ids.server_id = $serverId',
  'ORDER BY island_state ASC',
  'LIMIT 8;'
].join(' ');

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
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
  return serverId ? 'tok_srv_' + serverId : '';
}

function noopLogger() {
  return {
    debug: function () {},
    info: function () {},
    warn: function () {},
    error: function () {}
  };
}

function resolveLogger(logger) {
  if (!logger) return noopLogger();
  if (typeof logger === 'function') {
    return {
      debug: logger,
      info: logger,
      warn: logger,
      error: logger
    };
  }
  return {
    debug: typeof logger.debug === 'function' ? logger.debug.bind(logger) : function () {},
    info: typeof logger.info === 'function' ? logger.info.bind(logger) : function () {},
    warn: typeof logger.warn === 'function' ? logger.warn.bind(logger) : function () {},
    error: typeof logger.error === 'function' ? logger.error.bind(logger) : function () {}
  };
}

function asLookupFn(lookup, methodNames) {
  if (typeof lookup === 'function') return lookup;
  if (!isPlainObject(lookup)) return null;
  for (let i = 0; i < methodNames.length; i += 1) {
    const name = methodNames[i];
    if (typeof lookup[name] === 'function') return lookup[name].bind(lookup);
  }
  return null;
}

function neverReject(promise, onError) {
  return Promise.resolve(promise).then(function (value) {
    return value;
  }).catch(function (err) {
    if (typeof onError === 'function') {
      try { onError(err); } catch (logErr) { /* logger must not throw */ }
    }
    return {
      ok: false,
      code: 'enrichment_failed',
      error: err && err.message ? String(err.message) : 'enrichment_failed'
    };
  });
}

function FactEnrichmentWorker(deps) {
  const d = deps || {};
  this.surrealStore = d.surrealStore;
  this.semanticLookup = asLookupFn(d.semanticLookup, ['lookup', 'semanticLookup', 'search']);
  this.dictionaryLookup = asLookupFn(d.dictionaryLookup, ['lookup', 'dictionaryLookup', 'define']);
  this.grammarLookup = asLookupFn(d.grammarLookup, ['lookup', 'grammarLookup', 'parse']);
  this.enrichmentPolicy = d.enrichmentPolicy || createEnrichmentPolicy({ timeoutMs: d.timeoutMs });
  this.validator = d.validator || d.slicerSchemaValidator || createSlicerSchemaValidator();
  this.logger = resolveLogger(d.logger);
  this.historyPort = d.historyPort == null ? HISTORY_PORT : Number(d.historyPort);
  this.inflight = [];

  if (!this.surrealStore) {
    throw new Error('invalid_surreal_store');
  }
  if (!this.semanticLookup) {
    throw new Error('invalid_semantic_lookup');
  }
  if (!this.dictionaryLookup) {
    throw new Error('invalid_dictionary_lookup');
  }
  if (!this.grammarLookup) {
    throw new Error('invalid_grammar_lookup');
  }
  if (!this.enrichmentPolicy || typeof this.enrichmentPolicy.runWithTimeout !== 'function') {
    throw new Error('invalid_enrichment_policy');
  }
  if (!this.validator || typeof this.validator.validate !== 'function') {
    throw new Error('invalid_validator');
  }
  if (this.historyPort !== HISTORY_PORT) {
    throw new Error('invalid_history_port');
  }
}

FactEnrichmentWorker.prototype.log = function (level, message, extra) {
  const fn = this.logger && this.logger[level];
  if (typeof fn !== 'function') return;
  try {
    fn(message, extra);
  } catch (err) {
    /* optional logger must never stall enrichment */
  }
};

FactEnrichmentWorker.prototype.surrealQuery = function (sql, vars) {
  const store = this.surrealStore;
  if (typeof store === 'function') return store(sql, vars);
  if (store && typeof store.surrealQuery === 'function') return store.surrealQuery(sql, vars);
  if (store && typeof store.query === 'function') return store.query(sql, vars);
  return null;
};

FactEnrichmentWorker.prototype.loadIsland = async function (input) {
  const payload = input || {};
  if (isPlainObject(payload.tokenIsland)) return cloneJson(payload.tokenIsland);
  if (isPlainObject(payload.island)) return cloneJson(payload.island);
  if (payload.island_state && (payload.server_id || payload.serverId || (payload.adhesive_ids && payload.adhesive_ids.server_id))) {
    return cloneJson(payload);
  }

  const serverId = payload.serverId || payload.server_id;
  if (!serverId) return null;

  const store = this.surrealStore;
  if (store && typeof store.loadTokenIsland === 'function') {
    const loaded = await store.loadTokenIsland(serverId);
    return loaded ? cloneJson(loaded) : null;
  }
  if (store && typeof store.loadIsland === 'function') {
    const loaded = await store.loadIsland(serverId);
    return loaded ? cloneJson(loaded) : null;
  }

  const query = this.surrealQuery(LOAD_ISLAND_SQL, {
    facet: 'token_island',
    portRole: HISTORY_PORT,
    serverId: serverId
  });
  if (!query) return null;
  const result = await query;
  const rows = lastSurrealRows(result);
  if (!rows.length) return null;
  const sliced = rows.filter(function (row) {
    return row && row.island_state === 'sliced_ready';
  });
  if (sliced.length) return cloneJson(sliced[sliced.length - 1]);
  return cloneJson(rows[rows.length - 1]);
};

FactEnrichmentWorker.prototype.persistHistory = async function (island) {
  if (Number(island.port_role) !== HISTORY_PORT) {
    throw new Error('history_port_required');
  }
  const store = this.surrealStore;
  if (store && typeof store.persistHistory === 'function') {
    const persisted = await store.persistHistory(cloneJson(island), HISTORY_PORT);
    if (surrealCommitFailed(persisted)) {
      throw new Error('surreal_enrichment_error');
    }
    return persisted;
  }

  const query = this.surrealQuery(TOKEN_ISLAND_SQL, {
    doc: island,
    port: HISTORY_PORT,
    portRole: HISTORY_PORT
  });
  if (!query) {
    throw new Error('surreal_unconfigured');
  }
  const commitResult = await query;
  if (surrealCommitFailed(commitResult)) {
    throw new Error('surreal_enrichment_error');
  }
  return commitResult;
};

FactEnrichmentWorker.prototype.lookupContext = function (island, fact, signal) {
  return {
    fact: cloneJson(fact),
    subject: fact && fact.subject,
    text: fact && fact.text,
    raw_query: island && island.raw_query,
    server_id: islandServerId(island),
    client_id: islandClientId(island),
    token_island_id: islandTokenId(island, islandServerId(island)),
    signal: signal
  };
};

FactEnrichmentWorker.prototype.callLookup = function (lookupFn, fact, context) {
  return Promise.resolve().then(function () {
    return lookupFn(fact, context);
  });
};

FactEnrichmentWorker.prototype.enrichOneFact = async function (island, fact) {
  const policy = this.enrichmentPolicy;
  const self = this;
  if (!policy.isPendingFact(fact)) {
    return cloneJson(fact);
  }

  const outcome = await policy.runWithTimeout(async function (signal) {
    const context = self.lookupContext(island, fact, signal);
    const semanticRaw = await self.callLookup(self.semanticLookup, fact, context);
    if (signal && signal.aborted) {
      const abortErr = new Error('fact_timeout');
      abortErr.code = 'fact_timeout';
      throw abortErr;
    }
    const dictionaryRaw = await self.callLookup(self.dictionaryLookup, fact, context);
    if (signal && signal.aborted) {
      const abortErr = new Error('fact_timeout');
      abortErr.code = 'fact_timeout';
      throw abortErr;
    }
    const grammarRaw = await self.callLookup(self.grammarLookup, fact, context);
    if (signal && signal.aborted) {
      const abortErr = new Error('fact_timeout');
      abortErr.code = 'fact_timeout';
      throw abortErr;
    }
    return {
      semantic_facts: semanticRaw,
      dictionary: dictionaryRaw,
      grammar: grammarRaw
    };
  });

  if (!outcome.ok) {
    const reason = outcome.timedOut || isTimeoutError(outcome.error) ? 'fact_timeout' : 'provider_error';
    this.log('warn', 'fact enrichment fell back', {
      adhesive_id: fact && fact.adhesive_id,
      reason: reason
    });
    return policy.buildFallbackFact(fact, reason);
  }

  try {
    return policy.buildEnrichedFact(fact, outcome.value);
  } catch (err) {
    this.log('warn', 'fact enrichment payload rejected', {
      adhesive_id: fact && fact.adhesive_id
    });
    return policy.buildFallbackFact(fact, 'provider_error');
  }
};

FactEnrichmentWorker.prototype.enrichIsland = function (input) {
  const self = this;
  return neverReject(self.enrichIslandUnsafe(input), function (err) {
    self.log('error', 'island enrichment failed', {
      error: err && err.message ? String(err.message) : 'enrichment_failed'
    });
  });
};

FactEnrichmentWorker.prototype.enrichIslandUnsafe = async function (input) {
  const payload = input || {};
  let island;
  try {
    island = await this.loadIsland(payload);
  } catch (err) {
    island = null;
  }

  const serverId = islandServerId(island) || payload.serverId || payload.server_id || '';
  const clientId = islandClientId(island) || payload.clientId || payload.client_id || '';
  const verbatimRaw = island && typeof island.raw_query === 'string' ? island.raw_query : '';

  if (!island || typeof island.raw_query !== 'string') {
    return {
      ok: false,
      code: 'island_missing',
      serverId: serverId || null,
      clientId: clientId || null
    };
  }

  if (island.island_state && island.island_state !== 'sliced_ready' && island.island_state !== 'enriched_complete') {
    return {
      ok: false,
      code: 'island_not_sliced_ready',
      serverId: serverId,
      clientId: clientId,
      tokenIsland: cloneJson(island)
    };
  }

  const working = cloneJson(island);
  working.raw_query = verbatimRaw;
  working.port_role = HISTORY_PORT;
  const facts = Array.isArray(working.facts) ? working.facts : [];
  const pendingIndexes = [];
  facts.forEach(function (fact, index) {
    if (this.enrichmentPolicy.isPendingFact(fact)) pendingIndexes.push(index);
  }, this);

  const self = this;
  const settledFacts = await Promise.all(pendingIndexes.map(function (index) {
    return self.enrichOneFact(working, facts[index]).then(function (enriched) {
      return { index: index, fact: enriched };
    });
  }));

  settledFacts.forEach(function (entry) {
    working.facts[entry.index] = entry.fact;
  });

  if (working.raw_query !== verbatimRaw) {
    working.raw_query = verbatimRaw;
  }

  if (this.enrichmentPolicy.allFactsSettled(working.facts)) {
    working.island_state = 'enriched_complete';
  } else {
    working.island_state = 'sliced_ready';
  }

  const verdict = this.validator.validate(working);
  if (!verdict || verdict.ok !== true) {
    this.log('warn', 'enriched Token Island failed schema validation', {
      server_id: serverId
    });
    return {
      ok: false,
      code: 'validator_rejected',
      errors: verdict && Array.isArray(verdict.errors) ? verdict.errors : [],
      serverId: serverId,
      clientId: clientId,
      tokenIsland: working
    };
  }

  const toWrite = verdict.value || working;
  toWrite.raw_query = verbatimRaw;
  toWrite.port_role = HISTORY_PORT;

  try {
    await this.persistHistory(toWrite);
  } catch (err) {
    this.log('error', 'History 8812 enrichment write failed', {
      server_id: serverId
    });
    return {
      ok: false,
      code: 'surreal_enrichment_error',
      serverId: serverId,
      clientId: clientId,
      tokenIsland: toWrite
    };
  }

  return {
    ok: true,
    code: toWrite.island_state === 'enriched_complete' ? 'ENRICHED_COMPLETE' : 'ENRICHMENT_PARTIAL',
    serverId: serverId,
    clientId: clientId,
    tokenIslandId: islandTokenId(toWrite, serverId),
    islandState: toWrite.island_state,
    tokenIsland: toWrite,
    factCount: Array.isArray(toWrite.facts) ? toWrite.facts.length : 0
  };
};

FactEnrichmentWorker.prototype.enqueueIsland = function (input) {
  const self = this;
  const settled = neverReject(
    Promise.resolve().then(function () {
      return self.enrichIsland(input);
    }),
    function (err) {
      self.log('error', 'queued island enrichment failed', {
        error: err && err.message ? String(err.message) : 'enrichment_failed'
      });
    }
  );

  this.inflight.push(settled);
  settled.finally(function () {
    const idx = self.inflight.indexOf(settled);
    if (idx !== -1) self.inflight.splice(idx, 1);
  });

  return Promise.resolve({
    ok: true,
    accepted: true,
    queued: true,
    settled: settled
  });
};

FactEnrichmentWorker.prototype.drain = function () {
  const pending = this.inflight.slice();
  return Promise.all(pending).then(function (results) {
    return results;
  });
};

function createFactEnrichmentWorker(deps) {
  return new FactEnrichmentWorker(deps);
}

module.exports = {
  HISTORY_PORT: HISTORY_PORT,
  CACHE_PORT: CACHE_PORT,
  TOKEN_ISLAND_SQL: TOKEN_ISLAND_SQL,
  FactEnrichmentWorker: FactEnrichmentWorker,
  createFactEnrichmentWorker: createFactEnrichmentWorker
};
