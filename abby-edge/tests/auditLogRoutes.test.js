'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createQueryAuditLog } = require('../storage/queryAuditLog.js');
const { sha256Hex } = require('../intake/rawQueryIntake.js');
const { createEdgeApp } = require('../server.js');

const CLIENT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CLIENT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CLIENT_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SERVER_A = '11111111-1111-4111-8111-111111111111';
const SERVER_B = '22222222-2222-4222-8222-222222222222';
const SERVER_C = '33333333-3333-4333-8333-333333333333';
const TOKEN = 'slice6-audit-test-token';
const RAW_A = 'My name is Kitty. I live in York.';
const RAW_B = 'Find museum hours. Check the rain backup.';
const RAW_C = 'Our meeting place is the museum.';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'abby-audit-routes-'));
}

function cleanupSqlite(dbPath) {
  [dbPath, dbPath + '-wal', dbPath + '-shm'].forEach(function (file) {
    try { fs.unlinkSync(file); } catch (err) { /* ignore missing sidecar files */ }
  });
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
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: body
        });
      });
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function seedRow(auditLog, input) {
  auditLog.insertQueued({
    serverId: input.serverId,
    clientId: input.clientId,
    fullRequest: input.fullRequest,
    requestSha256: sha256Hex(input.fullRequest)
  });
  if (input.status && input.status !== 'queued') {
    if (input.status === 'complete' || input.status === 'partial' || input.status === 'failed') {
      auditLog.completeTurn({
        serverId: input.serverId,
        status: input.status,
        fullResponse: input.fullResponse == null ? 'done' : input.fullResponse
      });
    } else {
      auditLog.updateStatus(input.serverId, input.status);
    }
  }
}

