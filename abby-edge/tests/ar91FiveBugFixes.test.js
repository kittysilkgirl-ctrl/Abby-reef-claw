'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createEdgeApp, buildConfig } = require('../server.js');
const { createQwenLifecycle } = require('../qwen_lifecycle.js');
const {
  parseAllowedProjects,
  parseIssueKey,
  canonicalIssueKey,
  canonicalProjectKey,
  projectIsAllowed,
  createJiraBridge
} = require('../jira_bridge.js');
const {
  writerUsedCloudFallback,
  writerStatusLabel,
  writerResultBadge,
  buildConsoleHtml
} = require('../console_ui.js');
const { createPrequeryFacts } = require('../prequery_facts.js');
const { createRuntimeAwareness } = require('../runtime_awareness.js');
const { loadDisplayedSubjectFactRows } = require('../displayed_facts.js');
const { createReefSlicer } = require('../reef_slicer.js');

const TOKEN = 'edge-tok-ar91-five-bugs';
const ROOT = path.join(__dirname, '..', '..');

function listenEphemeral(srv) {
  return new Promise(function (resolve, reject) {
    srv.listen(0, '127.0.0.1', function () { resolve(srv.address().port); });
    srv.once('error', reject);
  });
}

function closeServer(srv) {
  return new Promise(function (resolve) {
    try {
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
      srv.close(function () { resolve(); });
    } catch (e) { resolve(); }
  });
}

