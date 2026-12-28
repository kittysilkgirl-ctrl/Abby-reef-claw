'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  quarantineTurn,
  deterministicSlice,
  normalizeSlicePayload,
  typedSubjectFactDoc,
  createReefSlicer,
  sharedKeywordCount
} = require('./reef_slicer.js');
const {
  createReefHydrator,
  formatHydrationPack
} = require('./reef_hydrator.js');

function createMemoryReef() {
  const rows = [];
  const edges = { supersedes: [], adheres_to: [] };
  let seq = 1;

  function clone(v) {
    return JSON.parse(JSON.stringify(v));
  }

  function findById(id) {
    return rows.find(function (r) { return String(r.id) === String(id); });
  }

  async function surrealQuery(sql, vars) {
    const text = String(sql || '');
    const v = vars || {};

    if (text.indexOf('CREATE adhesive_token CONTENT $doc') !== -1) {
      const doc = clone(v.doc || {});
      doc.id = 'adhesive_token:mem' + String(seq++);
      rows.push(doc);
      return [{ status: 'OK', result: [clone(doc)] }];
    }

    if (text.indexOf('UPDATE $oldId SET superseded') !== -1 || text.indexOf('UPDATE $id SET') !== -1) {
      const id = v.oldId || v.id;
      const row = findById(id);
      if (row) {
        if (v.gravity) row.gravity = v.gravity;
        if (v.status) row.status = v.status;
        if (v.superseded !== undefined) row.superseded = v.superseded;
        if (text.indexOf('superseded = true') !== -1) row.superseded = true;
        if (v.newId) row.supersededBy = v.newId;
      }
      return [{ status: 'OK', result: row ? [clone(row)] : [] }];
    }

    if (text.indexOf('RELATE $fromId->') !== -1) {
      const table = text.indexOf('supersedes') !== -1 ? 'supersedes' : 'adheres_to';
      const exists = edges[table].some(function (e) {
        return e.in === v.fromId && e.out === v.toId;
      });
      if (!exists) edges[table].push({ in: v.fromId, out: v.toId });
      return [{ status: 'OK', result: [{ id: table + ':edge' }] }];
    }

    if (text.indexOf('SELECT id FROM supersedes') !== -1 || text.indexOf('SELECT id FROM adheres_to') !== -1) {
      const table = text.indexOf('supersedes') !== -1 ? 'supersedes' : 'adheres_to';
      const hits = edges[table].filter(function (e) {
        return e.in === v.fromId && e.out === v.toId;
      }).map(function (e, i) { return { id: table + ':' + i }; });
      return [{ status: 'OK', result: hits }];
    }

    if (text.indexOf('SELECT in, out FROM supersedes') !== -1) {
      return [{ status: 'OK', result: edges.supersedes.map(function (e) { return { in: e.in, out: e.out }; }) }];
    }

    if (text.indexOf('->adheres_to->') !== -1) {
      const hits = edges.adheres_to.filter(function (e) { return e.in === v.id; }).map(function (e) {
        return findById(e.out);
      }).filter(Boolean).map(clone);
      return [{ status: 'OK', result: hits }];
    }

    if (text.indexOf('<-adheres_to<-') !== -1) {
      const hits = edges.adheres_to.filter(function (e) { return e.out === v.id; }).map(function (e) {
        return findById(e.in);
      }).filter(Boolean).map(clone);
      return [{ status: 'OK', result: hits }];
    }

    if (text.indexOf('facet = $facet AND portRole = 8812 AND sessionId') !== -1) {
      const hits = rows.filter(function (r) {
        return r.facet === 'history' && Number(r.portRole) === 8812 && r.sessionId === v.sessionId;
      }).map(clone);
      return [{ status: 'OK', result: hits }];
    }

    if (text.indexOf('searchText @@') !== -1) {
      const q = String(v.q || '').toLowerCase();
      const tokens = q.split(/\s+/).filter(function (t) { return t.length >= 3; });
      const hits = rows.filter(function (r) {
        if (r.facet !== 'subject_fact') return false;
        const blob = String(r.searchText || '').toLowerCase();
        return tokens.some(function (t) { return blob.indexOf(t) !== -1; });
      }).map(function (r) {
        const copy = clone(r);
        copy.score = 1;
        return copy;
      });
      return [{ status: 'OK', result: hits }];
    }

    if (text.indexOf('subjectKey = $subjectKey') !== -1) {
      const hits = rows.filter(function (r) {
        return r.facet === 'subject_fact' && r.subjectKey === v.subjectKey && r.superseded !== true;
      }).map(clone);
      return [{ status: 'OK', result: hits }];
    }

    if (text.indexOf('gravity = $gravity') !== -1) {
      const hits = rows.filter(function (r) {
        return r.facet === 'subject_fact' && r.gravity === v.gravity;
      }).map(clone);
      return [{ status: 'OK', result: hits }];
    }

    if (text.indexOf('id = $historyId OR historyId = $historyId') !== -1) {
      const hits = rows.filter(function (r) {
        return r.facet === 'history' && (r.id === v.historyId || r.historyId === v.historyId);
      }).map(clone);
      return [{ status: 'OK', result: hits }];
    }

    if (text.indexOf('WHERE facet = $facet AND (superseded IS NONE OR superseded = false)') !== -1) {
      const supersededOut = {};
      edges.supersedes.forEach(function (e) { supersededOut[String(e.out)] = true; });
      let hits = rows.filter(function (r) {
        if (r.facet !== 'subject_fact' || r.superseded === true) return false;
        if (supersededOut[String(r.id)]) return false;
        if (Array.isArray(v.subjectKeys) && v.subjectKeys.length) {
          if (v.subjectKeys.indexOf(r.subjectKey) === -1) return false;
        }
        if (v.serverId) {
          const server = String(r.serverId || r.server_id || r.correlationId || '');
          if (server !== String(v.serverId)) return false;
        }
        if (v.clientId) {
          const client = String(r.clientId || r.client_id || '');
          if (client !== String(v.clientId)) return false;
        }
        if (v.sessionId && String(r.sessionId || '') !== String(v.sessionId)) return false;
        return true;
      }).map(clone);
      hits.sort(function (a, b) {
        const tb = Date.parse(b.updatedAt || b.committedAt || b.createdAt || '') || 0;
        const ta = Date.parse(a.updatedAt || a.committedAt || a.createdAt || '') || 0;
        return tb - ta;
      });
      const limitMatch = text.match(/LIMIT\s+(\d+)/i);
      const limit = limitMatch ? Number(limitMatch[1]) : (Number(v.limit) || hits.length);
      if (Number.isFinite(limit) && limit > 0) hits = hits.slice(0, limit);
      return [{ status: 'OK', result: hits }];
    }

    if (text.indexOf('SELECT * FROM adhesive_token') !== -1) {
      return [{ status: 'OK', result: rows.map(clone) }];
    }

    return [{ status: 'OK', result: [] }];
  }

  return { rows: rows, edges: edges, surrealQuery: surrealQuery };
}

