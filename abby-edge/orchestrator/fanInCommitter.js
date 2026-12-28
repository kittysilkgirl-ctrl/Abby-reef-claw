'use strict';

const {
  createResponsePayloadNormalizer,
  sha256Hex
} = require('./responsePayloadNormalizer.js');

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HISTORY_PORT = 8812;
const CACHE_PORT = 8811;
const TOKEN_ISLAND_SQL = 'CREATE adhesive_token CONTENT $doc;';
const LOAD_ISLAND_SQL = [
  'SELECT * FROM adhesive_token',
  'WHERE facet = $facet',
  'AND port_role = $portRole',
  'AND adhesive_ids.server_id = $serverId',
  'ORDER BY island_state ASC',
  'LIMIT 16;'
].join(' ');

const SUCCESS_STATUSES = {
  ok: true,
  success: true,
  complete: true,
  completed: true
};

const FAILURE_STATUSES = {
  timeout: true,
  timed_out: true,
  error: true,
  failed: true,
  failure: true
};

function isUuidV4(value) {
  return typeof value === 'string' && UUID_V4_RE.test(value);
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function firstString() {
  for (let i = 0; i < arguments.length; i += 1) {
    const value = arguments[i];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function noopLogger() {
  return {
    debug: function () {},
    info: function () {},
    warn: function () {},
    error: function () {}
  };
}

function resolveLogger(logger) {
  if (!logger) return noopLogger();
  if (typeof logger === 'function') {
    return {
      debug: logger,
      info: logger,
      warn: logger,
      error: logger
    };
  }
  return {
    debug: typeof logger.debug === 'function' ? logger.debug.bind(logger) : function () {},
    info: typeof logger.info === 'function' ? logger.info.bind(logger) : function () {},
    warn: typeof logger.warn === 'function' ? logger.warn.bind(logger) : function () {},
    error: typeof logger.error === 'function' ? logger.error.bind(logger) : function () {}
  };
}

function resolveClock(clock) {
  const source = clock && typeof clock === 'object' ? clock : {};
  return {
    now: typeof source.now === 'function'
      ? source.now.bind(source)
      : (typeof source.nowFn === 'function' ? source.nowFn.bind(source) : Date.now)
  };
}

function surrealCommitFailed(result) {
  if (result == null) return false;
  if (result === false) return true;
  if (isPlainObject(result) && result.ok === false) return true;
  const statements = Array.isArray(result) ? result : [result];
  return statements.some(function (stmt) {
    return stmt && stmt.status && stmt.status !== 'OK';
  });
}

function lastSurrealRows(stmts) {
  if (!Array.isArray(stmts) || !stmts.length) return [];
  const last = stmts[stmts.length - 1];
  if (last && Array.isArray(last.result)) return last.result;
  if (Array.isArray(last)) return last;
  if (last && last.result && typeof last.result === 'object') return [last.result];
  return [];
}

function islandServerId(island) {
  if (!island || typeof island !== 'object') return '';
  if (typeof island.server_id === 'string' && island.server_id) return island.server_id;
  if (island.adhesive_ids && typeof island.adhesive_ids.server_id === 'string') {
    return island.adhesive_ids.server_id;
  }
  return firstString(island.serverId);
}

function islandClientId(island) {
  if (!island || typeof island !== 'object') return '';
  if (typeof island.client_id === 'string' && island.client_id) return island.client_id;
  if (island.adhesive_ids && typeof island.adhesive_ids.client_id === 'string') {
    return island.adhesive_ids.client_id;
  }
  return firstString(island.clientId);
}

function islandTokenId(island, serverId) {
  if (island && typeof island.token_island_id === 'string' && island.token_island_id) {
    return island.token_island_id;
  }
  if (island && typeof island.token_id === 'string' && island.token_id) {
    return island.token_id;
  }
  return serverId ? 'tok_srv_' + serverId : '';
}

function readEnvelopeIds(input) {
  const payload = isPlainObject(input) ? input : {};
  const nested = isPlainObject(payload.handoff) ? payload.handoff : {};
  const dispatch = isPlainObject(payload.dispatch) ? payload.dispatch : {};
  const island = isPlainObject(payload.tokenIsland)
    ? payload.tokenIsland
    : (isPlainObject(payload.island) ? payload.island : {});
  const adhesive = isPlainObject(payload.adhesive_ids)
    ? payload.adhesive_ids
    : (isPlainObject(island.adhesive_ids) ? island.adhesive_ids : {});
  return {
    serverId: firstString(
      payload.serverId,
      payload.server_id,
      nested.serverId,
      nested.server_id,
      dispatch.serverId,
      dispatch.server_id,
      island.server_id,
      island.serverId,
      adhesive.server_id
    ),
    clientId: firstString(
      payload.clientId,
      payload.client_id,
      nested.clientId,
      nested.client_id,
      dispatch.clientId,
      dispatch.client_id,
      island.client_id,
      island.clientId,
      adhesive.client_id
    ),
    tokenIslandId: firstString(
      payload.tokenIslandId,
      payload.token_island_id,
      payload.token_id,
      nested.tokenIslandId,
      nested.token_island_id,
      dispatch.tokenIslandId,
      dispatch.token_island_id,
      island.token_island_id,
      island.token_id
    )
  };
}

function readBranchIds(branch) {
  const item = isPlainObject(branch) ? branch : {};
  const adhesive = isPlainObject(item.adhesive_ids) ? item.adhesive_ids : {};
  const headers = isPlainObject(item.headers) ? item.headers : {};
  return {
    serverId: firstString(
      item.serverId,
      item.server_id,
      adhesive.server_id,
      adhesive.serverId,
      headers['X-Correlation-Id'],
      headers['x-correlation-id']
    ),
    clientId: firstString(
      item.clientId,
      item.client_id,
      adhesive.client_id,
      adhesive.clientId,
      headers['X-Client-Request-Id'],
      headers['x-client-request-id']
    ),
    subqueryTokenId: firstString(
      item.subquery_token_id,
      item.subqueryTokenId,
      item.subquery_id,
      item.subqueryId
    )
  };
}

function collectBranches(input) {
  const payload = isPlainObject(input) ? input : {};
  if (Array.isArray(payload.branches)) return payload.branches;
  if (Array.isArray(payload.legs)) return payload.legs;
  if (Array.isArray(payload.branch_responses)) return payload.branch_responses;
  if (Array.isArray(payload.branchResponses)) return payload.branchResponses;
  if (isPlainObject(payload.dispatch)) {
    if (Array.isArray(payload.dispatch.legs)) return payload.dispatch.legs;
    if (Array.isArray(payload.dispatch.branches)) return payload.dispatch.branches;
  }
  return [];
}

function expectedSubqueries(island, input) {
  if (island && Array.isArray(island.subqueries) && island.subqueries.length) {
    return island.subqueries;
  }
  const payload = isPlainObject(input) ? input : {};
  if (Array.isArray(payload.subqueries)) return payload.subqueries;
  if (isPlainObject(payload.dispatch) && Array.isArray(payload.dispatch.subqueries)) {
    return payload.dispatch.subqueries;
  }
  return [];
}

function subqueryIdOf(subquery) {
  if (!isPlainObject(subquery)) return '';
  return firstString(
    subquery.subquery_token_id,
    subquery.subqueryTokenId,
    subquery.subquery_id,
    subquery.subqueryId
  );
}

function branchSucceeded(branch) {
  if (!isPlainObject(branch)) return false;
  if (branch.ok === true) return true;
  if (branch.ok === false) return false;
  const status = firstString(branch.status, branch.outcome).toLowerCase();
  if (SUCCESS_STATUSES[status]) return true;
  if (FAILURE_STATUSES[status]) return false;
  if (branch.error || branch.timedOut === true) return false;
  return Boolean(
    branch.payload != null ||
    typeof branch.responseText === 'string' ||
    typeof branch.text === 'string' ||
    typeof branch.reply === 'string'
  );
}

function branchFailureStatus(branch) {
  const status = firstString(branch && branch.status, branch && branch.outcome).toLowerCase();
  if (status === 'timeout' || status === 'timed_out' || (branch && branch.timedOut === true)) {
    return 'timeout';
  }
  return 'failed';
}

function asStoreQuery(store) {
  if (!store) return null;
  if (typeof store === 'function') return store;
  if (typeof store.surrealQuery === 'function') return store.surrealQuery.bind(store);
  if (typeof store.query === 'function') return store.query.bind(store);
  return null;
}

function FanInCommitter(deps) {
  const d = deps || {};
  this.auditLog = d.auditLog;
  this.payloadNormalizer = d.payloadNormalizer || d.responsePayloadNormalizer || createResponsePayloadNormalizer();
  this.surrealStore = d.surrealStore || null;
  this.historyStore = d.historyStore || d.surrealStore || null;
  this.cacheStore = d.cacheStore || d.surrealStore || null;
  this.logger = resolveLogger(d.logger);
  this.clock = resolveClock(d.clock);
  this.historyPort = d.historyPort == null ? HISTORY_PORT : Number(d.historyPort);
  this.cachePort = d.cachePort == null ? CACHE_PORT : Number(d.cachePort);
  this.validator = d.validator || d.slicerSchemaValidator || null;

  if (!this.auditLog || typeof this.auditLog.completeTurn !== 'function') {
    throw new Error('invalid_audit_log');
  }
  if (typeof this.auditLog.findByServerId !== 'function') {
    throw new Error('invalid_audit_log');
  }
  if (!this.payloadNormalizer || (
    typeof this.payloadNormalizer.normalisePayload !== 'function' &&
    typeof this.payloadNormalizer.normalizePayload !== 'function'
  )) {
    throw new Error('invalid_payload_normalizer');
  }
  if (!this.historyStore) {
    throw new Error('invalid_history_store');
  }
  if (!this.cacheStore) {
    throw new Error('invalid_cache_store');
  }
  if (this.historyPort !== HISTORY_PORT) {
    throw new Error('invalid_history_port');
  }
  if (this.cachePort !== CACHE_PORT) {
    throw new Error('invalid_cache_port');
  }
}

FanInCommitter.prototype.log = function (level, message, extra) {
  const fn = this.logger && this.logger[level];
  if (typeof fn !== 'function') return;
  try {
    fn(message, extra);
  } catch (err) {
    /* optional logger must never stall fan-in */
  }
};

FanInCommitter.prototype.normalise = function (payload) {
  if (typeof this.payloadNormalizer.normalisePayload === 'function') {
    return this.payloadNormalizer.normalisePayload(payload);
  }
  return this.payloadNormalizer.normalizePayload(payload);
};

FanInCommitter.prototype.composeFullResponse = function (items) {
  if (typeof this.payloadNormalizer.composeFullResponse === 'function') {
    return this.payloadNormalizer.composeFullResponse(items);
  }
  const stored = [];
  (Array.isArray(items) ? items : []).forEach(function (item) {
    if (item && typeof item.stored === 'string' && item.stored.length) stored.push(item.stored);
  });
  if (!stored.length) return '';
  if (stored.length === 1) return stored[0];
  return stored.join('\n');
};

FanInCommitter.prototype.reject = function (code, ids, extra) {
  const payload = extra || {};
  return {
    ok: false,
    code: code,
    serverId: ids && ids.serverId ? ids.serverId : null,
    clientId: ids && ids.clientId ? ids.clientId : null,
    tokenIslandId: ids && ids.tokenIslandId ? ids.tokenIslandId : null,
    status: payload.status || null,
    fullRequest: payload.fullRequest == null ? null : payload.fullRequest,
    fullResponse: payload.fullResponse == null ? null : payload.fullResponse,
    historyCommitted: payload.historyCommitted === true,
    cacheCommitted: payload.cacheCommitted === true,
    rejectedBranches: Array.isArray(payload.rejectedBranches) ? payload.rejectedBranches : [],
    matchedBranches: Array.isArray(payload.matchedBranches) ? payload.matchedBranches : []
  };
};

FanInCommitter.prototype.markFailed = function (serverId, code, verbatimRequest) {
  if (!serverId || typeof this.auditLog.completeTurn !== 'function') return null;
  try {
    return this.auditLog.completeTurn({
      serverId: serverId,
      status: 'failed',
      fullResponse: code
    });
  } catch (err) {
    this.log('error', 'Fan-in could not mark query_audit_log failed', {
      server_id: serverId,
      code: code
    });
    return null;
  }
};

FanInCommitter.prototype.bindAuditRow = function (ids) {
  const row = this.auditLog.findByServerId(ids.serverId);
  if (!row) {
    return { ok: false, code: 'audit_row_missing', row: null };
  }
  if (!row.client_id) {
    return { ok: false, code: 'missing_client_id', row: row };
  }
  if (row.client_id !== ids.clientId) {
    return { ok: false, code: 'adhesive_id_mismatch', row: row };
  }
  if (row.server_id && row.server_id !== ids.serverId) {
    return { ok: false, code: 'adhesive_id_mismatch', row: row };
  }
  return { ok: true, row: row };
};

FanInCommitter.prototype.loadIsland = async function (input, ids) {
  const payload = isPlainObject(input) ? input : {};
  if (isPlainObject(payload.tokenIsland)) return cloneJson(payload.tokenIsland);
  if (isPlainObject(payload.island)) return cloneJson(payload.island);

  const stores = [this.historyStore, this.surrealStore];
  for (let i = 0; i < stores.length; i += 1) {
    const store = stores[i];
    if (!store) continue;
    if (typeof store.loadTokenIsland === 'function') {
      const loaded = await store.loadTokenIsland(ids.serverId);
      if (loaded) return cloneJson(loaded);
    }
    if (typeof store.loadIsland === 'function') {
      const loaded = await store.loadIsland(ids.serverId);
      if (loaded) return cloneJson(loaded);
    }
  }

  const query = asStoreQuery(this.historyStore) || asStoreQuery(this.surrealStore);
  if (!query) return null;
  const result = await query(LOAD_ISLAND_SQL, {
    facet: 'token_island',
    portRole: HISTORY_PORT,
    serverId: ids.serverId
  });
  const rows = lastSurrealRows(result);
  if (!rows.length) return null;
  const preferred = rows.filter(function (row) {
    return row && (row.island_state === 'enriched_complete' || row.island_state === 'sliced_ready');
  });
  if (preferred.length) return cloneJson(preferred[preferred.length - 1]);
  return cloneJson(rows[rows.length - 1]);
};

FanInCommitter.prototype.matchBranches = function (island, ids, branches) {
  const expected = expectedSubqueries(island, { subqueries: island && island.subqueries });
  const expectedIds = {};
  expected.forEach(function (subquery) {
    const id = subqueryIdOf(subquery);
    if (id) expectedIds[id] = subquery;
  });

  const matched = [];
  const rejected = [];
  const seen = {};

  (Array.isArray(branches) ? branches : []).forEach(function (branch, index) {
    const branchIds = readBranchIds(branch);
    const record = {
      index: index,
      subquery_token_id: branchIds.subqueryTokenId || null,
      server_id: branchIds.serverId || null,
      client_id: branchIds.clientId || null
    };

    if (!branchIds.subqueryTokenId) {
      record.code = 'orphaned_branch';
      rejected.push(record);
      return;
    }
    if (!branchIds.serverId || !branchIds.clientId) {
      record.code = 'adhesive_id_mismatch';
      rejected.push(record);
      return;
    }
    if (branchIds.serverId !== ids.serverId || branchIds.clientId !== ids.clientId) {
      record.code = 'adhesive_id_mismatch';
      rejected.push(record);
      return;
    }
    if (expected.length && !expectedIds[branchIds.subqueryTokenId]) {
      record.code = 'orphaned_branch';
      rejected.push(record);
      return;
    }
    if (seen[branchIds.subqueryTokenId]) {
      record.code = 'duplicate_branch';
      rejected.push(record);
      return;
    }
    seen[branchIds.subqueryTokenId] = true;
    matched.push({
      branch: branch,
      subquery_token_id: branchIds.subqueryTokenId,
      server_id: branchIds.serverId,
      client_id: branchIds.clientId
    });
  });

  return {
    expected: expected,
    expectedIds: expectedIds,
    matched: matched,
    rejected: rejected
  };
};

FanInCommitter.prototype.buildBranchResponses = function (matching) {
  const self = this;
  const byId = {};
  matching.matched.forEach(function (entry) {
    byId[entry.subquery_token_id] = entry;
  });

  const expected = matching.expected.length
    ? matching.expected
    : matching.matched.map(function (entry) {
      return { subquery_token_id: entry.subquery_token_id };
    });

  const responses = [];
  const successfulNormalised = [];
  let successCount = 0;
  let failureCount = 0;

  expected.forEach(function (subquery) {
    const subqueryId = subqueryIdOf(subquery) || (subquery && subquery.subquery_token_id) || '';
    const entry = byId[subqueryId];
    if (!entry) {
      failureCount += 1;
      responses.push({
        subquery_token_id: subqueryId,
        server_id: islandServerId(subquery) || null,
        client_id: islandClientId(subquery) || null,
        status: 'failed',
        ok: false,
        error: 'branch_missing',
        stored: null,
        payload_sha256: null
      });
      return;
    }

    const branch = entry.branch;
    const succeeded = branchSucceeded(branch);
    if (!succeeded) {
      failureCount += 1;
      responses.push({
        subquery_token_id: entry.subquery_token_id,
        server_id: entry.server_id,
        client_id: entry.client_id,
        status: branchFailureStatus(branch),
        ok: false,
        error: firstString(branch.error, branchFailureStatus(branch) === 'timeout' ? 'leg_timeout' : 'leg_error'),
        stored: null,
        payload_sha256: null,
        leg: firstString(branch.leg, branch.kind) || null
      });
      return;
    }

    const payload = branch.payload != null
      ? branch.payload
      : (typeof branch.responseText === 'string'
        ? branch.responseText
        : (typeof branch.text === 'string' ? branch.text : branch));
    const normalised = self.normalise(payload);
    successCount += 1;
    successfulNormalised.push(normalised);
    responses.push({
      subquery_token_id: entry.subquery_token_id,
      server_id: entry.server_id,
      client_id: entry.client_id,
      status: 'ok',
      ok: true,
      kind: normalised.kind,
      stored: normalised.stored,
      filename: normalised.filename,
      text: normalised.kind === 'text' ? normalised.text : null,
      payload_sha256: normalised.sha256,
      stored_sha256: normalised.storedSha256,
      leg: firstString(branch.leg, branch.kind) || null
    });
  });

  return {
    responses: responses,
    successfulNormalised: successfulNormalised,
    successCount: successCount,
    failureCount: failureCount
  };
};

FanInCommitter.prototype.terminalStatus = function (successCount, failureCount, expectedCount) {
  if (successCount <= 0) return 'failed';
  if (failureCount > 0) return 'partial';
  if (expectedCount > 0 && successCount < expectedCount) return 'partial';
  return 'complete';
};

FanInCommitter.prototype.buildHistoryIsland = function (island, ids, branchResponses, fullResponse, status) {
  const rawQuery = island.raw_query;
  const history = cloneJson(island);
  history.token_id = islandTokenId(island, ids.serverId);
  history.token_island_id = history.token_id;
  history.facet = 'token_island';
  history.port_role = HISTORY_PORT;
  history.server_id = ids.serverId;
  history.client_id = ids.clientId;
  history.adhesive_ids = {
    server_id: ids.serverId,
    client_id: ids.clientId
  };
  history.raw_query = rawQuery;
  history.query_sha256 = island.query_sha256 || sha256Hex(rawQuery);
  history.island_state = 'responses_attached';
  history.branch_responses = cloneJson(branchResponses);
  history.response_sha256 = sha256Hex(fullResponse == null ? '' : fullResponse);
  history.full_response = fullResponse;
  history.terminal_status = status;
  history.sequence = 1;
  return history;
};

FanInCommitter.prototype.buildCacheDoc = function (ids, island, fullResponse, status, branchResponses, historyId) {
  const stored = fullResponse == null ? '' : String(fullResponse);
  return {
    facet: 'cache',
    port_role: CACHE_PORT,
    portRole: CACHE_PORT,
    sequence: 2,
    server_id: ids.serverId,
    client_id: ids.clientId,
    token_island_id: ids.tokenIslandId,
    adhesive_ids: {
      server_id: ids.serverId,
      client_id: ids.clientId
    },
    historyId: historyId || null,
    query_sha256: island.query_sha256 || sha256Hex(island.raw_query),
    querySha256: island.query_sha256 || sha256Hex(island.raw_query),
    response_sha256: sha256Hex(stored),
    replySha256: sha256Hex(stored),
    full_response: stored,
    replyPreview: stored.slice(0, 2000),
    terminal_status: status,
    branch_sha256: (Array.isArray(branchResponses) ? branchResponses : []).map(function (item) {
      return {
        subquery_token_id: item.subquery_token_id,
        payload_sha256: item.payload_sha256 || null,
        stored_sha256: item.stored_sha256 || null
      };
    }),
    committedAt: new Date(Number(this.clock.now())).toISOString()
  };
};

FanInCommitter.prototype.persistHistory = async function (island) {
  if (Number(island.port_role) !== HISTORY_PORT) {
    throw new Error('history_port_required');
  }
  const store = this.historyStore;
  if (store && typeof store.persistHistory === 'function') {
    const persisted = await store.persistHistory(cloneJson(island), HISTORY_PORT);
    if (surrealCommitFailed(persisted)) throw new Error('history_commit_failed');
    return persisted;
  }
  if (store && typeof store.commitHistory === 'function') {
    const persisted = await store.commitHistory(cloneJson(island), HISTORY_PORT);
    if (surrealCommitFailed(persisted)) throw new Error('history_commit_failed');
    return persisted;
  }
  if (store && typeof store.commit === 'function') {
    const persisted = await store.commit(cloneJson(island), HISTORY_PORT);
    if (surrealCommitFailed(persisted)) throw new Error('history_commit_failed');
    return persisted;
  }
  if (store && typeof store.write === 'function') {
    const persisted = await store.write(cloneJson(island), HISTORY_PORT);
    if (surrealCommitFailed(persisted)) throw new Error('history_commit_failed');
    return persisted;
  }

  const query = asStoreQuery(store) || asStoreQuery(this.surrealStore);
  if (!query) throw new Error('history_store_unconfigured');
  const commitResult = await query(TOKEN_ISLAND_SQL, {
    doc: island,
    port: HISTORY_PORT,
    portRole: HISTORY_PORT
  });
  if (surrealCommitFailed(commitResult)) throw new Error('history_commit_failed');
  return commitResult;
};

FanInCommitter.prototype.persistCache = async function (cacheDoc) {
  const port = Number(cacheDoc.portRole || cacheDoc.port_role);
  if (port !== CACHE_PORT) {
    throw new Error('cache_port_required');
  }
  const store = this.cacheStore;
  if (store && typeof store.persistCache === 'function') {
    const persisted = await store.persistCache(cloneJson(cacheDoc), CACHE_PORT);
    if (surrealCommitFailed(persisted)) throw new Error('cache_write_failed');
    return persisted;
  }
  if (store && typeof store.writeCache === 'function') {
    const persisted = await store.writeCache(cloneJson(cacheDoc), CACHE_PORT);
    if (surrealCommitFailed(persisted)) throw new Error('cache_write_failed');
    return persisted;
  }
  if (store && typeof store.update === 'function') {
    const persisted = await store.update(cloneJson(cacheDoc), CACHE_PORT);
    if (surrealCommitFailed(persisted)) throw new Error('cache_write_failed');
    return persisted;
  }
  if (store && typeof store.write === 'function') {
    const persisted = await store.write(cloneJson(cacheDoc), CACHE_PORT);
    if (surrealCommitFailed(persisted)) throw new Error('cache_write_failed');
    return persisted;
  }

  const query = asStoreQuery(store) || asStoreQuery(this.surrealStore);
  if (!query) throw new Error('cache_store_unconfigured');
  const commitResult = await query(TOKEN_ISLAND_SQL, {
    doc: cacheDoc,
    port: CACHE_PORT,
    portRole: CACHE_PORT
  });
  if (surrealCommitFailed(commitResult)) throw new Error('cache_write_failed');
  return commitResult;
};

FanInCommitter.prototype.historyIdFrom = function (commitResult) {
  const rows = lastSurrealRows(commitResult);
  if (rows.length && rows[0] && rows[0].id) return String(rows[0].id);
  if (isPlainObject(commitResult) && commitResult.id) return String(commitResult.id);
  if (isPlainObject(commitResult) && commitResult.historyId) return String(commitResult.historyId);
  return '';
};

FanInCommitter.prototype.commit = async function (input) {
  const ids = readEnvelopeIds(input);
  if (!ids.serverId) return this.reject('missing_server_id', ids);
  if (!isUuidV4(ids.serverId)) return this.reject('invalid_server_id', ids);
  if (!ids.clientId) return this.reject('missing_client_id', ids);
  if (!isUuidV4(ids.clientId)) return this.reject('invalid_client_id', ids);
  if (!ids.tokenIslandId) ids.tokenIslandId = 'tok_srv_' + ids.serverId;
  else if (ids.tokenIslandId !== 'tok_srv_' + ids.serverId) {
    return this.reject('token_island_id_mismatch', ids);
  }

  const bound = this.bindAuditRow(ids);
  if (!bound.ok) {
    this.log('warn', 'Fan-in rejected before write-back', { code: bound.code });
    return this.reject(bound.code, ids, {
      status: bound.row ? bound.row.status : null,
      fullRequest: bound.row ? bound.row.full_request : null
    });
  }

  const verbatimRequest = bound.row.full_request;
  let island;
  try {
    island = await this.loadIsland(input, ids);
  } catch (err) {
    island = null;
  }

  if (!island || typeof island.raw_query !== 'string') {
    const failedRow = this.markFailed(ids.serverId, 'island_missing', verbatimRequest);
    return this.reject('island_missing', ids, {
      status: failedRow ? failedRow.status : 'failed',
      fullRequest: verbatimRequest,
      fullResponse: 'island_missing'
    });
  }

  const islandServer = islandServerId(island);
  const islandClient = islandClientId(island);
  if ((islandServer && islandServer !== ids.serverId) || (islandClient && islandClient !== ids.clientId)) {
    const failedRow = this.markFailed(ids.serverId, 'adhesive_id_mismatch', verbatimRequest);
    return this.reject('adhesive_id_mismatch', ids, {
      status: failedRow ? failedRow.status : 'failed',
      fullRequest: verbatimRequest,
      fullResponse: 'adhesive_id_mismatch'
    });
  }

  const branches = collectBranches(input);
  const matching = this.matchBranches(island, ids, branches);

  if (matching.rejected.length && matching.matched.length === 0) {
    const code = matching.rejected[0].code || 'adhesive_id_mismatch';
    this.log('warn', 'Fan-in rejected mismatched or orphaned branches', {
      server_id: ids.serverId,
      rejected: matching.rejected.length
    });
    return this.reject(code, ids, {
      status: bound.row.status,
      fullRequest: verbatimRequest,
      rejectedBranches: matching.rejected
    });
  }

  const built = this.buildBranchResponses(matching);
  const expectedCount = matching.expected.length || matching.matched.length;
  const status = this.terminalStatus(built.successCount, built.failureCount, expectedCount);
  const fullResponse = status === 'failed'
    ? (built.successCount === 0 ? 'zero_branches_succeeded' : this.composeFullResponse(built.successfulNormalised))
    : this.composeFullResponse(built.successfulNormalised);

  const historyIsland = this.buildHistoryIsland(island, ids, built.responses, fullResponse, status);
  if (historyIsland.raw_query !== island.raw_query) {
    const failedRow = this.markFailed(ids.serverId, 'raw_query_mutated', verbatimRequest);
    return this.reject('raw_query_mutated', ids, {
      status: failedRow ? failedRow.status : 'failed',
      fullRequest: verbatimRequest,
      fullResponse: 'raw_query_mutated'
    });
  }

  if (this.validator && typeof this.validator.validate === 'function') {
    const verdict = this.validator.validate(historyIsland);
    if (!verdict || verdict.ok !== true) {
      const failedRow = this.markFailed(ids.serverId, 'validator_rejected', verbatimRequest);
      return this.reject('validator_rejected', ids, {
        status: failedRow ? failedRow.status : 'failed',
        fullRequest: verbatimRequest,
        fullResponse: 'validator_rejected',
        rejectedBranches: matching.rejected
      });
    }
  }

  let historyResult;
  try {
    historyResult = await this.persistHistory(historyIsland);
  } catch (err) {
    this.log('error', 'History 8812 commit failed; Cache 8811 skipped', {
      server_id: ids.serverId,
      code: 'history_commit_failed'
    });
    const failedRow = this.markFailed(ids.serverId, 'history_commit_failed', verbatimRequest);
    const intact = this.auditLog.findByServerId(ids.serverId);
    return this.reject('history_commit_failed', ids, {
      status: failedRow ? failedRow.status : 'failed',
      fullRequest: intact && typeof intact.full_request === 'string' ? intact.full_request : verbatimRequest,
      fullResponse: 'history_commit_failed',
      historyCommitted: false,
      cacheCommitted: false,
      rejectedBranches: matching.rejected,
      matchedBranches: built.responses
    });
  }

  const historyId = this.historyIdFrom(historyResult);
  const cacheDoc = this.buildCacheDoc(ids, island, fullResponse, status, built.responses, historyId);

  try {
    await this.persistCache(cacheDoc);
  } catch (err) {
    this.log('error', 'Cache 8811 write failed after History 8812', {
      server_id: ids.serverId
    });
    const failedRow = this.markFailed(ids.serverId, 'cache_write_failed', verbatimRequest);
    return this.reject('cache_write_failed', ids, {
      status: failedRow ? failedRow.status : 'failed',
      fullRequest: verbatimRequest,
      fullResponse: 'cache_write_failed',
      historyCommitted: true,
      cacheCommitted: false,
      rejectedBranches: matching.rejected,
      matchedBranches: built.responses
    });
  }

  let completed;
  try {
    completed = this.auditLog.completeTurn({
      serverId: ids.serverId,
      status: status,
      fullResponse: fullResponse
    });
  } catch (err) {
    this.log('error', 'Fan-in could not finalise query_audit_log', {
      server_id: ids.serverId
    });
    return this.reject('audit_complete_failed', ids, {
      status: bound.row.status,
      fullRequest: verbatimRequest,
      historyCommitted: true,
      cacheCommitted: true
    });
  }

  if (!completed || completed.full_request !== verbatimRequest) {
    return this.reject('full_request_mutated', ids, {
      status: completed ? completed.status : status,
      fullRequest: verbatimRequest,
      historyCommitted: true,
      cacheCommitted: true
    });
  }

  this.log('info', 'Fan-in committed History 8812 before Cache 8811', {
    server_id: ids.serverId,
    client_id: ids.clientId,
    status: status
  });

  return {
    ok: status !== 'failed',
    code: status === 'complete' ? 'FAN_IN_COMPLETE' : (status === 'partial' ? 'FAN_IN_PARTIAL' : 'FAN_IN_FAILED'),
    serverId: ids.serverId,
    clientId: ids.clientId,
    tokenIslandId: ids.tokenIslandId,
    status: status,
    islandState: 'responses_attached',
    fullRequest: verbatimRequest,
    fullResponse: fullResponse,
    historyCommitted: true,
    cacheCommitted: true,
    historyPort: HISTORY_PORT,
    cachePort: CACHE_PORT,
    historyId: historyId || null,
    tokenIsland: historyIsland,
    cacheDoc: cacheDoc,
    branchResponses: built.responses,
    matchedBranches: built.responses,
    rejectedBranches: matching.rejected,
    successCount: built.successCount,
    failureCount: built.failureCount
  };
};

FanInCommitter.prototype.fanIn = function (input) {
  return this.commit(input);
};

function createFanInCommitter(deps) {
  return new FanInCommitter(deps);
}

module.exports = {
  UUID_V4_RE: UUID_V4_RE,
  HISTORY_PORT: HISTORY_PORT,
  CACHE_PORT: CACHE_PORT,
  TOKEN_ISLAND_SQL: TOKEN_ISLAND_SQL,
  isUuidV4: isUuidV4,
  FanInCommitter: FanInCommitter,
  createFanInCommitter: createFanInCommitter
};