function jsonRes(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

describe('AR-91 / D-089 five live bug fixes', function () {
  it('records D-089, keeps D-051, and mirrors new env keys with safe defaults', function () {
    const log = fs.readFileSync(path.join(ROOT, '.okf', 'decision-log.md'), 'utf8');
    assert.ok(log.indexOf('### D-089') !== -1);
    assert.ok(log.indexOf('Jira AR-91') !== -1);
    assert.ok(log.indexOf('QWEN_WAKE_FAIL_COOLDOWN_MS') !== -1);
    assert.ok(log.indexOf('ABBY_FANOUT_TOTAL_TIMEOUT_MS') !== -1);
    assert.ok(log.indexOf('JIRA (AR)') !== -1);
    assert.strictEqual(log.indexOf('|---'), -1);
    const reefEnv = fs.readFileSync(path.join(ROOT, 'infra', 'claw-vm', 'env', 'abby-reef.env.example'), 'utf8');
    const tmplEnv = fs.readFileSync(path.join(ROOT, 'config-templates', 'infra', 'claw-vm', 'env', 'abby-reef.env.example'), 'utf8');
    assert.strictEqual(reefEnv, tmplEnv);
    assert.ok(reefEnv.indexOf('JIRA_ALLOWED_PROJECTS=AR') !== -1);
    assert.ok(reefEnv.indexOf('QWEN_WAKE_FAIL_COOLDOWN_MS=300000') !== -1);
    assert.ok(reefEnv.indexOf('ABBY_FANOUT_TOTAL_TIMEOUT_MS=480000') !== -1);
    const cfg = buildConfig({}, {});
    assert.deepStrictEqual(cfg.jiraAllowedProjects, ['AR']);
    assert.strictEqual(cfg.qwenWakeFailCooldownMs, 300000);
    assert.strictEqual(cfg.fanoutTotalTimeoutMs, 480000);
    const unit = fs.readFileSync(path.join(ROOT, 'infra', 'claw-vm', 'systemd', 'abby-edge.service'), 'utf8');
    assert.ok(unit.indexOf('ProtectSystem=strict') !== -1);
    assert.ok(unit.indexOf('ProtectHome=true') !== -1);
  });
});

describe('Bug 1: auxiliary Qwen paths do not wake colab-qwen-g4', function () {
  it('holds a failed-wake cooldown and lets a manual wake bypass it', async function () {
    let provisions = 0;
    let now = 1000;
    const life = createQwenLifecycle({
      cfg: { qwenIdleTimeoutMs: 60000, qwenAutoWake: true, qwenWakeFailCooldownMs: 300000 },
      nowFn: function () { return now; },
      provisioner: {
        resolveBackendName: function () { return 'colab'; },
        provision: async function () {
          provisions += 1;
          throw new Error('colab_wake_failed');
        },
        stop: async function () { return { ok: true }; }
      },
      tailscaleStatusFn: async function () { return {}; },
      fetchFn: async function () { return { status: 503 }; }
    });
    await assert.rejects(function () { return life.wake({ source: 'manual' }); });
    assert.strictEqual(provisions, 1);
    assert.strictEqual(life.snapshot().lastWake.ok, false);
    const skipped = await life.triggerBackgroundWake();
    assert.strictEqual(provisions, 1);
    assert.ok(skipped.wakeFailCooldownRemainingMs > 0);
    await assert.rejects(function () { return life.wake({ source: 'manual' }); });
    assert.strictEqual(provisions, 2);
    now += 300001;
    life.triggerBackgroundWake();
    await new Promise(function (resolve) { setTimeout(resolve, 20); });
    assert.strictEqual(provisions, 3);
    life.dispose();
  });

  it('does not start a background wake for a plain /query when Qwen is stopped', async function () {
    let provisions = 0;
    const mock = http.createServer(function (req, res) {
      const parsedUrl = new URL(req.url, 'http://127.0.0.1');
      if (parsedUrl.pathname === '/health' || parsedUrl.pathname === '/v1/models') {
        res.writeHead(503);
        res.end('down');
        return;
      }
      if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
        jsonRes(res, 200, { candidates: [{ content: { parts: [{ text: 'Gemini fallback reply.' }] } }] });
        return;
      }
      if (parsedUrl.pathname === '/openclaw' || parsedUrl.pathname.indexOf('/v1/chat/completions') !== -1) {
        jsonRes(res, 503, { error: 'offline' });
        return;
      }
      if (parsedUrl.pathname === '/rpc') {
        jsonRes(res, 200, { id: 1, result: [{ status: 'OK', result: null }, { status: 'OK', result: [{ id: 'adhesive_token:q1' }] }] });
        return;
      }
      jsonRes(res, 200, { choices: [{ message: { content: 'Grok fallback reply.' } }] });
    });
    const upPort = await listenEphemeral(mock);
    const origin = 'http://127.0.0.1:' + upPort;
    const app = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      gatewayUrl: origin + '/openclaw',
      gatewayToken: 'gw',
      vllmBaseUrl: origin + '/v1',
      vllmKey: 'vllm-k',
      geminiBaseUrl: origin + '/models',
      geminiKey: 'gem-k',
      grokUrl: origin + '/grok/chat/completions',
      xaiKey: 'xai-k',
      surrealRpcUrl: origin + '/rpc',
      surrealPass: 'surreal-p',
      qwenConnectTimeoutMs: 150,
      qwenAutoWake: true,
      quietLogs: true,
      qwenFetch: async function () { return { status: 503 }; },
      qwenProvisioner: {
        resolveBackendName: function () { return 'colab'; },
        provision: async function () { provisions += 1; return { ok: true }; },
        stop: async function () { return { ok: true }; }
      }
    });
    const edgePort = await listenEphemeral(app.server);
    try {
      const before = app.qwenLifecycle.snapshot();
      const res = await fetch('http://127.0.0.1:' + edgePort + '/query', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correlationId: 'ar91-query-nowake',
          query: 'Say hello without waking G4',
          allowGeminiFallback: true,
          skipPreQuery: false,
          webSearch: false
        })
      });
      const body = await res.json();
      assert.strictEqual(res.status, 200);
      assert.ok(String(body.reply || '').indexOf('Gemini fallback reply') !== -1);
      await new Promise(function (resolve) { setTimeout(resolve, 40); });
      assert.strictEqual(provisions, 0);
      const after = app.qwenLifecycle.snapshot();
      assert.strictEqual(after.waking, false);
      assert.strictEqual(after.lastWake, before.lastWake);
      const status = await fetch('http://127.0.0.1:' + edgePort + '/api/qwen/status', {
        headers: { Authorization: 'Bearer ' + TOKEN }
      });
      assert.strictEqual(status.status, 200);
    } finally {
      if (app.qwenLifecycle && app.qwenLifecycle.dispose) app.qwenLifecycle.dispose();
      await closeServer(app.server);
      await closeServer(mock);
    }
  });

  it('still wakes for an explicit Qwen-only fan-out leg', async function () {
    let provisions = 0;
    let release;
    const gate = new Promise(function (resolve) { release = resolve; });
    const mock = http.createServer(function (req, res) {
      const parsedUrl = new URL(req.url, 'http://127.0.0.1');
      if (parsedUrl.pathname === '/health' || parsedUrl.pathname === '/v1/models') {
        res.writeHead(503);
        res.end('down');
        return;
      }
      if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
        jsonRes(res, 200, { candidates: [{ content: { parts: [{ text: 'Gemini fallback reply.' }] } }] });
        return;
      }
      if (parsedUrl.pathname === '/rpc') {
        jsonRes(res, 200, { id: 1, result: [{ status: 'OK', result: null }, { status: 'OK', result: [{ id: 'adhesive_token:f1' }] }] });
        return;
      }
      jsonRes(res, 200, { choices: [{ message: { content: 'other' } }] });
    });
    const upPort = await listenEphemeral(mock);
    const origin = 'http://127.0.0.1:' + upPort;
    const app = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      vllmBaseUrl: origin + '/v1',
      vllmKey: 'vllm-k',
      geminiBaseUrl: origin + '/models',
      geminiKey: 'gem-k',
      grokUrl: origin + '/grok/chat/completions',
      xaiKey: 'xai-k',
      surrealRpcUrl: origin + '/rpc',
      surrealPass: 'surreal-p',
      qwenConnectTimeoutMs: 150,
      qwenCbThreshold: 1,
      qwenAutoWake: true,
      quietLogs: true,
      qwenFetch: async function () { return { status: 503 }; },
      qwenProvisioner: {
        resolveBackendName: function () { return 'colab'; },
        provision: async function () {
          provisions += 1;
          await gate;
          return { ok: true };
        },
        stop: async function () { return { ok: true }; }
      }
    });
    const edgePort = await listenEphemeral(app.server);
    try {
      const fan = await fetch('http://127.0.0.1:' + edgePort + '/fanout', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correlationId: 'ar91-qwen-leg-wake',
          query: 'Write a one-line hello',
          legs: ['qwen'],
          skipPreQuery: true,
          webSearch: false
        })
      });
      const body = await fan.json();
      assert.strictEqual(fan.status, 200);
      assert.strictEqual(body.branches[0].fallbackFrom, 'qwen');
      assert.ok(provisions >= 1);
      release();
    } finally {
      if (app.qwenLifecycle && app.qwenLifecycle.dispose) app.qwenLifecycle.dispose();
      await closeServer(app.server);
      await closeServer(mock);
    }
  });
});

