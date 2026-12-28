'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const VALID_STATUSES = Object.freeze([
  'queued',
  'slicing',
  'dispatched',
  'partial',
  'complete',
  'failed'
]);

const TERMINAL_STATUSES = Object.freeze(['complete', 'partial', 'failed']);

const STATUS_SET = VALID_STATUSES.reduce(function (acc, status) {
  acc[status] = true;
  return acc;
}, {});

const TERMINAL_SET = TERMINAL_STATUSES.reduce(function (acc, status) {
  acc[status] = true;
  return acc;
}, {});

const SCHEMA_SQL = [
  'CREATE TABLE IF NOT EXISTS query_audit_log (',
  '    server_id     TEXT PRIMARY KEY,',
  '    client_id     TEXT NOT NULL,',
  '    status        TEXT NOT NULL CHECK (',
  "        status IN ('queued', 'slicing', 'dispatched', 'partial', 'complete', 'failed')",
  '    ),',
  '    full_request  TEXT NOT NULL,',
  '    full_response TEXT',
  ');',
  'CREATE INDEX IF NOT EXISTS idx_query_audit_client_id ON query_audit_log (client_id);',
  'CREATE INDEX IF NOT EXISTS idx_query_audit_status ON query_audit_log (status);',
  'CREATE TABLE IF NOT EXISTS query_idempotency_ledger (',
  '    client_id       TEXT PRIMARY KEY,',
  '    server_id       TEXT NOT NULL,',
  '    request_sha256  TEXT NOT NULL,',
  '    created_at_ms   INTEGER NOT NULL',
  ');'
].join('\n');

function isMemoryPath(dbPath) {
  return dbPath === ':memory:';
}

function ensureParentDir(dbPath) {
  if (isMemoryPath(dbPath)) return;
  const parent = path.dirname(path.resolve(dbPath));
  fs.mkdirSync(parent, { recursive: true });
}

function asPlainRow(row) {
  if (!row) return null;
  return {
    server_id: row.server_id,
    client_id: row.client_id,
    status: row.status,
    full_request: row.full_request,
    full_response: row.full_response == null ? null : row.full_response
  };
}

function requireNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('invalid_' + name);
  }
  return value;
}

function assertValidStatus(status) {
  if (!STATUS_SET[status]) {
    throw new Error('invalid_status');
  }
}

function clampLimit(limit) {
  const n = Number(limit);
  if (!Number.isFinite(n)) return 20;
  const floored = Math.floor(n);
  if (floored < 1) return 1;
  if (floored > 200) return 200;
  return floored;
}

function clampOffset(offset) {
  const n = Number(offset);
  if (!Number.isFinite(n)) return 0;
  const floored = Math.floor(n);
  if (floored < 0) return 0;
  if (floored > 100000) return 100000;
  return floored;
}

function normaliseStatusFilter(status) {
  if (status == null || status === '') return null;
  const value = String(status);
  if (!STATUS_SET[value]) {
    throw new Error('invalid_status');
  }
  return value;
}

