#!/usr/bin/env node
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createReefSlicer } = require('../abby-edge/reef_slicer.js');
const { createReefHydrator } = require('../abby-edge/reef_hydrator.js');

const MARKER = 'd082-e2e';
const CLEANUP_SQL = 'SELECT id FROM adhesive_token WHERE marker = $marker OR (correlationId != NONE AND correlationId != NULL AND string::starts_with(type::string(correlationId), $marker)) OR (sessionId != NONE AND sessionId != NULL AND string::starts_with(type::string(sessionId), $marker));';

function parseArgs(argv) {
  return { cleanup: argv.indexOf('--cleanup') !== -1 };
}

function loadEnvFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return;
  const text = fs.readFileSync(filePath, 'utf8');
  text.split(/\r?\n/).forEach(function (line) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) return;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  });
}

function loadRuntimeEnv() {
  ['/etc/abby-edge.env', '/etc/abby-reef/.env', '/etc/abby-reef/surrealdb.env'].forEach(loadEnvFile);
}

function surrealConfig() {
  const bind = process.env.SURREAL_BIND || '127.0.0.1:8000';
  return {
    rpcUrl: process.env.SURREAL_RPC_URL || ('http://' + bind + '/rpc'),
    ns: process.env.SURREAL_NS || 'abby_reef',
    db: process.env.SURREAL_DB || 'reef',
    user: process.env.SURREAL_USER || 'root',
    pass: process.env.SURREAL_PASS || ''
  };
}

function lastRows(statements) {
  if (!Array.isArray(statements) || !statements.length) return [];
  const last = statements[statements.length - 1];
  if (last && Array.isArray(last.result)) return last.result;
  return [];
}

function sanitizeSurrealDetail(value, cfg) {
  let text = '';
  if (value == null) text = '';
  else if (typeof value === 'string') text = value;
  else {
    try { text = JSON.stringify(value); } catch (e) { text = String(value); }
  }
  if (cfg && cfg.pass) text = text.split(String(cfg.pass)).join('[redacted]');
  if (cfg && cfg.user && cfg.pass) {
    const basic = Buffer.from(String(cfg.user) + ':' + String(cfg.pass)).toString('base64');
    if (basic) text = text.split(basic).join('[redacted]');
  }
  text = text.replace(/Basic\s+[A-Za-z0-9+/=]+/gi, 'Basic [redacted]');
  text = text.replace(/(pass(word)?|secret|token|authorization)\s*[:=]\s*\S+/gi, '$1=[redacted]');
  return text.replace(/\s+/g, ' ').trim().slice(0, 240);
}

function surrealFailure(code, detail, cfg) {
  const clean = sanitizeSurrealDetail(detail, cfg);
  return new Error(clean ? (code + ':' + clean) : code);
}

async function surrealQuery(cfg, sqlText, vars) {
  if (!cfg.pass) throw new Error('surreal_unconfigured');
  const auth = Buffer.from(cfg.user + ':' + cfg.pass).toString('base64');
  const scopedSql = 'USE NS ' + cfg.ns + ' DB ' + cfg.db + ';\n' + sqlText;
  const r = await fetch(cfg.rpcUrl, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + auth,
      'Surreal-NS': cfg.ns,
      'Surreal-DB': cfg.db,
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ id: 1, method: 'query', params: [scopedSql, vars || {}] })
  });
  if (!r.ok) throw new Error('surreal_http_' + r.status);
  const rpcData = await r.json();
  if (rpcData && rpcData.error) {
    throw surrealFailure('surreal_rpc_error', rpcData.error.message || rpcData.error.detail || rpcData.error, cfg);
  }
  const statements = Array.isArray(rpcData)
    ? rpcData
    : (rpcData && Array.isArray(rpcData.result) ? rpcData.result : []);
  const bad = statements.find(function (s) { return s && s.status && s.status !== 'OK'; });
  if (bad) throw surrealFailure('surreal_statement_failed', bad.result || bad.detail || bad, cfg);
  return statements;
}

async function writeHistory(cfg, sessionId, query, reply) {
  const doc = {
    facet: 'history',
    portRole: 8812,
    sequence: 1,
    correlationId: MARKER + '-' + sessionId,
    sessionId: sessionId,
    query: query,
    replyPreview: reply,
    searchText: query,
    committedAt: new Date().toISOString(),
    marker: MARKER
  };
  const stmts = await surrealQuery(cfg, 'CREATE adhesive_token CONTENT $doc;', { doc: doc });
  const rec = lastRows(stmts)[0] || {};
  return rec.id ? String(rec.id) : '';
}