describe('D-084 / Jira D-082 reef slicer quarantine', function () {
  it('never saves questions, Unverified replies, boilerplate, or smoke tests', function () {
    assert.strictEqual(quarantineTurn({ query: 'What is the group size?', reply: 'Unknown.' }).skip, true);
    assert.strictEqual(quarantineTurn({ query: 'Our group size is 8.', reply: 'Unverified: I cannot confirm that.' }).reason, 'unverified');
    assert.strictEqual(quarantineTurn({ query: 'DIRECTIVES: keep the reef clean', reply: 'ok' }).reason, 'boilerplate');
    assert.strictEqual(quarantineTurn({ query: 'CR WORKFLOW start', reply: 'draft' }).reason, 'boilerplate');
    assert.strictEqual(quarantineTurn({ query: 'pr15-smoke ping', reply: 'pong' }).reason, 'smoke_test');
    assert.strictEqual(quarantineTurn({ query: 'Meet at Spirelight Walk', reply: 'ok' }).reason, 'smoke_test');
    assert.strictEqual(quarantineTurn({ query: 'Our group size is 8.', reply: 'Saved.' }).skip, false);
  });

  it('writes typed confirmed fields from structured slicing', function () {
    const sliced = deterministicSlice('Our group size is 6 and the budget is £45.', 'Noted.');
    assert.ok(sliced.some(function (f) { return f.subjectKey === 'group_size'; }));
    assert.ok(sliced.some(function (f) { return f.subjectKey === 'budget'; }));
    const doc = typedSubjectFactDoc(sliced[0], { sessionId: 'sess-a', historyId: 'adhesive_token:h1' });
    assert.strictEqual(doc.facet, 'subject_fact');
    assert.strictEqual(doc.status, 'confirmed');
    assert.strictEqual(doc.superseded, false);
    assert.ok(Array.isArray(doc.canonicalKeywords));
    assert.ok(Array.isArray(doc.facts));
    assert.ok(['PINNED', 'DURABLE', 'EPHEMERAL', 'SESSION'].indexOf(doc.gravity) !== -1);
    assert.strictEqual(doc.sessionId, 'sess-a');
    assert.strictEqual(doc.historyId, 'adhesive_token:h1');
    assert.ok(doc.searchText.indexOf(doc.subject) !== -1);
  });

  it('parses strict JSON schema payloads and drops invalid rows', function () {
    const facts = normalizeSlicePayload({
      facts: [
        { subject: 'budget', subjectKey: 'budget', canonicalKeywords: ['budget', 'pounds'], facts: ['Budget is £60.'], gravity: 'DURABLE' },
        { subject: 'What?', facts: ['?'] }
      ]
    });
    assert.strictEqual(facts.length, 1);
    assert.strictEqual(facts[0].subjectKey, 'budget');
  });
});

