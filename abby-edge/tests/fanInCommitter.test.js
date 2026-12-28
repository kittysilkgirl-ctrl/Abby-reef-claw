'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createQueryAuditLog } = require('../storage/queryAuditLog.js');
const { sha256Hex: intakeSha256, createRawQueryIntake } = require('../intake/rawQueryIntake.js');
const { createSlicerFastPass } = require('../slicer/slicerFastPass.js');
const { createClawDispatcher } = require('../orchestrator/clawDispatcher.js');
const {
  sha256Hex,
  isMediaPayload,
  createResponsePayloadNormalizer
} = require('../orchestrator/responsePayloadNormalizer.js');
const {
  HISTORY_PORT,
  CACHE_PORT,
  createFanInCommitter,
  FanInCommitter
} = require('../orchestrator/fanInCommitter.js');

const CLIENT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CLIENT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SERVER_A = '11111111-1111-4111-8111-111111111111';
const SERVER_B = '22222222-2222-4222-8222-222222222222';
const RAW_QUERY = 'Find museum hours. Check the rain backup. Summarise the Saturday plan.';
const TOKEN_ISLAND_ID = 'tok_srv_' + SERVER_A;
const TEXT_ONE = 'The museum opens at 10:00.';
const TEXT_TWO = 'Rain backup is the library hall.';
const TEXT_THREE = 'Saturday plan: museum then tea.';
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const PNG_DATA_URI = 'data:image/png;base64,' + PNG_BYTES.toString('base64');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'abby-fan-in-committer-'));
}

function cleanupSqlite(dbPath) {
  [dbPath, dbPath + '-wal', dbPath + '-shm'].forEach(function (file) {
    try { fs.unlinkSync(file); } catch (err) { /* ignore missing sidecar files */ }
  });
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function subquery(id, text, extra) {
  const item = {
    subquery_token_id: id,
    text: text,
    server_id: SERVER_A,
    client_id: CLIENT_A,
    adhesive_ids: { server_id: SERVER_A, client_id: CLIENT_A }
  };
  return Object.assign(item, extra || {});
}

function slicedIsland(overrides) {
  const extra = overrides || {};
  const island = {
    token_id: TOKEN_ISLAND_ID,
    token_island_id: TOKEN_ISLAND_ID,
    facet: 'token_island',
    port_role: 8812,
    server_id: SERVER_A,
    client_id: CLIENT_A,
    adhesive_ids: { server_id: SERVER_A, client_id: CLIENT_A },
    raw_query: RAW_QUERY,
    query_sha256: sha256Hex(RAW_QUERY),
    island_state: 'sliced_ready',
    subjects: ['museum hours'],
    facts: [
      {
        adhesive_id: 'adh_museum_hours',
        subject: 'museum hours',
        text: 'Find museum hours.',
        enrichment_status: 'pending',
        enrichment_state: 'pending',
        server_id: SERVER_A,
        client_id: CLIENT_A,
        token_island_id: TOKEN_ISLAND_ID,
        adhesive_ids: { server_id: SERVER_A, client_id: CLIENT_A }
      }
    ],
    subqueries: [
      subquery('sq_one', 'Find museum hours.'),
      subquery('sq_two', 'Check the rain backup.'),
      subquery('sq_three', 'Summarise the Saturday plan.')
    ],
    branch_responses: []
  };
  return Object.assign(island, extra);
}

function okBranch(id, text, extra) {
  const item = {
    subquery_token_id: id,
    server_id: SERVER_A,
    client_id: CLIENT_A,
    status: 'ok',
    ok: true,
    responseText: text,
    payload: { text: text },
    headers: {
      'X-Correlation-Id': SERVER_A,
      'X-Client-Request-Id': CLIENT_A
    }
  };
  return Object.assign(item, extra || {});
}

function timeoutBranch(id) {
  return {
    subquery_token_id: id,
    server_id: SERVER_A,
    client_id: CLIENT_A,
    status: 'timeout',
    ok: false,
    error: 'leg_timeout',
    timedOut: true
  };
}

function createStores(options) {
  const opts = options || {};
  const historyWrites = [];
  const cacheWrites = [];
  const order = [];
  const rows = Array.isArray(opts.seedRows) ? opts.seedRows.map(cloneJson) : [];

  const historyStore = {
    rows: rows,
    writes: historyWrites,
    persistHistory: async function (doc, port) {
      if (opts.failHistory) {
        throw new Error('history_down');
      }
      order.push(HISTORY_PORT);
      const stored = cloneJson(doc);
      historyWrites.push({ doc: stored, port: port == null ? stored.port_role : port });
      rows.push(stored);
      return { ok: true, id: 'adhesive_token:hist' + String(historyWrites.length), historyId: 'adhesive_token:hist' + String(historyWrites.length) };
    },
    loadTokenIsland: async function (serverId) {
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const row = rows[i];
        const adhesive = row.adhesive_ids || {};
        if ((row.facet === 'token_island' || !row.facet) && (adhesive.server_id === serverId || row.server_id === serverId)) {
          return cloneJson(row);
        }
      }
      return null;
    }
  };

  const cacheStore = {
    writes: cacheWrites,
    persistCache: async function (doc, port) {
      cacheStore.called = (cacheStore.called || 0) + 1;
      if (opts.failCache) {
        throw new Error('cache_down');
      }
      order.push(CACHE_PORT);
      const stored = cloneJson(doc);
      cacheWrites.push({ doc: stored, port: port == null ? (stored.portRole || stored.port_role) : port });
      return { ok: true, id: 'adhesive_token:cache' + String(cacheWrites.length) };
    }
  };
  cacheStore.called = 0;

  return {
    historyStore: historyStore,
    cacheStore: cacheStore,
    historyWrites: historyWrites,
    cacheWrites: cacheWrites,
    order: order,
    rows: rows
  };
}

