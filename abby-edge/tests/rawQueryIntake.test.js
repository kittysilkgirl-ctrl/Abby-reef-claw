'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { VALID_STATUSES, createQueryAuditLog } = require('../storage/queryAuditLog.js');
const {
  UUID_V4_RE,
  isUuidV4,
  sha256Hex,
  buildRawTokenIsland,
  createRawQueryIntake
} = require('../intake/rawQueryIntake.js');

const CLIENT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CLIENT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SERVER_A = '11111111-1111-4111-8111-111111111111';
const SERVER_B = '22222222-2222-4222-8222-222222222222';
const WINDOW_MS = 24 * 60 * 60 * 1000;

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'abby-raw-intake-'));
}

function cleanupSqlite(dbPath) {
  [dbPath, dbPath + '-wal', dbPath + '-shm'].forEach(function (file) {
    try { fs.unlinkSync(file); } catch (err) { /* ignore missing sidecar files */ }
  });
}

function createMemoryReef(options) {
  const opts = options || {};
  const rows = [];
  let seq = 1;

  async function surrealQuery(sql, vars) {
    if (opts.fail) {
      throw new Error('surreal_down');
    }
    const text = String(sql || '');
    if (text.indexOf('CREATE adhesive_token CONTENT $doc;') === -1) {
      throw new Error('unexpected_sql');
    }
    const doc = JSON.parse(JSON.stringify((vars && vars.doc) || {}));
    doc.id = 'adhesive_token:mem' + String(seq++);
    rows.push(doc);
    return [{ status: 'OK', result: [JSON.parse(JSON.stringify(doc))] }];
  }

  return { rows: rows, surrealQuery: surrealQuery };
}

function openHarness(overrides) {
  const extra = overrides || {};
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'nested', 'query-audit.sqlite');
  let nowMs = extra.nowMs == null ? 1_700_000_000_000 : extra.nowMs;
  const nowFn = extra.nowFn || function () { return nowMs; };
  const auditLog = createQueryAuditLog({ dbPath: dbPath, nowFn: nowFn });
  const reef = extra.reef || createMemoryReef({ fail: extra.surrealFail === true });
  let uuidSeq = 0;
  const minted = extra.serverIds || [SERVER_A, SERVER_B];
  const uuidFn = extra.uuidFn || function () {
    const next = minted[uuidSeq] || crypto.randomUUID();
    uuidSeq += 1;
    return next;
  };
  const intakeGw = createRawQueryIntake({
    auditLog: auditLog,
    surrealQuery: reef.surrealQuery,
    uuidFn: uuidFn,
    nowFn: nowFn,
    idempotencyWindowMs: extra.idempotencyWindowMs
  });

  return {
    dir: dir,
    dbPath: dbPath,
    auditLog: auditLog,
    reef: reef,
    intakeGw: intakeGw,
    nowFn: nowFn,
    setNow: function (value) { nowMs = value; },
    advance: function (delta) { nowMs += delta; },
    close: function () {
      auditLog.close();
      cleanupSqlite(dbPath);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { /* ignore */ }
    }
  };
}