describe('D-084 SUPERSEDES and adheres_to graph', function () {
  it('marks older subjectKey rows superseded and RELATEs graph edges idempotently', async function () {
    const reef = createMemoryReef();
    const slicer = createReefSlicer({
      surrealQuery: reef.surrealQuery,
      invokeGeminiCall: async function () { return { ok: false }; },
      invokeGrokCall: async function () { return { ok: false }; }
    });

    const first = await slicer.sliceAndPersist({
      query: 'Our group size is 6 and the budget is £45.',
      reply: 'Noted group size and budget.',
      sessionId: 'sess-a',
      historyId: 'adhesive_token:hA',
      correlationId: 'cA'
    });
    assert.ok(first.written.length >= 2);
    assert.ok(sharedKeywordCount(['group', 'size', 'outing'], ['group', 'size', 'budget']) >= 2);

    const second = await slicer.sliceAndPersist({
      query: 'Update: the group size is now 8.',
      reply: 'Group size updated to 8.',
      sessionId: 'sess-b',
      historyId: 'adhesive_token:hB',
      correlationId: 'cB'
    });
    assert.ok(second.superseded.length >= 1);
    const oldGroup = reef.rows.find(function (r) {
      return r.facet === 'subject_fact' && r.subjectKey === 'group_size' && (r.facts || []).join(' ').indexOf('6') !== -1;
    });
    const newGroup = reef.rows.find(function (r) {
      return r.facet === 'subject_fact' && r.subjectKey === 'group_size' && (r.facts || []).join(' ').indexOf('8') !== -1;
    });
    assert.ok(oldGroup && oldGroup.superseded === true);
    assert.ok(newGroup && newGroup.superseded === false);
    assert.ok(reef.edges.supersedes.length >= 1);
    assert.ok(reef.edges.adheres_to.length >= 1);

    const budgetRow = reef.rows.find(function (r) { return r.subjectKey === 'budget' && r.superseded !== true; });
    await slicer.relateIdempotent('adheres_to', newGroup.id, budgetRow.id);
    const before = reef.edges.adheres_to.length;
    await slicer.relateIdempotent('adheres_to', newGroup.id, budgetRow.id);
    await slicer.relateIdempotent('adheres_to', newGroup.id, budgetRow.id);
    assert.strictEqual(reef.edges.adheres_to.length, before);
  });
});

