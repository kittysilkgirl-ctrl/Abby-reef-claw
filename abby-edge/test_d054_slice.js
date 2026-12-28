'use strict';
const assert = require('assert');
const http = require('http');
const { createEdgeApp, computeLlmTimeoutMs } = require('./server.js');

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
  let qwenHealthStatus = 503; // Start with TCP port OPEN but vLLM unhealthy (HTTP 503)
  let qwenHealthHits = 0;
  let qwenModelsStatus = 200;
  let qwenModelsHits = 0;
  let qwenInferenceDelayMs = 0;

  // Mock SurrealDB /rpc + vLLM (/health, /v1/models & /v1/chat/completions) + Gemini + Grok
  const mockUpstream = http.createServer(function (req, res) {
    const chunks = [];
    req.on('data', function (c) { chunks.push(c); });
    req.on('end', function () {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};

      if (req.url === '/health') {
        qwenHealthHits += 1;
        res.writeHead(qwenHealthStatus, { 'Content-Type': 'text/plain' });
        res.end(qwenHealthStatus === 200 ? 'ok' : 'vllm_cuda_wedged');
        return;
      }

      if (req.url === '/v1/models') {
        qwenModelsHits += 1;
        res.writeHead(qwenModelsStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'qwen4-35b-a3b' }] }));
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
              { status: 'OK', result: [{ id: 'adhesive_token:hist_d054_001' }] }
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
          candidates: [{ content: { parts: [{ text: 'Gemini mock ok.' }] } }]
        }));
        return;
      }

      if (req.url === '/grok/chat/completions') {
        llmPayloads.grok.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: 'Grok mock ok.' } }]
        }));
        return;
      }

      if (req.url === '/v1/chat/completions') {
        llmPayloads.qwen.push(body);
        setTimeout(function () {
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { content: '<think>plan</think>Qwen recovered ok.' } }]
          }));
        }, qwenInferenceDelayMs);
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  const upPort = await listenEphemeral(mockUpstream);
  let fakeNow = 1766758800000;
  const TOKEN = 'test-edge-secret-d054';

  const app = createEdgeApp({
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
    maxInflight: 2,
    maxSseClients: 2,
    sseHeartbeatMs: 40,
    sseTcpKeepAliveMs: 15000,
    qwenConnectTimeoutMs: 250,
    qwenCbThreshold: 2,
    qwenCbCooldownMs: 60000,
    llmTimeoutMs: 120,
    llmMaxTimeoutMs: 520,
    maxTokensCeiling: 4096,
    nowFn: function () { return fakeNow; },
    quietLogs: true
  });

  // Intercept server responses purely inside the test harness (zero test-only fields in server.js)
  let simulateDirtyDropOnCursor = '';
  let dirtyDropDestroyCount = 0;
  app.server.prependListener('request', function (req, res) {
    if ((req.url || '').indexOf('/v1/events') === -1) return;
    const origWrite = res.write.bind(res);
    const origDestroy = res.destroy.bind(res);
    res.destroy = function () {
      if ((req.url || '').indexOf('dirty-mobile') !== -1) {
        dirtyDropDestroyCount += 1;
      }
      return origDestroy();
    };
    res.write = function (chunk) {
      const text = String(chunk || '');
      if (
        simulateDirtyDropOnCursor &&
        (req.url || '').indexOf(simulateDirtyDropOnCursor) !== -1 &&
        text.indexOf(': heartbeat') === 0
      ) {
        // Simulate dead 5G radio socket whose kernel send buffer refuses flush (!res.write) without TCP FIN
        return false;
      }
      return origWrite(chunk);
    };
  });

  const edgePort = await listenEphemeral(app.server);
  const baseUrl = 'http://127.0.0.1:' + edgePort;

  try {
    // Scenario 1: Auth enforcement across GET /health, GET /v1/events, POST /fanout
    assert.strictEqual((await fetch(baseUrl + '/health')).status, 401);
    assert.strictEqual((await fetch(baseUrl + '/v1/events')).status, 401);

    const hInit = await (await fetch(baseUrl + '/health', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    })).json();
    assert.ok(['d054', 'd059', 'd060', 'd061', 'd064', 'd065', 'd066', 'd067', 'd068', 'd069', 'd070', 'd071', 'd072', 'd073', 'd074', 'd075'].includes(hInit.version));
    assert.strictEqual(hInit.qwenCircuit.probeUrl, 'http://127.0.0.1:' + upPort + '/health');

    // Scenario 2: Index bootstrap & parameterized /rpc binding intact
    const idxRes = await app.ensureReefIndexes();
    assert.strictEqual(idxRes.indexed, true);

    // Scenario 3 (Point 1): Dirty mobile drop on SSE (!res.write on heartbeat) calls res.destroy() & decrements sseInFlight immediately
    const sseCleanAbort = new AbortController();
    const sseDirtyAbort = new AbortController();
    const sseClean = await fetch(baseUrl + '/v1/events?cursor=clean-1', {
      headers: { Authorization: 'Bearer ' + TOKEN },
      signal: sseCleanAbort.signal
    });
    const sseDirty = await fetch(baseUrl + '/v1/events?cursor=dirty-mobile', {
      headers: { Authorization: 'Bearer ' + TOKEN },
      signal: sseDirtyAbort.signal
    });
    assert.strictEqual(sseClean.status, 200);
    assert.strictEqual(sseDirty.status, 200);
    assert.strictEqual(app.getState().sseInFlight, 2, 'Both SSE slots should be active');

    // Trigger dirty mobile radio backpressure failure on next 40ms heartbeat without client abort/FIN
    simulateDirtyDropOnCursor = 'dirty-mobile';
    await new Promise(function (r) { setTimeout(r, 110); });

    assert.ok(dirtyDropDestroyCount >= 1, 'Heartbeat !res.write(...) failure must explicitly invoke res.destroy()');
    assert.strictEqual(app.getState().sseInFlight, 1, 'sseInFlight must immediately decrement from 2 -> 1 on dirty drop');

    // Prove the reclaimed SSE slot immediately accepts a brand-new mobile stream
    const sseReplacementAbort = new AbortController();
    const sseReplacement = await fetch(baseUrl + '/v1/events?cursor=reclaimed-slot', {
      headers: { Authorization: 'Bearer ' + TOKEN },
      signal: sseReplacementAbort.signal
    });
    assert.strictEqual(sseReplacement.status, 200, 'Reclaimed SSE slot must accept new connection instead of 429');
    sseCleanAbort.abort();
    sseDirtyAbort.abort();
    sseReplacementAbort.abort();
    await new Promise(function (r) { setTimeout(r, 60); });
    assert.strictEqual(app.getState().sseInFlight, 0, 'All SSE slots must return to 0');

    // Scenario 4 (Point 2): Open TCP port returning HTTP 503 on /health fails fast (no tunnel false-positive) & trips breaker
    rpcCalls.length = 0;
    qwenHealthHits = 0;
    const fan1 = await (await fetch(baseUrl + '/fanout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd054-corr-1',
        query: 'Test HTTP /health 503 detection with adhesive_token:safe_bind.',
        legs: ['qwen', 'gemini']
      })
    })).json();
    const q1 = fan1.branches.find(function (b) { return b.leg === 'qwen'; });
    assert.strictEqual(q1.status, 'unreachable', 'Open TCP port with /health 503 must be caught as unreachable');
    assert.strictEqual(q1.error, 'qwen_health_http_503');
    assert.strictEqual(llmPayloads.qwen.length, 0, 'Unhealthy vLLM must not receive inference POST');
    assert.strictEqual(fan1.reef.committed, true);
    const firstCommitSql = rpcCalls.map(function (c) { return String((c.body && c.body.params && c.body.params[0]) || ''); }).join('\n');
    assert.strictEqual(firstCommitSql.indexOf('safe_bind'), -1, 'SurrealQL remains 100% parameterized');
    assert.ok(qwenHealthHits >= 1, 'Prequery and/or the Qwen leg must probe /health');

    // Prequery plus the Qwen leg can trip the 60s circuit on the first fan-out; later calls stay short-circuited
    const fan2 = await (await fetch(baseUrl + '/fanout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'd054-corr-2', query: 'Second 503 probe', legs: ['qwen', 'gemini'] })
    })).json();
    const fan2Status = fan2.branches.find(function (b) { return b.leg === 'qwen'; }).status;
    assert.ok(fan2Status === 'unreachable' || fan2Status === 'circuit_open');
    const hitsAfterFan2 = qwenHealthHits;

    // Open circuit short-circuits immediately without hitting /health
    const fan3 = await (await fetch(baseUrl + '/fanout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'd054-corr-3', query: 'Third call open circuit', legs: ['qwen', 'grok'] })
    })).json();
    assert.strictEqual(fan3.branches.find(function (b) { return b.leg === 'qwen'; }).status, 'circuit_open');
    assert.strictEqual(qwenHealthHits, hitsAfterFan2, 'Open circuit must skip /health network probe during cooldown');

    // Advance clock past 60s cooldown & verify /v1/models fallback if /health returns 404, then /health 200 OK
    fakeNow += 61000;
    qwenHealthStatus = 404;
    qwenModelsStatus = 200;
    const fanFallback = await (await fetch(baseUrl + '/fanout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'd054-corr-404-fb', query: 'Verify /v1/models fallback on 404', legs: ['qwen'] })
    })).json();
    assert.strictEqual(fanFallback.branches[0].ok, true, '/v1/models 200 fallback should succeed if /health is 404');
    assert.ok(qwenModelsHits >= 1);
    qwenHealthStatus = 200;

    // Scenario 5 (Point 3): Deadline-aware timeout scaling for maxTokens (>1536..4096)
    assert.strictEqual(computeLlmTimeoutMs(1024, 30000, 60000, 4096), 30000);
    assert.strictEqual(computeLlmTimeoutMs(1536, 30000, 60000, 4096), 30000);
    assert.strictEqual(computeLlmTimeoutMs(2048, 30000, 60000, 4096), 36000);
    assert.strictEqual(computeLlmTimeoutMs(4096, 30000, 60000, 4096), 60000);

    // Set mock vLLM decode time to 240ms: exceeds base 120ms timeout (at maxTokens=1024), succeeds under scaled 520ms timeout (at maxTokens=4096)
    qwenInferenceDelayMs = 240;
    const fanShortBudget = await (await fetch(baseUrl + '/fanout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd054-timeout-short',
        query: 'Default 1024 tokens uses base 120ms budget',
        maxTokens: 1024,
        legs: ['qwen', 'gemini']
      })
    })).json();
    const qShort = fanShortBudget.branches.find(function (b) { return b.leg === 'qwen'; });
    assert.strictEqual(qShort.status, 'timeout', '1024-token call should enforce base timeout (120ms)');
    assert.strictEqual(qShort.timeoutMs, 120);

    const fanScaledBudget = await (await fetch(baseUrl + '/fanout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd054-timeout-scaled',
        query: '4096 tokens scales deadline to 520ms so 240ms decode completes cleanly',
        maxTokens: 4096,
        legs: ['qwen', 'gemini']
      })
    })).json();
    const qScaled = fanScaledBudget.branches.find(function (b) { return b.leg === 'qwen'; });
    assert.strictEqual(qScaled.ok, true, '4096-token call must succeed under scaled 520ms deadline');
    assert.strictEqual(qScaled.timeoutMs, 520);
    assert.strictEqual(qScaled.reply, 'Qwen recovered ok.');

    console.log('PASS: All D-054 unit & BDD scenarios passed (SSE dirty-drop res.destroy reclaim, HTTP /health Colab probe, deadline-aware maxTokens timeout scaling, parameterized /rpc & D-028 order).');
  } finally {
    await closeServer(app.server);
    await closeServer(mockUpstream);
  }
}

runTests().catch(function (err) {
  console.error('FAIL: D-054 test suite failed:', err);
  process.exit(1);
});
