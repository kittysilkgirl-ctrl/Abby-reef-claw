'use strict';

const crypto = require('node:crypto');
const { createRawQueryIntake } = require('../intake/rawQueryIntake.js');
const { createSlicerFastPass } = require('../slicer/slicerFastPass.js');
const { createFactEnrichmentWorker } = require('../slicer/factEnrichmentWorker.js');
const { createClawDispatcher } = require('./clawDispatcher.js');
const { createFanInCommitter } = require('./fanInCommitter.js');
const { createResponsePayloadNormalizer } = require('./responsePayloadNormalizer.js');

const HISTORY_PORT = 8812;
const CACHE_PORT = 8811;
const LOAD_ISLAND_SQL = [
  'SELECT * FROM adhesive_token',
  'WHERE facet = $facet',
  'AND port_role = $portRole',
  'AND adhesive_ids.server_id = $serverId',
  'ORDER BY island_state ASC',
  'LIMIT 16;'
].join(' ');

function isRawIntakeV2Enabled(raw) {
  const value = String(raw == null ? '' : raw).trim().toLowerCase();
  return value === 'true' || value === '1';
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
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
  return '';
}

async function loadIslandsByServerId(surrealQuery, serverId) {
  if (typeof surrealQuery !== 'function' || !serverId) return [];
  const result = await surrealQuery(LOAD_ISLAND_SQL, {
    facet: 'token_island',
    portRole: HISTORY_PORT,
    serverId: serverId
  });
  return lastSurrealRows(result).filter(function (row) {
    return row && (islandServerId(row) === serverId || row.server_id === serverId);
  }).map(cloneJson);
}

async function loadLatestTokenIsland(surrealQuery, serverId) {
  const rows = await loadIslandsByServerId(surrealQuery, serverId);
  if (!rows.length) return null;
  return cloneJson(rows[rows.length - 1]);
}

async function loadIslandInState(surrealQuery, serverId, state) {
  const rows = await loadIslandsByServerId(surrealQuery, serverId);
  const matched = rows.filter(function (row) {
    return row && row.island_state === state;
  });
  if (matched.length) return cloneJson(matched[matched.length - 1]);
  return rows.length ? cloneJson(rows[rows.length - 1]) : null;
}

function defaultSemanticLookup(fact) {
  const terms = [];
  if (fact && fact.subject) terms.push(String(fact.subject));
  if (fact && fact.text) terms.push(String(fact.text));
  return terms;
}

function defaultDictionaryLookup(fact) {
  return {
    headword: fact && fact.subject ? String(fact.subject) : '',
    sense_in_context: fact && fact.text ? String(fact.text) : ''
  };
}

function defaultGrammarLookup(fact) {
  return {
    pos_structure: 'clause',
    predicate: fact && fact.subject ? String(fact.subject) : 'stated',
    arguments: fact && fact.text ? [String(fact.text)] : []
  };
}

