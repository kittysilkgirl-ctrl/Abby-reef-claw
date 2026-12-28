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
    try { srv.close(function () { resolve(); }); } catch (e) { resolve(); }
  });
}

async function runTests() {
  const rpcCalls = [];
  const qwenBodies = [];
  const geminiBodies = [];
  let geminiQueue = [];
  let qwenQueue = [];
  let qwenHealthStatus = 200;

  const mockUpstream = http.createServer(function (req, res) {
    const chunks = [];
    req.on('data', function (c) { chunks.push(c); });
    req.on('end', function () {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};

      if (req.url === '/health') {
        res.writeHead(qwenHealthStatus, { 'Content-Type': 'text/plain' });
        res.end(qwenHealthStatus === 200 ? 'ok' : 'down');
        return;
      }

      if (req.url === '/rpc') {
        rpcCalls.push(body);
        const sql = (body.params && body.params[0]) || '';
        const vars = (body.params && body.params[1]) || {};
        if (vars.doc && vars.doc.facet === 'history') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 1,
            result: [
              { status: 'OK', result: null },
              { status: 'OK', result: [{ id: 'adhesive_token:hist_d056_001' }] }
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
        geminiBodies.push(body);
        const gemPrompt = ((((body.contents || [])[0] || {}).parts || [])[0] || {}).text || '';
        if (String(gemPrompt).indexOf('Extract a strict JSON object') !== -1 || String(gemPrompt).indexOf('Manufacture 8 to 16 targeted research queries') !== -1 || String(gemPrompt).indexOf('Extract confirmed subject facts') !== -1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"facts":[],"userFacts":[],"entities":[],"claimsToVerify":[],"searchHints":[],"queries":[]}' }] } }]
          }));
          return;
        }
        const nextGem = geminiQueue.shift();
        if (!nextGem) {
          res.writeHead(500);
          res.end('no_mock_gemini_response');
          return;
        }
        res.writeHead(nextGem.httpStatus || 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          candidates: [{
            finishReason: nextGem.finishReason || 'STOP',
            content: {
              parts: [
                { thought: true, text: 'long internal thought trace' },
                { text: typeof nextGem.payload === 'string' ? nextGem.payload : JSON.stringify(nextGem.payload) }
              ]
            }
          }]
        }));
        return;
      }

      if (req.url === '/v1/chat/completions') {
        qwenBodies.push(body);
        const qwenUser = ((body.messages || []).filter(function (m) { return m.role === 'user'; })[0] || {}).content || '';
        if (String(qwenUser).indexOf('Extract a strict JSON object') !== -1 || String(qwenUser).indexOf('Manufacture 8 to 16 targeted research queries') !== -1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { content: '{"userFacts":[],"entities":[],"claimsToVerify":[],"searchHints":[],"queries":[]}' } }]
          }));
          return;
        }
        const nextQwen = qwenQueue.shift();
        if (!nextQwen) {
          res.writeHead(500);
          res.end('no_mock_qwen_response');
          return;
        }
        res.writeHead(nextQwen.httpStatus || 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            finish_reason: nextQwen.finishReason || 'stop',
            message: { content: nextQwen.content }
          }]
        }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  const upPort = await listenEphemeral(mockUpstream);
  const TOKEN = 'test-edge-secret-d056';
  let fakeNow = 1766766000000;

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
    qwenConnectTimeoutMs: 250,
    nowFn: function () { return fakeNow; },
    quietLogs: true
  });

  const edgePort = await listenEphemeral(app.server);
  const baseUrl = 'http://127.0.0.1:' + edgePort;

  try {
    // Scenario 1: Unleashed Qwen (NO max_tokens field sent to vLLM!), temp=0.6, top_p=0.95,
    // Gemini Stage 1 & Stage 3 get maxOutputTokens=8192, and SINGLE_FILE_CODE strips outer fences cleanly!
    qwenBodies.length = 0;
    geminiBodies.length = 0;
    geminiQueue = [
      {
        payload: {
          prepassDecision: 'READY',
          deliverableMode: 'SINGLE_FILE_CODE',
          functionalReviewNotes: ['Single module only; return native Python float.'],
          augmentedRequirement: 'Implement resolve_six_matrices(seed=None) -> float in one self-contained Python file.',
          acceptanceCriteria: ['AC-1: Return native float sum of M1 @ M2.T @ M3 @ M4.T @ M5 @ M6.T.'],
          implementationTraps: ['TRAP-1: Do not emit a second pytest file; transpose M2, M4, M6 consistently.'],
          blockingIssues: []
        }
      },
      {
        payload: {
          verdict: 'PASS',
          summary: 'Clean single-file module; all criteria met.',
          metCriteria: ['AC-1'],
          unmetCriteria: [],
          defects: [],
          remediationGuidance: []
        }
      }
    ];
    qwenQueue = [
      {
        content: '<think>Dry-running shapes: (3,6)@(6,3)->(3,3)...</think>\n```python\nimport numpy as np\n\ndef resolve_six_matrices(seed=None):\n    return 1.0\n```'
      }
    ];

    const passBody = await (await fetch(baseUrl + '/workflow/cr', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd056-pass-unleashed',
        cr: 'CR-MAT-002',
        requirement: 'Generate 6 (3x6) float64 matrices and resolve alternating transpose product to float.'
      })
    })).json();

    assert.strictEqual(passBody.ok, true);
    assert.strictEqual(passBody.workflowStatus, 'PASSED');
    assert.strictEqual(passBody.qwenMaxTokens, 'unconstrained_vllm_context');
    assert.strictEqual('max_tokens' in qwenBodies[0], false, 'Local vLLM Qwen request must OMIT max_tokens by default!');
    assert.strictEqual(qwenBodies[0].temperature, 0.6, 'Qwen thinking mode must use temperature=0.6');
    assert.strictEqual(qwenBodies[0].top_p, 0.95, 'Qwen thinking mode must use top_p=0.95');
    assert.ok(qwenBodies[0].messages[0].content.indexOf('TRAP-1') !== -1, 'Stage 1 traps must steer Qwen prompt');
    assert.strictEqual(geminiBodies[0].generationConfig.maxOutputTokens, 8192, 'Stage 1 Gemini must have 8192 maxOutputTokens');
    assert.strictEqual(geminiBodies[1].generationConfig.maxOutputTokens, 8192, 'Stage 3 Gemini must have 8192 maxOutputTokens');
    assert.strictEqual(passBody.codeArtifact.indexOf('```'), -1, 'SINGLE_FILE_CODE must unwrap outer Markdown code fences');
    assert.ok(passBody.codeArtifact.startsWith('import numpy as np'));

    // Scenario 2: /fanout also omits max_tokens on local Qwen while capping cloud Gemini at the D-058 default
    qwenBodies.length = 0;
    geminiBodies.length = 0;
    qwenQueue = [{ content: '<think>ok</think>Qwen unconstrained fanout reply.' }];
    geminiQueue = [{ payload: 'Gemini capped fanout reply.' }];
    const fanBody = await (await fetch(baseUrl + '/fanout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd056-fanout-unleashed',
        query: 'Quick check',
        legs: ['qwen', 'gemini']
      })
    })).json();
    assert.strictEqual(fanBody.branches.find(function (b) { return b.leg === 'qwen'; }).ok, true);
    const qwenFanBody = qwenBodies.find(function (p) {
      const user = ((p.messages || []).filter(function (m) { return m.role === 'user'; })[0] || {}).content || '';
      return String(user).indexOf('Quick check') !== -1 && String(user).indexOf('Extract a strict JSON object') === -1;
    });
    assert.ok(qwenFanBody, 'Fan-out Qwen body must be recorded');
    assert.strictEqual('max_tokens' in qwenFanBody, false, '/fanout must also omit max_tokens on local Qwen by default');
    const gemFanBody = geminiBodies.find(function (p) {
      const text = ((((p.contents || [])[0] || {}).parts || [])[0] || {}).text || '';
      return String(text).indexOf('Quick check') !== -1 && String(text).indexOf('Extract a strict JSON object') === -1;
    });
    assert.ok(gemFanBody, 'Fan-out Gemini body must be recorded');
    assert.strictEqual(gemFanBody.generationConfig.maxOutputTokens, 4096, 'Paid cloud leg keeps 4096 default on /fanout');

    // Scenario 3: Opt-in --repair (repair: true) recovers a Stage 3 gate rejection in 1 repair pass
    qwenBodies.length = 0;
    geminiQueue = [
      {
        payload: {
          prepassDecision: 'READY',
          deliverableMode: 'SINGLE_FILE_CODE',
          functionalReviewNotes: ['Reject bool seed.'],
          augmentedRequirement: 'Reject bool seed with TypeError.',
          acceptanceCriteria: ['AC-1: Raise TypeError on bool seed.'],
          implementationTraps: ['TRAP-1: bool subclasses int in Python.'],
          blockingIssues: []
        }
      },
      {
        payload: {
          verdict: 'FAIL',
          summary: 'Forgot isinstance(seed, bool) check.',
          metCriteria: [],
          unmetCriteria: ['AC-1'],
          defects: ['isinstance(True, int) allowed bool seed through.'],
          remediationGuidance: ['Check if isinstance(seed, bool) before isinstance(seed, int).']
        }
      },
      {
        payload: {
          verdict: 'PASS',
          summary: 'Repair pass fixed bool seed validation.',
          metCriteria: ['AC-1'],
          unmetCriteria: [],
          defects: [],
          remediationGuidance: []
        }
      }
    ];
    qwenQueue = [
      { content: '```python\ndef f(seed=None):\n    if seed is not None and not isinstance(seed, int): raise TypeError()\n```' },
      { content: '```python\ndef f(seed=None):\n    if isinstance(seed, bool) or (seed is not None and not isinstance(seed, int)): raise TypeError()\n```' }
    ];
    const repairedBody = await (await fetch(baseUrl + '/workflow/cr', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd056-repair-pass',
        cr: 'CR-SEED',
        requirement: 'Validate int seed.',
        repair: true
      })
    })).json();
    assert.strictEqual(repairedBody.ok, true);
    assert.strictEqual(repairedBody.workflowStatus, 'PASSED');
    assert.strictEqual(repairedBody.repairUsed, true);
    assert.strictEqual(qwenBodies.length, 2, 'Opt-in repair must invoke Qwen twice (initial + 1 repair)');
    assert.ok(repairedBody.codeArtifact.indexOf('isinstance(seed, bool)') !== -1);

    // Scenario 4: Physical vLLM context exhaustion (finish_reason='length') fails closed at qwen_coding
    geminiQueue = [
      {
        payload: {
          prepassDecision: 'READY',
          deliverableMode: 'SINGLE_FILE_CODE',
          functionalReviewNotes: [],
          augmentedRequirement: ' test ',
          acceptanceCriteria: ['AC-1: test'],
          implementationTraps: [],
          blockingIssues: []
        }
      }
    ];
    qwenQueue = [{ finishReason: 'length', content: 'def partial_cut():' }];
    const qLenFail = await (await fetch(baseUrl + '/workflow/cr', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'd056-qwen-len', cr: 'CR-LEN', requirement: 'req' })
    })).json();
    assert.strictEqual(qLenFail.ok, false);
    assert.strictEqual(qLenFail.workflowStatus, 'STEP_FAILED');
    assert.strictEqual(qLenFail.failedStage, 'qwen_coding');
    assert.strictEqual(qLenFail.failureReason, 'qwen_context_limit_reached');

    // Scenario 5: Gemini MAX_TOKENS finishReason fails closed cleanly
    geminiQueue = [
      {
        payload: {
          prepassDecision: 'READY',
          deliverableMode: 'SINGLE_FILE_CODE',
          functionalReviewNotes: [],
          augmentedRequirement: 'Valid req',
          acceptanceCriteria: ['AC-1: valid'],
          implementationTraps: [],
          blockingIssues: []
        }
      },
      {
        finishReason: 'MAX_TOKENS',
        payload: '{"verdict":"PASS","summary":"unterminated...'
      }
    ];
    qwenQueue = [{ content: '```python\nx = 1\n```' }];
    const gMaxFail = await (await fetch(baseUrl + '/workflow/cr', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'd056-gem-trunc', cr: 'CR-TRUNC', requirement: 'req' })
    })).json();
    assert.strictEqual(gMaxFail.ok, false);
    assert.strictEqual(gMaxFail.workflowStatus, 'STEP_FAILED');
    assert.strictEqual(gMaxFail.failedStage, 'gemini_gate_review');
    assert.ok(gMaxFail.failureReason.indexOf('gemini_gate_truncated_max_tokens_') === 0);

    console.log('PASS: All D-056 scenarios passed (unconstrained local Qwen context, 0.6/0.95 thinking steering, SINGLE_FILE_CODE fence unwrap, 8192 Gemini JSON budget, opt-in 1-pass repair, and finishReason truncation guards).');
  } finally {
    await closeServer(app.server);
    await closeServer(mockUpstream);
  }
}

runTests().catch(function (err) {
  console.error('FAIL: D-056 test suite failed:', err);
  process.exit(1);
});
