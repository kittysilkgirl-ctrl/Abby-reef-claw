'use strict';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_BROWSER_TIMEOUT_MS = 25000;
const DEFAULT_LLM_TIMEOUT_MS = 30000;
const CORRELATION_HEADER = 'X-Correlation-Id';
const CLIENT_REQUEST_HEADER = 'X-Client-Request-Id';
const BROWSER_KINDS = {
  browser: true,
  browser_vm: true,
  'browser-vm': true,
  web: true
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

function asTrimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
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
      : (typeof source.nowFn === 'function' ? source.nowFn.bind(source) : Date.now),
    setTimeout: typeof source.setTimeout === 'function'
      ? source.setTimeout.bind(source)
      : setTimeout,
    clearTimeout: typeof source.clearTimeout === 'function'
      ? source.clearTimeout.bind(source)
      : clearTimeout
  };
}

function readTimeoutMs(value, fallback) {
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  return fallback;
}

function resolveTimeouts(timeouts) {
  const src = isPlainObject(timeouts) ? timeouts : {};
  return {
    browserMs: readTimeoutMs(
      src.browserMs != null ? src.browserMs
        : (src.browser != null ? src.browser
          : (src.browserTimeoutMs != null ? src.browserTimeoutMs : src.browser_timeout_ms)),
      DEFAULT_BROWSER_TIMEOUT_MS
    ),
    llmMs: readTimeoutMs(
      src.llmMs != null ? src.llmMs
        : (src.llm != null ? src.llm
          : (src.llmTimeoutMs != null ? src.llmTimeoutMs : src.llm_timeout_ms)),
      DEFAULT_LLM_TIMEOUT_MS
    )
  };
}

function asExecutorFn(executor) {
  if (typeof executor === 'function') return executor;
  if (!isPlainObject(executor)) return null;
  if (typeof executor.execute === 'function') return executor.execute.bind(executor);
  if (typeof executor.run === 'function') return executor.run.bind(executor);
  if (typeof executor.dispatch === 'function') return executor.dispatch.bind(executor);
  return null;
}

function readEnvelopeIds(input) {
  const payload = isPlainObject(input) ? input : {};
  const nested = isPlainObject(payload.handoff) ? payload.handoff : {};
  const adhesive = isPlainObject(payload.adhesive_ids)
    ? payload.adhesive_ids
    : (isPlainObject(nested.adhesive_ids) ? nested.adhesive_ids : {});
  const serverId = firstString(
    payload.serverId,
    payload.server_id,
    nested.serverId,
    nested.server_id,
    adhesive.server_id,
    adhesive.serverId
  );
  const clientId = firstString(
    payload.clientId,
    payload.client_id,
    nested.clientId,
    nested.client_id,
    adhesive.client_id,
    adhesive.clientId
  );
  const tokenIslandId = firstString(
    payload.tokenIslandId,
    payload.token_island_id,
    payload.token_id,
    nested.tokenIslandId,
    nested.token_island_id,
    nested.token_id
  );
  const subqueries = Array.isArray(payload.subqueries)
    ? payload.subqueries
    : (Array.isArray(nested.subqueries) ? nested.subqueries : null);
  return {
    serverId: serverId,
    clientId: clientId,
    tokenIslandId: tokenIslandId,
    subqueries: subqueries
  };
}

function readSubqueryIds(subquery) {
  const item = isPlainObject(subquery) ? subquery : {};
  const adhesive = isPlainObject(item.adhesive_ids) ? item.adhesive_ids : {};
  return {
    serverId: firstString(item.serverId, item.server_id, adhesive.server_id, adhesive.serverId),
    clientId: firstString(item.clientId, item.client_id, adhesive.client_id, adhesive.clientId),
    subqueryId: firstString(
      item.subquery_token_id,
      item.subqueryTokenId,
      item.subquery_id,
      item.subqueryId,
      item.adhesive_id,
      item.adhesiveId
    ),
    adhesiveId: firstString(
      item.adhesive_id,
      item.adhesiveId,
      item.subquery_token_id,
      item.subqueryTokenId,
      item.subquery_id,
      item.subqueryId
    ),
    text: firstString(item.text, item.query, item.prompt)
  };
}