describe('D-085 Slice 1 query_audit_log schema', function () {
  let harness;

  beforeEach(function () {
    harness = openHarness();
  });

  afterEach(function () {
    harness.close();
  });

  it('creates the locked 5-column query_audit_log with WAL, indexes, and no sixth column', function () {
    const db = new DatabaseSync(harness.dbPath);
    try {
      const columns = db.prepare('PRAGMA table_info(query_audit_log)').all();
      assert.strictEqual(columns.length, 5);
      assert.deepStrictEqual(columns.map(function (col) { return col.name; }), [
        'server_id',
        'client_id',
        'status',
        'full_request',
        'full_response'
      ]);
      assert.strictEqual(columns[0].pk, 1);
      assert.strictEqual(columns[1].notnull, 1);
      assert.strictEqual(columns[2].notnull, 1);
      assert.strictEqual(columns[3].notnull, 1);

      const journal = db.prepare('PRAGMA journal_mode').get();
      assert.strictEqual(String(journal.journal_mode).toLowerCase(), 'wal');

      const indexes = db.prepare("PRAGMA index_list(query_audit_log)").all().map(function (idx) {
        return idx.name;
      });
      assert.ok(indexes.indexOf('idx_query_audit_client_id') !== -1);
      assert.ok(indexes.indexOf('idx_query_audit_status') !== -1);

      const ledger = db.prepare('PRAGMA table_info(query_idempotency_ledger)').all().map(function (col) {
        return col.name;
      });
      assert.deepStrictEqual(ledger, ['client_id', 'server_id', 'request_sha256', 'created_at_ms']);
    } finally {
      db.close();
    }
  });

  it('creates the parent directory for a nested dbPath', function () {
    assert.ok(fs.existsSync(harness.dbPath));
  });

  it('exports the six locked statuses', function () {
    assert.deepStrictEqual(VALID_STATUSES.slice(), [
      'queued',
      'slicing',
      'dispatched',
      'partial',
      'complete',
      'failed'
    ]);
  });
});

describe('D-085 Slice 1 audit log lifecycle', function () {
  let harness;

  beforeEach(function () {
    harness = openHarness();
  });

  afterEach(function () {
    harness.close();
  });

  it('inserts queued rows with verbatim full_request and never mutates it on later writes', function () {
    const raw = '  Keep leading spaces, trailing punctuation?!  ';
    const inserted = harness.auditLog.insertQueued({
      serverId: SERVER_A,
      clientId: CLIENT_A,
      fullRequest: raw,
      requestSha256: sha256Hex(raw)
    });
    assert.strictEqual(inserted.status, 'queued');
    assert.strictEqual(inserted.full_request, raw);
    assert.strictEqual(inserted.full_response, null);

    const slicing = harness.auditLog.updateStatus(SERVER_A, 'slicing');
    assert.strictEqual(slicing.status, 'slicing');
    assert.strictEqual(slicing.full_request, raw);

    const dispatched = harness.auditLog.updateStatus(SERVER_A, 'dispatched');
    assert.strictEqual(dispatched.status, 'dispatched');
    assert.strictEqual(dispatched.full_request, raw);

    const done = harness.auditLog.completeTurn({
      serverId: SERVER_A,
      status: 'complete',
      fullResponse: 'stitched reply'
    });
    assert.strictEqual(done.status, 'complete');
    assert.strictEqual(done.full_request, raw);
    assert.strictEqual(done.full_response, 'stitched reply');
  });

  it('rejects invalid statuses and non-terminal completeTurn values', function () {
    harness.auditLog.insertQueued({
      serverId: SERVER_A,
      clientId: CLIENT_A,
      fullRequest: 'hello',
      requestSha256: sha256Hex('hello')
    });
    assert.throws(function () {
      harness.auditLog.updateStatus(SERVER_A, 'done');
    }, /invalid_status/);
    assert.throws(function () {
      harness.auditLog.completeTurn({
        serverId: SERVER_A,
        status: 'queued',
        fullResponse: 'nope'
      });
    }, /invalid_terminal_status/);
    const row = harness.auditLog.findByServerId(SERVER_A);
    assert.strictEqual(row.status, 'queued');
    assert.strictEqual(row.full_request, 'hello');
  });

  it('stores filename-only artifact values in full_response', function () {
    harness.auditLog.insertQueued({
      serverId: SERVER_A,
      clientId: CLIENT_A,
      fullRequest: 'render a still',
      requestSha256: sha256Hex('render a still')
    });
    const done = harness.auditLog.completeTurn({
      serverId: SERVER_A,
      status: 'partial',
      fullResponse: 'wan22_t2i_0001.png'
    });
    assert.strictEqual(done.full_response, 'wan22_t2i_0001.png');
    assert.strictEqual(done.status, 'partial');
  });

  it('finds the latest row by client_id and returns idempotency metadata', function () {
    harness.auditLog.insertQueued({
      serverId: SERVER_A,
      clientId: CLIENT_A,
      fullRequest: 'first',
      requestSha256: sha256Hex('first')
    });
    harness.auditLog.completeTurn({
      serverId: SERVER_A,
      status: 'failed',
      fullResponse: 'surreal_intake_error'
    });
    harness.setNow(1_700_000_000_000 + WINDOW_MS + 1);
    harness.auditLog.insertQueued({
      serverId: SERVER_B,
      clientId: CLIENT_A,
      fullRequest: 'second',
      requestSha256: sha256Hex('second')
    });
    const found = harness.auditLog.findByClientId(CLIENT_A);
    assert.strictEqual(found.server_id, SERVER_B);
    assert.strictEqual(found.full_request, 'second');
    assert.strictEqual(found.requestSha256, sha256Hex('second'));
    assert.strictEqual(found.createdAtMs, 1_700_000_000_000 + WINDOW_MS + 1);
  });

  it('lists recent rows newest first and clamps the limit to 1..200', function () {
    harness.auditLog.insertQueued({
      serverId: SERVER_A,
      clientId: CLIENT_A,
      fullRequest: 'one',
      requestSha256: sha256Hex('one')
    });
    harness.auditLog.insertQueued({
      serverId: SERVER_B,
      clientId: CLIENT_B,
      fullRequest: 'two',
      requestSha256: sha256Hex('two')
    });
    const recent = harness.auditLog.listRecent(1);
    assert.strictEqual(recent.length, 1);
    assert.strictEqual(recent[0].server_id, SERVER_B);
    const clampedLow = harness.auditLog.listRecent(0);
    assert.strictEqual(clampedLow.length, 1);
    const clampedHigh = harness.auditLog.listRecent(999);
    assert.strictEqual(clampedHigh.length, 2);
  });
});