async function cleanup(cfg) {
  const stmts = await surrealQuery(cfg, CLEANUP_SQL, { marker: MARKER });
  const rows = lastRows(stmts);
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i] && rows[i].id) await surrealQuery(cfg, 'DELETE $id;', { id: rows[i].id });
  }
  return rows.length;
}

function packText(pack) {
  return JSON.stringify(pack || {});
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  loadRuntimeEnv();
  const cfg = surrealConfig();
  if (!cfg.pass) {
    console.log(JSON.stringify({ ok: false, error: 'surreal_unconfigured' }));
    process.exit(1);
  }

  if (args.cleanup) {
    const removed = await cleanup(cfg);
    console.log(JSON.stringify({ ok: true, cleanup: true, removed: removed }));
    return;
  }

  await cleanup(cfg);

  const slicer = createReefSlicer({
    cfg: { slicerTimeoutMs: 1500 },
    surrealQuery: function (sql, vars) { return surrealQuery(cfg, sql, vars); },
    invokeGeminiCall: async function () { return { ok: false, error: 'e2e_deterministic' }; },
    invokeGrokCall: async function () { return { ok: false, error: 'e2e_deterministic' }; }
  });
  const hydrator = createReefHydrator({
    cfg: { hydratorTokenBudget: 1200 },
    surrealQuery: function (sql, vars) { return surrealQuery(cfg, sql, vars); }
  });

  const sessionA = MARKER + '-session-a';
  const sessionB = MARKER + '-session-b';
  const sessionC = MARKER + '-session-c';

  const queryA = 'Our group size is 6 and the budget is £45. Rain backup is the village hall.';
  const replyA = 'Noted: group size 6, budget £45, rain backup village hall.';
  const historyA = await writeHistory(cfg, sessionA, queryA, replyA);
  const sliceA = await slicer.sliceAndPersist({
    query: queryA,
    reply: replyA,
    sessionId: sessionA,
    historyId: historyA,
    correlationId: MARKER + '-a'
  });

  const queryB = 'Update: the group size is now 8.';
  const replyB = 'Updated group size to 8.';
  const historyB = await writeHistory(cfg, sessionB, queryB, replyB);
  const sliceB = await slicer.sliceAndPersist({
    query: queryB,
    reply: replyB,
    sessionId: sessionB,
    historyId: historyB,
    correlationId: MARKER + '-b'
  });

  const queryC = 'What is the current group size and budget, and what is the rain backup?';
  await writeHistory(cfg, sessionC, queryC, 'Checking Reef memory.');
  const pack = await hydrator.hydrateTurn({ sessionId: sessionC, query: queryC });
  const text = packText(pack) + '\n' + String(pack.block || '');
  const currentFactsText = JSON.stringify(pack.facts || []);

  const recalledUpdated = /group size is 8/i.test(currentFactsText) || /group size is 8/i.test(text);
  const staleBleed = /group size is 6/i.test(currentFactsText);
  const unverifiedBleed = /\bunverified\b/i.test(currentFactsText);
  const budgetKept = /£45/.test(text);
  const rainKept = /village hall/i.test(text);
  const connectedHistory = Array.isArray(pack.connectedHistory) && pack.connectedHistory.length > 0;
  const superseded = (sliceB.superseded || []).length > 0;

  const receipt = {
    ok: Boolean(recalledUpdated && !staleBleed && !unverifiedBleed && budgetKept && rainKept && connectedHistory && superseded),
    sessionA: { historyId: historyA, written: (sliceA.written || []).length, links: (sliceA.links || []).length },
    sessionB: { historyId: historyB, written: (sliceB.written || []).length, superseded: sliceB.superseded || [] },
    sessionC: {
      retrievalMode: pack.retrievalMode,
      factCount: (pack.facts || []).length,
      connectedTopicCount: (pack.connectedTopics || []).length,
      connectedHistoryCount: (pack.connectedHistory || []).length,
      recalledUpdated: recalledUpdated,
      staleBleed: staleBleed,
      unverifiedBleed: unverifiedBleed,
      budgetKept: budgetKept,
      rainKept: rainKept
    }
  };
  console.log(JSON.stringify(receipt, null, 2));
  if (!receipt.ok) process.exit(1);
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isDirect) {
  main().catch(function (err) {
    console.log(JSON.stringify({ ok: false, error: String((err && err.message) || err).slice(0, 400) }));
    process.exit(1);
  });
}

export { parseArgs, MARKER, CLEANUP_SQL, sanitizeSurrealDetail };