function createMemoryReef() {
  const rows = [];
  const writes = [];
  let seq = 1;

  async function surrealQuery(sql, vars) {
    const text = String(sql || '');
    writes.push({ sql: text, vars: vars || {}, port: vars && (vars.portRole || vars.port) });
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
      if (row.facet === 'token_island' && (adhesive.server_id === serverId || row.server_id === serverId)) {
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

function openHarness(overrides) {
  const extra = overrides || {};
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'query-audit.sqlite');
  const auditLog = createQueryAuditLog({ dbPath: dbPath });
  const stores = extra.stores || createStores({
    failHistory: extra.failHistory === true,
    seedRows: extra.seedRows
  });
  const payloadNormalizer = extra.payloadNormalizer || createResponsePayloadNormalizer();
  const committer = extra.committer || createFanInCommitter({
    auditLog: auditLog,
    historyStore: stores.historyStore,
    cacheStore: stores.cacheStore,
    payloadNormalizer: payloadNormalizer,
    logger: extra.logger,
    clock: extra.clock || { now: function () { return 1_700_000_000_000; } }
  });

  return {
    dir: dir,
    dbPath: dbPath,
    auditLog: auditLog,
    stores: stores,
    payloadNormalizer: payloadNormalizer,
    committer: committer,
    close: function () {
      auditLog.close();
      cleanupSqlite(dbPath);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { /* ignore */ }
    }
  };
}

function seedDispatchedTurn(harness, rawQuery, island) {
  const request = rawQuery || RAW_QUERY;
  harness.auditLog.insertQueued({
    serverId: SERVER_A,
    clientId: CLIENT_A,
    fullRequest: request,
    requestSha256: intakeSha256(request)
  });
  harness.auditLog.updateStatus(SERVER_A, 'slicing');
  harness.auditLog.updateStatus(SERVER_A, 'dispatched');
  const source = island || slicedIsland({ raw_query: request, query_sha256: sha256Hex(request) });
  harness.stores.rows.push(cloneJson(source));
  return harness.auditLog.findByServerId(SERVER_A);
}

describe('D-085 Slice 5 response payload normaliser', function () {
  it('preserves full text verbatim and hashes committed text with node:crypto SHA-256', function () {
    const normalizer = createResponsePayloadNormalizer();
    const raw = '  Keep every space and the trailing mark!  ';
    const result = normalizer.normalisePayload(raw);
    assert.strictEqual(result.kind, 'text');
    assert.strictEqual(result.stored, raw);
    assert.strictEqual(result.text, raw);
    assert.strictEqual(result.sha256, crypto.createHash('sha256').update(raw, 'utf8').digest('hex'));
    assert.strictEqual(sha256Hex(raw), result.sha256);
  });

  it('stores strictly the returned filename for media artifacts and never a binary blob or base64 dump', function () {
    const normalizer = createResponsePayloadNormalizer();
    const fromBuffer = normalizer.normalisePayload({
      filename: 'wan22_t2i_0001.png',
      mimeType: 'image/png',
      buffer: PNG_BYTES
    });
    assert.strictEqual(fromBuffer.kind, 'artifact');
    assert.strictEqual(fromBuffer.stored, 'wan22_t2i_0001.png');
    assert.strictEqual(fromBuffer.filename, 'wan22_t2i_0001.png');
    assert.strictEqual(fromBuffer.sha256, crypto.createHash('sha256').update(PNG_BYTES).digest('hex'));
    assert.strictEqual(fromBuffer.stored.indexOf('iVBOR'), -1);

    const fromDataUri = normalizer.normalisePayload({
      filename: 'clip.mp4',
      mimeType: 'video/mp4',
      dataUri: PNG_DATA_URI
    });
    assert.strictEqual(fromDataUri.stored, 'clip.mp4');
    assert.strictEqual(isMediaPayload(PNG_DATA_URI), true);
    const bareUri = normalizer.normalisePayload({
      filename: 'voice.wav',
      mime: 'audio/wav',
      base64: PNG_DATA_URI
    });
    assert.strictEqual(bareUri.stored, 'voice.wav');

    const pdf = normalizer.normalisePayload({
      filename: 'brief.pdf',
      contentType: 'application/pdf',
      bytes: Buffer.from('%PDF-1.4 mock')
    });
    assert.strictEqual(pdf.stored, 'brief.pdf');
    assert.ok(!/base64/i.test(pdf.stored));
  });
});

describe('D-085 Slice 5 fan-in matcher, History-before-Cache write-back, and flat-log finalisation', function () {
  let harness;

  beforeEach(function () {
    harness = openHarness();
  });

  afterEach(function () {
    harness.close();
  });

  it('Given settled Claw branches, When Slice 5 fan-in matches subquery_token_id + server_id + client_id, Then History 8812 is written first with SHA-256 hashes, Cache 8811 follows, and query_audit_log is finalised complete', async function () {
    seedDispatchedTurn(harness, RAW_QUERY);
    const result = await harness.committer.commit({
      serverId: SERVER_A,
      clientId: CLIENT_A,
      tokenIslandId: TOKEN_ISLAND_ID,
      branches: [
        okBranch('sq_one', TEXT_ONE),
        okBranch('sq_two', TEXT_TWO),
        okBranch('sq_three', TEXT_THREE)
      ]
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.code, 'FAN_IN_COMPLETE');
    assert.strictEqual(result.status, 'complete');
    assert.strictEqual(result.islandState, 'responses_attached');
    assert.strictEqual(result.historyCommitted, true);
    assert.strictEqual(result.cacheCommitted, true);
    assert.strictEqual(result.historyPort, 8812);
    assert.strictEqual(result.cachePort, 8811);
    assert.deepStrictEqual(harness.stores.order, [8812, 8811]);
    assert.strictEqual(HISTORY_PORT, 8812);
    assert.strictEqual(CACHE_PORT, 8811);

    assert.strictEqual(harness.stores.historyWrites.length, 1);
    const history = harness.stores.historyWrites[0];
    assert.strictEqual(history.port, 8812);
    assert.strictEqual(history.doc.port_role, 8812);
    assert.strictEqual(history.doc.island_state, 'responses_attached');
    assert.strictEqual(history.doc.raw_query, RAW_QUERY);
    assert.strictEqual(history.doc.query_sha256, sha256Hex(RAW_QUERY));
    assert.strictEqual(history.doc.branch_responses.length, 3);
    history.doc.branch_responses.forEach(function (branch) {
      assert.strictEqual(branch.server_id, SERVER_A);
      assert.strictEqual(branch.client_id, CLIENT_A);
      assert.ok(branch.subquery_token_id);
      assert.strictEqual(branch.status, 'ok');
      assert.strictEqual(typeof branch.payload_sha256, 'string');
      assert.strictEqual(branch.payload_sha256.length, 64);
    });
    assert.strictEqual(history.doc.branch_responses[0].payload_sha256, sha256Hex(TEXT_ONE));
    assert.strictEqual(history.doc.response_sha256, sha256Hex(result.fullResponse));

    assert.strictEqual(harness.stores.cacheWrites.length, 1);
    const cache = harness.stores.cacheWrites[0];
    assert.strictEqual(cache.port, 8811);
    assert.strictEqual(cache.doc.portRole, 8811);
    assert.strictEqual(cache.doc.facet, 'cache');
    assert.strictEqual(cache.doc.response_sha256, sha256Hex(result.fullResponse));

    const row = harness.auditLog.findByServerId(SERVER_A);
    assert.strictEqual(row.status, 'complete');
    assert.strictEqual(row.full_request, RAW_QUERY);
    assert.strictEqual(row.full_response, TEXT_ONE + '\n' + TEXT_TWO + '\n' + TEXT_THREE);
    assert.strictEqual(result.fullRequest, RAW_QUERY);
    assert.strictEqual(result.tokenIsland.raw_query, RAW_QUERY);
  });

  it('Given a History 8812 write failure, When fan-in commits, Then Cache 8811 is NEVER called, query_audit_log is marked failed, and full_request stays intact', async function () {
    harness.close();
    harness = openHarness({ failHistory: true });
    seedDispatchedTurn(harness, RAW_QUERY);

    const result = await harness.committer.commit({
      serverId: SERVER_A,
      clientId: CLIENT_A,
      tokenIslandId: TOKEN_ISLAND_ID,
      branches: [
        okBranch('sq_one', TEXT_ONE),
        okBranch('sq_two', TEXT_TWO),
        okBranch('sq_three', TEXT_THREE)
      ]
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'history_commit_failed');
    assert.strictEqual(result.historyCommitted, false);
    assert.strictEqual(result.cacheCommitted, false);
    assert.strictEqual(harness.stores.cacheStore.called, 0);
    assert.strictEqual(harness.stores.cacheWrites.length, 0);
    assert.deepStrictEqual(harness.stores.order, []);
    assert.strictEqual(harness.stores.historyWrites.length, 0);

    const row = harness.auditLog.findByServerId(SERVER_A);
    assert.strictEqual(row.status, 'failed');
    assert.strictEqual(row.full_request, RAW_QUERY);
    assert.strictEqual(row.full_response, 'history_commit_failed');
    assert.strictEqual(result.fullRequest, RAW_QUERY);
  });

  it('Given a partial fan-out result with 2 succeeded and 1 timed out, When fan-in commits, Then History 8812 then Cache 8811 are written and query_audit_log is finalised partial', async function () {
    seedDispatchedTurn(harness, RAW_QUERY);
    const result = await harness.committer.commit({
      serverId: SERVER_A,
      clientId: CLIENT_A,
      tokenIslandId: TOKEN_ISLAND_ID,
      legs: [
        okBranch('sq_one', TEXT_ONE),
        timeoutBranch('sq_two'),
        okBranch('sq_three', TEXT_THREE)
      ]
    });

    assert.strictEqual(result.status, 'partial');
    assert.strictEqual(result.code, 'FAN_IN_PARTIAL');
    assert.strictEqual(result.successCount, 2);
    assert.strictEqual(result.failureCount, 1);
    assert.deepStrictEqual(harness.stores.order, [8812, 8811]);
    assert.strictEqual(harness.stores.historyWrites[0].doc.port_role, 8812);
    assert.strictEqual(harness.stores.cacheWrites[0].doc.portRole, 8811);

    const timedOut = result.branchResponses.find(function (item) {
      return item.subquery_token_id === 'sq_two';
    });
    assert.strictEqual(timedOut.status, 'timeout');
    assert.strictEqual(timedOut.ok, false);

    const row = harness.auditLog.findByServerId(SERVER_A);
    assert.strictEqual(row.status, 'partial');
    assert.strictEqual(row.full_request, RAW_QUERY);
    assert.strictEqual(row.full_response, TEXT_ONE + '\n' + TEXT_THREE);
  });

  it('rejects a returning branch whose dual IDs do not match the island and does not poison History or Cache', async function () {
    seedDispatchedTurn(harness, RAW_QUERY);
    const result = await harness.committer.commit({
      serverId: SERVER_A,
      clientId: CLIENT_A,
      tokenIslandId: TOKEN_ISLAND_ID,
      branches: [
        okBranch('sq_one', TEXT_ONE, {
          server_id: SERVER_B,
          client_id: CLIENT_B,
          headers: {
            'X-Correlation-Id': SERVER_B,
            'X-Client-Request-Id': CLIENT_B
          }
        })
      ]
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'adhesive_id_mismatch');
    assert.strictEqual(result.rejectedBranches.length, 1);
    assert.strictEqual(result.rejectedBranches[0].code, 'adhesive_id_mismatch');
    assert.strictEqual(harness.stores.historyWrites.length, 0);
    assert.strictEqual(harness.stores.cacheWrites.length, 0);
    assert.strictEqual(harness.stores.cacheStore.called, 0);
    assert.deepStrictEqual(harness.stores.order, []);

    const latestIsland = harness.stores.rows[harness.stores.rows.length - 1];
    assert.strictEqual(latestIsland.island_state, 'sliced_ready');
    assert.deepStrictEqual(latestIsland.branch_responses, []);

    const row = harness.auditLog.findByServerId(SERVER_A);
    assert.strictEqual(row.status, 'dispatched');
    assert.strictEqual(row.full_request, RAW_QUERY);
    assert.strictEqual(row.full_response, null);
  });

  it('normalises a media or file artifact response to filename-only and preserves a text response verbatim', async function () {
    const mediaQuery = 'Render the Saturday still.';
    const mediaIsland = slicedIsland({
      raw_query: mediaQuery,
      query_sha256: sha256Hex(mediaQuery),
      subjects: [],
      facts: [],
      subqueries: [subquery('sq_media', 'Render the Saturday still.')]
    });
    seedDispatchedTurn(harness, mediaQuery, mediaIsland);

    const mediaResult = await harness.committer.commit({
      serverId: SERVER_A,
      clientId: CLIENT_A,
      tokenIslandId: TOKEN_ISLAND_ID,
      branches: [
        {
          subquery_token_id: 'sq_media',
          server_id: SERVER_A,
          client_id: CLIENT_A,
          status: 'ok',
          ok: true,
          payload: {
            filename: 'wan22_t2i_0001.png',
            mimeType: 'image/png',
            buffer: PNG_BYTES,
            dataUri: PNG_DATA_URI
          }
        }
      ]
    });

    assert.strictEqual(mediaResult.status, 'complete');
    assert.strictEqual(mediaResult.fullResponse, 'wan22_t2i_0001.png');
    assert.strictEqual(mediaResult.branchResponses[0].kind, 'artifact');
    assert.strictEqual(mediaResult.branchResponses[0].stored, 'wan22_t2i_0001.png');
    assert.strictEqual(mediaResult.branchResponses[0].payload_sha256, sha256Hex(PNG_BYTES));
    const storedHistory = JSON.stringify(harness.stores.historyWrites[0].doc);
    assert.strictEqual(storedHistory.indexOf(PNG_BYTES.toString('base64')), -1);
    assert.strictEqual(storedHistory.indexOf('data:image/png;base64,'), -1);
    assert.strictEqual(harness.auditLog.findByServerId(SERVER_A).full_response, 'wan22_t2i_0001.png');
    assert.strictEqual(harness.auditLog.findByServerId(SERVER_A).full_request, mediaQuery);

    harness.close();
    harness = openHarness();
    const textQuery = '  Summarise the Saturday plan exactly.  ';
    const textIsland = slicedIsland({
      raw_query: textQuery,
      query_sha256: sha256Hex(textQuery),
      subjects: [],
      facts: [],
      subqueries: [subquery('sq_text', 'Summarise the Saturday plan.')]
    });
    seedDispatchedTurn(harness, textQuery, textIsland);
    const verbatim = '  Saturday plan: museum then tea.  ';
    const textResult = await harness.committer.commit({
      serverId: SERVER_A,
      clientId: CLIENT_A,
      tokenIslandId: TOKEN_ISLAND_ID,
      branches: [okBranch('sq_text', verbatim)]
    });
    assert.strictEqual(textResult.fullResponse, verbatim);
    assert.strictEqual(textResult.branchResponses[0].kind, 'text');
    assert.strictEqual(textResult.branchResponses[0].text, verbatim);
    assert.strictEqual(harness.auditLog.findByServerId(SERVER_A).full_response, verbatim);
    assert.strictEqual(harness.auditLog.findByServerId(SERVER_A).full_request, textQuery);
  });

  it('uses constructor injection, refuses a Cache-first history port, and marks failed when zero branches succeed', async function () {
    assert.ok(harness.committer instanceof FanInCommitter);
    assert.throws(function () {
      createFanInCommitter({});
    }, /invalid_audit_log/);
    assert.throws(function () {
      createFanInCommitter({
        auditLog: harness.auditLog,
        payloadNormalizer: harness.payloadNormalizer,
        historyStore: harness.stores.historyStore,
        cacheStore: harness.stores.cacheStore,
        historyPort: 8811
      });
    }, /invalid_history_port/);

    seedDispatchedTurn(harness, RAW_QUERY);
    const result = await harness.committer.commit({
      serverId: SERVER_A,
      clientId: CLIENT_A,
      tokenIslandId: TOKEN_ISLAND_ID,
      branches: [
        timeoutBranch('sq_one'),
        timeoutBranch('sq_two'),
        { subquery_token_id: 'sq_three', server_id: SERVER_A, client_id: CLIENT_A, status: 'error', ok: false, error: 'provider_unavailable' }
      ]
    });
    assert.strictEqual(result.status, 'failed');
    assert.strictEqual(result.code, 'FAN_IN_FAILED');
    assert.deepStrictEqual(harness.stores.order, [8812, 8811]);
    const row = harness.auditLog.findByServerId(SERVER_A);
    assert.strictEqual(row.status, 'failed');
    assert.strictEqual(row.full_request, RAW_QUERY);
    assert.strictEqual(row.full_response, 'zero_branches_succeeded');
  });
});

describe('D-085 Slice 5 end-to-end local smoke from raw query to History 8812 and Cache 8811', function () {
  it('chains Slice 1 rawQueryIntake, Slice 2 slicerFastPass, Slice 4 clawDispatcher, and Slice 5 fanInCommitter', async function () {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'query-audit.sqlite');
    const auditLog = createQueryAuditLog({ dbPath: dbPath });
    const reef = createMemoryReef();
    const order = [];
    const cacheWrites = [];

    const historyStore = {
      loadTokenIsland: reef.loadTokenIsland,
      persistHistory: async function (doc, port) {
        order.push(port || doc.port_role);
        const stored = cloneJson(doc);
        stored.id = 'adhesive_token:fanin-hist';
        reef.rows.push(stored);
        return [{ status: 'OK', result: [cloneJson(stored)] }];
      }
    };
    const cacheStore = {
      persistCache: async function (doc, port) {
        order.push(port || doc.portRole || doc.port_role);
        cacheWrites.push(cloneJson(doc));
        return { ok: true };
      }
    };

    try {
      const intakeGw = createRawQueryIntake({
        auditLog: auditLog,
        surrealQuery: reef.surrealQuery,
        uuidFn: function () { return SERVER_A; }
      });
      const raw = 'Our meeting place is the museum. I live in York.';
      const queued = await intakeGw.intake({ clientId: CLIENT_A, rawQuery: raw });
      assert.strictEqual(queued.ok, true);
      assert.strictEqual(queued.status, 'queued');
      assert.strictEqual(auditLog.findByServerId(SERVER_A).full_request, raw);

      let sliceUuidSeq = 0;
      const fastPass = createSlicerFastPass({
        auditLog: auditLog,
        surrealQuery: reef.surrealQuery,
        loadTokenIsland: reef.loadTokenIsland,
        uuidFn: function () {
          sliceUuidSeq += 1;
          return '33333333-3333-4333-8333-' + String(sliceUuidSeq).padStart(12, '0');
        }
      });
      const sliced = await fastPass.slice({ serverId: queued.serverId });
      assert.strictEqual(sliced.ok, true);
      assert.strictEqual(sliced.islandState, 'sliced_ready');
      assert.ok(sliced.handoff.subqueries.length >= 1);
      assert.strictEqual(auditLog.findByServerId(SERVER_A).status, 'slicing');

      const dispatcher = createClawDispatcher({
        auditLog: auditLog,
        llmExecutor: async function (request) {
          return {
            text: 'settled:' + request.subquery_token_id,
            server_id: request.server_id,
            client_id: request.client_id
          };
        }
      });
      const dispatched = await dispatcher.dispatch(sliced.handoff);
      assert.strictEqual(dispatched.ok, true);
      assert.strictEqual(dispatched.status, 'dispatched');
      dispatched.legs.forEach(function (leg) {
        assert.strictEqual(leg.server_id, SERVER_A);
        assert.strictEqual(leg.client_id, CLIENT_A);
        assert.ok(leg.subquery_token_id);
      });

      const committer = createFanInCommitter({
        auditLog: auditLog,
        historyStore: historyStore,
        cacheStore: cacheStore,
        payloadNormalizer: createResponsePayloadNormalizer()
      });
      const committed = await committer.commit({
        serverId: dispatched.serverId,
        clientId: dispatched.clientId,
        tokenIslandId: dispatched.tokenIslandId,
        tokenIsland: sliced.tokenIsland,
        legs: dispatched.legs
      });

      assert.strictEqual(committed.status, 'complete');
      assert.strictEqual(committed.historyCommitted, true);
      assert.strictEqual(committed.cacheCommitted, true);
      assert.deepStrictEqual(order, [8812, 8811]);
      assert.strictEqual(committed.tokenIsland.island_state, 'responses_attached');
      assert.strictEqual(committed.tokenIsland.raw_query, raw);
      assert.strictEqual(committed.tokenIsland.port_role, 8812);
      committed.branchResponses.forEach(function (branch) {
        assert.strictEqual(branch.server_id, SERVER_A);
        assert.strictEqual(branch.client_id, CLIENT_A);
        assert.strictEqual(typeof branch.payload_sha256, 'string');
        assert.strictEqual(branch.payload_sha256.length, 64);
      });
      assert.strictEqual(cacheWrites.length, 1);
      assert.strictEqual(cacheWrites[0].portRole, 8811);

      const row = auditLog.findByServerId(SERVER_A);
      assert.strictEqual(row.status, 'complete');
      assert.strictEqual(row.full_request, raw);
      assert.ok(typeof row.full_response === 'string' && row.full_response.length > 0);
      dispatched.legs.forEach(function (leg) {
        assert.ok(row.full_response.indexOf('settled:' + leg.subquery_token_id) !== -1);
      });
    } finally {
      auditLog.close();
      cleanupSqlite(dbPath);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { /* ignore */ }
    }
  });
});