describe('Bug 2: Jira AR default and GW alias', function () {
  it('defaults to AR, maps GW-n to AR-n, and labels the console JIRA (AR)', function () {
    assert.deepStrictEqual(parseAllowedProjects(''), ['AR']);
    assert.deepStrictEqual(parseAllowedProjects('GW'), ['AR']);
    assert.strictEqual(canonicalProjectKey('GW'), 'AR');
    assert.strictEqual(canonicalIssueKey('GW-91').issueKey, 'AR-91');
    assert.strictEqual(parseIssueKey('GW-91').issueKey, 'GW-91');
    assert.strictEqual(projectIsAllowed('AR', ['GW']), true);
    assert.strictEqual(projectIsAllowed('GW', ['AR']), true);
    const html = buildConsoleHtml({ mountPrefix: '/abby-edge', manifestHref: '/ARC01/manifest.json' });
    assert.ok(html.indexOf('JIRA (AR)') !== -1);
    assert.strictEqual(html.indexOf('JIRA (GW)'), -1);
    assert.ok(html.indexOf('project=AR') !== -1);
  });

  it('opens an AR ticket that the list returned even when the caller asked for GW', async function () {
    const calls = [];
    const bridge = createJiraBridge({
      baseUrl: 'https://abbyreef.atlassian.net',
      email: 'sk@example.com',
      apiToken: 'jira-token',
      allowedProjects: ['GW'],
      fetchFn: async function (url) {
        calls.push(String(url));
        if (String(url).indexOf('/rest/api/3/search/jql') !== -1) {
          return {
            ok: true,
            status: 200,
            text: async function () {
              return JSON.stringify({ issues: [{ key: 'AR-91', fields: { summary: 'Five bugs', status: { name: 'To Do' } } }] });
            }
          };
        }
        return {
          ok: true,
          status: 200,
          text: async function () {
            return JSON.stringify({
              key: 'AR-91',
              fields: { summary: 'Five bugs', status: { name: 'To Do' }, description: { type: 'doc', content: [] }, comment: { comments: [] } },
              transitions: []
            });
          }
        };
      }
    });
    const listed = await bridge.listIssues({ projectKey: 'GW', limit: 10 });
    assert.strictEqual(listed.projectKey, 'AR');
    assert.strictEqual(listed.issues[0].key, 'AR-91');
    const opened = await bridge.getIssue('AR-91');
    assert.strictEqual(opened.key, 'AR-91');
    const aliased = await bridge.getIssue('GW-91');
    assert.strictEqual(aliased.key, 'AR-91');
    assert.ok(calls.some(function (u) { return u.indexOf('/issue/AR-91') !== -1; }));
  });
});

