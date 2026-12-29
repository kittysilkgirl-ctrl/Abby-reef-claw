'use strict';

const { loadDisplayedSubjectFactRows } = require('./displayed_facts.js');

const GRAVITY_ORDER = ['PINNED', 'DURABLE', 'EPHEMERAL', 'SESSION'];
const PINNED_FACT_CAP = 16;
const LEDGER_JOB_LIMIT = 10;
const LEDGER_TURN_LIMIT = 16;
const FACT_TOKEN_CAP = 900;

function clip(text, maxLen) {
  const s = String(text || '');
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 1)).trim() + '…';
}

function utcDayStamp(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function gravityRank(value) {
  const token = String(value || '').trim().toUpperCase();
  const idx = GRAVITY_ORDER.indexOf(token);
  return idx === -1 ? GRAVITY_ORDER.length : idx;
}

function factsFromRows(rows) {
  const out = [];
  const seen = {};
  (Array.isArray(rows) ? rows : []).forEach(function (row) {
    if (!row || typeof row !== 'object') return;
    if (row.quarantined === true) return;
    const subject = String(row.subject || '').trim();
    const facts = Array.isArray(row.facts) ? row.facts : [];
    const gravity = String(row.gravity || row.tier || '').trim().toUpperCase();
    facts.forEach(function (fact) {
      const line = subject ? (subject + ': ' + fact) : String(fact || '');
      const key = line.toLowerCase();
      if (!line || seen[key]) return;
      seen[key] = true;
      out.push({ line: clip(line, 280), gravity: gravity || 'DURABLE' });
    });
    if (!facts.length && subject) {
      const key = subject.toLowerCase();
      if (!seen[key]) {
        seen[key] = true;
        out.push({ line: clip(subject, 280), gravity: gravity || 'DURABLE' });
      }
    }
  });
  return out;
}

function capFactLines(items, cap) {
  const out = [];
  let used = 0;
  (Array.isArray(items) ? items : []).forEach(function (item) {
    const line = typeof item === 'string' ? item : String((item && item.line) || '');
    if (!line) return;
    if (used + line.length > cap && out.length) return;
    out.push(line);
    used += line.length + 1;
  });
  return out;
}

function keywordTokens(query) {
  return String(query || '').toLowerCase().match(/[a-z0-9][a-z0-9._-]{2,}/g) || [];
}

function rowMatchesQuery(row, tokens) {
  if (!tokens.length) return false;
  const hay = [
    row && row.subject,
    row && row.searchText,
    Array.isArray(row && row.facts) ? row.facts.join(' ') : '',
    Array.isArray(row && row.keywords) ? row.keywords.join(' ') : ''
  ].join(' ').toLowerCase();
  return tokens.some(function (tok) { return hay.indexOf(tok) !== -1; });
}

function lastSurrealRows(stmts) {
  const last = stmts && stmts.length ? stmts[stmts.length - 1] : null;
  if (last && Array.isArray(last.result)) return last.result;
  if (Array.isArray(last)) return last;
  return [];
}

function formatRuntimeStateBlock(state) {
  const s = state || {};
  const compute = s.compute || {};
  const storage = s.storage || {};
  const legs = Array.isArray(s.legs) ? s.legs : [];
  return [
    'RUNTIME_STATE (factual snapshot; not a permission to act):',
    '- Attached Compute: comfy-render-1 (RTX PRO 6000 Blackwell, 96 GB VRAM over Tailscale) is ComfyUI-only.',
    '- Writer and Qwen host: colab-qwen-g4 runs qwen4-35b-a3b or HemmingwayAI/Hemmingway-1.5, never both at once.',
    '- GPU power: ' + String(compute.gcp_status || 'UNKNOWN') + '; lifecycle: ' + String(compute.lifecycle_state || 'UNKNOWN') + '; online: ' + String(compute.online === true) + '.',
    '- Queue running: ' + String(compute.queue_running == null ? 'unknown' : compute.queue_running) + '; pending: ' + String(compute.queue_pending == null ? 'unknown' : compute.queue_pending) + '.',
    '- Pipelines: T2V, I2V, Image, Draft/Master via abby-edge /api/render/* only.',
    '- Cache (8811) health: ' + String(storage.cacheStatus || 'unknown') + '; records: ' + String(storage.cacheCount == null ? 'unknown' : storage.cacheCount) + '.',
    '- History (8812) health: ' + String(storage.historyStatus || 'unknown') + '; records: ' + String(storage.historyCount == null ? 'unknown' : storage.historyCount) + '.',
    '- Surreal bind: ' + String(storage.surrealBind || 'configured') + '; bind health: ' + String(storage.bindStatus || 'unknown') + '.',
    '- Drive Asset Sink: Abby Reef — Assets; scope drive.file; configured: ' + String(storage.driveConfigured === true) + '.',
    '- Active model legs: ' + (legs.length ? legs.join(', ') : 'Gemini, Qwen, Grok, Browser') + '.',
    '- ledger_status: ' + String(s.ledger_status || 'unknown') + '.',
    '- Capability boundary: Abby sees this RUNTIME_STATE, shapedFactList, and TODAY_LEDGER. Renders, Drive writes, GPU wake/sleep, and live search run only when /ARC01 or abby-edge routes trigger them.'
  ].join('\n');
}

function formatTodayLedgerBlock(ledger) {
  const l = ledger || {};
  const jobs = Array.isArray(l.jobs) ? l.jobs : [];
  const turns = Array.isArray(l.turns) ? l.turns : [];
  const lines = [
    'TODAY_LEDGER:',
    '- ledger_status: ' + String(l.ledger_status || 'unknown') + '.',
    '- utc_day: ' + String(l.utcDay || '') + '.'
  ];
  if (l.ledger_status === 'unavailable') {
    lines.push('- History is unreachable. Do not assume zero requests happened today.');
    return lines.join('\n');
  }
  lines.push('- Jobs today (newest first, max 10):');
  if (!jobs.length) lines.push('  - none recorded');
  jobs.forEach(function (job) {
    lines.push('  - job_id=' + String(job.job_id || '') +
      ' mode=' + String(job.mode || '') +
      ' status=' + String(job.status || '') +
      ' seed=' + String(job.seed == null ? '' : job.seed) +
      ' created_at=' + String(job.created_at || '') +
      (job.driveUri ? (' drive=' + job.driveUri) : ''));
  });
  lines.push('- Recent session turns (chronological):');
  if (!turns.length) lines.push('  - none recorded');
  turns.forEach(function (turn) {
    const reply = clip(turn.replyPreview || turn.preview || '', 240);
    lines.push('  - ' + String(turn.created_at || '') + ' ' + String(turn.route || '') + ': ' + clip(turn.query || '', 400) + (reply ? (' | reply: ' + reply) : ''));
  });
  return lines.join('\n');
}

function injectRuntimeContext(prompt, blocks) {
  const b = blocks || {};
  const parts = [];
  if (b.runtimeState) parts.push(b.runtimeState);
  if (b.todayLedger) parts.push(b.todayLedger);
  if (b.sessionHistory) parts.push(b.sessionHistory);
  if (b.latestSessionFacts) parts.push(b.latestSessionFacts);
  if (b.shapedFacts) parts.push(b.shapedFacts);
  const body = String(prompt || '');
  if (!parts.length) return body;
  if (body.indexOf('RUNTIME_STATE (factual snapshot') !== -1) return body;
  return parts.join('\n\n') + '\n\n' + body;
}

function createRuntimeAwareness(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const nowFn = typeof d.nowFn === 'function' ? d.nowFn : Date.now;
  const surrealQuery = d.surrealQuery;
  const logFn = typeof d.logFn === 'function' ? d.logFn : function () {};
  const getComfyStatus = d.getComfyStatus;
  const getDriveConfigured = typeof d.getDriveConfigured === 'function' ? d.getDriveConfigured : function () { return false; };
  const loadActiveSubjectFacts = typeof d.loadActiveSubjectFacts === 'function' ? d.loadActiveSubjectFacts : null;

  async function probeSurreal(label) {
    if (typeof surrealQuery !== 'function' || !cfg.surrealPass) {
      return { status: 'unconfigured', count: null };
    }
    try {
      const stmts = await surrealQuery(
        'SELECT count() AS n FROM adhesive_token WHERE portRole = $port GROUP ALL;',
        { port: label === 'history' ? 8812 : 8811 }
      );
      const rows = lastSurrealRows(stmts);
      const n = rows[0] && (rows[0].n != null ? rows[0].n : rows[0].count);
      return { status: 'ok', count: Number.isFinite(Number(n)) ? Number(n) : rows.length };
    } catch (e) {
      try {
        const stmts = await surrealQuery('SELECT id FROM adhesive_token LIMIT 1;', {});
        lastSurrealRows(stmts);
        return { status: 'ok', count: null };
      } catch (e2) {
        return { status: 'unavailable', count: null };
      }
    }
  }

  async function retrieveShapedFacts(query) {
    const tokens = keywordTokens(query);
    let retrievalMode = 'matched';
    let rows = [];
    if ((typeof surrealQuery === 'function' && cfg.surrealPass) || loadActiveSubjectFacts) {
      try {
        rows = await loadDisplayedSubjectFactRows({
          cfg: cfg,
          surrealQuery: surrealQuery,
          loadActiveSubjectFacts: loadActiveSubjectFacts,
          queryText: query
        });
      } catch (e) {
        rows = [];
      }
    }
    const matchedRows = rows.filter(function (row) { return rowMatchesQuery(row, tokens); });
    let facts = factsFromRows(matchedRows);
    if (!facts.length) {
      retrievalMode = 'pinned_fallback';
      const pinned = rows.filter(function (row) {
        const g = String((row && (row.gravity || row.tier)) || '').toUpperCase();
        return g === 'PINNED' || (!g && row && row.facet === 'subject_fact');
      }).sort(function (a, b) {
        return gravityRank(a && (a.gravity || a.tier)) - gravityRank(b && (b.gravity || b.tier));
      });
      facts = factsFromRows(pinned.length ? pinned : rows).sort(function (a, b) {
        return gravityRank(a.gravity) - gravityRank(b.gravity);
      }).slice(0, PINNED_FACT_CAP);
    }
    const shapedFactList = capFactLines(facts, FACT_TOKEN_CAP);
    logFn({
      msg: 'reef.shaped_facts',
      shapedFactListLength: shapedFactList.length,
      retrievalMode: retrievalMode
    });
    return { shapedFactList: shapedFactList, retrievalMode: retrievalMode };
  }

  async function hydrateTodayLedger(sessionHint) {
    const utcDay = utcDayStamp(nowFn());
    if (typeof surrealQuery !== 'function' || !cfg.surrealPass) {
      return { ledger_status: 'unavailable', utcDay: utcDay, jobs: [], turns: [] };
    }
    try {
      const jobStmts = await surrealQuery(
        'SELECT correlationId, route, query, createdAt, committedIso, branches, mediaPointers, mode, seed, status FROM adhesive_token WHERE facet = $facet AND portRole = 8812 ORDER BY committedIso DESC LIMIT 40;',
        { facet: 'history' }
      );
      const turnStmts = await surrealQuery(
        'SELECT correlationId, route, query, createdAt, committedIso, preview, replyPreview, sessionId FROM adhesive_token WHERE facet = $facet AND portRole = 8812 ORDER BY committedIso DESC LIMIT 40;',
        { facet: 'history' }
      );
      const jobRows = lastSurrealRows(jobStmts);
      const turnRows = lastSurrealRows(turnStmts);
      const jobs = jobRows.filter(function (row) {
        const stamp = String((row && (row.committedIso || row.createdAt)) || '');
        return stamp.slice(0, 10) === utcDay;
      }).slice(0, LEDGER_JOB_LIMIT).map(function (row) {
        const media = Array.isArray(row.mediaPointers) ? row.mediaPointers[0] : null;
        return {
          job_id: String(row.correlationId || row.id || ''),
          mode: String(row.mode || row.route || ''),
          status: String(row.status || 'committed'),
          seed: row.seed == null ? '' : row.seed,
          created_at: String(row.committedIso || row.createdAt || ''),
          driveUri: media && media.driveUri ? String(media.driveUri) : ''
        };
      });
      const turns = turnRows.slice(0, LEDGER_TURN_LIMIT).reverse().map(function (row) {
        return {
          created_at: String(row.committedIso || row.createdAt || ''),
          route: String(row.route || ''),
          query: String(row.query || ''),
          preview: String(row.preview || row.replyPreview || ''),
          replyPreview: String(row.replyPreview || row.preview || ''),
          sessionId: String(row.sessionId || '')
        };
      });
      return { ledger_status: 'ok', utcDay: utcDay, jobs: jobs, turns: turns };
    } catch (e) {
      return { ledger_status: 'unavailable', utcDay: utcDay, jobs: [], turns: [] };
    }
  }

  async function buildRuntimeState() {
    let compute = {
      online: false,
      gcp_status: 'UNKNOWN',
      lifecycle_state: 'UNKNOWN',
      queue_running: null,
      queue_pending: null
    };
    if (typeof getComfyStatus === 'function') {
      try {
        const snap = await getComfyStatus();
        compute = Object.assign(compute, snap || {});
      } catch (e) {}
    }
    const cache = await probeSurreal('cache');
    const history = await probeSurreal('history');
    const bind = history.status === 'ok' || cache.status === 'ok'
      ? { status: 'ok' }
      : { status: history.status === 'unconfigured' ? 'unconfigured' : 'unavailable' };
    return {
      compute: compute,
      storage: {
        cacheStatus: cache.status,
        cacheCount: cache.count,
        historyStatus: history.status,
        historyCount: history.count,
        bindStatus: bind.status,
        surrealBind: cfg.surrealRpcUrl ? 'configured' : 'unset',
        driveConfigured: Boolean(getDriveConfigured())
      },
      legs: ['Gemini', 'Qwen', 'Grok', 'Browser']
    };
  }

  async function assembleTurnContext(args) {
    const a = args || {};
    const runtime = await buildRuntimeState();
    const ledger = await hydrateTodayLedger(a.sessionHint || '');
    runtime.ledger_status = ledger.ledger_status;
    const retrieval = await retrieveShapedFacts(a.query || '');
    return {
      runtimeState: runtime,
      todayLedger: ledger,
      shapedFactList: retrieval.shapedFactList,
      retrievalMode: retrieval.retrievalMode,
      runtimeBlock: formatRuntimeStateBlock(runtime),
      ledgerBlock: formatTodayLedgerBlock(ledger)
    };
  }

  return {
    retrieveShapedFacts: retrieveShapedFacts,
    hydrateTodayLedger: hydrateTodayLedger,
    buildRuntimeState: buildRuntimeState,
    assembleTurnContext: assembleTurnContext
  };
}

module.exports = {
  GRAVITY_ORDER: GRAVITY_ORDER,
  PINNED_FACT_CAP: PINNED_FACT_CAP,
  LEDGER_JOB_LIMIT: LEDGER_JOB_LIMIT,
  LEDGER_TURN_LIMIT: LEDGER_TURN_LIMIT,
  factsFromRows: factsFromRows,
  formatRuntimeStateBlock: formatRuntimeStateBlock,
  formatTodayLedgerBlock: formatTodayLedgerBlock,
  injectRuntimeContext: injectRuntimeContext,
  createRuntimeAwareness: createRuntimeAwareness
};