function classifyLeg(route) {
  const raw = isPlainObject(route)
    ? firstString(route.kind, route.leg, route.name, route.target, route.branch)
    : asTrimmed(route);
  const key = raw.toLowerCase().replace(/\s+/g, '_');
  if (BROWSER_KINDS[key] || key.indexOf('browser') !== -1) {
    return {
      name: raw || 'browser',
      kind: 'browser'
    };
  }
  return {
    name: raw || 'llm',
    kind: 'llm'
  };
}

function defaultRouteLeg(subquery) {
  const item = isPlainObject(subquery) ? subquery : {};
  return classifyLeg(firstString(
    item.leg,
    item.target,
    item.branch,
    item.kind,
    item.engine,
    item.provider
  ));
}

function buildCorrelationHeaders(serverId, clientId) {
  const headers = {};
  headers[CORRELATION_HEADER] = serverId;
  headers[CLIENT_REQUEST_HEADER] = clientId;
  return headers;
}

function isTimeoutError(err) {
  if (!err) return false;
  if (err.code === 'leg_timeout' || err.name === 'AbortError' || err.name === 'TimeoutError') return true;
  const message = String(err.message || err);
  return /leg_timeout|aborted|timeout/i.test(message);
}

function errorMessage(err, fallback) {
  if (!err) return fallback;
  if (typeof err === 'string' && err) return err;
  if (err.message) return String(err.message);
  return fallback;
}

function settledSummaryFrom(legs) {
  const summary = {
    total: legs.length,
    ok: 0,
    timeout: 0,
    error: 0,
    fulfilled: 0,
    rejected: 0
  };
  legs.forEach(function (leg) {
    if (leg && leg.settled === 'rejected') summary.rejected += 1;
    else summary.fulfilled += 1;
    if (leg && leg.status === 'ok') summary.ok += 1;
    else if (leg && leg.status === 'timeout') summary.timeout += 1;
    else summary.error += 1;
  });
  return summary;
}

function ClawDispatcher(deps) {
  const d = deps || {};
  this.auditLog = d.auditLog;
  this.legExecutors = d.legExecutors;
  this.browserExecutor = asExecutorFn(d.browserExecutor);
  this.llmExecutor = asExecutorFn(d.llmExecutor);
  this.routeLeg = typeof d.routeLeg === 'function' ? d.routeLeg : defaultRouteLeg;
  this.timeouts = resolveTimeouts(d.timeouts);
  this.logger = resolveLogger(d.logger);
  this.clock = resolveClock(d.clock);
  this.activeTimers = 0;

  if (!this.auditLog || typeof this.auditLog.updateStatus !== 'function') {
    throw new Error('invalid_audit_log');
  }
  if (typeof this.auditLog.findByServerId !== 'function') {
    throw new Error('invalid_audit_log');
  }
}

ClawDispatcher.prototype.log = function (level, message, extra) {
  const fn = this.logger && this.logger[level];
  if (typeof fn !== 'function') return;
  try {
    fn(message, extra);
  } catch (err) {
    /* optional logger must never stall dispatch */
  }
};

ClawDispatcher.prototype.timeoutForKind = function (kind) {
  return kind === 'browser' ? this.timeouts.browserMs : this.timeouts.llmMs;
};

ClawDispatcher.prototype.resolveExecutor = function (legName, kind) {
  const executors = this.legExecutors;
  if (typeof executors === 'function') {
    return executors;
  }
  if (isPlainObject(executors)) {
    const named = asExecutorFn(executors[legName]) || asExecutorFn(executors[kind]);
    if (named) return named;
  }
  if (kind === 'browser' && this.browserExecutor) return this.browserExecutor;
  if (kind !== 'browser' && this.llmExecutor) return this.llmExecutor;
  if (this.llmExecutor) return this.llmExecutor;
  if (this.browserExecutor) return this.browserExecutor;
  return null;
};