describe('Bug 3: Writer badge follows fallback vs Hemmingway', function () {
  it('shows Gemini fallback when the server reports cloud-fallback, and Hemmingway Ready only for Hemmingway text', function () {
    assert.strictEqual(writerUsedCloudFallback({ fallbackUsed: true, license: 'cloud-fallback' }), true);
    assert.strictEqual(writerResultBadge({
      ok: true,
      fallbackUsed: true,
      license: 'cloud-fallback',
      modelTarget: 'hemmingway-1.5'
    }), 'Written by Gemini (Hemmingway asleep)');
    assert.strictEqual(writerStatusLabel({ activeMode: 'stopped', lifecycle_state: 'STOPPED' }), 'Hemmingway is asleep. Your writing will use Gemini for now.');
    assert.strictEqual(writerResultBadge({
      ok: true,
      fallbackUsed: false,
      license: 'CC-BY-NC-4.0',
      modelTarget: 'hemmingway-1.5',
      activeMode: 'hemmingway'
    }), 'Written by Hemmingway');
    const html = buildConsoleHtml({ mountPrefix: '', manifestHref: '/ARC01/manifest.json' });
    assert.ok(html.indexOf('Written by Gemini (Hemmingway asleep)') !== -1);
    assert.ok(html.indexOf('writerUsedCloudFallback') !== -1);
    assert.ok(html.indexOf('Written by Hemmingway') !== -1);
  });
});

describe('Bug 4: displayed shaped facts use the D-088 newest-first active window', function () {
  function makeStore() {
    const rows = [];
    const edges = [];
    for (let i = 1; i <= 90; i += 1) {
      rows.push({
        id: 'adhesive_token:old' + i,
        facet: 'subject_fact',
        subject: 'archive',
        subjectKey: 'archive',
        facts: ['old fact ' + i],
        searchText: 'archive old fact ' + i,
        superseded: false,
        quarantined: false,
        updatedAt: '2026-01-01T00:00:' + String(i).padStart(2, '0') + '.000Z'
      });
    }
    rows.push({
      id: 'adhesive_token:stale',
      facet: 'subject_fact',
      subject: 'group size',
      subjectKey: 'group_size',
      facts: ['Our group size is 6'],
      searchText: 'group size 6',
      superseded: true,
      quarantined: false,
      updatedAt: '2026-12-28T10:00:00.000Z'
    });
    rows.push({
      id: 'adhesive_token:fresh',
      facet: 'subject_fact',
      subject: 'group size',
      subjectKey: 'group_size',
      facts: ['Our group size is 8'],
      searchText: 'group size 8',
      superseded: false,
      quarantined: false,
      updatedAt: '2026-12-28T12:00:00.000Z'
    });
    edges.push({ in: 'adhesive_token:fresh', out: 'adhesive_token:stale' });

    async function surrealQuery(sql, vars) {
      const text = String(sql || '');
      if (text.indexOf('SELECT in, out FROM supersedes') !== -1) {
        return [{ status: 'OK', result: edges.slice() }];
      }
      const supersededOut = {};
      edges.forEach(function (e) { supersededOut[String(e.out)] = true; });
      let hits = rows.filter(function (r) {
        if (r.facet !== 'subject_fact') return false;
        if (r.superseded === true) return false;
        if (r.quarantined === true) return false;
        if (text.indexOf('SELECT VALUE out FROM supersedes') !== -1 && supersededOut[String(r.id)]) return false;
        if (vars && Array.isArray(vars.subjectKeys) && vars.subjectKeys.length && vars.subjectKeys.indexOf(r.subjectKey) === -1) return false;
        return true;
      });
      hits.sort(function (a, b) { return Date.parse(b.updatedAt) - Date.parse(a.updatedAt); });
      const limitMatch = text.match(/LIMIT\s+(\d+)/i);
      const limit = limitMatch ? Number(limitMatch[1]) : hits.length;
      hits = hits.slice(0, limit);
      return [{ status: 'OK', result: hits }];
    }
    return { rows: rows, surrealQuery: surrealQuery };
  }

  it('loads more than 80 newest active rows and excludes superseded facts', async function () {
    const store = makeStore();
    const loaded = await loadDisplayedSubjectFactRows({
      cfg: { slicerActiveFactLimit: 500 },
      surrealQuery: store.surrealQuery,
      queryText: 'what is our group size now?'
    });
    assert.ok(loaded.length >= 1);
    assert.ok(loaded.every(function (r) { return r.subjectKey === 'group_size'; }));
    assert.ok(loaded.some(function (r) { return (r.facts || []).indexOf('Our group size is 8') !== -1; }));
    assert.strictEqual(loaded.some(function (r) { return r.superseded === true; }), false);
    assert.strictEqual(loaded.some(function (r) { return (r.facts || []).indexOf('Our group size is 6') !== -1; }), false);

    const prequery = createPrequeryFacts({
      cfg: { slicerActiveFactLimit: 500, prequeryTimeoutMs: 50 },
      surrealQuery: store.surrealQuery,
      invokeQwenRaw: async function () { return { ok: false, error: 'offline' }; },
      invokeGrokCall: async function () { return { ok: false }; },
      invokeGeminiCall: async function () { return { ok: false }; }
    });
    const pre = await prequery.runPreQuery({ userPrompt: 'what is our group size now?', correlationId: 'ar91-facts' });
    assert.ok(pre.shapedFactList.some(function (line) { return line.indexOf('group size is 8') !== -1; }));
    assert.strictEqual(pre.shapedFactList.some(function (line) { return line.indexOf('group size is 6') !== -1; }), false);

    const awareness = createRuntimeAwareness({
      cfg: { surrealPass: 'x', slicerActiveFactLimit: 500 },
      surrealQuery: store.surrealQuery
    });
    const retrieved = await awareness.retrieveShapedFacts('what is our group size now?');
    assert.ok(retrieved.shapedFactList.some(function (line) { return line.indexOf('group size is 8') !== -1; }));
    assert.strictEqual(retrieved.shapedFactList.some(function (line) { return line.indexOf('group size is 6') !== -1; }), false);
  });

  it('reuses the slicer loader when injected', async function () {
    const store = makeStore();
    const slicer = createReefSlicer({
      cfg: { slicerActiveFactLimit: 500 },
      surrealQuery: store.surrealQuery
    });
    const rows = await loadDisplayedSubjectFactRows({
      cfg: { slicerActiveFactLimit: 500 },
      loadActiveSubjectFacts: slicer.loadActiveSubjectFacts,
      queryText: 'group size'
    });
    assert.ok(rows.some(function (r) { return r.subjectKey === 'group_size'; }));
  });
});