describe('D-084 4-layer hydrator', function () {
  it('hydrates 12 turns, filters superseded/unverified, ranks gravity, expands graph, stitches history, and falls back to PINNED', async function () {
    const reef = createMemoryReef();
    for (let i = 1; i <= 14; i += 1) {
      await reef.surrealQuery('CREATE adhesive_token CONTENT $doc;', {
        doc: {
          facet: 'history',
          portRole: 8812,
          sessionId: 'sess-c',
          query: 'turn ' + i,
          replyPreview: 'reply ' + i,
          committedAt: '2026-12-28T10:' + String(i).padStart(2, '0') + ':00.000Z'
        }
      });
    }
    const histA = await reef.surrealQuery('CREATE adhesive_token CONTENT $doc;', {
      doc: {
        facet: 'history',
        portRole: 8812,
        sessionId: 'sess-a',
        query: 'Our group size is 6 and the budget is £45.',
        replyPreview: 'Noted.',
        committedAt: '2026-12-27T10:00:00.000Z'
      }
    });
    const historyA = histA[0].result[0].id;

    await reef.surrealQuery('CREATE adhesive_token CONTENT $doc;', {
      doc: typedSubjectFactDoc({
        subject: 'group size',
        subjectKey: 'group_size',
        canonicalKeywords: ['group', 'size', 'outing'],
        facts: ['Group size is 6.'],
        gravity: 'DURABLE'
      }, { sessionId: 'sess-a', historyId: historyA })
    });
    const stale = reef.rows[reef.rows.length - 1];
    stale.superseded = true;

    await reef.surrealQuery('CREATE adhesive_token CONTENT $doc;', {
      doc: typedSubjectFactDoc({
        subject: 'group size',
        subjectKey: 'group_size',
        canonicalKeywords: ['group', 'size', 'outing'],
        facts: ['Group size is 8.'],
        gravity: 'DURABLE'
      }, { sessionId: 'sess-b', historyId: historyA })
    });
    const liveGroup = reef.rows[reef.rows.length - 1];

    await reef.surrealQuery('CREATE adhesive_token CONTENT $doc;', {
      doc: typedSubjectFactDoc({
        subject: 'budget',
        subjectKey: 'budget',
        canonicalKeywords: ['budget', 'pounds', 'sterling'],
        facts: ['Budget is £45.'],
        gravity: 'DURABLE'
      }, { sessionId: 'sess-a', historyId: historyA })
    });
    const budget = reef.rows[reef.rows.length - 1];

    await reef.surrealQuery('CREATE adhesive_token CONTENT $doc;', {
      doc: Object.assign(typedSubjectFactDoc({
        subject: 'noise',
        subjectKey: 'noise',
        canonicalKeywords: ['noise'],
        facts: ['Unverified rumour'],
        gravity: 'EPHEMERAL'
      }, { sessionId: 'sess-x', historyId: historyA }), { status: 'unverified', facts: ['Unverified rumour'] })
    });

    await reef.surrealQuery('CREATE adhesive_token CONTENT $doc;', {
      doc: typedSubjectFactDoc({
        subject: 'legal name',
        subjectKey: 'legal_name',
        canonicalKeywords: ['legal', 'name'],
        facts: ['SK confirmed identity seed'],
        gravity: 'PINNED'
      }, { sessionId: 'seed', historyId: historyA })
    });

    reef.edges.adheres_to.push({ in: liveGroup.id, out: budget.id });
    reef.edges.adheres_to.push({ in: budget.id, out: liveGroup.id });

    const hydrator = createReefHydrator({ surrealQuery: reef.surrealQuery });
    const pack = await hydrator.hydrateTurn({
      sessionId: 'sess-c',
      query: 'What is the current group size?'
    });
    assert.strictEqual(pack.sessionTurns.length, 12);
    assert.strictEqual(pack.sessionTurns[0].query, 'turn 3');
    assert.ok(pack.facts.some(function (f) { return (f.facts || []).join(' ').indexOf('8') !== -1; }));
    assert.ok(!pack.facts.some(function (f) { return (f.facts || []).join(' ').indexOf('Group size is 6') !== -1; }));
    assert.ok(!pack.facts.some(function (f) { return /unverified/i.test((f.facts || []).join(' ')); }));
    assert.ok(pack.connectedTopics.some(function (f) { return f.subjectKey === 'budget'; }));
    assert.ok(pack.connectedHistory.length >= 1);
    const block = formatHydrationPack(pack);
    assert.ok(block.indexOf('LAYER_1_SESSION_HISTORY') !== -1);
    assert.ok(block.indexOf('LAYER_4_CONNECTED_HISTORY') !== -1);
    assert.ok(block.indexOf('CONNECTED_HISTORY') !== -1 || block.indexOf('LAYER_4_CONNECTED_HISTORY') !== -1);

    const empty = await hydrator.hydrateTurn({
      sessionId: 'sess-c',
      query: 'zzzz unmatched topic xyzzy'
    });
    assert.strictEqual(empty.retrievalMode, 'pinned_fallback');
    assert.ok(empty.facts.some(function (f) { return f.gravity === 'PINNED'; }));
  });
});

