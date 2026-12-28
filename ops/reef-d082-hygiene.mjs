#!/usr/bin/env node
'use strict';

import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_BACKUP_DIR = '/tmp';
const BACKUP_FILENAME = 'reef-backup-pre-d082.json';
const BACKUP_PATH = DEFAULT_BACKUP_DIR + '/' + BACKUP_FILENAME;
const POISON_IDS = [
  'adhesive_token:88dk3v943opsoky9x39l',
  'adhesive_token:4yogrv8s9s99pxh7uf0e'
];
const SMOKE_MARKERS = ['pr14-smoke', 'pr15-smoke', 'pr16-smoke', 'spirelight walk'];
const INDEX_STATEMENTS = [
  'DEFINE INDEX IF NOT EXISTS idx_subject_key ON TABLE adhesive_token FIELDS subjectKey;',
  'DEFINE INDEX IF NOT EXISTS idx_gravity ON TABLE adhesive_token FIELDS gravity;',
  'DEFINE INDEX IF NOT EXISTS idx_superseded ON TABLE adhesive_token FIELDS superseded;',
  'DEFINE INDEX IF NOT EXISTS idx_session ON TABLE adhesive_token FIELDS sessionId;',
  'DEFINE TABLE IF NOT EXISTS supersedes TYPE RELATION IN adhesive_token OUT adhesive_token;',
  'DEFINE TABLE IF NOT EXISTS adheres_to TYPE RELATION IN adhesive_token OUT adhesive_token;'
];

function parseArgs(argv) {
  return {
    dryRun: argv.indexOf('--dry-run') !== -1,
    writeBackup: argv.indexOf('--write-backup') !== -1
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

function backupStamp(now) {
  return String(now || new Date().toISOString()).replace(/[:.]/g, '-');
}

function resolveBackupDir(opts) {
  const options = opts || {};
  if (options.backupDir && String(options.backupDir).trim()) return String(options.backupDir).trim();
  const envDir = process.env.REEF_BACKUP_DIR;
  if (envDir && String(envDir).trim()) return String(envDir).trim();
  return DEFAULT_BACKUP_DIR;
}

function resolveBackupPath(opts) {
  const options = opts || {};
  if (options.primaryPath && String(options.primaryPath).trim()) return String(options.primaryPath).trim();
  return path.join(resolveBackupDir(options), BACKUP_FILENAME);
}

function resolveBackupTarget(opts) {
  const options = opts || {};
  const primary = resolveBackupPath(options);
  const exists = fs.existsSync(primary);
  if (options.dryRun && exists && !options.writeBackup) {
    return { path: primary, write: false, preserved: true, sibling: false };
  }
  if (exists) {
    const dir = path.dirname(primary);
    const base = path.basename(primary, '.json');
    return {
      path: path.join(dir, base + '.' + backupStamp(options.now) + '.json'),
      write: true,
      preserved: true,
      sibling: true
    };
  }
  return { path: primary, write: true, preserved: false, sibling: false };
}

async function exportBackup(rows, backupPath, opts) {
  const primary = resolveBackupPath(opts);
  const target = backupPath || primary;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (fs.existsSync(target) && target === primary) {
    throw new Error('backup_exists');
  }
  fs.writeFileSync(target, JSON.stringify({ exportedAt: new Date().toISOString(), count: rows.length, rows: rows }, null, 2));
  const st = fs.statSync(target);
  if (!st || !st.size) throw new Error('backup_empty');
  return { path: target, bytes: st.size, count: rows.length };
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
  const backupPlan = resolveBackupTarget({ dryRun: args.dryRun, writeBackup: args.writeBackup });
  let backup;
  if (backupPlan.write) {
    backup = await exportBackup(rows, backupPlan.path);
  } else {
    const st = fs.statSync(backupPlan.path);
    if (!st || !st.size) throw new Error('backup_empty');
    backup = { path: backupPlan.path, bytes: st.size, count: rows.length, preserved: true };
  }
  if (!backup || !backup.path || !fs.existsSync(backup.path) || fs.statSync(backup.path).size <= 0) {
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
        cfg,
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
    console.log(JSON.stringify({ ok: false, error: String((err && err.message) || err).slice(0, 400) }));
    process.exit(1);
  });
}

export {
  BACKUP_PATH,
  BACKUP_FILENAME,
  DEFAULT_BACKUP_DIR,
  POISON_IDS,
  SMOKE_MARKERS,
  INDEX_STATEMENTS,
  classify,
  isFacetNull,
  isPoison,
  isSmoke,
  isUnverifiedFact,
  isSeedRow,
  parseArgs,
  resolveBackupDir,
  resolveBackupPath,
  resolveBackupTarget,
  sanitizeSurrealDetail
};