ClawDispatcher.prototype.reject = function (code, ids, extra) {
  const payload = extra || {};
  return {
    ok: false,
    code: code,
    serverId: ids && ids.serverId ? ids.serverId : null,
    clientId: ids && ids.clientId ? ids.clientId : null,
    tokenIslandId: ids && ids.tokenIslandId ? ids.tokenIslandId : null,
    status: payload.status || null,
    fullRequest: payload.fullRequest == null ? null : payload.fullRequest
  };
};

ClawDispatcher.prototype.validateEnvelope = function (input) {
  const ids = readEnvelopeIds(input);
  if (!ids.serverId) {
    return { ok: false, code: 'missing_server_id', ids: ids };
  }
  if (!isUuidV4(ids.serverId)) {
    return { ok: false, code: 'invalid_server_id', ids: ids };
  }
  if (!ids.clientId) {
    return { ok: false, code: 'missing_client_id', ids: ids };
  }
  if (!isUuidV4(ids.clientId)) {
    return { ok: false, code: 'invalid_client_id', ids: ids };
  }
  if (!ids.tokenIslandId) {
    ids.tokenIslandId = 'tok_srv_' + ids.serverId;
  } else if (ids.tokenIslandId !== 'tok_srv_' + ids.serverId) {
    return { ok: false, code: 'token_island_id_mismatch', ids: ids };
  }
  if (!Array.isArray(ids.subqueries) || ids.subqueries.length === 0) {
    return { ok: false, code: 'missing_subqueries', ids: ids };
  }

  for (let i = 0; i < ids.subqueries.length; i += 1) {
    const subquery = ids.subqueries[i];
    if (!isPlainObject(subquery)) {
      return { ok: false, code: 'malformed_subquery', ids: ids };
    }
    const subIds = readSubqueryIds(subquery);
    if (subIds.serverId && subIds.serverId !== ids.serverId) {
      return { ok: false, code: 'adhesive_id_mismatch', ids: ids };
    }
    if (subIds.clientId && subIds.clientId !== ids.clientId) {
      return { ok: false, code: 'adhesive_id_mismatch', ids: ids };
    }
    if (!subIds.subqueryId) {
      return { ok: false, code: 'missing_subquery_id', ids: ids };
    }
    if (!subIds.text) {
      return { ok: false, code: 'empty_subquery', ids: ids };
    }
  }

  return { ok: true, ids: ids };
};

