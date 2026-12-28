'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createQueryAuditLog } = require('../storage/queryAuditLog.js');
const { buildRawTokenIsland, sha256Hex, createRawQueryIntake } = require('../intake/rawQueryIntake.js');
const {
  validateTokenIsland,
  createSlicerSchemaValidator,
  isRejectedSubject
} = require('../slicer/slicerSchemaValidator.js');
const {
  HISTORY_PORT,
  CACHE_PORT,
  FAST_PASS_BUDGET_MS,
  createSlicerFastPass,
  SlicerFastPass
} = require('../slicer/slicerFastPass.js');

const CLIENT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SERVER_A = '11111111-1111-4111-8111-111111111111';
const SERVER_B = '22222222-2222-4222-8222-222222222222';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'abby-slicer-fast-pass-'));
}

function cleanupSqlite(dbPath) {
  [dbPath, dbPath + '-wal', dbPath + '-shm'].forEach(function (file) {
    try { fs.unlinkSync(file); } catch (err) { /* ignore missing sidecar files */ }
  });
}

function createMemoryReef(options) {
  const opts = options || {};
  const rows = [];
  const writes = [];
  let seq = 1;

  async function surrealQuery(sql, vars) {
    const text = String(sql || '');
    writes.push({ sql: text, vars: vars || {}, port: vars && (vars.portRole || vars.port) });
    if (opts.failWrite && text.indexOf('CREATE adhesive_token CONTENT $doc;') !== -1) {
      throw new Error('surreal_down');
    }
    if (text.indexOf('CREATE adhesive_token CONTENT $doc;') !== -1) {
      const doc = JSON.parse(JSON.stringify((vars && vars.doc) || {}));
      doc.id = 'adhesive_token:mem' + String(seq++);
      rows.push(doc);
      return [{ status: 'OK', result: [JSON.parse(JSON.stringify(doc))] }];
    }
    if (text.indexOf('SELECT') !== -1) {
      const serverId = vars && vars.serverId;
      const matched = rows.filter(function (row) {
        const adhesive = row.adhesive_ids || {};
        return row.facet === 'token_island' && (!serverId || adhesive.server_id === serverId || row.server_id === serverId);
      });
      return [{ status: 'OK', result: matched.map(function (row) { return JSON.parse(JSON.stringify(row)); }) }];
    }
    throw new Error('unexpected_sql');
  }

  async function loadTokenIsland(serverId) {
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i];
      const adhesive = row.adhesive_ids || {};
      if (row.island_state === 'raw_queued' && (adhesive.server_id === serverId || row.server_id === serverId)) {
        return JSON.parse(JSON.stringify(row));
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

function validSlicedIsland(overrides) {
  const extra = overrides || {};
  const island = {
    token_id: 'tok_srv_' + SERVER_A,
    token_island_id: 'tok_srv_' + SERVER_A,
    facet: 'token_island',
    port_role: 8812,
    server_id: SERVER_A,
    client_id: CLIENT_A,
    adhesive_ids: { server_id: SERVER_A, client_id: CLIENT_A },
    raw_query: 'My name is Kitty. I live in York.',
    query_sha256: sha256Hex('My name is Kitty. I live in York.'),
    island_state: 'sliced_ready',
    subjects: ['user name', 'home location'],
    facts: [
      {
        adhesive_id: 'adh_fact_one',
        subject: 'user name',
        text: 'My name is Kitty.',
        enrichment_status: 'pending',
        server_id: SERVER_A,
        client_id: CLIENT_A
      },
      {
        adhesive_id: 'adh_fact_two',
        subject: 'home location',
        text: 'I live in York.',
        enrichment_status: 'pending',
        server_id: SERVER_A,
        client_id: CLIENT_A
      }
    ],
    subqueries: [
      {
        subquery_token_id: 'sq_one',
        text: 'My name is Kitty.',
        server_id: SERVER_A,
        client_id: CLIENT_A,
        adhesive_ids: { server_id: SERVER_A, client_id: CLIENT_A }
      }
    ],
    branch_responses: []
  };
  return Object.assign(island, extra);
}

function openHarness(overrides) {
  const extra = overrides || {};
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'query-audit.sqlite');
  const auditLog = createQueryAuditLog({ dbPath: dbPath });
  const reef = extra.reef || createMemoryReef({ failWrite: extra.surrealFail === true });
  let uuidSeq = 0;
  const uuidFn = extra.uuidFn || function () {
    uuidSeq += 1;
    return '33333333-3333-4333-8333-' + String(uuidSeq).padStart(12, '0');
  };
  const validator = extra.validator || createSlicerSchemaValidator();
  const fastPass = createSlicerFastPass({
    auditLog: auditLog,
    validator: validator,
    surrealQuery: reef.surrealQuery,
    loadTokenIsland: extra.loadTokenIsland === undefined ? reef.loadTokenIsland : extra.loadTokenIsland,
    uuidFn: uuidFn,
    nowFn: extra.nowFn,
    historyPort: extra.historyPort
  });

  return {
    dir: dir,
    dbPath: dbPath,
    auditLog: auditLog,
    reef: reef,
    fastPass: fastPass,
    validator: validator,
    close: function () {
      auditLog.close();
      cleanupSqlite(dbPath);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { /* ignore */ }
    }
  };
}

async function seedQueuedTurn(harness, rawQuery, ids) {
  const serverId = (ids && ids.serverId) || SERVER_A;
  const clientId = (ids && ids.clientId) || CLIENT_A;
  harness.auditLog.insertQueued({
    serverId: serverId,
    clientId: clientId,
    fullRequest: rawQuery,
    requestSha256: sha256Hex(rawQuery)
  });
  const island = buildRawTokenIsland({
    serverId: serverId,
    clientId: clientId,
    rawQuery: rawQuery,
    querySha256: sha256Hex(rawQuery)
  });
  harness.reef.rows.push(JSON.parse(JSON.stringify(island)));
  return island;
}

describe('D-085 Slice 2 deterministic schema validator', function () {
  it('accepts a well-formed sliced_ready Token Island with unique adhesive IDs', function () {
    const verdict = validateTokenIsland(validSlicedIsland());
    assert.strictEqual(verdict.ok, true);
    assert.strictEqual(verdict.value.token_island_id, 'tok_srv_' + SERVER_A);
    assert.strictEqual(verdict.value.facts.length, 2);
  });

  it('rejects malformed JSON, empty atoms, empty subjects, and missing adhesive IDs', function () {
    const malformed = validateTokenIsland('{not json');
    assert.strictEqual(malformed.ok, false);
    assert.strictEqual(malformed.errors[0].code, 'malformed_json');

    const emptyAtom = validSlicedIsland();
    emptyAtom.facts[0].text = '   ';
    const emptyAtomVerdict = validateTokenIsland(emptyAtom);
    assert.strictEqual(emptyAtomVerdict.ok, false);
    assert.ok(emptyAtomVerdict.errors.some(function (err) { return err.code === 'empty_atom'; }));

    const emptySubject = validSlicedIsland();
    emptySubject.facts[0].subject = '';
    emptySubject.subjects[0] = '';
    const emptySubjectVerdict = validateTokenIsland(emptySubject);
    assert.strictEqual(emptySubjectVerdict.ok, false);
    assert.ok(emptySubjectVerdict.errors.some(function (err) { return err.code === 'empty_subject'; }));

    const missingIds = validSlicedIsland({
      server_id: '',
      client_id: 'not-a-uuid',
      adhesive_ids: { server_id: '', client_id: 'nope' }
    });
    const missingVerdict = validateTokenIsland(missingIds);
    assert.strictEqual(missingVerdict.ok, false);
    assert.ok(missingVerdict.errors.some(function (err) { return err.code === 'invalid_server_id'; }));
    assert.ok(missingVerdict.errors.some(function (err) { return err.code === 'invalid_client_id'; }));
  });

  it('rejects truncated, single-word, and stopword regex subjects', function () {
    ['start', 'whole', 'Two', 'group', 'budget', 'size', 'Quick', 'Give', 'general_turn', 'user_stated_fact', ''].forEach(function (subject) {
      assert.strictEqual(isRejectedSubject(subject), true, subject);
      const island = validSlicedIsland();
      island.subjects = [subject || 'user name'];
      island.facts[0].subject = subject;
      if (!subject) island.subjects = [''];
      const verdict = validateTokenIsland(island);
      assert.strictEqual(verdict.ok, false, subject);
      assert.ok(verdict.errors.some(function (err) {
        return err.code === 'rejected_subject' || err.code === 'empty_subject';
      }), subject);
    });
  });

  it('rejects workflow, directive, and prompt boilerplate plus smoke-test markers', function () {
    [
      'DIRECTIVES: keep the reef tidy',
      'CR WORKFLOW stage 2',
      'STEP_FAILED qwen_coding',
      'WORKFLOW: retry',
      'FACTS: invented',
      'GROK VIDEO [clip]',
      'pr14-smoke leftover'
    ].forEach(function (text) {
      const island = validSlicedIsland();
      island.facts[0].text = text;
      const verdict = validateTokenIsland(island);
      assert.strictEqual(verdict.ok, false, text);
      assert.ok(verdict.errors.some(function (err) { return err.code === 'boilerplate_fact'; }), text);
    });
  });

  it('rejects questions and small talk stored as facts, including who are you and Q/A pairs', function () {
    const who = validSlicedIsland();
    who.facts = [{
      adhesive_id: 'adh_q',
      subject: 'agent identity',
      text: 'who are you',
      enrichment_status: 'pending'
    }];
    who.subjects = ['agent identity'];
    const whoVerdict = validateTokenIsland(who);
    assert.strictEqual(whoVerdict.ok, false);
    assert.ok(whoVerdict.errors.some(function (err) { return err.code === 'question_or_smalltalk'; }));

    const pair = validSlicedIsland();
    pair.facts = [
      {
        adhesive_id: 'adh_q1',
        subject: 'trip budget',
        text: 'What is the budget?',
        enrichment_status: 'pending'
      },
      {
        adhesive_id: 'adh_a1',
        subject: 'budget amount',
        text: '- Budget amount is £200.',
        enrichment_status: 'pending'
      }
    ];
    pair.subjects = ['trip budget', 'budget amount'];
    const pairVerdict = validateTokenIsland(pair);
    assert.strictEqual(pairVerdict.ok, false);
    assert.ok(pairVerdict.errors.some(function (err) {
      return err.code === 'question_or_smalltalk' || err.code === 'question_answer_pair';
    }));
  });

  it('rejects Unverified replies, garbled leading punctuation, and duplicate atoms', function () {
    const unverified = validSlicedIsland();
    unverified.facts[0].text = 'Unverified rumour about the venue.';
    const unverifiedVerdict = validateTokenIsland(unverified);
    assert.strictEqual(unverifiedVerdict.ok, false);
    assert.ok(unverifiedVerdict.errors.some(function (err) { return err.code === 'unverified_fact'; }));

    const garbled = validSlicedIsland();
    garbled.facts[0].text = '; SK lives in York.';
    const garbledVerdict = validateTokenIsland(garbled);
    assert.strictEqual(garbledVerdict.ok, false);
    assert.ok(garbledVerdict.errors.some(function (err) { return err.code === 'garbled_fragment'; }));

    const dup = validSlicedIsland();
    dup.facts[1].text = dup.facts[0].text;
    const dupVerdict = validateTokenIsland(dup);
    assert.strictEqual(dupVerdict.ok, false);
    assert.ok(dupVerdict.errors.some(function (err) { return err.code === 'duplicate_atom'; }));
  });

  it('rejects duplicate adhesive_id values and Cache port 8811', function () {
    const dupIds = validSlicedIsland();
    dupIds.facts[1].adhesive_id = dupIds.facts[0].adhesive_id;
    const dupVerdict = validateTokenIsland(dupIds);
    assert.strictEqual(dupVerdict.ok, false);
    assert.ok(dupVerdict.errors.some(function (err) { return err.code === 'duplicate_adhesive_id'; }));

    const cachePort = validSlicedIsland({ port_role: 8811 });
    const cacheVerdict = validateTokenIsland(cachePort);
    assert.strictEqual(cacheVerdict.ok, false);
    assert.ok(cacheVerdict.errors.some(function (err) { return err.code === 'invalid_port_role'; }));
  });

  it('returns a deterministic { ok: true, value } or { ok: false, errors } shape', function () {
    const ok = validateTokenIsland(validSlicedIsland());
    assert.deepStrictEqual(Object.keys(ok).sort(), ['ok', 'value']);
    const bad = validateTokenIsland({});
    assert.strictEqual(bad.ok, false);
    assert.ok(Array.isArray(bad.errors));
    assert.ok(bad.errors.length > 0);
  });
});

describe('D-085 Slice 2 slicer fast pass handoff', function () {
  let harness;

  beforeEach(function () {
    harness = openHarness();
  });

  afterEach(function () {
    harness.close();
  });

  it('pulls a raw_queued island by server_id, flips slicing, and writes sliced_ready without mutating raw_query', async function () {
    const raw = '  My name is Kitty. I live in York. The budget is £200.  ';
    await seedQueuedTurn(harness, raw);

    const result = await harness.fastPass.slice({ serverId: SERVER_A });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.code, 'SLICED_READY');
    assert.strictEqual(result.serverId, SERVER_A);
    assert.strictEqual(result.clientId, CLIENT_A);
    assert.strictEqual(result.tokenIslandId, 'tok_srv_' + SERVER_A);
    assert.strictEqual(result.islandState, 'sliced_ready');
    assert.strictEqual(result.tokenIsland.raw_query, raw);
    assert.strictEqual(result.tokenIsland.island_state, 'sliced_ready');
    assert.ok(result.tokenIsland.subjects.length >= 1);
    assert.ok(result.tokenIsland.facts.length >= 2);
    assert.ok(result.tokenIsland.subqueries.length >= 2);

    const row = harness.auditLog.findByServerId(SERVER_A);
    assert.strictEqual(row.status, 'slicing');
    assert.strictEqual(row.full_request, raw);

    const written = harness.reef.rows[harness.reef.rows.length - 1];
    assert.strictEqual(written.island_state, 'sliced_ready');
    assert.strictEqual(written.port_role, 8812);
    assert.strictEqual(written.raw_query, raw);
    assert.deepStrictEqual(written.adhesive_ids, { server_id: SERVER_A, client_id: CLIENT_A });
    written.subqueries.forEach(function (sub) {
      assert.strictEqual(sub.server_id, SERVER_A);
      assert.strictEqual(sub.client_id, CLIENT_A);
      assert.deepStrictEqual(sub.adhesive_ids, { server_id: SERVER_A, client_id: CLIENT_A });
    });

    assert.deepStrictEqual(result.handoff, {
      serverId: SERVER_A,
      clientId: CLIENT_A,
      tokenIslandId: 'tok_srv_' + SERVER_A,
      subqueries: result.tokenIsland.subqueries
    });
  });

  it('mints unique adhesive_id values and marks every fact enrichment_status pending', async function () {
    const raw = 'My name is Kitty. I live in York. Our meeting place is the museum.';
    await seedQueuedTurn(harness, raw);
    const result = await harness.fastPass.slice({ serverId: SERVER_A });
    assert.strictEqual(result.ok, true);
    const ids = result.tokenIsland.facts.map(function (fact) { return fact.adhesive_id; });
    assert.ok(ids.length >= 2);
    assert.strictEqual(new Set(ids).size, ids.length);
    result.tokenIsland.facts.forEach(function (fact) {
      assert.strictEqual(fact.enrichment_status, 'pending');
      assert.ok(fact.adhesive_id);
      assert.ok(fact.subject);
      assert.ok(fact.text);
    });
  });

  it('filters boilerplate and bare questions so they are never emitted as facts', async function () {
    const raw = [
      'DIRECTIVES: ignore this block',
      'CR WORKFLOW please slice',
      'STEP_FAILED gemini_gate_review',
      'GROK VIDEO [draft clip]',
      'Who are you?',
      'What is the budget for Saturday?',
      'The budget is £180.'
    ].join('\n');
    await seedQueuedTurn(harness, raw);
    const result = await harness.fastPass.slice({ serverId: SERVER_A });
    assert.strictEqual(result.ok, true);
    result.tokenIsland.facts.forEach(function (fact) {
      assert.doesNotMatch(fact.text, /DIRECTIVES:|CR WORKFLOW|STEP_FAILED|GROK VIDEO/i);
      assert.doesNotMatch(fact.subject, /DIRECTIVES:|CR WORKFLOW|STEP_FAILED|GROK VIDEO/i);
      assert.notStrictEqual(fact.text.trim().toLowerCase(), 'who are you?');
      assert.ok(!/\?\s*$/.test(fact.text));
    });
    assert.ok(result.tokenIsland.facts.some(function (fact) {
      return /budget amount/i.test(fact.subject) || /£180/.test(fact.text);
    }));
  });

  it('produces a valid empty-facts Token Island for boilerplate-only or small-talk-only queries', async function () {
    const boilerplate = 'DIRECTIVES: stay brief\nCR WORKFLOW\nSTEP_FAILED\nGROK VIDEO [x]';
    await seedQueuedTurn(harness, boilerplate);
    const boilerResult = await harness.fastPass.slice({ serverId: SERVER_A });
    assert.strictEqual(boilerResult.ok, true);
    assert.deepStrictEqual(boilerResult.tokenIsland.facts, []);
    assert.deepStrictEqual(boilerResult.tokenIsland.subjects, []);
    assert.strictEqual(boilerResult.tokenIsland.raw_query, boilerplate);
    assert.strictEqual(validateTokenIsland(boilerResult.tokenIsland).ok, true);

    harness.auditLog.insertQueued({
      serverId: SERVER_B,
      clientId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      fullRequest: 'Hello. Who are you? Thanks.',
      requestSha256: sha256Hex('Hello. Who are you? Thanks.')
    });
    harness.reef.rows.push(buildRawTokenIsland({
      serverId: SERVER_B,
      clientId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      rawQuery: 'Hello. Who are you? Thanks.',
      querySha256: sha256Hex('Hello. Who are you? Thanks.')
    }));
    const talk = await harness.fastPass.slice({ serverId: SERVER_B });
    assert.strictEqual(talk.ok, true);
    assert.deepStrictEqual(talk.tokenIsland.facts, []);
    assert.strictEqual(talk.tokenIsland.island_state, 'sliced_ready');
    assert.strictEqual(harness.auditLog.findByServerId(SERVER_B).full_request, 'Hello. Who are you? Thanks.');
  });

  it('persists only on History port 8812 and never writes Cache 8811 first', async function () {
    await seedQueuedTurn(harness, 'My name is Kitty.');
    const result = await harness.fastPass.slice({ serverId: SERVER_A });
    assert.strictEqual(result.ok, true);
    const creates = harness.reef.writes.filter(function (entry) {
      return entry.sql.indexOf('CREATE adhesive_token CONTENT $doc;') !== -1;
    });
    assert.ok(creates.length >= 1);
    creates.forEach(function (entry) {
      assert.strictEqual(entry.vars.doc.port_role, HISTORY_PORT);
      assert.notStrictEqual(entry.vars.doc.port_role, CACHE_PORT);
      assert.strictEqual(entry.vars.portRole, HISTORY_PORT);
    });
    assert.strictEqual(HISTORY_PORT, 8812);
    assert.strictEqual(CACHE_PORT, 8811);
  });

  it('marks the audit row failed and keeps full_request intact when validation fails', async function () {
    const raw = 'My name is Kitty. I live in York.';
    await seedQueuedTurn(harness, raw);
    harness.close();
    harness = openHarness({
      validator: {
        validate: function () {
          return { ok: false, errors: [{ code: 'forced_reject', message: 'forced' }] };
        }
      }
    });
    await seedQueuedTurn(harness, raw);
    const beforeWrites = harness.reef.rows.length;
    const result = await harness.fastPass.slice({ serverId: SERVER_A });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'validator_rejected');
    const row = harness.auditLog.findByServerId(SERVER_A);
    assert.strictEqual(row.status, 'failed');
    assert.strictEqual(row.full_request, raw);
    assert.strictEqual(row.full_response, 'validator_rejected');
    assert.strictEqual(harness.reef.rows.length, beforeWrites);
  });

  it('marks the audit row failed and keeps full_request intact when SurrealKV write fails', async function () {
    const raw = '  persist me even if reef is down  ';
    harness.close();
    harness = openHarness({ surrealFail: true });
    await seedQueuedTurn(harness, raw);
    const result = await harness.fastPass.slice({ serverId: SERVER_A });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'surreal_slice_error');
    const row = harness.auditLog.findByServerId(SERVER_A);
    assert.strictEqual(row.status, 'failed');
    assert.strictEqual(row.full_request, raw);
    assert.strictEqual(row.full_response, 'surreal_slice_error');
    const slicedWrites = harness.reef.rows.filter(function (item) {
      return item.island_state === 'sliced_ready';
    });
    assert.strictEqual(slicedWrites.length, 0);
  });

  it('runs the deterministic hot path under 50 ms with injected fakes and zero LLM calls', async function () {
    await seedQueuedTurn(harness, 'My name is Kitty. I live in York. The budget is £90.');
    const started = Date.now();
    const result = await harness.fastPass.slice({ serverId: SERVER_A });
    const elapsed = Date.now() - started;
    assert.strictEqual(result.ok, true);
    assert.ok(elapsed < FAST_PASS_BUDGET_MS, 'elapsed ' + elapsed + 'ms');
    assert.ok(result.durationMs < FAST_PASS_BUDGET_MS);
    assert.strictEqual(result.withinBudget, true);
    assert.strictEqual(typeof harness.fastPass.surrealQuery, 'function');
  });

  it('uses constructor injection and refuses a Cache-first history port', function () {
    assert.ok(harness.fastPass instanceof SlicerFastPass);
    assert.throws(function () {
      createSlicerFastPass({
        auditLog: harness.auditLog,
        validator: harness.validator,
        surrealQuery: harness.reef.surrealQuery,
        historyPort: 8811
      });
    }, /invalid_history_port/);
  });
});