function createQueryAuditLog(options) {
  const opts = options || {};
  const dbPath = opts.dbPath;
  if (typeof dbPath !== 'string' || dbPath.length === 0) {
    throw new Error('invalid_db_path');
  }
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;

  ensureParentDir(dbPath);

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA_SQL);

  const insertAuditStmt = db.prepare(
    'INSERT INTO query_audit_log (server_id, client_id, status, full_request, full_response) VALUES (?, ?, ?, ?, NULL)'
  );
  const upsertLedgerStmt = db.prepare(
    'INSERT INTO query_idempotency_ledger (client_id, server_id, request_sha256, created_at_ms) VALUES (?, ?, ?, ?) ' +
    'ON CONFLICT(client_id) DO UPDATE SET server_id = excluded.server_id, request_sha256 = excluded.request_sha256, created_at_ms = excluded.created_at_ms'
  );
  const updateStatusStmt = db.prepare(
    'UPDATE query_audit_log SET status = ? WHERE server_id = ?'
  );
  const completeTurnStmt = db.prepare(
    'UPDATE query_audit_log SET status = ?, full_response = ? WHERE server_id = ?'
  );
  const findByServerIdStmt = db.prepare(
    'SELECT server_id, client_id, status, full_request, full_response FROM query_audit_log WHERE server_id = ?'
  );
  const findByClientIdStmt = db.prepare(
    'SELECT server_id, client_id, status, full_request, full_response FROM query_audit_log WHERE client_id = ? ORDER BY rowid DESC LIMIT 1'
  );
  const findLedgerStmt = db.prepare(
    'SELECT client_id, server_id, request_sha256, created_at_ms FROM query_idempotency_ledger WHERE client_id = ?'
  );
  const listRecentStmt = db.prepare(
    'SELECT server_id, client_id, status, full_request, full_response FROM query_audit_log ORDER BY rowid DESC LIMIT ?'
  );

  function withTransaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (rollbackErr) { /* keep original error */ }
      throw err;
    }
  }

  function insertQueued(input) {
    const payload = input || {};
    const serverId = requireNonEmptyString(payload.serverId, 'server_id');
    const clientId = requireNonEmptyString(payload.clientId, 'client_id');
    if (typeof payload.fullRequest !== 'string') {
      throw new Error('invalid_full_request');
    }
    const requestSha256 = requireNonEmptyString(payload.requestSha256, 'request_sha256');
    const createdAtMs = Number(nowFn());
    if (!Number.isFinite(createdAtMs)) {
      throw new Error('invalid_now');
    }

    withTransaction(function () {
      insertAuditStmt.run(serverId, clientId, 'queued', payload.fullRequest);
      upsertLedgerStmt.run(clientId, serverId, requestSha256, createdAtMs);
    });

    return asPlainRow(findByServerIdStmt.get(serverId));
  }

  function updateStatus(serverId, status) {
    requireNonEmptyString(serverId, 'server_id');
    assertValidStatus(status);
    const result = updateStatusStmt.run(status, serverId);
    if (!result || result.changes === 0) {
      throw new Error('audit_row_missing');
    }
    return asPlainRow(findByServerIdStmt.get(serverId));
  }

  function completeTurn(input) {
    const payload = input || {};
    const serverId = requireNonEmptyString(payload.serverId, 'server_id');
    const status = payload.status;
    if (!TERMINAL_SET[status]) {
      throw new Error('invalid_terminal_status');
    }
    let fullResponse = payload.fullResponse;
    if (fullResponse == null) {
      fullResponse = null;
    } else if (typeof fullResponse !== 'string') {
      fullResponse = String(fullResponse);
    }
    const result = completeTurnStmt.run(status, fullResponse, serverId);
    if (!result || result.changes === 0) {
      throw new Error('audit_row_missing');
    }
    return asPlainRow(findByServerIdStmt.get(serverId));
  }

  function findByServerId(serverId) {
    if (typeof serverId !== 'string' || serverId.length === 0) return null;
    return asPlainRow(findByServerIdStmt.get(serverId));
  }

  function findByClientId(clientId) {
    if (typeof clientId !== 'string' || clientId.length === 0) return null;
    const row = asPlainRow(findByClientIdStmt.get(clientId));
    if (!row) return null;
    const ledger = findLedgerStmt.get(clientId);
    if (ledger) {
      row.requestSha256 = ledger.request_sha256;
      row.createdAtMs = Number(ledger.created_at_ms);
    }
    return row;
  }

  function listRecent(limit) {
    const rows = listRecentStmt.all(clampLimit(limit));
    return (Array.isArray(rows) ? rows : []).map(asPlainRow);
  }

  function listPage(options) {
    const opts = options && typeof options === 'object' ? options : { limit: options };
    const limit = clampLimit(opts.limit);
    const offset = clampOffset(opts.offset);
    const status = normaliseStatusFilter(opts.status);
    let sql = 'SELECT server_id, client_id, status, full_request, full_response FROM query_audit_log';
    const params = [];
    if (status) {
      sql += ' WHERE status = ?';
      params.push(status);
    }
    sql += ' ORDER BY rowid DESC LIMIT ? OFFSET ?';
    params.push(limit, offset);
    const rows = db.prepare(sql).all(...params);
    return {
      rows: (Array.isArray(rows) ? rows : []).map(asPlainRow),
      limit: limit,
      offset: offset,
      status: status
    };
  }

  function countRows(status) {
    const filter = normaliseStatusFilter(status);
    if (filter) {
      const row = db.prepare('SELECT COUNT(*) AS total FROM query_audit_log WHERE status = ?').get(filter);
      return Number(row && row.total) || 0;
    }
    const row = db.prepare('SELECT COUNT(*) AS total FROM query_audit_log').get();
    return Number(row && row.total) || 0;
  }

  function close() {
    if (db && typeof db.close === 'function' && db.isOpen !== false) {
      db.close();
    }
  }

  return {
    insertQueued: insertQueued,
    updateStatus: updateStatus,
    completeTurn: completeTurn,
    findByServerId: findByServerId,
    findByClientId: findByClientId,
    listRecent: listRecent,
    listPage: listPage,
    countRows: countRows,
    close: close
  };
}

module.exports = {
  VALID_STATUSES: VALID_STATUSES,
  createQueryAuditLog: createQueryAuditLog
};