ClawDispatcher.prototype.bindAuditRow = function (ids) {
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

ClawDispatcher.prototype.buildLegRequest = function (ids, subquery, index) {
  const subIds = readSubqueryIds(subquery);
  const routed = classifyLeg(this.routeLeg(subquery, index) || defaultRouteLeg(subquery));
  const timeoutMs = this.timeoutForKind(routed.kind);
  const headers = buildCorrelationHeaders(ids.serverId, ids.clientId);
  return {
    index: index,
    serverId: ids.serverId,
    clientId: ids.clientId,
    tokenIslandId: ids.tokenIslandId,
    server_id: ids.serverId,
    client_id: ids.clientId,
    token_island_id: ids.tokenIslandId,
    subquery_id: subIds.subqueryId,
    subquery_token_id: subIds.subqueryId,
    adhesive_id: subIds.adhesiveId || subIds.subqueryId,
    text: subIds.text,
    query: subIds.text,
    leg: routed.name,
    kind: routed.kind,
    timeoutMs: timeoutMs,
    headers: headers,
    subquery: cloneJson(subquery),
    envelope: {
      serverId: ids.serverId,
      clientId: ids.clientId,
      tokenIslandId: ids.tokenIslandId
    }
  };
};

ClawDispatcher.prototype.baseLegRecord = function (request) {
  return {
    serverId: request.serverId,
    clientId: request.clientId,
    tokenIslandId: request.tokenIslandId,
    server_id: request.server_id,
    client_id: request.client_id,
    token_island_id: request.token_island_id,
    subquery_id: request.subquery_id,
    subquery_token_id: request.subquery_token_id,
    adhesive_id: request.adhesive_id,
    text: request.text,
    leg: request.leg,
    kind: request.kind,
    timeoutMs: request.timeoutMs,
    headers: cloneJson(request.headers)
  };
};

ClawDispatcher.prototype.runWithTimeout = function (taskFn, timeoutMs) {
  const self = this;
  const ms = readTimeoutMs(timeoutMs, DEFAULT_LLM_TIMEOUT_MS);
  const controller = new AbortController();
  let timer = null;
  let timedOut = false;
  let settled = false;

  const workPromise = Promise.resolve().then(function () {
    return taskFn(controller.signal);
  });

  const timeoutPromise = new Promise(function (_, reject) {
    self.activeTimers += 1;
    timer = self.clock.setTimeout(function () {
      timer = null;
      if (self.activeTimers > 0) self.activeTimers -= 1;
      timedOut = true;
      try {
        controller.abort();
      } catch (err) {
        /* abort is best-effort */
      }
      const timeoutErr = new Error('leg_timeout');
      timeoutErr.code = 'leg_timeout';
      reject(timeoutErr);
    }, ms);
  });

  return Promise.race([workPromise, timeoutPromise]).then(function (value) {
    settled = true;
    return {
      ok: true,
      timedOut: false,
      aborted: controller.signal.aborted,
      signal: controller.signal,
      value: value
    };
  }).catch(function (err) {
    settled = true;
    return {
      ok: false,
      timedOut: timedOut || isTimeoutError(err),
      aborted: controller.signal.aborted,
      signal: controller.signal,
      error: err
    };
  }).finally(function () {
    if (timer != null) {
      self.clock.clearTimeout(timer);
      timer = null;
      if (self.activeTimers > 0) self.activeTimers -= 1;
    }
    if (!settled && !controller.signal.aborted) {
      try { controller.abort(); } catch (err) { /* ignore */ }
    }
    workPromise.catch(function () {
      /* swallow late provider rejection after timeout */
    });
  });
};

ClawDispatcher.prototype.dispatchLeg = async function (request) {
  const started = Number(this.clock.now());
  const record = this.baseLegRecord(request);
  const executor = this.resolveExecutor(request.leg, request.kind);
  if (!executor) {
    record.status = 'error';
    record.ok = false;
    record.error = 'leg_executor_missing';
    record.aborted = false;
    record.durationMs = Math.max(0, Number(this.clock.now()) - started);
    record.settled = 'fulfilled';
    return record;
  }

  const outcome = await this.runWithTimeout(function (signal) {
    const outbound = cloneJson(request);
    outbound.signal = signal;
    outbound.headers = cloneJson(request.headers);
    return executor(outbound);
  }, request.timeoutMs);

  record.durationMs = Math.max(0, Number(this.clock.now()) - started);
  record.aborted = outcome.aborted === true;
  record.signalAborted = outcome.signal ? outcome.signal.aborted === true : record.aborted;
  record.settled = 'fulfilled';

  if (outcome.timedOut) {
    record.status = 'timeout';
    record.ok = false;
    record.error = 'leg_timeout';
    record.aborted = true;
    record.signalAborted = true;
    return record;
  }

  if (!outcome.ok) {
    record.status = 'error';
    record.ok = false;
    record.error = errorMessage(outcome.error, 'leg_error');
    return record;
  }

  const value = outcome.value;
  record.status = 'ok';
  record.ok = true;
  if (isPlainObject(value)) {
    record.payload = cloneJson(value);
    if (typeof value.text === 'string') record.responseText = value.text;
    else if (typeof value.reply === 'string') record.responseText = value.reply;
    else if (typeof value.response === 'string') record.responseText = value.response;
  } else if (typeof value === 'string') {
    record.payload = { text: value };
    record.responseText = value;
  } else {
    record.payload = value == null ? null : value;
  }
  return record;
};

ClawDispatcher.prototype.dispatch = async function (input) {
  const validated = this.validateEnvelope(input);
  if (!validated.ok) {
    this.log('warn', 'Claw dispatch rejected before fan-out', { code: validated.code });
    return this.reject(validated.code, validated.ids);
  }

  const ids = validated.ids;
  const bound = this.bindAuditRow(ids);
  if (!bound.ok) {
    this.log('warn', 'Claw dispatch rejected before fan-out', { code: bound.code });
    return this.reject(bound.code, ids, {
      status: bound.row ? bound.row.status : null,
      fullRequest: bound.row ? bound.row.full_request : null
    });
  }

  const verbatimRequest = bound.row.full_request;
  let dispatchedRow;
  try {
    dispatchedRow = this.auditLog.updateStatus(ids.serverId, 'dispatched');
  } catch (err) {
    this.log('error', 'Claw dispatch could not flip query_audit_log to dispatched', {
      server_id: ids.serverId
    });
    return this.reject('audit_update_failed', ids, {
      status: bound.row.status,
      fullRequest: verbatimRequest
    });
  }

  if (!dispatchedRow || dispatchedRow.full_request !== verbatimRequest) {
    return this.reject('full_request_mutated', ids, {
      status: dispatchedRow ? dispatchedRow.status : bound.row.status,
      fullRequest: verbatimRequest
    });
  }

  const mode = ids.subqueries.length === 1 ? 'single' : 'multi';
  const requests = ids.subqueries.map(function (subquery, index) {
    return this.buildLegRequest(ids, subquery, index);
  }, this);

  const settled = await Promise.allSettled(requests.map(function (request) {
    return this.dispatchLeg(request);
  }, this));

  const legs = settled.map(function (entry, index) {
    if (entry.status === 'fulfilled' && entry.value) {
      const leg = entry.value;
      leg.settled = 'fulfilled';
      return leg;
    }
    const request = requests[index];
    const record = this.baseLegRecord(request);
    record.status = 'error';
    record.ok = false;
    record.error = errorMessage(entry.reason, 'leg_error');
    record.aborted = false;
    record.settled = 'rejected';
    record.durationMs = 0;
    return record;
  }, this);

  this.log('info', 'Claw fan-out settled', {
    server_id: ids.serverId,
    client_id: ids.clientId,
    mode: mode,
    legs: legs.length
  });

  return {
    ok: true,
    code: 'DISPATCHED',
    serverId: ids.serverId,
    clientId: ids.clientId,
    tokenIslandId: ids.tokenIslandId,
    mode: mode,
    status: 'dispatched',
    legs: legs,
    settledSummary: settledSummaryFrom(legs),
    fullRequest: verbatimRequest,
    activeTimers: this.activeTimers
  };
};

function createClawDispatcher(deps) {
  return new ClawDispatcher(deps);
}

module.exports = {
  UUID_V4_RE: UUID_V4_RE,
  DEFAULT_BROWSER_TIMEOUT_MS: DEFAULT_BROWSER_TIMEOUT_MS,
  DEFAULT_LLM_TIMEOUT_MS: DEFAULT_LLM_TIMEOUT_MS,
  CORRELATION_HEADER: CORRELATION_HEADER,
  CLIENT_REQUEST_HEADER: CLIENT_REQUEST_HEADER,
  isUuidV4: isUuidV4,
  defaultRouteLeg: defaultRouteLeg,
  classifyLeg: classifyLeg,
  buildCorrelationHeaders: buildCorrelationHeaders,
  ClawDispatcher: ClawDispatcher,
  createClawDispatcher: createClawDispatcher
};
