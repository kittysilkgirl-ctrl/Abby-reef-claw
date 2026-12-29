'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createQueryAuditLog } = require('../storage/queryAuditLog.js');
const { createRawQueryIntake } = require('../intake/rawQueryIntake.js');
const { createSlicerFastPass } = require('../slicer/slicerFastPass.js');
const { createFactEnrichmentWorker } = require('../slicer/factEnrichmentWorker.js');
const { createClawDispatcher } = require('../orchestrator/clawDispatcher.js');
const { createFanInCommitter } = require('../orchestrator/fanInCommitter.js');
const { createResponsePayloadNormalizer } = require('../orchestrator/responsePayloadNormalizer.js');
const {
  isRawIntakeV2Enabled,
  createRawIntakePipeline
} = require('../orchestrator/rawIntakePipeline.js');
const { createEdgeApp, buildConfig } = require('../server.js');

const CLIENT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CLIENT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SERVER_A = '11111111-1111-4111-8111-111111111111';
const SERVER_B = '22222222-2222-4222-8222-222222222222';
const RAW_QUERY = 'My name is Kitty. I live in York.';
const TOKEN = 'slice6-pipeline-test-token';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'abby-raw-intake-pipeline-'));
}

function cleanupSqlite(dbPath) {
  [dbPath, dbPath + '-wal', dbPath + '-shm'].forEach(function (file) {
    try { fs.unlinkSync(file); } catch (err) { /* ignore missing sidecar files */ }
  });
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function listenEphemeral(srv) {
  return new Promise(function (resolve, reject) {
    srv.listen(0, '127.0.0.1', function () {
      resolve(srv.address().port);
    });
    srv.once('error', reject);
  });
}

function closeServer(srv) {
  return new Promise(function (resolve) {
    try {
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
      srv.close(function () { resolve(); });
    } catch (err) {
      resolve();
    }
  });
}

function requestJson(port, options) {
  const opts = options || {};
  return new Promise(function (resolve, reject) {
    const req = http.request({
      hostname: '127.0.0.1',
      port: port,
      path: opts.path,
      method: opts.method || 'GET',
      headers: opts.headers || {}
    }, function (res) {
      const chunks = [];
      res.on('data', function (chunk) { chunks.push(chunk); });
      res.on('end', function () {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = raw ? JSON.parse(raw) : null; } catch (err) { body = raw; }
        resolve({ status: res.statusCode, headers: res.headers, body: body });
      });
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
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
    if (opts.failHistory && vars && Number(vars.portRole || vars.port) === 8812 && text.indexOf('CREATE') !== -1) {
      throw new Error('history_down');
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

function openPipeline(overrides) {
  const extra = overrides || {};
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'query-audit.sqlite');
  const auditLog = extra.auditLog || createQueryAuditLog({ dbPath: dbPath });
  const reef = extra.reef || createMemoryReef(extra.reefOptions);
  const order = [];
  const cacheWrites = [];
  let sliceUuidSeq = 0;
  const minted = extra.serverIds || [SERVER_A, SERVER_B];
  let uuidSeq = 0;

  const historyStore = extra.historyStore || {
    loadTokenIsland: reef.loadTokenIsland,
    persistHistory: async function (doc, port) {
      order.push(port || doc.port_role);
      const stored = cloneJson(doc);
      stored.id = 'adhesive_token:hist' + String(order.length);
      reef.rows.push(stored);
      return [{ status: 'OK', result: [cloneJson(stored)] }];
    }
  };
  const cacheStore = extra.cacheStore || {
    persistCache: async function (doc, port) {
      order.push(port || doc.portRole || doc.port_role);
      cacheWrites.push(cloneJson(doc));
      return { ok: true };
    }
  };

  const intake = extra.intake || createRawQueryIntake({
    auditLog: auditLog,
    surrealQuery: reef.surrealQuery,
    uuidFn: extra.uuidFn || function () {
      const next = minted[uuidSeq] || SERVER_A;
      uuidSeq += 1;
      return next;
    }
  });
  const slicer = extra.slicer || createSlicerFastPass({
    auditLog: auditLog,
    surrealQuery: reef.surrealQuery,
    loadTokenIsland: reef.loadTokenIsland,
    uuidFn: function () {
      sliceUuidSeq += 1;
      return '55555555-5555-4555-8555-' + String(sliceUuidSeq).padStart(12, '0');
    }
  });
  const enrichmentWorker = extra.enrichmentWorker || createFactEnrichmentWorker({
    surrealStore: {
      surrealQuery: reef.surrealQuery,
      loadTokenIsland: reef.loadTokenIsland
    },
    semanticLookup: extra.semanticLookup || async function (fact) { return [fact.subject]; },
    dictionaryLookup: extra.dictionaryLookup || async function (fact) {
      return { headword: fact.subject, sense_in_context: fact.text };
    },
    grammarLookup: extra.grammarLookup || async function (fact) {
      return { pos_structure: 'clause', predicate: fact.subject, arguments: [fact.text] };
    }
  });
  const dispatcher = extra.dispatcher || createClawDispatcher({
    auditLog: auditLog,
    llmExecutor: extra.llmExecutor || async function (request) {
      return {
        text: 'settled:' + request.subquery_token_id,
        server_id: request.server_id,
        client_id: request.client_id
      };
    },
    timeouts: extra.timeouts
  });
  const committer = extra.committer || createFanInCommitter({
    auditLog: auditLog,
    historyStore: historyStore,
    cacheStore: cacheStore,
    payloadNormalizer: createResponsePayloadNormalizer()
  });

  const pipeline = createRawIntakePipeline({
    enabled: extra.enabled !== false,
    auditLog: auditLog,
    surrealQuery: reef.surrealQuery,
    intake: intake,
    slicer: slicer,
    enrichmentWorker: enrichmentWorker,
    dispatcher: dispatcher,
    committer: committer
  });

  return {
    dir: dir,
    dbPath: dbPath,
    auditLog: auditLog,
    reef: reef,
    order: order,
    cacheWrites: cacheWrites,
    pipeline: pipeline,
    close: function () {
      auditLog.close();
      cleanupSqlite(dbPath);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { /* ignore */ }
    }
  };
}

describe('D-085 Slice 6 feature flag parsing', function () {
  it('defaults REEF_RAW_INTAKE_V2_ENABLED to false unless the env value is true or 1', function () {
    assert.strictEqual(isRawIntakeV2Enabled(undefined), false);
    assert.strictEqual(isRawIntakeV2Enabled(''), false);
    assert.strictEqual(isRawIntakeV2Enabled('false'), false);
    assert.strictEqual(isRawIntakeV2Enabled('true'), true);
    assert.strictEqual(isRawIntakeV2Enabled('1'), true);
    assert.strictEqual(buildConfig({}, {}).reefRawIntakeV2Enabled, false);
    assert.strictEqual(buildConfig({ REEF_RAW_INTAKE_V2_ENABLED: 'true' }, {}).reefRawIntakeV2Enabled, true);
    assert.strictEqual(buildConfig({ REEF_RAW_INTAKE_V2_ENABLED: '1' }, {}).reefRawIntakeV2Enabled, true);
  });
});

describe('D-085 Slice 6 raw intake pipeline', function () {
  let harness;

  afterEach(function () {
    if (harness) harness.close();
    harness = null;
  });

  it('Given Slices 1 to 5 doubles, When the pipeline runs a raw query, Then the flat log moves queued to slicing to dispatched to complete and full_request stays verbatim', async function () {
    harness = openPipeline();
    const result = await harness.pipeline.run({
      clientId: CLIENT_A,
      rawQuery: RAW_QUERY
    });
    await harness.pipeline.drainEnrichment();

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.status, 'complete');
    assert.strictEqual(result.fullRequest, RAW_QUERY);
    assert.strictEqual(result.historyCommitted, true);
    assert.strictEqual(result.cacheCommitted, true);
    assert.deepStrictEqual(harness.order, [8812, 8811]);
    assert.strictEqual(result.transitions[0].status, 'queued');
    assert.strictEqual(result.transitions[1].status, 'slicing');
    assert.strictEqual(result.transitions[1].islandState, 'sliced_ready');
    assert.strictEqual(result.transitions[2].status, 'dispatched');
    assert.strictEqual(result.transitions[3].status, 'complete');
    assert.strictEqual(result.enrichmentQueued, true);

    const row = harness.auditLog.findByServerId(SERVER_A);
    assert.strictEqual(row.status, 'complete');
    assert.strictEqual(row.full_request, RAW_QUERY);
    assert.ok(typeof row.full_response === 'string' && row.full_response.length > 0);
    const latest = await harness.reef.loadTokenIsland(SERVER_A);
    assert.strictEqual(latest.raw_query, RAW_QUERY);
  });

  it('Given a completed client_id, When the same payload is replayed, Then Wire Contract v1.2 returns the cached terminal outcome and does not mint a second audit row', async function () {
    harness = openPipeline();
    const first = await harness.pipeline.run({ clientId: CLIENT_A, rawQuery: RAW_QUERY });
    assert.strictEqual(first.status, 'complete');
    const replay = await harness.pipeline.run({ clientId: CLIENT_A, rawQuery: RAW_QUERY });
    assert.strictEqual(replay.ok, true);
    assert.strictEqual(replay.replayed, true);
    assert.strictEqual(replay.code, 'IDEMPOTENT_REPLAY');
    assert.strictEqual(replay.serverId, first.serverId);
    assert.strictEqual(replay.fullResponse, first.fullResponse);
    assert.strictEqual(harness.auditLog.listRecent(10).length, 1);
    assert.strictEqual(harness.auditLog.findByServerId(SERVER_A).full_request, RAW_QUERY);
  });

  it('Given one timed-out Claw leg, When fan-in commits, Then query_audit_log is finalised partial and surviving branches keep dual IDs', async function () {
    harness = openPipeline({
      llmExecutor: async function (request) {
        if (String(request.text || '').toLowerCase().indexOf('york') !== -1) {
          const err = new Error('leg_timeout');
          err.code = 'leg_timeout';
          throw err;
        }
        return {
          text: 'settled:' + request.subquery_token_id,
          server_id: request.server_id,
          client_id: request.client_id
        };
      }
    });
    const result = await harness.pipeline.run({
      clientId: CLIENT_A,
      rawQuery: RAW_QUERY
    });
    assert.strictEqual(result.status, 'partial');
    const row = harness.auditLog.findByServerId(SERVER_A);
    assert.strictEqual(row.status, 'partial');
    assert.strictEqual(row.full_request, RAW_QUERY);
    (result.legs || []).forEach(function (leg) {
      assert.strictEqual(leg.server_id, SERVER_A);
      assert.strictEqual(leg.client_id, CLIENT_A);
    });
  });

  it('Given every Claw leg fails, When fan-in commits, Then query_audit_log is finalised failed and full_request stays verbatim', async function () {
    harness = openPipeline({
      llmExecutor: async function () {
        throw new Error('leg_error');
      }
    });
    const result = await harness.pipeline.run({
      clientId: CLIENT_A,
      rawQuery: RAW_QUERY
    });
    assert.strictEqual(result.status, 'failed');
    const row = harness.auditLog.findByServerId(SERVER_A);
    assert.strictEqual(row.status, 'failed');
    assert.strictEqual(row.full_request, RAW_QUERY);
  });

  it('Given REEF_RAW_INTAKE_V2_ENABLED is off, When the pipeline is asked to run, Then it skips the new path and writes no audit row', async function () {
    harness = openPipeline({ enabled: false });
    const result = await harness.pipeline.run({
      clientId: CLIENT_A,
      rawQuery: RAW_QUERY
    });
    assert.strictEqual(result.usedLegacy, true);
    assert.strictEqual(result.code, 'RAW_INTAKE_V2_DISABLED');
    assert.strictEqual(harness.auditLog.listRecent(10).length, 0);
  });
});

describe('D-085 Slice 6 feature-flagged server cutover', function () {
  it('Given the feature flag is off, When POST /v1/query uses the legacy path, Then rawIntakeV2 is absent and the audit log stays empty', async function () {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'query-audit.sqlite');
    const auditLog = createQueryAuditLog({ dbPath: dbPath });
    const mockUpstream = http.createServer(function (req, res) {
      const chunks = [];
      req.on('data', function (chunk) { chunks.push(chunk); });
      req.on('end', function () {
        if (req.url === '/rpc') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 1,
            result: [{ status: 'OK', result: [{ id: 'adhesive_token:legacy' }] }]
          }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: 'Legacy Abby reply.' } }]
        }));
      });
    });
    const upstreamPort = await listenEphemeral(mockUpstream);
    const app = createEdgeApp({
      quietLogs: true,
      clientToken: TOKEN,
      reefRawIntakeV2Enabled: false,
      queryAuditLog: auditLog,
      gatewayUrl: 'http://127.0.0.1:' + upstreamPort + '/openclaw/v1/chat/completions',
      surrealRpcUrl: 'http://127.0.0.1:' + upstreamPort + '/rpc',
      surrealPass: 'test-pass',
      vllmBaseUrl: 'http://127.0.0.1:' + upstreamPort + '/v1',
      geminiKey: '',
      xaiKey: '',
      vllmKey: 'vllm-k'
    });
    const port = await listenEphemeral(app.server);
    try {
      const res = await requestJson(port, {
        path: '/v1/query',
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + TOKEN,
          'Content-Type': 'application/json',
          'X-Correlation-Id': 'corr-legacy-slice6'
        },
        body: JSON.stringify({ query: RAW_QUERY, correlationId: 'corr-legacy-slice6' })
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.rawIntakeV2, undefined);
      assert.strictEqual(res.body.reply, 'Legacy Abby reply.');
      assert.strictEqual(auditLog.listRecent(10).length, 0);
    } finally {
      await closeServer(app.server);
      await closeServer(mockUpstream);
      auditLog.close();
      cleanupSqlite(dbPath);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { /* ignore */ }
    }
  });

  it('Given the feature flag is on, When POST /v1/query carries X-Client-Request-Id, Then the raw-first pipeline writes the flat log and returns the committed reply', async function () {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'query-audit.sqlite');
    const auditLog = createQueryAuditLog({ dbPath: dbPath });
    const reef = createMemoryReef();
    const app = createEdgeApp({
      quietLogs: true,
      clientToken: TOKEN,
      reefRawIntakeV2Enabled: true,
      queryAuditLog: auditLog,
      surrealPass: 'test-pass',
      surrealQuery: reef.surrealQuery,
      loadTokenIsland: reef.loadTokenIsland,
      rawIntakePipeline: createRawIntakePipeline({
        enabled: true,
        auditLog: auditLog,
        surrealQuery: reef.surrealQuery,
        uuidFn: function () { return SERVER_A; },
        llmExecutor: async function (request) {
          return {
            text: 'v2:' + (request.text || ''),
            server_id: request.server_id,
            client_id: request.client_id
          };
        }
      })
    });
    const port = await listenEphemeral(app.server);
    try {
      const res = await requestJson(port, {
        path: '/v1/query',
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + TOKEN,
          'Content-Type': 'application/json',
          'X-Client-Request-Id': CLIENT_A
        },
        body: JSON.stringify({ query: RAW_QUERY })
      });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.rawIntakeV2, true);
      assert.strictEqual(res.body.correlationId, SERVER_A);
      assert.strictEqual(res.body.clientId, CLIENT_A);
      assert.strictEqual(res.body.status, 'complete');
      const row = auditLog.findByServerId(SERVER_A);
      assert.strictEqual(row.full_request, RAW_QUERY);
      assert.strictEqual(row.status, 'complete');
    } finally {
      await closeServer(app.server);
      auditLog.close();
      cleanupSqlite(dbPath);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { /* ignore */ }
    }
  });
});
