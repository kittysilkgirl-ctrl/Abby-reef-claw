'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  createReefSlicer,
  typedSubjectFactDoc,
  deterministicSlice,
  DEFAULT_ACTIVE_FACT_LIMIT,
  resolveActiveFactLimit
} = require('../reef_slicer.js');
const { createReefHydrator } = require('../reef_hydrator.js');
const { buildConfig } = require('../server.js');

function createFakeSurrealStore() {
  const rows = [];
  const edges = { supersedes: [], adheres_to: [] };
  const queries = [];
  let seq = 1;

  function clone(v) {
    return JSON.parse(JSON.stringify(v));
  }

  function findById(id) {
    return rows.find(function (r) { return String(r.id) === String(id); });
  }

  function recency(row) {
    return Date.parse((row && (row.updatedAt || row.committedAt || row.createdAt)) || '') || 0;
  }

  function applyActiveFactQuery(sql, vars) {
    const text = String(sql || '');
    const v = vars || {};
    const supersededOut = {};
    edges.supersedes.forEach(function (e) { supersededOut[String(e.out)] = true; });
    let hits = rows.filter(function (r) {
      if (r.facet !== 'subject_fact') return false;
      if (r.superseded === true) return false;
      if (r.quarantined === true) return false;
      if (text.indexOf('SELECT VALUE out FROM supersedes') !== -1 && supersededOut[String(r.id)]) return false;
      if (Array.isArray(v.subjectKeys) && v.subjectKeys.length && v.subjectKeys.indexOf(r.subjectKey) === -1) return false;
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

    if (/ORDER BY/i.test(text)) {
      hits.sort(function (a, b) { return recency(b) - recency(a); });
    }
    const limitMatch = text.match(/LIMIT\s+(\d+)/i);
    const limit = limitMatch ? Number(limitMatch[1]) : (Number(v.limit) || hits.length);
    if (Number.isFinite(limit) && limit > 0) hits = hits.slice(0, limit);
    return hits;
  }

  async function surrealQuery(sql, vars) {
    const text = String(sql || '');
    const v = vars || {};
    queries.push({ sql: text, vars: clone(v) });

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
        if (text.indexOf('superseded = true') !== -1) row.superseded = true;
        if (v.superseded !== undefined) row.superseded = v.superseded;
        if (v.newId) row.supersededBy = v.newId;
        if (v.ts) {
          row.supersededAt = v.ts;
          row.updatedAt = v.ts;
        }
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
      let hits = rows.filter(function (r) {
        if (r.facet !== 'subject_fact' || r.superseded === true) return false;
        const blob = String(r.searchText || '').toLowerCase();
        return tokens.some(function (t) { return blob.indexOf(t) !== -1; });
      }).map(function (r) {
        const copy = clone(r);
        copy.score = 1;
        return copy;
      });
      hits.sort(function (a, b) { return recency(b) - recency(a); });
      return [{ status: 'OK', result: hits.slice(0, 40) }];
    }

    if (text.indexOf('subjectKey = $subjectKey') !== -1) {
      let hits = rows.filter(function (r) {
        return r.facet === 'subject_fact' && r.subjectKey === v.subjectKey && r.superseded !== true;
      }).map(clone);
      hits.sort(function (a, b) { return recency(b) - recency(a); });
      return [{ status: 'OK', result: hits.slice(0, 12) }];
    }

    if (text.indexOf('gravity = $gravity') !== -1) {
      const hits = rows.filter(function (r) {
        return r.facet === 'subject_fact' && r.gravity === v.gravity && r.superseded !== true;
      }).map(clone);
      return [{ status: 'OK', result: hits }];
    }

    if (text.indexOf('id = $historyId OR historyId = $historyId') !== -1) {
      const hits = rows.filter(function (r) {
        return r.facet === 'history' && (r.id === v.historyId || r.historyId === v.historyId);
      }).map(clone);
      return [{ status: 'OK', result: hits }];
    }

    if (text.indexOf('FROM adhesive_token') !== -1 && text.indexOf('facet = $facet') !== -1) {
      return [{ status: 'OK', result: applyActiveFactQuery(text, v) }];
    }

    return [{ status: 'OK', result: [] }];
  }

  function seedFact( partial ) {
    const doc = Object.assign(typedSubjectFactDoc({
      subject: partial.subject,
      subjectKey: partial.subjectKey,
      canonicalKeywords: partial.canonicalKeywords || [partial.subjectKey],
      facts: partial.facts,
      gravity: partial.gravity || 'DURABLE'
    }, {
      sessionId: partial.sessionId || '',
      historyId: partial.historyId || '',
      correlationId: partial.correlationId || '',
      serverId: partial.serverId || '',
      clientId: partial.clientId || '',
      committedAt: partial.committedAt
    }), partial.extra || {});
    doc.id = 'adhesive_token:seed' + String(seq++);
    rows.push(doc);
    return doc;
  }

  return {
    rows: rows,
    edges: edges,
    queries: queries,
    surrealQuery: surrealQuery,
    seedFact: seedFact
  };
}

function createSlicer(store, cfg) {
  return createReefSlicer({
    cfg: cfg || { slicerTimeoutMs: 1500, slicerActiveFactLimit: DEFAULT_ACTIVE_FACT_LIMIT },
    surrealQuery: store.surrealQuery,
    invokeGeminiCall: async function () { return { ok: false }; },
    invokeGrokCall: async function () { return { ok: false }; }
  });
}

describe('AR-79 / D-088 fact slicer stale-bleed and backup isolation', function () {
  it('records a configurable active-fact limit with a sane default', function () {
    assert.strictEqual(DEFAULT_ACTIVE_FACT_LIMIT, 500);
    assert.strictEqual(resolveActiveFactLimit(undefined, undefined), 500);
    assert.strictEqual(resolveActiveFactLimit(200, 500), 200);
    assert.strictEqual(buildConfig({}, {}).slicerActiveFactLimit, 500);
    assert.strictEqual(buildConfig({ ABBY_SLICER_ACTIVE_FACT_LIMIT: '250' }, {}).slicerActiveFactLimit, 250);
    const src = fs.readFileSync(path.join(__dirname, '../reef_slicer.js'), 'utf8');
    assert.strictEqual(src.indexOf('LIMIT 200;'), -1);
    assert.ok(src.indexOf('ORDER BY updatedAt DESC, committedAt DESC, createdAt DESC') !== -1);
    assert.ok(src.indexOf('subjectKey IN $subjectKeys') !== -1);
    assert.ok(src.indexOf('SELECT VALUE out FROM supersedes') !== -1);
  });

  it('loads the newest subject fact from a table with more than 200 rows', async function () {
    const store = createFakeSurrealStore();
    for (let i = 0; i < 418; i += 1) {
      store.seedFact({
        subject: 'filler ' + i,
        subjectKey: 'filler_' + i,
        canonicalKeywords: ['filler', 'row'],
        facts: ['Filler fact ' + i + '.'],
        committedAt: '2026-12-01T00:00:' + String(i % 60).padStart(2, '0') + '.000Z'
      });
    }
    const newest = store.seedFact({
      subject: 'group size',
      subjectKey: 'group_size',
      canonicalKeywords: ['group', 'size'],
      facts: ['Group size is 6.'],
      sessionId: 'sess-a',
      committedAt: '2026-12-28T18:00:00.000Z'
    });
    assert.ok(store.rows.length > 200);

    const slicer = createSlicer(store, { slicerActiveFactLimit: 200 });
    const unscoped = await slicer.loadActiveSubjectFacts({ limit: 200 });
    assert.ok(unscoped.some(function (row) { return row.id === newest.id; }));
    assert.strictEqual(unscoped[0].id, newest.id);

    const scoped = await slicer.loadActiveSubjectFacts({
      subjectKeys: ['group_size'],
      limit: 200
    });
    assert.strictEqual(scoped.length, 1);
    assert.strictEqual(scoped[0].id, newest.id);
    assert.ok((scoped[0].facts || []).join(' ').indexOf('6') !== -1);

    const loadQuery = store.queries.find(function (q) {
      return q.sql.indexOf('subjectKey IN $subjectKeys') !== -1;
    });
    assert.ok(loadQuery);
    assert.ok(loadQuery.sql.indexOf('ORDER BY updatedAt DESC') !== -1);
    assert.ok(loadQuery.sql.indexOf('superseded = false') !== -1);
    const orderAt = loadQuery.sql.indexOf('ORDER BY');
    const limitAt = loadQuery.sql.indexOf('LIMIT');
    assert.ok(orderAt !== -1 && limitAt !== -1 && orderAt < limitAt);
  });

  it('lets a later session supersede the prior active fact even when the table exceeds 200 rows', async function () {
    const store = createFakeSurrealStore();
    for (let i = 0; i < 418; i += 1) {
      store.seedFact({
        subject: 'filler ' + i,
        subjectKey: 'filler_' + i,
        facts: ['Filler fact ' + i + '.'],
        committedAt: '2026-12-01T10:00:00.000Z'
      });
    }
    const slicer = createSlicer(store, { slicerActiveFactLimit: 200 });
    const first = await slicer.sliceAndPersist({
      query: 'Our group size is 6 and the budget is £45.',
      reply: 'Noted group size and budget.',
      sessionId: 'sess-a',
      historyId: 'adhesive_token:hA',
      correlationId: 'cA',
      committedAt: '2026-12-28T18:01:00.000Z'
    });
    assert.ok(first.written.some(function (row) { return row.subjectKey === 'group_size'; }));

    const second = await slicer.sliceAndPersist({
      query: 'Update: the group size is now 8.',
      reply: 'Group size updated to 8.',
      sessionId: 'sess-b',
      historyId: 'adhesive_token:hB',
      correlationId: 'cB',
      committedAt: '2026-12-28T18:02:00.000Z'
    });
    assert.ok(second.superseded.length >= 1);
    const oldGroup = store.rows.find(function (r) {
      return r.facet === 'subject_fact' && r.subjectKey === 'group_size' && (r.facts || []).join(' ').indexOf('6') !== -1;
    });
    const newGroup = store.rows.find(function (r) {
      return r.facet === 'subject_fact' && r.subjectKey === 'group_size' && (r.facts || []).join(' ').indexOf('8') !== -1;
    });
    assert.ok(oldGroup && oldGroup.superseded === true);
    assert.ok(newGroup && newGroup.superseded === false);
    assert.ok(store.edges.supersedes.some(function (e) {
      return e.in === newGroup.id && e.out === oldGroup.id;
    }));
  });

  it('does not emit overlapping assertion facts that would bleed a stale group size', function () {
    const sliced = deterministicSlice(
      'Our group size is 6 and the budget is £45. Rain backup is the village hall.',
      'Noted: group size 6, budget £45, rain backup village hall.'
    );
    const blob = JSON.stringify(sliced);
    assert.ok(sliced.some(function (f) { return f.subjectKey === 'group_size'; }));
    assert.ok(sliced.some(function (f) { return f.subjectKey === 'budget'; }));
    assert.strictEqual(sliced.some(function (f) { return f.subjectKey === 'our_group_size'; }), false);
    assert.strictEqual(/our group size is 6/i.test(blob), false);
    const stated = deterministicSlice('I live in York.', 'Noted.');
    assert.ok(stated.some(function (f) { return /york/i.test((f.facts || []).join(' ')); }));
  });

  it('runs the 3-session supersede scenario so session C loads only the newest fact', async function () {
    const store = createFakeSurrealStore();
    for (let i = 0; i < 418; i += 1) {
      store.seedFact({
        subject: 'filler ' + i,
        subjectKey: 'filler_' + i,
        facts: ['Filler fact ' + i + '.'],
        committedAt: '2026-12-01T10:00:00.000Z'
      });
    }
    const slicer = createSlicer(store, { slicerActiveFactLimit: 200 });
    const hydrator = createReefHydrator({ surrealQuery: store.surrealQuery });

    const historyA = await store.surrealQuery('CREATE adhesive_token CONTENT $doc;', {
      doc: {
        facet: 'history',
        portRole: 8812,
        sessionId: 'sess-a',
        query: 'Our group size is 6 and the budget is £45. Rain backup is the village hall.',
        replyPreview: 'Noted.',
        committedAt: '2026-12-28T18:10:00.000Z'
      }
    });
    const sliceA = await slicer.sliceAndPersist({
      query: 'Our group size is 6 and the budget is £45. Rain backup is the village hall.',
      reply: 'Noted: group size 6, budget £45, rain backup village hall.',
      sessionId: 'sess-a',
      historyId: historyA[0].result[0].id,
      correlationId: 'e2e-a',
      committedAt: '2026-12-28T18:10:00.000Z'
    });
    assert.ok(sliceA.written.length >= 2);

    const historyB = await store.surrealQuery('CREATE adhesive_token CONTENT $doc;', {
      doc: {
        facet: 'history',
        portRole: 8812,
        sessionId: 'sess-b',
        query: 'Update: the group size is now 8.',
        replyPreview: 'Updated group size to 8.',
        committedAt: '2026-12-28T18:11:00.000Z'
      }
    });
    const sliceB = await slicer.sliceAndPersist({
      query: 'Update: the group size is now 8.',
      reply: 'Updated group size to 8.',
      sessionId: 'sess-b',
      historyId: historyB[0].result[0].id,
      correlationId: 'e2e-b',
      committedAt: '2026-12-28T18:11:00.000Z'
    });
    assert.ok((sliceB.superseded || []).length > 0);

    await store.surrealQuery('CREATE adhesive_token CONTENT $doc;', {
      doc: {
        facet: 'history',
        portRole: 8812,
        sessionId: 'sess-c',
        query: 'What is the current group size and budget, and what is the rain backup?',
        replyPreview: 'Checking Reef memory.',
        committedAt: '2026-12-28T18:12:00.000Z'
      }
    });
    const pack = await hydrator.hydrateTurn({
      sessionId: 'sess-c',
      query: 'What is the current group size and budget, and what is the rain backup?'
    });
    const currentFactsText = JSON.stringify(pack.facts || []);
    const staleBleed = /group size is 6/i.test(currentFactsText);
    assert.strictEqual(staleBleed, false);
    assert.ok(/group size is 8/i.test(currentFactsText));
    const active = await slicer.loadActiveSubjectFacts({ subjectKeys: ['group_size'] });
    assert.strictEqual(active.length, 1);
    assert.ok((active[0].facts || []).join(' ').indexOf('8') !== -1);
  });

  it('excludes rows targeted by the supersedes relation even if the superseded flag is missing', async function () {
    const store = createFakeSurrealStore();
    const oldFact = store.seedFact({
      subject: 'group size',
      subjectKey: 'group_size',
      facts: ['Group size is 6.'],
      committedAt: '2026-12-28T18:00:00.000Z'
    });
    const newFact = store.seedFact({
      subject: 'group size',
      subjectKey: 'group_size',
      facts: ['Group size is 8.'],
      committedAt: '2026-12-28T18:05:00.000Z'
    });
    oldFact.superseded = false;
    store.edges.supersedes.push({ in: newFact.id, out: oldFact.id });
    const slicer = createSlicer(store);
    const active = await slicer.loadActiveSubjectFacts({ subjectKeys: ['group_size'] });
    assert.strictEqual(active.length, 1);
    assert.strictEqual(active[0].id, newFact.id);
  });

  it('scopes optional server and client filters without hiding unscoped subject loads', async function () {
    const store = createFakeSurrealStore();
    store.seedFact({
      subject: 'budget',
      subjectKey: 'budget',
      facts: ['Budget is £45.'],
      serverId: 'srv-1',
      clientId: 'cli-1',
      correlationId: 'srv-1',
      committedAt: '2026-12-28T18:00:00.000Z'
    });
    store.seedFact({
      subject: 'budget',
      subjectKey: 'budget',
      facts: ['Budget is £60.'],
      serverId: 'srv-2',
      clientId: 'cli-2',
      correlationId: 'srv-2',
      committedAt: '2026-12-28T18:01:00.000Z'
    });
    const slicer = createSlicer(store);
    const scoped = await slicer.loadActiveSubjectFacts({
      subjectKeys: ['budget'],
      serverId: 'srv-1',
      clientId: 'cli-1'
    });
    assert.strictEqual(scoped.length, 1);
    assert.ok((scoped[0].facts || []).join(' ').indexOf('£45') !== -1);
    const unscoped = await slicer.loadActiveSubjectFacts({ subjectKeys: ['budget'] });
    assert.strictEqual(unscoped.length, 2);
  });

  it('resolves hygiene backups from REEF_BACKUP_DIR and keeps the production default', async function () {
    const hygiene = await import('../../ops/reef-d082-hygiene.mjs');
    assert.strictEqual(hygiene.resolveBackupDir({}), '/tmp');
    assert.strictEqual(hygiene.resolveBackupPath({}), '/tmp/reef-backup-pre-d082.json');
    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reef-d088-hygiene-'));
    try {
      const primary = hygiene.resolveBackupPath({ backupDir: backupDir });
      assert.strictEqual(primary, path.join(backupDir, 'reef-backup-pre-d082.json'));
      const missing = hygiene.resolveBackupTarget({
        backupDir: backupDir,
        dryRun: false,
        now: '2026-12-28T19:00:00.000Z'
      });
      assert.strictEqual(missing.path, primary);
      assert.strictEqual(missing.write, true);
      assert.strictEqual(missing.preserved, false);
      fs.writeFileSync(primary, JSON.stringify({ preserved: true }));
      const sibling = hygiene.resolveBackupTarget({
        backupDir: backupDir,
        dryRun: false,
        now: '2026-12-28T19:00:00.000Z'
      });
      assert.strictEqual(sibling.preserved, true);
      assert.strictEqual(sibling.sibling, true);
      assert.notStrictEqual(sibling.path, primary);
      assert.strictEqual(JSON.parse(fs.readFileSync(primary, 'utf8')).preserved, true);
    } finally {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  });
});