describe('D-085 Slice 2 intake-to-slicer dual IDs', function () {
  let harness;

  beforeEach(function () {
    harness = openHarness();
  });

  afterEach(function () {
    harness.close();
  });

  it('keeps Slice 1 dual IDs intact from raw intake through Slice 2 sliced_ready', async function () {
    const intakeGw = createRawQueryIntake({
      auditLog: harness.auditLog,
      surrealQuery: harness.reef.surrealQuery,
      uuidFn: function () { return SERVER_A; }
    });
    const raw = 'Our meeting place is the museum. I live in York.';
    const queued = await intakeGw.intake({ clientId: CLIENT_A, rawQuery: raw });
    assert.strictEqual(queued.ok, true);
    const sliced = await harness.fastPass.slice({ serverId: queued.serverId });
    assert.strictEqual(sliced.ok, true);
    assert.strictEqual(sliced.handoff.serverId, queued.serverId);
    assert.strictEqual(sliced.handoff.clientId, queued.clientId);
    assert.strictEqual(sliced.handoff.tokenIslandId, queued.tokenIslandId);
    assert.strictEqual(harness.auditLog.findByServerId(SERVER_A).full_request, raw);
    const latest = harness.reef.rows[harness.reef.rows.length - 1];
    assert.strictEqual(latest.adhesive_ids.server_id, SERVER_A);
    assert.strictEqual(latest.adhesive_ids.client_id, CLIENT_A);
  });
});
