'use strict';

const SECRET_PATTERNS = [
  /AIza[0-9A-Za-z_-]{20,}/g,
  /xai-[0-9A-Za-z_-]{16,}/g,
  /\bsk-(?!test-)[0-9A-Za-z_-]{20,}/g,
  /ya29\.[0-9A-Za-z._-]{20,}/g,
  /\bgh[pousr]_[0-9A-Za-z]{20,}/g,
  /tskey-[0-9A-Za-z_-]{16,}/g,
  /Bearer\s+[A-Za-z0-9._\-]+/gi,
  /-----BEGIN (?:RSA |EC |OPENSSH |)PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |)PRIVATE KEY-----/g
];

const AUDIT_LIST_PATH = '/v1/audit/queries';
const AUDIT_ITEM_RE = /^\/v1\/audit\/queries\/([^/]+)$/;

function matchAuditPath(cleanPath) {
  const p = String(cleanPath || '');
  if (p === AUDIT_LIST_PATH) return { kind: 'list' };
  const item = p.match(AUDIT_ITEM_RE);
  if (item) return { kind: 'item', serverId: decodeURIComponent(item[1]) };
  return null;
}

function redactSecrets(value) {
  if (typeof value !== 'string' || !value) return value;
  let next = value;
  SECRET_PATTERNS.forEach(function (pattern) {
    next = next.replace(pattern, '[redacted]');
  });
  return next;
}

function redactDeep(value) {
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') {
    const out = {};
    Object.keys(value).forEach(function (key) {
      out[key] = redactDeep(value[key]);
    });
    return out;
  }
  return value;
}

function publicAuditRow(row) {
  if (!row) return null;
  return {
    server_id: row.server_id,
    client_id: row.client_id,
    status: row.status,
    full_request: redactSecrets(row.full_request),
    full_response: row.full_response == null ? null : redactSecrets(row.full_response)
  };
}

function parseLimit(raw) {
  if (raw == null || raw === '') return 20;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 20;
  return n;
}

function parseOffset(raw) {
  if (raw == null || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return n;
}

function createAuditLogRoutes(deps) {
  const d = deps || {};
  const auditLog = d.auditLog;
  const loadTokenIsland = d.loadTokenIsland;
  const authoriseRequest = d.authoriseRequest;
  const sendJson = d.sendJson;

  if (typeof authoriseRequest !== 'function') {
    throw new Error('invalid_authorise_request');
  }
  if (typeof sendJson !== 'function') {
    throw new Error('invalid_send_json');
  }

  function resolveAuditLog() {
    if (typeof d.getAuditLog === 'function') return d.getAuditLog();
    return auditLog;
  }

  async function handleList(req, res, url, startedAt) {
    const log = resolveAuditLog();
    if (!log || typeof log.listPage !== 'function') {
      sendJson(res, 503, { error: 'audit_log_unavailable' }, '', startedAt, { route: 'audit_queries' });
      return true;
    }

    const statusRaw = url.searchParams.get('status');
    const status = statusRaw == null || statusRaw === '' ? null : String(statusRaw);
    try {
      const page = log.listPage({
        limit: parseLimit(url.searchParams.get('limit')),
        offset: parseOffset(url.searchParams.get('offset')),
        status: status
      });
      const total = typeof log.countRows === 'function' ? log.countRows(status) : page.rows.length;
      sendJson(res, 200, {
        ok: true,
        queries: page.rows.map(publicAuditRow),
        pagination: {
          limit: page.limit,
          offset: page.offset,
          total: total,
          returned: page.rows.length,
          status: page.status
        }
      }, '', startedAt, { route: 'audit_queries' });
    } catch (err) {
      if (err && err.message === 'invalid_status') {
        sendJson(res, 400, { error: 'invalid_status' }, '', startedAt, { route: 'audit_queries' });
        return true;
      }
      sendJson(res, 503, { error: 'audit_log_unavailable' }, '', startedAt, { route: 'audit_queries' });
    }
    return true;
  }

  async function handleItem(req, res, serverId, startedAt) {
    const log = resolveAuditLog();
    if (!log || typeof log.findByServerId !== 'function') {
      sendJson(res, 503, { error: 'audit_log_unavailable' }, '', startedAt, { route: 'audit_query' });
      return true;
    }

    const row = log.findByServerId(serverId);
    if (!row) {
      sendJson(res, 404, { error: 'audit_query_not_found' }, '', startedAt, { route: 'audit_query' });
      return true;
    }

    let tokenIsland = null;
    if (typeof loadTokenIsland === 'function') {
      try {
        tokenIsland = await loadTokenIsland(serverId);
      } catch (err) {
        tokenIsland = null;
      }
    }

    const payload = publicAuditRow(row);
    payload.ok = true;
    payload.tokenIsland = tokenIsland ? redactDeep(tokenIsland) : null;
    sendJson(res, 200, payload, row.server_id, startedAt, { route: 'audit_query' });
    return true;
  }

  async function handle(req, res, cleanPath, startedAt, url) {
    const matched = matchAuditPath(cleanPath);
    if (!matched) return false;

    const gate = authoriseRequest(req, false);
    if (!gate.ok) {
      sendJson(res, gate.status, { error: gate.error }, '', startedAt, { route: 'audit' });
      return true;
    }

    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method_not_allowed' }, '', startedAt, { route: 'audit' });
      return true;
    }

    const parsedUrl = url || new URL(req.url || '/', 'http://127.0.0.1');
    if (matched.kind === 'list') {
      return handleList(req, res, parsedUrl, startedAt);
    }
    return handleItem(req, res, matched.serverId, startedAt);
  }

  return {
    handle: handle,
    matchAuditPath: matchAuditPath
  };
}

module.exports = {
  matchAuditPath: matchAuditPath,
  publicAuditRow: publicAuditRow,
  redactSecrets: redactSecrets,
  createAuditLogRoutes: createAuditLogRoutes
};