function createRawIntakePipeline(deps) {
  const d = deps || {};
  const enabled = d.enabled === true;
  const auditLog = d.auditLog;
  const surrealQuery = d.surrealQuery;
  const logger = d.logger;

  const intake = d.intake || (auditLog ? createRawQueryIntake({
    auditLog: auditLog,
    surrealQuery: surrealQuery,
    uuidFn: d.uuidFn,
    nowFn: d.nowFn,
    idempotencyWindowMs: d.idempotencyWindowMs
  }) : null);

  const slicer = d.slicer || (auditLog ? createSlicerFastPass({
    auditLog: auditLog,
    surrealQuery: surrealQuery,
    loadTokenIsland: d.loadRawQueuedIsland || function (serverId) {
      return loadIslandInState(surrealQuery, serverId, 'raw_queued');
    },
    uuidFn: d.sliceUuidFn || function () { return crypto.randomUUID(); },
    nowFn: d.nowFn
  }) : null);

  const enrichmentWorker = d.enrichmentWorker || (surrealQuery ? createFactEnrichmentWorker({
    surrealStore: {
      surrealQuery: surrealQuery,
      loadTokenIsland: function (serverId) {
        return loadIslandInState(surrealQuery, serverId, 'sliced_ready');
      }
    },
    semanticLookup: d.semanticLookup || defaultSemanticLookup,
    dictionaryLookup: d.dictionaryLookup || defaultDictionaryLookup,
    grammarLookup: d.grammarLookup || defaultGrammarLookup,
    logger: logger
  }) : null);

  const dispatcher = d.dispatcher || (auditLog ? createClawDispatcher({
    auditLog: auditLog,
    llmExecutor: d.llmExecutor,
    browserExecutor: d.browserExecutor,
    timeouts: d.timeouts,
    logger: logger,
    clock: d.clock
  }) : null);

  const committer = d.committer || (auditLog ? createFanInCommitter({
    auditLog: auditLog,
    historyStore: d.historyStore || { surrealQuery: surrealQuery },
    cacheStore: d.cacheStore || { surrealQuery: surrealQuery },
    payloadNormalizer: d.payloadNormalizer || createResponsePayloadNormalizer(),
    logger: logger
  }) : null);

  function snapshotStatus(serverId) {
    if (!auditLog || typeof auditLog.findByServerId !== 'function' || !serverId) return null;
    const row = auditLog.findByServerId(serverId);
    return row ? row.status : null;
  }

  async function run(input) {
    const payload = input || {};
    if (!enabled) {
      return {
        ok: false,
        skipped: true,
        usedLegacy: true,
        code: 'RAW_INTAKE_V2_DISABLED'
      };
    }
    if (!intake || !slicer || !dispatcher || !committer) {
      return {
        ok: false,
        httpStatus: 503,
        code: 'RAW_INTAKE_V2_UNCONFIGURED'
      };
    }

    const clientId = payload.clientId || payload.client_id;
    const rawQuery = payload.rawQuery || payload.query || payload.fullRequest;
    const transitions = [];

    const queued = await intake.intake({
      clientId: clientId,
      rawQuery: rawQuery
    });

    if (!queued || queued.ok !== true) {
      return Object.assign({
        usedLegacy: false,
        transitions: transitions
      }, queued || { ok: false, httpStatus: 500, code: 'intake_failed' });
    }

    if (queued.replayed) {
      return {
        ok: true,
        httpStatus: queued.httpStatus,
        code: queued.code,
        replayed: true,
        usedLegacy: false,
        serverId: queued.serverId,
        clientId: queued.clientId,
        status: queued.status,
        fullResponse: queued.fullResponse == null ? null : queued.fullResponse,
        transitions: transitions
      };
    }

    transitions.push({ stage: 'intake', status: snapshotStatus(queued.serverId) || queued.status });

    const sliced = await slicer.slice({
      serverId: queued.serverId,
      clientId: queued.clientId,
      tokenIsland: queued.tokenIsland
    });
    transitions.push({
      stage: 'slicer',
      status: snapshotStatus(queued.serverId),
      islandState: sliced && sliced.islandState ? sliced.islandState : null
    });

    if (!sliced || sliced.ok !== true) {
      const row = auditLog.findByServerId(queued.serverId);
      return {
        ok: false,
        httpStatus: 422,
        code: sliced && sliced.code ? sliced.code : 'slice_failed',
        usedLegacy: false,
        serverId: queued.serverId,
        clientId: queued.clientId,
        status: row ? row.status : 'failed',
        fullRequest: row ? row.full_request : rawQuery,
        fullResponse: row ? row.full_response : null,
        transitions: transitions
      };
    }

    let enrichmentQueued = null;
    if (enrichmentWorker && typeof enrichmentWorker.enqueueIsland === 'function') {
      enrichmentQueued = enrichmentWorker.enqueueIsland({
        serverId: sliced.serverId,
        clientId: sliced.clientId,
        tokenIsland: sliced.tokenIsland
      });
    }

    const dispatched = await dispatcher.dispatch(sliced.handoff);
    transitions.push({
      stage: 'dispatcher',
      status: snapshotStatus(queued.serverId)
    });

    if (!dispatched || dispatched.ok !== true) {
      const row = auditLog.findByServerId(queued.serverId);
      if (row && row.status !== 'failed' && typeof auditLog.completeTurn === 'function') {
        try {
          auditLog.completeTurn({
            serverId: queued.serverId,
            status: 'failed',
            fullResponse: dispatched && dispatched.code ? dispatched.code : 'dispatch_failed'
          });
        } catch (err) { /* keep original dispatch failure */ }
      }
      const failed = auditLog.findByServerId(queued.serverId);
      return {
        ok: false,
        httpStatus: 502,
        code: dispatched && dispatched.code ? dispatched.code : 'dispatch_failed',
        usedLegacy: false,
        serverId: queued.serverId,
        clientId: queued.clientId,
        status: failed ? failed.status : 'failed',
        fullRequest: failed ? failed.full_request : rawQuery,
        fullResponse: failed ? failed.full_response : null,
        transitions: transitions
      };
    }

    const committed = await committer.commit({
      serverId: dispatched.serverId,
      clientId: dispatched.clientId,
      tokenIslandId: dispatched.tokenIslandId,
      tokenIsland: sliced.tokenIsland,
      legs: dispatched.legs
    });
    transitions.push({
      stage: 'fan_in',
      status: snapshotStatus(queued.serverId)
    });

    const row = auditLog.findByServerId(queued.serverId);
    const terminal = committed && committed.status ? committed.status : (row ? row.status : 'failed');
    const httpStatus = terminal === 'failed' ? 502 : 200;

    return {
      ok: committed ? committed.ok !== false && terminal !== 'failed' : false,
      httpStatus: httpStatus,
      code: committed && committed.code ? committed.code : 'pipeline_complete',
      replayed: false,
      usedLegacy: false,
      serverId: queued.serverId,
      clientId: queued.clientId,
      tokenIslandId: sliced.tokenIslandId,
      status: terminal,
      fullRequest: row ? row.full_request : rawQuery,
      fullResponse: row ? row.full_response : (committed ? committed.fullResponse : null),
      historyCommitted: committed ? committed.historyCommitted === true : false,
      cacheCommitted: committed ? committed.cacheCommitted === true : false,
      historyPort: HISTORY_PORT,
      cachePort: CACHE_PORT,
      tokenIsland: committed && committed.tokenIsland ? committed.tokenIsland : sliced.tokenIsland,
      legs: dispatched.legs,
      enrichmentQueued: Boolean(enrichmentQueued),
      enrichmentSettled: enrichmentQueued && enrichmentQueued.settled ? enrichmentQueued.settled : null,
      transitions: transitions
    };
  }

  async function drainEnrichment() {
    if (enrichmentWorker && typeof enrichmentWorker.drain === 'function') {
      return enrichmentWorker.drain();
    }
    return [];
  }

  return {
    enabled: enabled,
    run: run,
    drainEnrichment: drainEnrichment,
    intake: intake,
    slicer: slicer,
    enrichmentWorker: enrichmentWorker,
    dispatcher: dispatcher,
    committer: committer
  };
}

module.exports = {
  HISTORY_PORT: HISTORY_PORT,
  CACHE_PORT: CACHE_PORT,
  isRawIntakeV2Enabled: isRawIntakeV2Enabled,
  loadLatestTokenIsland: loadLatestTokenIsland,
  loadIslandInState: loadIslandInState,
  createRawIntakePipeline: createRawIntakePipeline
};
