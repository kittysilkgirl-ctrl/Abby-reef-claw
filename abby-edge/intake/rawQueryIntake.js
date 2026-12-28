'use strict';

const crypto = require('node:crypto');

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;
const IN_PROGRESS_STATUSES = {
  queued: true,
  slicing: true,
  dispatched: true
};
const TERMINAL_STATUSES = {
  complete: true,
  partial: true,
  failed: true
};
const TOKEN_ISLAND_SQL = 'CREATE adhesive_token CONTENT $doc;';

function isUuidV4(value) {
  return typeof value === 'string' && UUID_V4_RE.test(value);
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function buildRawTokenIsland(input) {
  const payload = input || {};
  const serverId = payload.serverId;
  const clientId = payload.clientId;
  return {
    token_id: 'tok_srv_' + serverId,
    facet: 'token_island',
    port_role: 8812,
    adhesive_ids: {
      server_id: serverId,
      client_id: clientId
    },
    raw_query: payload.rawQuery,
    query_sha256: payload.querySha256,
    island_state: 'raw_queued',
    subjects: [],
    facts: [],
    subqueries: [],
    branch_responses: []
  };
}

function surrealCommitFailed(result) {
  if (result == null) return false;
  const statements = Array.isArray(result) ? result : [result];
  return statements.some(function (stmt) {
    return stmt && stmt.status && stmt.status !== 'OK';
  });
}

function createRawQueryIntake(deps) {
  const d = deps || {};
  const auditLog = d.auditLog;
  const surrealQuery = d.surrealQuery;
  const uuidFn = typeof d.uuidFn === 'function' ? d.uuidFn : function () { return crypto.randomUUID(); };
  const nowFn = typeof d.nowFn === 'function' ? d.nowFn : Date.now;
  const idempotencyWindowMs = Number(d.idempotencyWindowMs) > 0
    ? Number(d.idempotencyWindowMs)
    : DEFAULT_IDEMPOTENCY_WINDOW_MS;

  if (!auditLog || typeof auditLog.insertQueued !== 'function') {
    throw new Error('invalid_audit_log');
  }

  function idempotencyActive(existing) {
    if (!existing) return false;
    if (typeof existing.createdAtMs !== 'number' || !Number.isFinite(existing.createdAtMs)) {
      return true;
    }
    return (Number(nowFn()) - existing.createdAtMs) <= idempotencyWindowMs;
  }

  function payloadConflicts(existing, rawQuery, querySha256) {
    if (existing.full_request !== rawQuery) return true;
    if (existing.requestSha256 && existing.requestSha256 !== querySha256) return true;
    return false;
  }

  async function intake(input) {
    const payload = input || {};
    const clientId = payload.clientId;
    const rawQuery = payload.rawQuery;

    if (!isUuidV4(clientId)) {
      return { ok: false, httpStatus: 400, code: 'INVALID_CLIENT_REQUEST_ID' };
    }
    if (typeof rawQuery !== 'string' || rawQuery.trim().length === 0) {
      return { ok: false, httpStatus: 400, code: 'EMPTY_QUERY' };
    }

    const querySha256 = sha256Hex(rawQuery);
    const existing = typeof auditLog.findByClientId === 'function'
      ? auditLog.findByClientId(clientId)
      : null;

    if (existing && idempotencyActive(existing)) {
      if (payloadConflicts(existing, rawQuery, querySha256)) {
        return {
          ok: false,
          httpStatus: 409,
          code: 'IDEMPOTENCY_KEY_MISMATCH',
          serverId: existing.server_id,
          clientId: clientId
        };
      }
      if (IN_PROGRESS_STATUSES[existing.status]) {
        return {
          ok: true,
          httpStatus: 202,
          code: 'IN_PROGRESS',
          replayed: true,
          serverId: existing.server_id,
          clientId: clientId,
          status: existing.status
        };
      }
      if (TERMINAL_STATUSES[existing.status]) {
        return {
          ok: true,
          httpStatus: 200,
          code: 'IDEMPOTENT_REPLAY',
          replayed: true,
          serverId: existing.server_id,
          clientId: clientId,
          status: existing.status,
          fullResponse: existing.full_response
        };
      }
    }

    const serverId = uuidFn();
    auditLog.insertQueued({
      serverId: serverId,
      clientId: clientId,
      fullRequest: rawQuery,
      requestSha256: querySha256
    });

    const tokenIsland = buildRawTokenIsland({
      serverId: serverId,
      clientId: clientId,
      rawQuery: rawQuery,
      querySha256: querySha256
    });

    try {
      if (typeof surrealQuery !== 'function') {
        throw new Error('surreal_unconfigured');
      }
      const commitResult = await surrealQuery(TOKEN_ISLAND_SQL, { doc: tokenIsland });
      if (surrealCommitFailed(commitResult)) {
        throw new Error('surreal_intake_error');
      }
    } catch (err) {
      auditLog.completeTurn({
        serverId: serverId,
        status: 'failed',
        fullResponse: 'surreal_intake_error'
      });
      return {
        ok: false,
        httpStatus: 503,
        code: 'REEF_INTAKE_FAILED',
        serverId: serverId,
        clientId: clientId
      };
    }

    return {
      ok: true,
      httpStatus: 201,
      code: 'QUEUED',
      replayed: false,
      serverId: serverId,
      clientId: clientId,
      tokenIslandId: 'tok_srv_' + serverId,
      status: 'queued',
      querySha256: querySha256,
      tokenIsland: tokenIsland
    };
  }

  return {
    intake: intake
  };
}

module.exports = {
  UUID_V4_RE: UUID_V4_RE,
  isUuidV4: isUuidV4,
  sha256Hex: sha256Hex,
  buildRawTokenIsland: buildRawTokenIsland,
  createRawQueryIntake: createRawQueryIntake
};