describe('D-085 Slice 1 raw intake helpers', function () {
  it('accepts strict UUIDv4 values and hashes exact query text', function () {
    assert.ok(UUID_V4_RE.test(CLIENT_A));
    assert.strictEqual(isUuidV4(CLIENT_A), true);
    assert.strictEqual(isUuidV4('not-a-uuid'), false);
    assert.strictEqual(isUuidV4('aaaaaaaa-aaaa-1aaa-8aaa-aaaaaaaaaaaa'), false);
    const raw = '  exact?  ';
    assert.strictEqual(sha256Hex(raw), crypto.createHash('sha256').update(raw, 'utf8').digest('hex'));
    const island = buildRawTokenIsland({
      serverId: SERVER_A,
      clientId: CLIENT_A,
      rawQuery: raw,
      querySha256: sha256Hex(raw)
    });
    assert.strictEqual(island.token_id, 'tok_srv_' + SERVER_A);
    assert.strictEqual(island.facet, 'token_island');
    assert.strictEqual(island.port_role, 8812);
    assert.deepStrictEqual(island.adhesive_ids, { server_id: SERVER_A, client_id: CLIENT_A });
    assert.strictEqual(island.raw_query, raw);
    assert.strictEqual(island.island_state, 'raw_queued');
    assert.deepStrictEqual(island.subjects, []);
    assert.deepStrictEqual(island.facts, []);
    assert.deepStrictEqual(island.subqueries, []);
    assert.deepStrictEqual(island.branch_responses, []);
  });
});