describe('D-084 hygiene script logic', function () {
  it('classifies backup-gated deletes and seed PINNED tags', async function () {
    const hygiene = await import('../ops/reef-d082-hygiene.mjs');
    const rows = [
      { id: 'adhesive_token:nullfacet', facet: null, subject: 'x' },
      { id: 'adhesive_token:88dk3v943opsoky9x39l', facet: 'subject_fact', facts: ['poison'] },
      { id: 'adhesive_token:4yogrv8s9s99pxh7uf0e', facet: 'subject_fact', facts: ['poison'] },
      { id: 'adhesive_token:smoke1', facet: 'history', query: 'pr14-smoke check' },
      { id: 'adhesive_token:smoke2', facet: 'cache', replyPreview: 'Spirelight Walk' },
      { id: 'adhesive_token:unv', facet: 'subject_fact', facts: ['Unverified claim'], status: 'confirmed' },
      { id: 'adhesive_token:seed1', facet: 'subject_fact', correlationId: 'd068-seed-1', facts: ['SK confirmed'] }
    ];
    const plan = hygiene.classify(rows);
    assert.ok(plan.facetNull.indexOf('adhesive_token:nullfacet') !== -1);
    assert.ok(plan.poison.length === 2);
    assert.ok(plan.smoke.length === 2);
    assert.ok(plan.unverified.indexOf('adhesive_token:unv') !== -1);
    assert.ok(plan.seeds.indexOf('adhesive_token:seed1') !== -1);
    assert.ok(plan.deleteIds.indexOf('adhesive_token:seed1') === -1);
    assert.strictEqual(hygiene.parseArgs(['--dry-run']).dryRun, true);
    assert.strictEqual(hygiene.BACKUP_PATH, '/tmp/reef-backup-pre-d082.json');
  });

  it('passes cfg to every hygiene surrealQuery call including seed UPDATE, indexes, and REBUILD INDEX', function () {
    const src = fs.readFileSync(path.join(__dirname, '../ops/reef-d082-hygiene.mjs'), 'utf8');
    const calls = [];
    const re = /surrealQuery\s*\(/g;
    let match;
    while ((match = re.exec(src))) {
      const start = match.index;
      const before = src.slice(Math.max(0, start - 24), start);
      if (/function\s+$/.test(before) || /async function\s+$/.test(before)) continue;
      const after = src.slice(start + match[0].length).replace(/^\s+/, '');
      calls.push(after.slice(0, 80));
      assert.ok(/^cfg\b/.test(after), 'surrealQuery call must pass cfg first: ' + after.slice(0, 80));
    }
    assert.ok(calls.length >= 5);
    assert.ok(src.indexOf('UPDATE $id SET gravity = $gravity, status = $status, superseded = $superseded;') !== -1);
    assert.ok(src.indexOf('DEFINE INDEX IF NOT EXISTS idx_subject_key') !== -1);
    assert.ok(src.indexOf('REBUILD INDEX idx_reef_ft ON adhesive_token;') !== -1);
    assert.ok(src.indexOf("await surrealQuery(\n        'UPDATE $id SET") === -1);
  });

  it('never overwrites an existing pre-d082 backup and writes a timestamped sibling on re-run', async function () {
    const hygiene = await import('../ops/reef-d082-hygiene.mjs');
    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reef-d088-backup-'));
    const previousDir = process.env.REEF_BACKUP_DIR;
    process.env.REEF_BACKUP_DIR = backupDir;
    const primary = hygiene.resolveBackupPath();
    const marker = Buffer.from(JSON.stringify({ marker: 'preserve-pre-d082', at: Date.now() }));
    try {
      assert.strictEqual(hygiene.BACKUP_PATH, '/tmp/reef-backup-pre-d082.json');
      assert.strictEqual(hygiene.DEFAULT_BACKUP_DIR, '/tmp');
      assert.strictEqual(primary, path.join(backupDir, 'reef-backup-pre-d082.json'));
      fs.writeFileSync(primary, marker);

      const dry = hygiene.resolveBackupTarget({ dryRun: true, writeBackup: false, now: '2026-12-28T16:00:00.000Z' });
      assert.strictEqual(dry.path, primary);
      assert.strictEqual(dry.write, false);
      assert.strictEqual(dry.preserved, true);
      assert.deepStrictEqual(fs.readFileSync(primary), marker);

      const live = hygiene.resolveBackupTarget({ dryRun: false, writeBackup: false, now: '2026-12-28T16:00:00.000Z' });
      assert.strictEqual(live.write, true);
      assert.strictEqual(live.preserved, true);
      assert.strictEqual(live.sibling, true);
      assert.ok(live.path.indexOf(path.join(backupDir, 'reef-backup-pre-d082.')) === 0);
      assert.notStrictEqual(live.path, primary);
      fs.writeFileSync(live.path, JSON.stringify({ sibling: true }));
      assert.deepStrictEqual(fs.readFileSync(primary), marker);

      const forcedDry = hygiene.resolveBackupTarget({ dryRun: true, writeBackup: true, now: '2026-12-28T16:00:01.000Z' });
      assert.strictEqual(forcedDry.write, true);
      assert.notStrictEqual(forcedDry.path, primary);
      assert.deepStrictEqual(fs.readFileSync(primary), marker);
    } finally {
      if (previousDir === undefined) delete process.env.REEF_BACKUP_DIR;
      else process.env.REEF_BACKUP_DIR = previousDir;
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  });
});

describe('D-084 live E2E SurrealQL compatibility', function () {
  it('keeps cleanup and E2E SurrealQL free of invalid OR empty-string coalescing', async function () {
    const live = await import('../ops/reef-d082-live-e2e.mjs');
    const files = [
      path.join(__dirname, '../ops/reef-d082-live-e2e.mjs'),
      path.join(__dirname, '../ops/reef-d082-hygiene.mjs'),
      path.join(__dirname, 'reef_slicer.js'),
      path.join(__dirname, 'reef_hydrator.js')
    ];
    files.forEach(function (file) {
      const src = fs.readFileSync(file, 'utf8');
      assert.strictEqual(/OR\s*""/.test(src), false, file + ' contains OR ""');
      assert.strictEqual(/OR\s*''/.test(src), false, file + " contains OR ''");
    });
    assert.ok(live.CLEANUP_SQL.indexOf('correlationId != NONE') !== -1);
    assert.ok(live.CLEANUP_SQL.indexOf('string::starts_with(type::string(correlationId)') !== -1);
    assert.ok(live.CLEANUP_SQL.indexOf('sessionId != NONE') !== -1);
    const e2eSrc = fs.readFileSync(path.join(__dirname, '../ops/reef-d082-live-e2e.mjs'), 'utf8');
    const hygieneSrc = fs.readFileSync(path.join(__dirname, '../ops/reef-d082-hygiene.mjs'), 'utf8');
    assert.ok(e2eSrc.indexOf('JSON.stringify(pack.facts || [])') !== -1);
    assert.ok(e2eSrc.indexOf('surreal_statement_failed') !== -1);
    assert.ok(e2eSrc.indexOf('bad.result || bad.detail') !== -1);
    assert.ok(hygieneSrc.indexOf('surreal_statement_failed') !== -1);
    assert.ok(hygieneSrc.indexOf('bad.result || bad.detail') !== -1);
  });
});
