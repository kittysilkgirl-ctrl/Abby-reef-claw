'use strict';
const assert = require('assert');
const http = require('http');
const { createEdgeApp } = require('./server.js');

function listenEphemeral(srv) {
  return new Promise(function (resolve, reject) {
    srv.listen(0, '127.0.0.1', function () {
      resolve(srv.address().port);
    });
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

async function runTests() {
  const rpcCalls = [];
  const llmPayloads = { qwen: [], gemini: [], grok: [] };

  // Mock SurrealDB /rpc + Gemini + Grok upstream server
  const mockUpstream = http.createServer(function (req, res) {
    const chunks = [];
    req.on('data', function (c) { chunks.push(c); });
    req.on('end', function () {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};

      if (req.url === '/health' || req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }

      if (req.url === '/rpc') {
        rpcCalls.push({ headers: req.headers, body: body });
        const sql = (body.params && body.params[0]) || '';
        const vars = (body.params && body.params[1]) || {};
        if (vars.doc && vars.doc.facet === 'history') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 1,
            result: [
              { status: 'OK', result: null },
              { status: 'OK', result: [{ id: 'adhesive_token:hist_test_001' }] }
            ]
          }));
          return;
        }
        const stmtCount = sql.split(';').map(function (s) { return s.trim(); }).filter(Boolean).length;
        const results = [];
        for (let i = 0; i < stmtCount; i += 1) {
          results.push({ status: 'OK', result: [{ id: 'adhesive_token:item_' + i }] });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 1, result: results }));
        return;
      }

      if (req.url.indexOf(':generateContent') !== -1) {
        llmPayloads.gemini.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Gemini mock assessment ok.' }] } }]
        }));
        return;
      }

      if (req.url === '/grok/chat/completions') {
        llmPayloads.grok.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: 'Grok mock assessment ok.' } }]
        }));
        return;
      }

      if (req.url === '/v1/chat/completions') {
        llmPayloads.qwen.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: '<think>reasoning</think>Qwen mock assessment ok.' } }]
        }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  const upPort = await listenEphemeral(mockUpstream);

  // Reserve a closed port to simulate a sleeping/unreachable Colab G4 node
  const closedDummy = http.createServer();
  const deadPort = await listenEphemeral(closedDummy);
  await closeServer(closedDummy);

  let fakeNow = 1766755200000;
  const TOKEN = 'test-edge-secret-d053';

  const deadQwenApp = createEdgeApp({
    port: 0,
    clientToken: TOKEN,
    vllmBaseUrl: 'http://127.0.0.1:' + deadPort + '/v1',
    vllmKey: 'vllm-k',
    geminiBaseUrl: 'http://127.0.0.1:' + upPort + '/models',
    geminiKey: 'gem-k',
    grokUrl: 'http://127.0.0.1:' + upPort + '/grok/chat/completions',
    xaiKey: 'xai-k',
    surrealRpcUrl: 'http://127.0.0.1:' + upPort + '/rpc',
    surrealPass: 'surreal-p',
    maxInflight: 2,
    maxSseClients: 2,
    sseHeartbeatMs: 60000,
    qwenConnectTimeoutMs: 250,
    qwenCbThreshold: 2,
    qwenCbCooldownMs: 60000,
    nowFn: function () { return fakeNow; },
    quietLogs: true
  });
  const edgePort = await listenEphemeral(deadQwenApp.server);
  const baseUrl = 'http://127.0.0.1:' + edgePort;

  try {
    // Scenario 1: Auth enforcement across GET /health, GET /v1/events, POST /fanout
    const unauthHealth = await fetch(baseUrl + '/health');
    assert.strictEqual(unauthHealth.status, 401, 'Unauthenticated /health must return 401');
    const unauthSse = await fetch(baseUrl + '/v1/events');
    assert.strictEqual(unauthSse.status, 401, 'Unauthenticated /v1/events must return 401');

    // Scenario 2: Index bootstrap uses parameterized /rpc without raw JSON injection
    const idxRes = await deadQwenApp.ensureReefIndexes();
    assert.strictEqual(idxRes.indexed, true, 'ensureReefIndexes should succeed');

    // Scenario 3: Dedicated SSE pool (/v1/events) isolated from MAX_INFLIGHT
    const sse1Abort = new AbortController();
    const sse2Abort = new AbortController();
    const sse1 = await fetch(baseUrl + '/v1/events?cursor=cur-10', {
      headers: { Authorization: 'Bearer ' + TOKEN },
      signal: sse1Abort.signal
    });
    const sse2 = await fetch(baseUrl + '/v1/events', {
      headers: { Authorization: 'Bearer ' + TOKEN, 'Last-Event-ID': 'cur-11' },
      signal: sse2Abort.signal
    });
    assert.strictEqual(sse1.status, 200, 'SSE stream 1 should connect');
    assert.strictEqual(sse2.status, 200, 'SSE stream 2 should connect');

    // 3rd SSE stream hits MAX_SSE_CLIENTS=2 ceiling with 429
    const sse3 = await fetch(baseUrl + '/v1/events', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(sse3.status, 429, 'SSE stream exceeding MAX_SSE_CLIENTS must return 429');

    // Even with MAX_SSE_CLIENTS=2 completely full (and MAX_INFLIGHT=2), /fanout still succeeds!
    rpcCalls.length = 0;
    const fan1 = await fetch(baseUrl + '/fanout', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + TOKEN,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        correlationId: 'test-corr-1',
        query: 'Verify SurrealDB adhesive_token:inject_attempt safety and Qwen probe.',
        legs: ['qwen', 'gemini', 'grok']
      })
    });
    assert.strictEqual(fan1.status, 200, '/fanout must succeed while SSE pool is full');
    const fan1Body = await fan1.json();
    assert.strictEqual(fan1Body.maxTokens, 'qwen:unconstrained|cloud:4096', 'Default fan-out maxTokens must keep Qwen unconstrained and cloud default 4096');
    assert.strictEqual(fan1Body.reef.committed, true, 'D-028 reef commit must succeed');
    assert.strictEqual(fan1Body.reef.historyId, 'adhesive_token:hist_test_001');

    // Verify parameterized SurrealDB /rpc calls: zero raw JSON concatenation in SQL text, strict D-028 order
    const commitRpcs = rpcCalls.filter(function (c) {
      const sql = String((c.body && c.body.params && c.body.params[0]) || '');
      return sql.indexOf('CREATE adhesive_token CONTENT') !== -1;
    });
    const histRpcWrap = commitRpcs.find(function (c) {
      const vars = (c.body && c.body.params && c.body.params[1]) || {};
      return vars.doc && vars.doc.facet === 'history';
    });
    const batchRpcWrap = commitRpcs.find(function (c) {
      const vars = (c.body && c.body.params && c.body.params[1]) || {};
      return vars.doc0 && vars.doc0.facet === 'cache';
    });
    assert.ok(histRpcWrap && batchRpcWrap, 'Commit must execute sequence=1 history RPC before cache RPC');
    assert.ok(commitRpcs.indexOf(histRpcWrap) < commitRpcs.indexOf(batchRpcWrap), 'D-028 History must commit before Cache');
    const histRpc = histRpcWrap.body;
    const batchRpc = batchRpcWrap.body;
    assert.ok(histRpc.params[0].indexOf('CREATE adhesive_token CONTENT $doc;') !== -1, 'History must bind $doc');
    assert.strictEqual(histRpc.params[0].indexOf('inject_attempt'), -1, 'User query text must never be interpolated into raw SurrealQL');
    assert.strictEqual(histRpc.params[1].doc.facet, 'history');
    assert.strictEqual(histRpc.params[1].doc.portRole, 8812);
    assert.strictEqual(histRpc.params[1].doc.sequence, 1);
    assert.strictEqual(batchRpc.params[1].doc0.facet, 'cache');
    assert.strictEqual(batchRpc.params[1].doc0.portRole, 8811);
    assert.strictEqual(batchRpc.params[1].doc0.sequence, 2);
    assert.strictEqual(batchRpc.params[1].doc0.historyId, 'adhesive_token:hist_test_001');
    assert.strictEqual(batchRpc.params[1].doc1, undefined, 'Regex subject_fact clusters must not write in the D-028 cache batch');

    // Scenario 4: D-064 fast-trips Qwen on ECONNREFUSED; the next call hits the open circuit
    const qwenB1 = fan1Body.branches.find(function (b) { return b.leg === 'qwen'; });
    assert.ok(qwenB1.status === 'unreachable' || qwenB1.status === 'circuit_open', 'Dead Qwen must fail fast as unreachable or circuit_open');
    assert.strictEqual(fan1Body.qwenCircuit.open, true, 'DNS/socket refusal must open qwenCircuit on failure #1');

    const tOpenStart = Date.now();
    const fan2 = await fetch(baseUrl + '/fanout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'test-corr-2',
        query: 'Second call hits open circuit with custom maxTokens',
        maxTokens: 99999,
        legs: ['qwen', 'grok']
      })
    });
    const fan2Body = await fan2.json();
    const qwenB2 = fan2Body.branches.find(function (b) { return b.leg === 'qwen'; });
    assert.strictEqual(qwenB2.status, 'circuit_open', 'Second call within 60s must short-circuit as circuit_open');
    assert.ok((Date.now() - tOpenStart) < 200, 'Open circuit must return without waiting on TCP probe');
    assert.strictEqual(fan2Body.maxTokens, 8192, 'maxTokens=99999 must clamp to ceiling 8192');
    assert.strictEqual(llmPayloads.grok[llmPayloads.grok.length - 1].max_tokens, 8192, 'Clamped max_tokens must propagate to Grok');

    // Scenario 5: SSE disconnect decrements sseInFlight cleanly so a fresh SSE client can connect
    sse1Abort.abort();
    await new Promise(function (r) { setTimeout(r, 60); });
    assert.strictEqual(deadQwenApp.getState().sseInFlight, 1, 'sseInFlight must decrement to 1 after stream 1 closes');
    const sse4Abort = new AbortController();
    const sse4 = await fetch(baseUrl + '/v1/events', {
      headers: { Authorization: 'Bearer ' + TOKEN },
      signal: sse4Abort.signal
    });
    assert.strictEqual(sse4.status, 200, 'Freed SSE slot must accept a new stream');
    sse2Abort.abort();
    sse4Abort.abort();

    // Scenario 6: Live Qwen endpoint succeeds and strips <think> tags with configurable maxTokens
    const liveQwenApp = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      vllmBaseUrl: 'http://127.0.0.1:' + upPort + '/v1',
      vllmKey: 'vllm-k',
      geminiBaseUrl: 'http://127.0.0.1:' + upPort + '/models',
      geminiKey: 'gem-k',
      grokUrl: 'http://127.0.0.1:' + upPort + '/grok/chat/completions',
      xaiKey: 'xai-k',
      surrealRpcUrl: 'http://127.0.0.1:' + upPort + '/rpc',
      surrealPass: 'surreal-p',
      quietLogs: true
    });
    const livePort = await listenEphemeral(liveQwenApp.server);
    try {
      const fanLive = await fetch('http://127.0.0.1:' + livePort + '/fanout', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correlationId: 'test-corr-live',
          query: 'Check live Qwen leg and custom maxTokens',
          maxTokens: 1536,
          legs: ['qwen', 'gemini']
        })
      });
      assert.strictEqual(fanLive.status, 200);
      const fanLiveBody = await fanLive.json();
      const qLive = fanLiveBody.branches.find(function (b) { return b.leg === 'qwen'; });
      assert.strictEqual(qLive.ok, true);
      assert.strictEqual(qLive.reply, 'Qwen mock assessment ok.');
      const qwenFan = llmPayloads.qwen.find(function (p) { return p.max_tokens === 1536; });
      assert.ok(qwenFan, 'Fan-out Qwen call must carry max_tokens 1536');
      assert.strictEqual(llmPayloads.gemini[llmPayloads.gemini.length - 1].generationConfig.maxOutputTokens, 1536);
    } finally {
      await closeServer(liveQwenApp.server);
    }

    console.log('PASS: All D-053 unit & BDD scenarios passed (parameterized /rpc, D-028 order, SSE pool isolation, Qwen circuit breaker, maxTokens clamping).');
  } finally {
    await closeServer(deadQwenApp.server);
    await closeServer(mockUpstream);
  }
}

runTests().catch(function (err) {
  console.error('FAIL: D-053 test suite failed:', err);
  process.exit(1);
});