describe('D-085 Slice 1 raw intake gateway', function () {
  let harness;

  beforeEach(function () {
    harness = openHarness();
  });

  afterEach(function () {
    harness.close();
  });

  it('rejects missing or invalid client_id and empty queries', async function () {
    const missing = await harness.intakeGw.intake({ rawQuery: 'hello' });
    assert.deepStrictEqual(missing, { ok: false, httpStatus: 400, code: 'INVALID_CLIENT_REQUEST_ID' });

    const invalid = await harness.intakeGw.intake({ clientId: 'abc', rawQuery: 'hello' });
    assert.strictEqual(invalid.code, 'INVALID_CLIENT_REQUEST_ID');
    assert.strictEqual(invalid.httpStatus, 400);

    const empty = await harness.intakeGw.intake({ clientId: CLIENT_A, rawQuery: '   ' });
    assert.deepStrictEqual(empty, { ok: false, httpStatus: 400, code: 'EMPTY_QUERY' });

    const notString = await harness.intakeGw.intake({ clientId: CLIENT_A, rawQuery: 12 });
    assert.strictEqual(notString.code, 'EMPTY_QUERY');
  });

  it('writes identical dual IDs and verbatim full_request to the audit log and Token Island', async function () {
    const raw = '  What is the budget for Saturday?!  ';
    const result = await harness.intakeGw.intake({ clientId: CLIENT_A, rawQuery: raw });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.httpStatus, 201);
    assert.strictEqual(result.code, 'QUEUED');
    assert.strictEqual(result.replayed, false);
    assert.strictEqual(result.serverId, SERVER_A);
    assert.strictEqual(result.clientId, CLIENT_A);
    assert.strictEqual(result.tokenIslandId, 'tok_srv_' + SERVER_A);
    assert.strictEqual(result.status, 'queued');
    assert.strictEqual(result.querySha256, sha256Hex(raw));
    assert.strictEqual(result.tokenIsland.raw_query, raw);

    const row = harness.auditLog.findByServerId(SERVER_A);
    assert.strictEqual(row.server_id, SERVER_A);
    assert.strictEqual(row.client_id, CLIENT_A);
    assert.strictEqual(row.status, 'queued');
    assert.strictEqual(row.full_request, raw);
    assert.strictEqual(row.full_response, null);

    assert.strictEqual(harness.reef.rows.length, 1);
    const island = harness.reef.rows[0];
    assert.strictEqual(island.token_id, 'tok_srv_' + SERVER_A);
    assert.strictEqual(island.facet, 'token_island');
    assert.strictEqual(island.port_role, 8812);
    assert.strictEqual(island.island_state, 'raw_queued');
    assert.strictEqual(island.raw_query, raw);
    assert.strictEqual(island.query_sha256, sha256Hex(raw));
    assert.deepStrictEqual(island.adhesive_ids, { server_id: SERVER_A, client_id: CLIENT_A });
  });

  it('returns 202 IN_PROGRESS for an identical in-flight replay without minting a second server_id', async function () {
    const raw = 'same payload';
    const first = await harness.intakeGw.intake({ clientId: CLIENT_A, rawQuery: raw });
    assert.strictEqual(first.httpStatus, 201);

    const replay = await harness.intakeGw.intake({ clientId: CLIENT_A, rawQuery: raw });
    assert.strictEqual(replay.ok, true);
    assert.strictEqual(replay.httpStatus, 202);
    assert.strictEqual(replay.code, 'IN_PROGRESS');
    assert.strictEqual(replay.replayed, true);
    assert.strictEqual(replay.serverId, SERVER_A);
    assert.strictEqual(replay.status, 'queued');
    assert.strictEqual(harness.reef.rows.length, 1);
    assert.strictEqual(harness.auditLog.listRecent(10).length, 1);

    harness.auditLog.updateStatus(SERVER_A, 'slicing');
    const slicingReplay = await harness.intakeGw.intake({ clientId: CLIENT_A, rawQuery: raw });
    assert.strictEqual(slicingReplay.httpStatus, 202);
    assert.strictEqual(slicingReplay.status, 'slicing');

    harness.auditLog.updateStatus(SERVER_A, 'dispatched');
    const dispatchedReplay = await harness.intakeGw.intake({ clientId: CLIENT_A, rawQuery: raw });
    assert.strictEqual(dispatchedReplay.httpStatus, 202);
    assert.strictEqual(dispatchedReplay.status, 'dispatched');
  });

  it('returns the cached terminal outcome for an identical completed replay', async function () {
    const raw = 'cache me';
    await harness.intakeGw.intake({ clientId: CLIENT_A, rawQuery: raw });
    harness.auditLog.completeTurn({
      serverId: SERVER_A,
      status: 'complete',
      fullResponse: 'cached answer'
    });

    const replay = await harness.intakeGw.intake({ clientId: CLIENT_A, rawQuery: raw });
    assert.strictEqual(replay.ok, true);
    assert.strictEqual(replay.httpStatus, 200);
    assert.strictEqual(replay.code, 'IDEMPOTENT_REPLAY');
    assert.strictEqual(replay.replayed, true);
    assert.strictEqual(replay.serverId, SERVER_A);
    assert.strictEqual(replay.status, 'complete');
    assert.strictEqual(replay.fullResponse, 'cached answer');
    assert.strictEqual(harness.reef.rows.length, 1);
    assert.strictEqual(harness.auditLog.findByServerId(SERVER_A).full_request, raw);
  });

  it('returns 409 IDEMPOTENCY_KEY_MISMATCH when the same client_id carries a different payload', async function () {
    await harness.intakeGw.intake({ clientId: CLIENT_A, rawQuery: 'original query' });
    const conflict = await harness.intakeGw.intake({ clientId: CLIENT_A, rawQuery: 'different query' });
    assert.strictEqual(conflict.ok, false);
    assert.strictEqual(conflict.httpStatus, 409);
    assert.strictEqual(conflict.code, 'IDEMPOTENCY_KEY_MISMATCH');
    assert.strictEqual(conflict.serverId, SERVER_A);
    assert.strictEqual(conflict.clientId, CLIENT_A);
    assert.strictEqual(harness.auditLog.listRecent(10).length, 1);
    assert.strictEqual(harness.auditLog.findByServerId(SERVER_A).full_request, 'original query');
    assert.strictEqual(harness.reef.rows.length, 1);
    assert.strictEqual(harness.reef.rows[0].raw_query, 'original query');
  });

  it('allows a fresh mint after the 24-hour idempotency window expires', async function () {
    await harness.intakeGw.intake({ clientId: CLIENT_A, rawQuery: 'first window' });
    harness.auditLog.completeTurn({
      serverId: SERVER_A,
      status: 'complete',
      fullResponse: 'old answer'
    });
    harness.advance(WINDOW_MS + 1);

    const fresh = await harness.intakeGw.intake({ clientId: CLIENT_A, rawQuery: 'second window' });
    assert.strictEqual(fresh.ok, true);
    assert.strictEqual(fresh.httpStatus, 201);
    assert.strictEqual(fresh.code, 'QUEUED');
    assert.strictEqual(fresh.replayed, false);
    assert.strictEqual(fresh.serverId, SERVER_B);
    assert.strictEqual(harness.auditLog.findByServerId(SERVER_A).full_request, 'first window');
    assert.strictEqual(harness.auditLog.findByServerId(SERVER_B).full_request, 'second window');
    assert.strictEqual(harness.auditLog.findByClientId(CLIENT_A).server_id, SERVER_B);
    assert.strictEqual(harness.reef.rows.length, 2);
  });

  it('marks the audit row failed and keeps full_request intact when SurrealKV commit fails', async function () {
    harness.close();
    harness = openHarness({ surrealFail: true });
    const raw = '  persist me even if reef is down  ';
    const result = await harness.intakeGw.intake({ clientId: CLIENT_A, rawQuery: raw });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.httpStatus, 503);
    assert.strictEqual(result.code, 'REEF_INTAKE_FAILED');
    assert.strictEqual(result.serverId, SERVER_A);
    assert.strictEqual(result.clientId, CLIENT_A);

    const row = harness.auditLog.findByServerId(SERVER_A);
    assert.strictEqual(row.status, 'failed');
    assert.strictEqual(row.full_request, raw);
    assert.strictEqual(row.full_response, 'surreal_intake_error');
    assert.strictEqual(harness.reef.rows.length, 0);
  });
});
