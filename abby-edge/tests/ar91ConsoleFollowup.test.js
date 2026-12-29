'use strict';

const http = require('node:http');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createEdgeApp } = require('../server.js');
const { createQwenLifecycle } = require('../qwen_lifecycle.js');
const {
  buildConsoleHtml,
  renderSafeMarkdown,
  answerProviderLabel,
  qwenCircuitCaption,
  qwenWakeFailureText
} = require('../console_ui.js');
const {
  deriveSubjectKeysFromQuery,
  loadDisplayedSubjectFactRows,
  dedupeFactLines
} = require('../displayed_facts.js');
const { createPrequeryFacts } = require('../prequery_facts.js');
const { createRuntimeAwareness } = require('../runtime_awareness.js');

const TOKEN = 'edge-tok-ar91-console-followup';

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

describe('D-090 ARC01 console follow-up', function () {
  it('hides unrelated facts, renders safe Markdown, and labels the answering provider', function () {
    assert.deepStrictEqual(deriveSubjectKeysFromQuery('What day is it?'), []);
    assert.ok(deriveSubjectKeysFromQuery('what is our group size now?').indexOf('group') !== -1);
    assert.deepStrictEqual(dedupeFactLines(['Cafe budget 40', 'Cafe budget 40', 'Museum']), ['Cafe budget 40', 'Museum']);

    const html = renderSafeMarkdown('**TL;DR:**\n* Today is Tuesday.\n<script>alert(1)</script>\n| a | b |');
    assert.ok(html.indexOf('<strong>TL;DR:</strong>') !== -1);
    assert.ok(html.indexOf('<li>Today is Tuesday.</li>') !== -1);
    assert.ok(html.indexOf('<script>') === -1);
    assert.ok(html.indexOf('&lt;script&gt;') !== -1);
    assert.ok(html.indexOf('<table') === -1);

    assert.strictEqual(answerProviderLabel({ fallbackUsed: true, provider: 'gemini', leg: 'gemini-fallback' }), 'Answered by Gemini (Qwen asleep)');
    assert.strictEqual(answerProviderLabel({ provider: 'grok', leg: 'grok-fallback' }), 'Answered by Grok');
    assert.strictEqual(answerProviderLabel({ provider: 'qwen', leg: 'qwen' }), 'Answered by Qwen');
    assert.strictEqual(qwenCircuitCaption({ state: 'degraded', lastError: 'qwen_dns_unresolved_EAI_AGAIN' }, { state: 'STOPPED' }), 'Qwen asleep');
    assert.strictEqual(qwenWakeFailureText({ error: 'oauth login required' }), 'Wake failed: Colab sign-in needed');

    const page = buildConsoleHtml({});
    assert.ok(page.indexOf('mobile-web-app-capable') !== -1);
    assert.strictEqual(page.indexOf('apple-mobile-web-app-capable'), -1);
    assert.ok(page.indexOf('overflow-wrap:anywhere') !== -1);
    assert.ok(page.indexOf('Answered by Gemini (Qwen asleep)') !== -1);
    assert.ok(page.indexOf('setStatus("Saved.")') !== -1);
    assert.ok(page.indexOf('shaperOnReply') !== -1);
    assert.strictEqual(page.indexOf('<table'), -1);
    assert.strictEqual(page.indexOf('display:grid'), -1);
  });

  it('returns no displayed facts for What day is it? and matches group size without unrelated rows', async function () {
    const rows = [
      { id: 'adhesive_token:1', facet: 'subject_fact', subject: 'cafe', subjectKey: 'cafe', facts: ['Cafe budget is 40'], searchText: 'cafe budget 40', superseded: false },
      { id: 'adhesive_token:2', facet: 'subject_fact', subject: 'group size', subjectKey: 'group_size', facts: ['Our group size is 8'], searchText: 'group size 8', superseded: false }
    ];
    async function surrealQuery(sql) {
      if (String(sql).indexOf('SELECT in, out FROM supersedes') !== -1) return [{ status: 'OK', result: [] }];
      return [{ status: 'OK', result: rows }];
    }
    const none = await loadDisplayedSubjectFactRows({ surrealQuery: surrealQuery, queryText: 'What day is it?' });
    assert.deepStrictEqual(none, []);
    const matched = await loadDisplayedSubjectFactRows({ surrealQuery: surrealQuery, queryText: 'what is our group size now?' });
    assert.strictEqual(matched.length, 1);
    assert.strictEqual(matched[0].subjectKey, 'group_size');

    const prequery = createPrequeryFacts({
      cfg: { prequeryTimeoutMs: 40 },
      surrealQuery: surrealQuery,
      invokeQwenRaw: async function () { return { ok: false }; },
      invokeGrokCall: async function () { return { ok: false }; },
      invokeGeminiCall: async function () { return { ok: false }; }
    });
    const pre = await prequery.runPreQuery({ userPrompt: 'What day is it?', correlationId: 'd090-day' });
    assert.strictEqual(pre.shapedFactList.some(function (line) { return /cafe|museum|dietary/i.test(line); }), false);

    const awareness = createRuntimeAwareness({ cfg: { surrealPass: 'x' }, surrealQuery: surrealQuery });
    const retrieved = await awareness.retrieveShapedFacts('What day is it?');
    assert.deepStrictEqual(retrieved.shapedFactList, []);
  });

  it('does not trip the Qwen circuit on a passive asleep probe and returns /query provider fields quickly', async function () {
    let probeCalls = 0;
    const mock = http.createServer(function (req, res) {
      const parsedUrl = new URL(req.url, 'http://127.0.0.1');
      if (parsedUrl.pathname === '/health' || parsedUrl.pathname === '/v1/models') {
        probeCalls += 1;
        setTimeout(function () {
          res.writeHead(503);
          res.end('down');
        }, 40);
        return;
      }
      if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
        jsonRes(res, 200, { candidates: [{ content: { parts: [{ text: '**TL;DR:**\n* Today is Tuesday.' }] } }] });
        return;
      }
      if (parsedUrl.pathname === '/rpc') {
        jsonRes(res, 200, { id: 1, result: [{ status: 'OK', result: null }, { status: 'OK', result: [{ id: 'adhesive_token:d090' }] }] });
        return;
      }
      jsonRes(res, 200, { choices: [{ message: { content: 'Grok unused.' } }] });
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
      qwenConnectTimeoutMs: 80,
      qwenReadyProbeTimeoutMs: 80,
      qwenReadyCacheMs: 30000,
      quietLogs: true
    });
    const edgePort = await listenEphemeral(app.server);
    try {
      const t0 = Date.now();
      const first = await fetch('http://127.0.0.1:' + edgePort + '/query', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correlationId: 'd090-day-1',
          query: 'What day is it?',
          skipPreQuery: true,
          webSearch: false
        })
      });
      const firstMs = Date.now() - t0;
      const body = await first.json();
      assert.strictEqual(first.status, 200);
      assert.strictEqual(body.fallbackUsed, true);
      assert.ok(body.provider === 'gemini' || String(body.leg || '').indexOf('gemini') !== -1);
      assert.ok(firstMs < 8000, 'asleep /query should finish under 8s, elapsed=' + firstMs);
      assert.strictEqual(body.qwenCircuit.failures, 0);
      assert.strictEqual(body.qwenCircuit.state, 'closed');
      assert.strictEqual(app.getState().inFlight, 0);

      const probesAfterFirst = probeCalls;
      const t1 = Date.now();
      const second = await fetch('http://127.0.0.1:' + edgePort + '/query', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correlationId: 'd090-day-2',
          query: 'What day is it?',
          skipPreQuery: true,
          webSearch: false
        })
      });
      const secondMs = Date.now() - t1;
      assert.strictEqual(second.status, 200);
      assert.ok(probeCalls === probesAfterFirst, 'cached readiness probe must not re-probe within 30s');
      console.log(JSON.stringify({
        msg: 'd090_query_timing',
        beforeCacheMs: firstMs,
        afterCacheMs: secondMs
      }));
    } finally {
      if (app.qwenLifecycle && app.qwenLifecycle.dispose) app.qwenLifecycle.dispose();
      await closeServer(app.server);
      await closeServer(mock);
    }
  });

  it('returns a failed wake to STOPPED with a Colab sign-in reason', async function () {
    const life = createQwenLifecycle({
      cfg: { qwenIdleTimeoutMs: 60000, qwenAutoWake: true },
      provisioner: {
        resolveBackendName: function () { return 'colab'; },
        provision: async function () { throw new Error('oauth login required'); },
        stop: async function () { return { ok: true }; }
      },
      tailscaleStatusFn: async function () { return {}; },
      fetchFn: async function () { return { status: 503 }; }
    });
    await assert.rejects(function () { return life.wake({ source: 'manual' }); });
    const snap = life.snapshot();
    assert.strictEqual(snap.state, 'STOPPED');
    assert.ok(String(snap.lastError || '').indexOf('Colab sign-in needed') !== -1);
    life.dispose();
  });
});