describe('D-085 Slice 6 audit log inspection endpoints', function () {
  let dir;
  let dbPath;
  let auditLog;
  let app;
  let port;
  const islands = {};

  beforeEach(async function () {
    dir = makeTempDir();
    dbPath = path.join(dir, 'query-audit.sqlite');
    auditLog = createQueryAuditLog({ dbPath: dbPath });
    seedRow(auditLog, {
      serverId: SERVER_A,
      clientId: CLIENT_A,
      fullRequest: RAW_A,
      status: 'complete',
      fullResponse: 'Kitty lives in York.'
    });
    seedRow(auditLog, {
      serverId: SERVER_B,
      clientId: CLIENT_B,
      fullRequest: RAW_B,
      status: 'partial',
      fullResponse: 'Museum opens at 10:00.'
    });
    seedRow(auditLog, {
      serverId: SERVER_C,
      clientId: CLIENT_C,
      fullRequest: RAW_C,
      status: 'queued'
    });
    islands[SERVER_A] = {
      token_id: 'tok_srv_' + SERVER_A,
      facet: 'token_island',
      port_role: 8812,
      adhesive_ids: { server_id: SERVER_A, client_id: CLIENT_A },
      raw_query: RAW_A,
      island_state: 'responses_attached'
    };

    app = createEdgeApp({
      quietLogs: true,
      clientToken: TOKEN,
      queryAuditLog: auditLog,
      loadTokenIsland: async function (serverId) {
        return islands[serverId] || null;
      }
    });
    port = await listenEphemeral(app.server);
  });

  afterEach(async function () {
    if (app && app.server) await closeServer(app.server);
    if (auditLog) auditLog.close();
    cleanupSqlite(dbPath);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { /* ignore */ }
  });

  it('Given an unauthenticated caller, When GET /v1/audit/queries?limit=20 is requested, Then the edge returns HTTP 401', async function () {
    const res = await requestJson(port, { path: '/v1/audit/queries?limit=20' });
    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.body.error, 'unauthorized');
  });

  it('Given an unauthenticated caller, When GET /v1/audit/queries/:serverId is requested, Then the edge returns HTTP 401', async function () {
    const res = await requestJson(port, { path: '/v1/audit/queries/' + SERVER_A });
    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.body.error, 'unauthorized');
  });

  it('Given an authorised Bearer token, When GET /v1/audit/queries?limit=20 is requested, Then recent rows list the five flat columns newest first and honour the default limit of 20', async function () {
    const res = await requestJson(port, {
      path: '/v1/audit/queries?limit=20',
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.ok, true);
    assert.strictEqual(res.body.pagination.limit, 20);
    assert.strictEqual(res.body.pagination.offset, 0);
    assert.strictEqual(res.body.pagination.total, 3);
    assert.strictEqual(res.body.pagination.returned, 3);
    assert.strictEqual(res.body.queries.length, 3);
    assert.strictEqual(res.body.queries[0].server_id, SERVER_C);
    assert.strictEqual(res.body.queries[1].server_id, SERVER_B);
    assert.strictEqual(res.body.queries[2].server_id, SERVER_A);
    res.body.queries.forEach(function (row) {
      assert.deepStrictEqual(Object.keys(row).sort(), [
        'client_id',
        'full_request',
        'full_response',
        'server_id',
        'status'
      ]);
    });
    assert.strictEqual(res.body.queries[2].full_request, RAW_A);
    assert.strictEqual(res.body.queries[2].full_response, 'Kitty lives in York.');
  });

  it('Given more rows than the page size, When GET /v1/audit/queries uses limit and offset, Then pagination metadata matches the requested window', async function () {
    const res = await requestJson(port, {
      path: '/v1/audit/queries?limit=1&offset=1',
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.pagination.limit, 1);
    assert.strictEqual(res.body.pagination.offset, 1);
    assert.strictEqual(res.body.pagination.total, 3);
    assert.strictEqual(res.body.pagination.returned, 1);
    assert.strictEqual(res.body.queries.length, 1);
    assert.strictEqual(res.body.queries[0].server_id, SERVER_B);
  });

  it('Given mixed terminal and in-flight rows, When GET /v1/audit/queries?status=complete is requested, Then only matching rows are returned', async function () {
    const res = await requestJson(port, {
      path: '/v1/audit/queries?status=complete',
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.queries.length, 1);
    assert.strictEqual(res.body.queries[0].server_id, SERVER_A);
    assert.strictEqual(res.body.queries[0].status, 'complete');
    assert.strictEqual(res.body.pagination.status, 'complete');
    assert.strictEqual(res.body.pagination.total, 1);
  });

  it('Given an /ARC01 abby_session cookie, When GET /v1/audit/queries is requested, Then the read-only inspection succeeds', async function () {
    const session = await requestJson(port, {
      path: '/v1/console/session',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN })
    });
    assert.strictEqual(session.status, 200);
    const setCookie = session.headers['set-cookie'];
    const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : String(setCookie || '');
    const match = cookieHeader.match(/abby_session=([^;]*)/);
    assert.ok(match && match[1]);
    const res = await requestJson(port, {
      path: '/v1/audit/queries?limit=20',
      headers: { Cookie: 'abby_session=' + match[1] }
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.queries.length, 3);
  });

  it('Given a completed turn, When an authorised caller requests GET /v1/audit/queries/:serverId, Then the five audit columns and hydrated Token Island are returned with verbatim full_request', async function () {
    const res = await requestJson(port, {
      path: '/v1/audit/queries/' + SERVER_A,
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.ok, true);
    assert.strictEqual(res.body.server_id, SERVER_A);
    assert.strictEqual(res.body.client_id, CLIENT_A);
    assert.strictEqual(res.body.status, 'complete');
    assert.strictEqual(res.body.full_request, RAW_A);
    assert.strictEqual(res.body.full_response, 'Kitty lives in York.');
    assert.strictEqual(res.body.tokenIsland.raw_query, RAW_A);
    assert.strictEqual(res.body.tokenIsland.island_state, 'responses_attached');
    const serialised = JSON.stringify(res.body);
    assert.strictEqual(serialised.indexOf(TOKEN), -1);
  });

  it('Given an unknown server_id, When GET /v1/audit/queries/:serverId is requested, Then the edge returns HTTP 404', async function () {
    const res = await requestJson(port, {
      path: '/v1/audit/queries/44444444-4444-4444-8444-444444444444',
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.body.error, 'audit_query_not_found');
  });
});
