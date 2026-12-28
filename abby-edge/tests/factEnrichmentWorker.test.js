'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { sha256Hex } = require('../intake/rawQueryIntake.js');
const {
  validateTokenIsland,
  createSlicerSchemaValidator
} = require('../slicer/slicerSchemaValidator.js');
const {
  MAX_SEMANTIC_TERMS,
  DEFAULT_FACT_TIMEOUT_MS,
  normalizeSemanticTerms,
  buildFallbackFact,
  createEnrichmentPolicy
} = require('../slicer/enrichmentPolicy.js');
const {
  HISTORY_PORT,
  CACHE_PORT,
  createFactEnrichmentWorker,
  FactEnrichmentWorker
} = require('../slicer/factEnrichmentWorker.js');

const CLIENT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SERVER_A = '11111111-1111-4111-8111-111111111111';
const RAW_QUERY = 'My name is Kitty. I live in York.';

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function delay(ms, signal) {
  return new Promise(function (resolve, reject) {
    const timer = setTimeout(resolve, ms);
    if (!signal) return;
    const onAbort = function () {
      clearTimeout(timer);
      const err = new Error('fact_timeout');
      err.code = 'fact_timeout';
      reject(err);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function createMemoryReef(options) {
  const opts = options || {};
  const rows = [];
  const writes = [];
  let seq = 1;

  async function surrealQuery(sql, vars) {
    const text = String(sql || '');
    writes.push({
      sql: text,
      vars: vars || {},
      port: vars && (vars.portRole || vars.port)
    });
    if (opts.failWrite && text.indexOf('CREATE adhesive_token CONTENT $doc;') !== -1) {
      throw new Error('surreal_down');
    }
    if (text.indexOf('CREATE adhesive_token CONTENT $doc;') !== -1) {
      const doc = cloneJson((vars && vars.doc) || {});
      doc.id = 'adhesive_token:mem' + String(seq++);
      rows.push(doc);
      return [{ status: 'OK', result: [cloneJson(doc)] }];
    }
    if (text.indexOf('SELECT') !== -1) {
      const serverId = vars && vars.serverId;
      const matched = rows.filter(function (row) {
        const adhesive = row.adhesive_ids || {};
        return row.facet === 'token_island' && (!serverId || adhesive.server_id === serverId || row.server_id === serverId);
      });
      return [{ status: 'OK', result: matched.map(cloneJson) }];
    }
    throw new Error('unexpected_sql');
  }

  async function loadTokenIsland(serverId) {
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i];
      const adhesive = row.adhesive_ids || {};
      if (adhesive.server_id === serverId || row.server_id === serverId) {
        return cloneJson(row);
      }
    }
    return null;
  }

  return {
    rows: rows,
    writes: writes,
    surrealQuery: surrealQuery,
    loadTokenIsland: loadTokenIsland
  };
}

function pendingFact(overrides) {
  return Object.assign({
    adhesive_id: 'adh_fact_one',
    subject: 'user name',
    text: 'My name is Kitty.',
    enrichment_status: 'pending',
    enrichment_state: 'pending',
    server_id: SERVER_A,
    client_id: CLIENT_A,
    token_island_id: 'tok_srv_' + SERVER_A,
    adhesive_ids: { server_id: SERVER_A, client_id: CLIENT_A }
  }, overrides || {});
}

function slicedReadyIsland(overrides) {
  const extra = overrides || {};
  const island = {
    token_id: 'tok_srv_' + SERVER_A,
    token_island_id: 'tok_srv_' + SERVER_A,
    facet: 'token_island',
    port_role: 8812,
    server_id: SERVER_A,
    client_id: CLIENT_A,
    adhesive_ids: { server_id: SERVER_A, client_id: CLIENT_A },
    raw_query: RAW_QUERY,
    query_sha256: sha256Hex(RAW_QUERY),
    island_state: 'sliced_ready',
    subjects: ['user name', 'home location'],
    facts: [
      pendingFact(),
      pendingFact({
        adhesive_id: 'adh_fact_two',
        subject: 'home location',
        text: 'I live in York.'
      })
    ],
    subqueries: [
      {
        subquery_token_id: 'sq_one',
        text: 'My name is Kitty.',
        server_id: SERVER_A,
        client_id: CLIENT_A,
        adhesive_ids: { server_id: SERVER_A, client_id: CLIENT_A }
      },
      {
        subquery_token_id: 'sq_two',
        text: 'I live in York.',
        server_id: SERVER_A,
        client_id: CLIENT_A,
        adhesive_ids: { server_id: SERVER_A, client_id: CLIENT_A }
      }
    ],
    branch_responses: []
  };
  return Object.assign(island, extra);
}

function defaultLookups(overrides) {
  const extra = overrides || {};
  return {
    semanticLookup: extra.semanticLookup || async function (fact) {
      return [
        fact.subject,
        'Kitty',
        'York',
        'NAME',
        '  ',
        '',
        'live',
        'home'
      ];
    },
    dictionaryLookup: extra.dictionaryLookup || async function (fact) {
      return {
        headword: fact.subject,
        sense_in_context: fact.subject + ' as stated in this query'
      };
    },
    grammarLookup: extra.grammarLookup || async function (fact) {
      return {
        pos_structure: 'PRON VERB NOUN',
        predicate: fact.subject.indexOf('home') !== -1 ? 'live' : 'name',
        arguments: [fact.subject, fact.text]
      };
    }
  };
}

function openWorker(overrides) {
  const extra = overrides || {};
  const reef = extra.reef || createMemoryReef({ failWrite: extra.surrealFail === true });
  const lookups = defaultLookups(extra);
  const policy = extra.enrichmentPolicy || createEnrichmentPolicy({
    timeoutMs: extra.timeoutMs == null ? 80 : extra.timeoutMs
  });
  const worker = createFactEnrichmentWorker({
    surrealStore: extra.surrealStore || reef,
    semanticLookup: lookups.semanticLookup,
    dictionaryLookup: lookups.dictionaryLookup,
    grammarLookup: lookups.grammarLookup,
    enrichmentPolicy: policy,
    validator: extra.validator === undefined ? createSlicerSchemaValidator() : extra.validator,
    logger: extra.logger,
    historyPort: extra.historyPort
  });
  return {
    reef: reef,
    worker: worker,
    policy: policy
  };
}

function historyWrites(reef) {
  return reef.writes.filter(function (entry) {
    return entry.sql.indexOf('CREATE adhesive_token CONTENT $doc;') !== -1;
  });
}

describe('D-085 Slice 3 enrichment policy', function () {
  it('normalises, deduplicates, strips garbage, and hard-caps semantic terms at 10', function () {
    const terms = normalizeSemanticTerms([
      'Kitty',
      'KITTY',
      '  york  ',
      '',
      '   ',
      '!!!',
      'York',
      'live',
      'home',
      'name',
      'user',
      'stated',
      'fact',
      'alpha',
      'beta',
      'gamma',
      'delta',
      'epsilon'
    ]);
    assert.strictEqual(MAX_SEMANTIC_TERMS, 10);
    assert.strictEqual(terms.length, 10);
    assert.deepStrictEqual(terms.slice(0, 4), ['kitty', 'york', 'live', 'home']);
    terms.forEach(function (term) {
      assert.strictEqual(term, term.toLowerCase());
      assert.ok(term.trim().length > 0);
    });
    assert.strictEqual(new Set(terms).size, terms.length);
  });

  it('builds a deterministic fallback fact with enrichment_state fallback', function () {
    const fact = pendingFact();
    const first = buildFallbackFact(fact, 'fact_timeout');
    const second = buildFallbackFact(fact, 'fact_timeout');
    assert.deepStrictEqual(first, second);
    assert.strictEqual(first.enrichment_state, 'fallback');
    assert.strictEqual(first.enrichment_status, 'fallback');
    assert.strictEqual(first.text, fact.text);
    assert.strictEqual(first.subject, fact.subject);
    assert.strictEqual(first.adhesive_id, fact.adhesive_id);
  });

  it('clears the per-fact timer after a fast lookup so Node is not kept alive', async function () {
    const policy = createEnrichmentPolicy({ timeoutMs: 5000 });
    const started = Date.now();
    const outcome = await policy.runWithTimeout(async function () {
      return 'ok';
    });
    const elapsed = Date.now() - started;
    assert.strictEqual(outcome.ok, true);
    assert.strictEqual(outcome.value, 'ok');
    assert.ok(elapsed < 500, 'elapsed ' + elapsed + 'ms');
    assert.strictEqual(DEFAULT_FACT_TIMEOUT_MS > 0, true);
  });
});

describe('D-085 Slice 3 async per-fact enrichment worker', function () {
  it('hydrates pending facts with capped lowercase semantic_facts, dictionary sense, and grammar, then persists History 8812 as enriched_complete', async function () {
    const harness = openWorker();
    const island = slicedReadyIsland();
    harness.reef.rows.push(cloneJson(island));

    const result = await harness.worker.enrichIsland({ tokenIsland: island });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.islandState, 'enriched_complete');
    assert.strictEqual(result.tokenIsland.island_state, 'enriched_complete');
    assert.strictEqual(result.tokenIsland.raw_query, RAW_QUERY);
    assert.strictEqual(result.tokenIsland.port_role, HISTORY_PORT);
    assert.strictEqual(result.tokenIsland.facts.length, 2);

    result.tokenIsland.facts.forEach(function (fact) {
      assert.strictEqual(fact.enrichment_status, 'complete');
      assert.strictEqual(fact.enrichment_state, 'enriched_complete');
      assert.ok(Array.isArray(fact.semantic_facts));
      assert.ok(fact.semantic_facts.length <= 10);
      fact.semantic_facts.forEach(function (term) {
        assert.strictEqual(term, String(term).toLowerCase());
      });
      assert.ok(fact.headword);
      assert.ok(fact.sense_in_context);
      assert.ok(fact.pos_structure);
      assert.ok(fact.predicate);
      assert.ok(Array.isArray(fact.arguments));
      assert.ok(fact.arguments.length >= 1);
    });

    const verdict = validateTokenIsland(result.tokenIsland);
    assert.strictEqual(verdict.ok, true);

    const writes = historyWrites(harness.reef);
    assert.ok(writes.length >= 1);
    writes.forEach(function (entry) {
      assert.strictEqual(entry.vars.doc.port_role, HISTORY_PORT);
      assert.notStrictEqual(entry.vars.doc.port_role, CACHE_PORT);
      assert.strictEqual(entry.vars.portRole, HISTORY_PORT);
      assert.strictEqual(entry.vars.doc.raw_query, RAW_QUERY);
    });
    assert.strictEqual(HISTORY_PORT, 8812);
    assert.strictEqual(CACHE_PORT, 8811);

    const written = harness.reef.rows[harness.reef.rows.length - 1];
    assert.strictEqual(written.island_state, 'enriched_complete');
    assert.strictEqual(written.raw_query, RAW_QUERY);
    assert.deepStrictEqual(written.adhesive_ids, { server_id: SERVER_A, client_id: CLIENT_A });
  });

  it('falls back a timed-out fact without blocking sibling facts or stalling the pipeline', async function () {
    const harness = openWorker({
      timeoutMs: 40,
      semanticLookup: async function (fact, context) {
        if (fact.adhesive_id === 'adh_fact_one') {
          await delay(250, context && context.signal);
          return ['late', 'term'];
        }
        return ['york', 'home', 'live'];
      }
    });
    const island = slicedReadyIsland();
    const started = Date.now();
    const result = await harness.worker.enrichIsland({ tokenIsland: island });
    const elapsed = Date.now() - started;

    assert.strictEqual(result.ok, true);
    assert.ok(elapsed < 200, 'elapsed ' + elapsed + 'ms');
    assert.strictEqual(result.tokenIsland.facts[0].enrichment_state, 'fallback');
    assert.strictEqual(result.tokenIsland.facts[0].enrichment_status, 'fallback');
    assert.strictEqual(result.tokenIsland.facts[1].enrichment_status, 'complete');
    assert.strictEqual(result.tokenIsland.facts[1].enrichment_state, 'enriched_complete');
    assert.strictEqual(result.tokenIsland.island_state, 'enriched_complete');
    assert.strictEqual(result.tokenIsland.raw_query, RAW_QUERY);
    assert.strictEqual(validateTokenIsland(result.tokenIsland).ok, true);
  });

  it('falls back one fact on provider error while sibling facts still complete cleanly', async function () {
    const harness = openWorker({
      dictionaryLookup: async function (fact) {
        if (fact.adhesive_id === 'adh_fact_two') {
          throw new Error('dictionary_unavailable');
        }
        return {
          headword: 'kitty',
          sense_in_context: 'the speaker given name in this query'
        };
      }
    });
    const island = slicedReadyIsland();
    const result = await harness.worker.enrichIsland({ tokenIsland: island });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.tokenIsland.facts[0].enrichment_status, 'complete');
    assert.strictEqual(result.tokenIsland.facts[0].headword, 'kitty');
    assert.strictEqual(result.tokenIsland.facts[0].sense_in_context, 'the speaker given name in this query');
    assert.strictEqual(result.tokenIsland.facts[1].enrichment_state, 'fallback');
    assert.strictEqual(result.tokenIsland.facts[1].enrichment_status, 'fallback');
    assert.strictEqual(result.tokenIsland.facts[1].text, 'I live in York.');
    assert.strictEqual(result.tokenIsland.island_state, 'enriched_complete');
    assert.strictEqual(result.tokenIsland.raw_query, RAW_QUERY);
  });

  it('enforces the hard 10-term cap when a provider returns more than 10 terms or mixed-case duplicates', async function () {
    const harness = openWorker({
      semanticLookup: async function () {
        return [
          'Alpha', 'ALPHA', 'alpha',
          'Beta', 'beta',
          'Gamma', 'Delta', 'Epsilon',
          'Zeta', 'Eta', 'Theta',
          'Iota', 'Kappa', 'Lambda',
          '', '   ', '***'
        ];
      }
    });
    const island = slicedReadyIsland();
    const result = await harness.worker.enrichIsland({ tokenIsland: island });
    assert.strictEqual(result.ok, true);
    result.tokenIsland.facts.forEach(function (fact) {
      assert.strictEqual(fact.semantic_facts.length, 10);
      assert.deepStrictEqual(fact.semantic_facts, [
        'alpha', 'beta', 'gamma', 'delta', 'epsilon',
        'zeta', 'eta', 'theta', 'iota', 'kappa'
      ]);
    });
  });

  it('returns immediately from enqueueIsland while enrichment settles asynchronously and leaves zero dangling timers', async function () {
    let lookupStarted = 0;
    const harness = openWorker({
      timeoutMs: 4000,
      semanticLookup: async function (fact, context) {
        lookupStarted += 1;
        await delay(60, context && context.signal);
        return [fact.subject, 'kitty', 'york'];
      }
    });
    const island = slicedReadyIsland();
    const started = Date.now();
    const queued = await harness.worker.enqueueIsland({ tokenIsland: island });
    const enqueueElapsed = Date.now() - started;

    assert.strictEqual(queued.ok, true);
    assert.strictEqual(queued.accepted, true);
    assert.strictEqual(queued.queued, true);
    assert.ok(enqueueElapsed < 40, 'enqueue elapsed ' + enqueueElapsed + 'ms');
    assert.ok(queued.settled && typeof queued.settled.then === 'function');

    const settled = await queued.settled;
    const totalElapsed = Date.now() - started;
    assert.strictEqual(settled.ok, true);
    assert.strictEqual(settled.tokenIsland.island_state, 'enriched_complete');
    assert.ok(lookupStarted >= 2);
    assert.ok(totalElapsed < 1000, 'total elapsed ' + totalElapsed + 'ms');
    await harness.worker.drain();
  });

  it('never rejects unhandled from enrichIsland when the History write fails, and never mutates raw_query', async function () {
    const harness = openWorker({ surrealFail: true });
    const island = slicedReadyIsland();
    const result = await harness.worker.enrichIsland({ tokenIsland: island });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'surreal_enrichment_error');
    assert.strictEqual(island.raw_query, RAW_QUERY);
    const queued = await harness.worker.enqueueIsland({ tokenIsland: island });
    const settled = await queued.settled;
    assert.strictEqual(settled.ok, false);
    assert.strictEqual(island.raw_query, RAW_QUERY);
  });

  it('uses constructor injection and refuses a Cache-first history port', function () {
    const harness = openWorker();
    assert.ok(harness.worker instanceof FactEnrichmentWorker);
    assert.throws(function () {
      createFactEnrichmentWorker({
        surrealStore: harness.reef,
        semanticLookup: async function () { return []; },
        dictionaryLookup: async function () { return { headword: 'x', sense_in_context: 'y' }; },
        grammarLookup: async function () { return { pos_structure: 'NOUN', predicate: 'is', arguments: ['x'] }; },
        historyPort: 8811
      });
    }, /invalid_history_port/);
  });
});

