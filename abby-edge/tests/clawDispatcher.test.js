'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createQueryAuditLog } = require('../storage/queryAuditLog.js');
const { sha256Hex } = require('../intake/rawQueryIntake.js');
const {
  DEFAULT_BROWSER_TIMEOUT_MS,
  DEFAULT_LLM_TIMEOUT_MS,
  CORRELATION_HEADER,
  CLIENT_REQUEST_HEADER,
  createClawDispatcher,
  ClawDispatcher
} = require('../orchestrator/clawDispatcher.js');

const CLIENT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CLIENT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SERVER_A = '11111111-1111-4111-8111-111111111111';
const SERVER_B = '22222222-2222-4222-8222-222222222222';
const RAW_QUERY = 'Find museum hours. Check the rain backup. Summarise the Saturday plan.';
const TOKEN_ISLAND_ID = 'tok_srv_' + SERVER_A;

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'abby-claw-dispatcher-'));
}

function cleanupSqlite(dbPath) {
  [dbPath, dbPath + '-wal', dbPath + '-shm'].forEach(function (file) {
    try { fs.unlinkSync(file); } catch (err) { /* ignore missing sidecar files */ }
  });
}

function delay(ms, signal) {
  return new Promise(function (resolve, reject) {
    const timer = setTimeout(resolve, ms);
    if (!signal) return;
    const onAbort = function () {
      clearTimeout(timer);
      const err = new Error('leg_timeout');
      err.code = 'leg_timeout';
      reject(err);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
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

function envelope(subqueries, extra) {
  const payload = {
    serverId: SERVER_A,
    clientId: CLIENT_A,
    tokenIslandId: TOKEN_ISLAND_ID,
    subqueries: subqueries
  };
  return Object.assign(payload, extra || {});
}

function createTrackingClock() {
  const active = new Set();
  return {
    active: active,
    now: function () { return Date.now(); },
    setTimeout: function (fn, ms) {
      const handle = setTimeout(function () {
        active.delete(handle);
        fn();
      }, ms);
      active.add(handle);
      return handle;
    },
    clearTimeout: function (handle) {
      active.delete(handle);
      clearTimeout(handle);
    }
  };
}

function openHarness(overrides) {
  const extra = overrides || {};
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'query-audit.sqlite');
  const auditLog = createQueryAuditLog({ dbPath: dbPath });
  const calls = [];
  const clock = extra.clock || createTrackingClock();

  function recordCall(request) {
    calls.push({
      serverId: request.serverId,
      clientId: request.clientId,
      server_id: request.server_id,
      client_id: request.client_id,
      tokenIslandId: request.tokenIslandId,
      subquery_id: request.subquery_id,
      subquery_token_id: request.subquery_token_id,
      adhesive_id: request.adhesive_id,
      leg: request.leg,
      kind: request.kind,
      timeoutMs: request.timeoutMs,
      headers: request.headers,
      text: request.text
    });
  }

  const llmExecutor = extra.llmExecutor || async function (request) {
    recordCall(request);
    return {
      text: 'llm:' + request.text,
      server_id: request.server_id,
      client_id: request.client_id
    };
  };
  const browserExecutor = extra.browserExecutor || async function (request) {
    recordCall(request);
    return {
      text: 'browser:' + request.text,
      server_id: request.server_id,
      client_id: request.client_id
    };
  };

  const dispatcher = extra.dispatcher || createClawDispatcher({
    auditLog: auditLog,
    llmExecutor: extra.llmExecutor === undefined ? llmExecutor : extra.llmExecutor,
    browserExecutor: extra.browserExecutor === undefined ? browserExecutor : extra.browserExecutor,
    legExecutors: extra.legExecutors,
    routeLeg: extra.routeLeg,
    timeouts: extra.timeouts,
    logger: extra.logger,
    clock: clock
  });

  return {
    dir: dir,
    dbPath: dbPath,
    auditLog: auditLog,
    dispatcher: dispatcher,
    calls: calls,
    clock: clock,
    recordCall: recordCall,
    close: function () {
      auditLog.close();
      cleanupSqlite(dbPath);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { /* ignore */ }
    }
  };
}

function seedSlicingTurn(harness, rawQuery, ids) {
  const serverId = (ids && ids.serverId) || SERVER_A;
  const clientId = (ids && ids.clientId) || CLIENT_A;
  harness.auditLog.insertQueued({
    serverId: serverId,
    clientId: clientId,
    fullRequest: rawQuery,
    requestSha256: sha256Hex(rawQuery)
  });
  harness.auditLog.updateStatus(serverId, 'slicing');
  return harness.auditLog.findByServerId(serverId);
}

describe('D-085 Slice 4 Claw subquery dispatcher', function () {
  let harness;

  beforeEach(function () {
    harness = openHarness();
  });

  afterEach(function () {
    harness.close();
  });

  it('Given a sliced_ready single subquery, When Claw dispatches, Then query_audit_log flips to dispatched, dual IDs and X-Correlation-Id propagate, and the leg settles cleanly', async function () {
    seedSlicingTurn(harness, RAW_QUERY);
    const result = await harness.dispatcher.dispatch(envelope([
      subquery('sq_one', 'Find museum hours.')
    ]));

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.code, 'DISPATCHED');
    assert.strictEqual(result.mode, 'single');
    assert.strictEqual(result.status, 'dispatched');
    assert.strictEqual(result.serverId, SERVER_A);
    assert.strictEqual(result.clientId, CLIENT_A);
    assert.strictEqual(result.tokenIslandId, TOKEN_ISLAND_ID);
    assert.strictEqual(result.legs.length, 1);
    assert.strictEqual(result.legs[0].status, 'ok');
    assert.strictEqual(result.legs[0].server_id, SERVER_A);
    assert.strictEqual(result.legs[0].client_id, CLIENT_A);
    assert.strictEqual(result.legs[0].subquery_token_id, 'sq_one');
    assert.strictEqual(result.legs[0].headers[CORRELATION_HEADER], SERVER_A);
    assert.strictEqual(result.legs[0].headers[CLIENT_REQUEST_HEADER], CLIENT_A);
    assert.strictEqual(result.settledSummary.ok, 1);
    assert.strictEqual(result.settledSummary.timeout, 0);
    assert.strictEqual(result.activeTimers, 0);

    const row = harness.auditLog.findByServerId(SERVER_A);
    assert.strictEqual(row.status, 'dispatched');
    assert.strictEqual(row.full_request, RAW_QUERY);
    assert.strictEqual(row.full_response, null);
    assert.strictEqual(harness.calls.length, 1);
    assert.strictEqual(harness.calls[0].headers[CORRELATION_HEADER], SERVER_A);
    assert.strictEqual(harness.calls[0].headers[CLIENT_REQUEST_HEADER], CLIENT_A);
    assert.strictEqual(harness.calls[0].server_id, SERVER_A);
    assert.strictEqual(harness.calls[0].client_id, CLIENT_A);
  });

  it('accepts snake_case dispatch envelope aliases and still emits canonical camelCase output keys', async function () {
    seedSlicingTurn(harness, RAW_QUERY);
    const result = await harness.dispatcher.dispatch({
      server_id: SERVER_A,
      client_id: CLIENT_A,
      token_island_id: TOKEN_ISLAND_ID,
      subqueries: [subquery('sq_snake', 'Find museum hours.')]
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.serverId, SERVER_A);
    assert.strictEqual(result.clientId, CLIENT_A);
    assert.strictEqual(result.tokenIslandId, TOKEN_ISLAND_ID);
    assert.strictEqual(result.mode, 'single');
    assert.ok(Object.prototype.hasOwnProperty.call(result, 'serverId'));
    assert.ok(Object.prototype.hasOwnProperty.call(result, 'clientId'));
    assert.ok(Object.prototype.hasOwnProperty.call(result, 'tokenIslandId'));
    assert.strictEqual(result.legs[0].server_id, SERVER_A);
    assert.strictEqual(result.legs[0].client_id, CLIENT_A);
  });

  it('Given a mocked 3-leg multi-subquery fan-out with 1 timeout, When Promise.allSettled completes, Then the remaining 2 legs settle cleanly with exact dual IDs intact and the timed-out leg is marked timeout with an aborted signal and zero dangling timers', async function () {
    harness.close();
    const seenSignals = {};
    harness = openHarness({
      timeouts: { browserMs: 40, llmMs: 80 },
      llmExecutor: async function (request) {
        harness.recordCall(request);
        seenSignals[request.subquery_id] = request.signal;
        if (request.subquery_id === 'sq_timeout') {
          await delay(400, request.signal);
        }
        return {
          text: 'ok:' + request.subquery_id,
          server_id: request.server_id,
          client_id: request.client_id
        };
      }
    });
    seedSlicingTurn(harness, RAW_QUERY);

    const started = Date.now();
    const result = await harness.dispatcher.dispatch(envelope([
      subquery('sq_one', 'Find museum hours.', { leg: 'gemini' }),
      subquery('sq_timeout', 'Check the rain backup.', { leg: 'qwen' }),
      subquery('sq_three', 'Summarise the Saturday plan.', { leg: 'grok' })
    ]));
    const elapsed = Date.now() - started;

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.mode, 'multi');
    assert.strictEqual(result.legs.length, 3);
    assert.ok(elapsed < 350, 'timed-out leg stalled the turn for ' + elapsed + 'ms');

    const surviving = result.legs.filter(function (leg) { return leg.status === 'ok'; });
    const timedOut = result.legs.filter(function (leg) { return leg.status === 'timeout'; });
    assert.strictEqual(surviving.length, 2);
    assert.strictEqual(timedOut.length, 1);
    surviving.forEach(function (leg) {
      assert.strictEqual(leg.server_id, SERVER_A);
      assert.strictEqual(leg.client_id, CLIENT_A);
      assert.strictEqual(leg.headers[CORRELATION_HEADER], SERVER_A);
      assert.strictEqual(leg.headers[CLIENT_REQUEST_HEADER], CLIENT_A);
      assert.ok(leg.subquery_token_id === 'sq_one' || leg.subquery_token_id === 'sq_three');
    });
    assert.strictEqual(timedOut[0].subquery_token_id, 'sq_timeout');
    assert.strictEqual(timedOut[0].server_id, SERVER_A);
    assert.strictEqual(timedOut[0].client_id, CLIENT_A);
    assert.strictEqual(timedOut[0].aborted, true);
    assert.strictEqual(timedOut[0].signalAborted, true);
    assert.strictEqual(seenSignals.sq_timeout.aborted, true);
    assert.strictEqual(result.settledSummary.ok, 2);
    assert.strictEqual(result.settledSummary.timeout, 1);
    assert.strictEqual(result.activeTimers, 0);
    assert.strictEqual(harness.clock.active.size, 0);
    assert.strictEqual(harness.auditLog.findByServerId(SERVER_A).status, 'dispatched');
    assert.strictEqual(harness.auditLog.findByServerId(SERVER_A).full_request, RAW_QUERY);
  });

  it('verifies default per-branch timeouts of 25s for Browser VM legs and 30s for LLM legs, and honours DI overrides', async function () {
    assert.strictEqual(DEFAULT_BROWSER_TIMEOUT_MS, 25000);
    assert.strictEqual(DEFAULT_LLM_TIMEOUT_MS, 30000);
    assert.strictEqual(harness.dispatcher.timeouts.browserMs, 25000);
    assert.strictEqual(harness.dispatcher.timeouts.llmMs, 30000);

    seedSlicingTurn(harness, RAW_QUERY);
    const defaults = await harness.dispatcher.dispatch(envelope([
      subquery('sq_browser', 'Open the museum page.', { leg: 'browser' }),
      subquery('sq_llm', 'Summarise the Saturday plan.', { leg: 'gemini' })
    ]));
    assert.strictEqual(defaults.ok, true);
    const browserCall = harness.calls.find(function (call) { return call.subquery_id === 'sq_browser'; });
    const llmCall = harness.calls.find(function (call) { return call.subquery_id === 'sq_llm'; });
    assert.strictEqual(browserCall.kind, 'browser');
    assert.strictEqual(browserCall.timeoutMs, 25000);
    assert.strictEqual(llmCall.kind, 'llm');
    assert.strictEqual(llmCall.timeoutMs, 30000);

    harness.close();
    harness = openHarness({
      timeouts: { browserMs: 25, llmMs: 30 }
    });
    seedSlicingTurn(harness, RAW_QUERY);
    const overridden = await harness.dispatcher.dispatch(envelope([
      subquery('sq_browser', 'Open the museum page.', { leg: 'browser' }),
      subquery('sq_llm', 'Summarise the Saturday plan.', { leg: 'gemini' })
    ]));
    assert.strictEqual(overridden.ok, true);
    assert.strictEqual(harness.dispatcher.timeouts.browserMs, 25);
    assert.strictEqual(harness.dispatcher.timeouts.llmMs, 30);
    assert.strictEqual(harness.calls[0].timeoutMs === 25 || harness.calls[1].timeoutMs === 25, true);
    assert.strictEqual(harness.calls[0].timeoutMs === 30 || harness.calls[1].timeoutMs === 30, true);
  });

  it('isolates a provider error on one leg so sibling legs still settle with dual IDs intact', async function () {
    harness.close();
    harness = openHarness({
      llmExecutor: async function (request) {
        harness.recordCall(request);
        if (request.subquery_id === 'sq_fail') {
          throw new Error('provider_unavailable');
        }
        return {
          text: 'ok:' + request.subquery_id,
          server_id: request.server_id,
          client_id: request.client_id
        };
      }
    });
    seedSlicingTurn(harness, RAW_QUERY);

    const result = await harness.dispatcher.dispatch(envelope([
      subquery('sq_one', 'Find museum hours.', { leg: 'gemini' }),
      subquery('sq_fail', 'Check the rain backup.', { leg: 'qwen' }),
      subquery('sq_three', 'Summarise the Saturday plan.', { leg: 'grok' })
    ]));

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.mode, 'multi');
    assert.strictEqual(result.legs.length, 3);
    const failed = result.legs.find(function (leg) { return leg.subquery_token_id === 'sq_fail'; });
    const siblings = result.legs.filter(function (leg) { return leg.subquery_token_id !== 'sq_fail'; });
    assert.strictEqual(failed.status, 'error');
    assert.strictEqual(failed.error, 'provider_unavailable');
    assert.strictEqual(failed.server_id, SERVER_A);
    assert.strictEqual(failed.client_id, CLIENT_A);
    siblings.forEach(function (leg) {
      assert.strictEqual(leg.status, 'ok');
      assert.strictEqual(leg.server_id, SERVER_A);
      assert.strictEqual(leg.client_id, CLIENT_A);
      assert.strictEqual(leg.headers[CORRELATION_HEADER], SERVER_A);
    });
    assert.strictEqual(result.settledSummary.ok, 2);
    assert.strictEqual(result.settledSummary.error, 1);
    assert.strictEqual(harness.auditLog.findByServerId(SERVER_A).status, 'dispatched');
    assert.strictEqual(harness.auditLog.findByServerId(SERVER_A).full_request, RAW_QUERY);
  });

  it('rejects missing or mismatched server_id or client_id before dispatch and leaves the audit row unsliced-forward', async function () {
    seedSlicingTurn(harness, RAW_QUERY);

    const missingServer = await harness.dispatcher.dispatch({
      clientId: CLIENT_A,
      tokenIslandId: TOKEN_ISLAND_ID,
      subqueries: [subquery('sq_one', 'Find museum hours.')]
    });
    assert.strictEqual(missingServer.ok, false);
    assert.strictEqual(missingServer.code, 'missing_server_id');

    const missingClient = await harness.dispatcher.dispatch({
      serverId: SERVER_A,
      tokenIslandId: TOKEN_ISLAND_ID,
      subqueries: [subquery('sq_one', 'Find museum hours.')]
    });
    assert.strictEqual(missingClient.ok, false);
    assert.strictEqual(missingClient.code, 'missing_client_id');

    const mismatchedClient = await harness.dispatcher.dispatch(envelope(
      [subquery('sq_one', 'Find museum hours.')],
      { clientId: CLIENT_B }
    ));
    assert.strictEqual(mismatchedClient.ok, false);
    assert.strictEqual(mismatchedClient.code, 'adhesive_id_mismatch');

    const mismatchedSubquery = await harness.dispatcher.dispatch(envelope([
      subquery('sq_one', 'Find museum hours.', {
        server_id: SERVER_B,
        adhesive_ids: { server_id: SERVER_B, client_id: CLIENT_A }
      })
    ]));
    assert.strictEqual(mismatchedSubquery.ok, false);
    assert.strictEqual(mismatchedSubquery.code, 'adhesive_id_mismatch');

    const unknownServer = await harness.dispatcher.dispatch({
      serverId: SERVER_B,
      clientId: CLIENT_A,
      tokenIslandId: 'tok_srv_' + SERVER_B,
      subqueries: [subquery('sq_one', 'Find museum hours.', {
        server_id: SERVER_B,
        adhesive_ids: { server_id: SERVER_B, client_id: CLIENT_A }
      })]
    });
    assert.strictEqual(unknownServer.ok, false);
    assert.strictEqual(unknownServer.code, 'audit_row_missing');

    const row = harness.auditLog.findByServerId(SERVER_A);
    assert.strictEqual(row.status, 'slicing');
    assert.strictEqual(row.full_request, RAW_QUERY);
    assert.strictEqual(harness.calls.length, 0);
  });

  it('uses constructor injection, Promise.allSettled fan-out, and refuses a missing audit log', async function () {
    assert.ok(harness.dispatcher instanceof ClawDispatcher);
    assert.throws(function () {
      createClawDispatcher({});
    }, /invalid_audit_log/);

    const originalAllSettled = Promise.allSettled;
    let allSettledCalls = 0;
    Promise.allSettled = function (iterable) {
      allSettledCalls += 1;
      return originalAllSettled.call(Promise, iterable);
    };
    try {
      seedSlicingTurn(harness, RAW_QUERY);
      const result = await harness.dispatcher.dispatch(envelope([
        subquery('sq_one', 'Find museum hours.'),
        subquery('sq_two', 'Check the rain backup.')
      ]));
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.mode, 'multi');
      assert.strictEqual(allSettledCalls, 1);
    } finally {
      Promise.allSettled = originalAllSettled;
    }
  });
});