describe('Bug 5: overall /fanout deadline', function () {
  it('returns completed cards plus a timed out card instead of hanging', async function () {
    const mock = http.createServer(function (req, res) {
      const parsedUrl = new URL(req.url, 'http://127.0.0.1');
      if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
        jsonRes(res, 200, { candidates: [{ content: { parts: [{ text: 'Gemini finished quickly.' }] } }] });
        return;
      }
      if (parsedUrl.pathname === '/grok/chat/completions' || parsedUrl.pathname.indexOf('/v1/responses') !== -1) {
        setTimeout(function () {
          jsonRes(res, 200, { choices: [{ message: { content: 'Grok too late.' } }] });
        }, 1500);
        return;
      }
      if (parsedUrl.pathname === '/rpc') {
        jsonRes(res, 200, { id: 1, result: [{ status: 'OK', result: null }, { status: 'OK', result: [{ id: 'adhesive_token:to1' }] }] });
        return;
      }
      jsonRes(res, 200, {});
    });
    const upPort = await listenEphemeral(mock);
    const origin = 'http://127.0.0.1:' + upPort;
    const app = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      geminiBaseUrl: origin + '/models',
      geminiKey: 'gem-k',
      grokUrl: origin + '/grok/chat/completions',
      xaiKey: 'xai-k',
      surrealRpcUrl: origin + '/rpc',
      surrealPass: 'surreal-p',
      fanoutTotalTimeoutMs: 250,
      llmTimeoutMs: 5000,
      quietLogs: true
    });
    const edgePort = await listenEphemeral(app.server);
    try {
      const t0 = Date.now();
      const fan = await fetch('http://127.0.0.1:' + edgePort + '/fanout', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correlationId: 'ar91-fanout-timeout',
          query: 'Say hello',
          legs: ['gemini', 'grok'],
          skipPreQuery: true,
          webSearch: false
        })
      });
      const elapsed = Date.now() - t0;
      const body = await fan.json();
      assert.ok(elapsed < 1200, 'fanout must return by the overall deadline, elapsed=' + elapsed);
      assert.strictEqual(body.timedOut, true);
      const gem = (body.branches || []).find(function (b) { return b.leg === 'gemini'; });
      const grok = (body.branches || []).find(function (b) { return b.leg === 'grok'; });
      assert.ok(gem && gem.ok);
      assert.ok(grok);
      assert.strictEqual(grok.ok, false);
      assert.ok(String(grok.error || '').indexOf('timed out') !== -1 || grok.status === 'timeout');
      const html = buildConsoleHtml({});
      assert.ok(html.indexOf('Fan-out timed out') !== -1);
    } finally {
      await closeServer(app.server);
      await closeServer(mock);
    }
  });
});