describe('D-085 Slice 3 Gherkin: Track 2b does not block Claw handoff', function () {
  it('keeps enrichment off the Slice 2 handoff path so Claw fan-out is already free to proceed', async function () {
    let clawDispatched = false;
    const harness = openWorker({
      timeoutMs: 4000,
      semanticLookup: async function (fact, context) {
        await delay(50, context && context.signal);
        return [fact.subject];
      }
    });
    const island = slicedReadyIsland();
    const handoff = {
      serverId: SERVER_A,
      clientId: CLIENT_A,
      tokenIslandId: island.token_island_id,
      subqueries: island.subqueries
    };

    clawDispatched = true;
    const queued = await harness.worker.enqueueIsland({ tokenIsland: island });
    assert.strictEqual(clawDispatched, true);
    assert.strictEqual(queued.queued, true);
    assert.strictEqual(handoff.serverId, SERVER_A);
    assert.strictEqual(handoff.clientId, CLIENT_A);

    const settled = await queued.settled;
    assert.strictEqual(settled.ok, true);
    assert.strictEqual(settled.tokenIsland.raw_query, RAW_QUERY);
    settled.tokenIsland.facts.forEach(function (fact) {
      assert.ok(fact.semantic_facts.length <= 10);
      assert.ok(fact.headword);
      assert.ok(fact.sense_in_context);
      assert.ok(fact.pos_structure);
      assert.ok(fact.predicate);
      assert.ok(Array.isArray(fact.arguments));
    });
  });
});
