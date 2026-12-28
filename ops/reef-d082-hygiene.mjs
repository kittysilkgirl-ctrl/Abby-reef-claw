#!/usr/bin/env node
'use strict';

import fs from 'node:fs';
import path from 'node:path';

const BACKUP_PATH = '/tmp/reef-backup-pre-d082.json';
const POISON_IDS = [
  'adhesive_token:88dk3v943opsoky9x39l',
  'adhesive_token:4yogrv8s9s99pxh7uf0e'
];
const SMOKE_MARKERS = ['pr14-smoke', 'pr15-smoke', 'pr16-smoke', 'spirelight walk'];
const INDEX_STATEMENTS = [
  'DEFINE INDEX IF NOT EXISTS idx_subject_key ON TABLE adhesive_token FIELDS subjectKey;',
  'DEFINE INDEX IF NOT EXISTS idx_gravity ON TABLE adhesive_token FIELDS gravity;',
  'DEFINE INDEX IF NOT EXISTS idx_superseded ON TABLE adhesive_token FIELDS superseded;',
  'DEFINE INDEX IF NOT EXISTS idx_session ON TABLE adhesive_token FIELDS sessionId;'
];

function parseArgs(argv) {
  return {
    dryRun: argv.indexOf('--dry-run') !== -1
  };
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
  [
    '/etc/abby-edge.env',
    '/etc/abby-reef/.env',
    '/etc/abby-reef/surrealdb.env'
  ].forEach(loadEnvFile);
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
  if (rpcData && rpcData.error) throw new Error('surreal_rpc_error');
  const statements = Array.isArray(rpcData)
    ? rpcData
    : (rpcData && Array.isArray(rpcData.result) ? rpcData.result : []);
  const bad = statements.find(function (s) { return s && s.status && s.status !== 'OK'; });
  if (bad) throw new Error('surreal_statement_failed');
  return statements;
}

function rowId(row) {
  return row && row.id ? String(row.id) : '';
}

function blobOf(row) {
  return [
    rowId(row),
    row && row.subject,
    row && row.searchText,
    row && row.query,
    row && row.replyPreview,
    row && row.correlationId,
    Array.isArray(row && row.facts) ? row.facts.join(' ') : ''
  ].join(' ').toLowerCase();
}

function isFacetNull(row) {
  return !row || row.facet === undefined || row.facet === null || row.facet === '';
}

function isPoison(row) {
  return POISON_IDS.indexOf(rowId(row)) !== -1;
}

function isSmoke(row) {
  const blob = blobOf(row);
  return SMOKE_MARKERS.some(function (marker) { return blob.indexOf(marker) !== -1; });
}

function isUnverifiedFact(row) {
  if (!row || row.facet !== 'subject_fact') return false;
  return /\bunverified\b/i.test(blobOf(row)) || String(row.status || '').toLowerCase() === 'unverified';
}

function isSeedRow(row) {
  const blob = blobOf(row);
  return blob.indexOf('d068-seed-') !== -1;
}

function classify(rows) {
  const facetNull = [];
  const poison = [];
  const smoke = [];
  const unverified = [];
  const seeds = [];
  rows.forEach(function (row) {
    const id = rowId(row);
    if (!id) return;
    if (isFacetNull(row)) facetNull.push(id);
    if (isPoison(row)) poison.push(id);
    if (isSmoke(row)) smoke.push(id);
    if (isUnverifiedFact(row)) unverified.push(id);
    if (isSeedRow(row)) seeds.push(id);
  });
  const deleteIds = Array.from(new Set([].concat(facetNull, poison, smoke, unverified)));
  return { facetNull: facetNull, poison: poison, smoke: smoke, unverified: unverified, seeds: seeds, deleteIds: deleteIds };
}

async function exportBackup(rows) {
  fs.writeFileSync(BACKUP_PATH, JSON.stringify({ exportedAt: new Date().toISOString(), count: rows.length, rows: rows }, null, 2));
  const st = fs.statSync(BACKUP_PATH);
  if (!st || !st.size) throw new Error('backup_empty');
  return { path: BACKUP_PATH, bytes: st.size, count: rows.length };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  loadRuntimeEnv();
  const cfg = surrealConfig();
  if (!cfg.pass) {
    console.log(JSON.stringify({ ok: false, error: 'surreal_unconfigured' }));
    process.exit(1);
  }

  const allStmts = await surrealQuery(cfg, 'SELECT * FROM adhesive_token;', {});
  const rows = lastRows(allStmts);
  const backup = await exportBackup(rows);
  if (!fs.existsSync(BACKUP_PATH) || fs.statSync(BACKUP_PATH).size <= 0) {
    throw new Error('backup_missing');
  }

  const plan = classify(rows);
  const receipt = {
    ok: true,
    dryRun: args.dryRun,
    backup: backup,
    scanned: rows.length,
    facetNull: plan.facetNull,
    poison: plan.poison,
    smoke: plan.smoke,
    unverified: plan.unverified,
    seeds: plan.seeds,
    deleted: [],
    tagged: [],
    indexes: [],
    rebuiltIndex: false
  };

  if (!args.dryRun) {
    for (let i = 0; i < plan.deleteIds.length; i += 1) {
      await surrealQuery(cfg, 'DELETE $id;', { id: plan.deleteIds[i] });
      receipt.deleted.push(plan.deleteIds[i]);
    }
    for (let i = 0; i < plan.seeds.length; i += 1) {
      if (plan.deleteIds.indexOf(plan.seeds[i]) !== -1) continue;
      await surrealQuery(
        'UPDATE $id SET gravity = $gravity, status = $status, superseded = $superseded;',
        { id: plan.seeds[i], gravity: 'PINNED', status: 'confirmed', superseded: false }
      );
      receipt.tagged.push(plan.seeds[i]);
    }
    for (let i = 0; i < INDEX_STATEMENTS.length; i += 1) {
      await surrealQuery(cfg, INDEX_STATEMENTS[i], {});
      receipt.indexes.push(INDEX_STATEMENTS[i]);
    }
    await surrealQuery(cfg, 'REBUILD INDEX idx_reef_ft ON adhesive_token;', {});
    receipt.rebuiltIndex = true;
  }

  console.log(JSON.stringify(receipt, null, 2));
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isDirect) {
  main().catch(function (err) {
    console.log(JSON.stringify({ ok: false, error: String((err && err.message) || err).slice(0, 160) }));
    process.exit(1);
  });
}

export {
  BACKUP_PATH,
  POISON_IDS,
  SMOKE_MARKERS,
  classify,
  isFacetNull,
  isPoison,
  isSmoke,
  isUnverifiedFact,
  isSeedRow,
  parseArgs
};
