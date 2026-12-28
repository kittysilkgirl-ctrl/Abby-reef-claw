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
  let geminiQueue = [];
  let qwenQueue = [];
  let qwenHealthStatus = 200;
  let geminiCalls = 0;
  let qwenCalls = 0;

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
              { status: 'OK', result: [{ id: 'adhesive_token:hist_d055_001' }] }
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
        geminiCalls += 1;
        const mime = body.generationConfig && body.generationConfig.responseMimeType;
        if (mime === 'application/json') {
          // Stage 1 / Stage 3 keep JSON MIME.
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            candidates: [{
              finishReason: 'STOP',
              content: { parts: [{ text: 'function fallbackRecoverAndStream() { return "gemini-fallback-code"; }' }] }
            }]
          }));
          return;
        }
        assert.strictEqual(
          mime,
          'application/json',
          'Workflow Gemini calls must enforce responseMimeType=application/json'
        );
        const gemPrompt = ((((body.contents || [])[0] || {}).parts || [])[0] || {}).text || '';
        if (String(gemPrompt).indexOf('Extract confirmed subject facts') !== -1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"facts":[]}' }] } }]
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
            content: {
              parts: [
                { thought: true, text: 'internal hidden thought that must be ignored' },
                { text: typeof nextGem.payload === 'string' ? nextGem.payload : JSON.stringify(nextGem.payload) }
              ]
            }
          }]
        }));
        return;
      }

      if (req.url === '/v1/chat/completions') {
        qwenCalls += 1;
        const nextQwen = qwenQueue.shift();
        if (!nextQwen) {
          res.writeHead(500);
          res.end('no_mock_qwen_response');
          return;
        }
        res.writeHead(nextQwen.httpStatus || 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: nextQwen.content } }]
        }));
        return;
      }

      if (String(req.url || '').indexOf('/grok/') !== -1) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'grok_offline_in_d055' }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  const upPort = await listenEphemeral(mockUpstream);
  const TOKEN = 'test-edge-secret-d055';
  let fakeNow = 1766762400000;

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
    qwenCbThreshold: 2,
    qwenCbCooldownMs: 60000,
    nowFn: function () { return fakeNow; },
    quietLogs: true
  });

  const edgePort = await listenEphemeral(app.server);
  const baseUrl = 'http://127.0.0.1:' + edgePort;

  try {
    // Scenario 0: Boundary auth & input validation
    assert.strictEqual((await fetch(baseUrl + '/workflow/cr', { method: 'POST' })).status, 401);
    const badCr = await fetch(baseUrl + '/workflow/cr', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'wf-bad-1', cr: '', requirement: 'some req' })
    });
    assert.strictEqual(badCr.status, 400);
    assert.strictEqual((await badCr.json()).error, 'cr_invalid');

    // Scenario 1: Happy-path 3-stage PASSED (Gemini Pre-Pass -> Qwen Coding -> Gemini Gate PASS)
    rpcCalls.length = 0;
    geminiCalls = 0;
    qwenCalls = 0;
    geminiQueue = [
      {
        payload: {
          prepassDecision: 'READY',
          functionalReviewNotes: ['Preserve X-Client-Request-Id across OutcomeUnknown retries.'],
          augmentedRequirement: 'Implement dispatchLaunch retry preserving pendingLaunchRequestId on OutcomeUnknown.',
          acceptanceCriteria: [
            'AC-1: Reuse pendingLaunchRequestId when prior attempt returned OutcomeUnknown.',
            'AC-2: Mint fresh requestId only after terminal Ok or non-OutcomeUnknown error.'
          ],
          blockingIssues: []
        }
      },
      {
        payload: '```json\n' + JSON.stringify({
          verdict: 'PASS',
          summary: 'Implementation satisfies AC-1 and AC-2 cleanly with zero leaks.',
          metCriteria: ['AC-1', 'AC-2'],
          unmetCriteria: [],
          defects: [],
          remediationGuidance: []
        }) + '\n```'
      }
    ];
    qwenQueue = [
      {
        content: '<think>Drafting Kotlin state holder...</think>\nclass LaunchCoordinator {\n  private var pendingId: String? = null\n  fun nextId(): String = pendingId ?: mintNew()\n}'
      }
    ];

    const passRes = await fetch(baseUrl + '/workflow/cr', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'wf-pass-001',
        cr: { id: 'CR-201', title: 'Preserve launch idempotency ID', targetFiles: ['SupervisionViewModel.kt'] },
        requirement: 'Keep the same request ID when launch fails with OutcomeUnknown.'
      })
    });
    assert.strictEqual(passRes.status, 200);
    const passBody = await passRes.json();
    assert.strictEqual(passBody.ok, true);
    assert.strictEqual(passBody.workflowStatus, 'PASSED');
    assert.strictEqual(passBody.failedStage, null);
    assert.strictEqual(geminiCalls, 2, 'Gemini must run Stage 1 and Stage 3');
    assert.strictEqual(qwenCalls, 1, 'Qwen must run Stage 2 once');
    assert.ok(passBody.codeArtifact.indexOf('<think>') === -1, '<think> block must be stripped from returned codeArtifact');
    assert.ok(passBody.codeArtifact.indexOf('class LaunchCoordinator') !== -1);
    assert.strictEqual(passBody.stages.length, 3);
    assert.strictEqual(passBody.reef.committed, true);
    // Verify strict D-028 write order on SurrealDB /rpc
    assert.strictEqual(rpcCalls.length, 2);
    assert.strictEqual(rpcCalls[0].params[1].doc.facet, 'history');
    assert.strictEqual(rpcCalls[0].params[1].doc.portRole, 8812);
    assert.strictEqual(rpcCalls[0].params[1].doc.route, 'workflow_cr');
    assert.strictEqual(rpcCalls[1].params[1].doc0.facet, 'cache');
    assert.strictEqual(rpcCalls[1].params[1].doc0.portRole, 8811);

    // Scenario 2: Gemini Stage 3 rejects Qwen code -> STEP_FAILED with full augmented feedback + draft code (no retry loop)
    geminiCalls = 0;
    qwenCalls = 0;
    geminiQueue = [
      {
        payload: {
          prepassDecision: 'READY',
          functionalReviewNotes: ['Must clear unlockedSignature in finally block.'],
          augmentedRequirement: 'Clear RealBiometricApprover.unlockedSignature inside finally after signCanonical.',
          acceptanceCriteria: ['AC-1: Clear unlockedSignature in finally block even if sign() throws.'],
          blockingIssues: []
        }
      },
      {
        payload: {
          verdict: 'FAIL',
          summary: 'unlockedSignature is cleared only on the happy path, leaking if sign() throws.',
          metCriteria: [],
          unmetCriteria: ['AC-1: Clear unlockedSignature in finally block even if sign() throws.'],
          defects: ['Missing try/finally around signature.sign() in RealBiometricApprover.kt'],
          remediationGuidance: ['Wrap signature.update + signature.sign in try { ... } finally { unlockedSignature = null }.']
        }
      }
    ];
    qwenQueue = [
      {
        content: 'fun signCanonical(payload: ByteArray): ByteArray {\n  val sig = unlockedSignature!!\n  val out = sig.sign()\n  unlockedSignature = null\n  return out\n}'
      }
    ];

    const failGateRes = await fetch(baseUrl + '/v1/workflows/cr', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'wf-fail-gate-002',
        cr: 'CR-202: Harden RealBiometricApprover single-use signature lifecycle',
        requirement: 'Clear unlockedSignature after signing.'
      })
    });
    assert.strictEqual(failGateRes.status, 200);
    const failGateBody = await failGateRes.json();
    assert.strictEqual(failGateBody.ok, false);
    assert.strictEqual(failGateBody.workflowStatus, 'STEP_FAILED');
    assert.strictEqual(failGateBody.failedStage, 'gemini_gate_review');
    assert.strictEqual(qwenCalls, 1, 'Must NOT enter hidden multi-turn Qwen retry loop');
    assert.ok(failGateBody.augmentedRequirement.indexOf('finally') !== -1);
    assert.ok(failGateBody.codeArtifact.indexOf('signCanonical') !== -1, 'Draft Qwen code must be returned for inspection');
    assert.strictEqual(failGateBody.gateReview.defects.length, 1);
    assert.ok(failGateBody.augmentedFailureReport.indexOf('WORKFLOW STATUS: STEP_FAILED') !== -1);
    assert.ok(failGateBody.augmentedFailureReport.indexOf('REMEDIATION GUIDANCE:') !== -1);

    // Scenario 3: Qwen offline on Colab -> Grok unavailable -> Gemini coding fallback, then Stage 3 gate
    qwenHealthStatus = 503;
    geminiCalls = 0;
    qwenCalls = 0;
    geminiQueue = [
      {
        payload: {
          prepassDecision: 'READY',
          functionalReviewNotes: ['Add exponential backoff to SSE reconnects.'],
          augmentedRequirement: 'Use capped jittered backoff (1s..30s) in RemoteAbbyClawGateway.recoverAndStream().',
          acceptanceCriteria: ['AC-1: Backoff starts at 1s and caps at 30s.'],
          blockingIssues: []
        }
      },
      {
        payload: {
          verdict: 'PASS',
          summary: 'Fallback implementation satisfies AC-1.',
          metCriteria: ['AC-1'],
          unmetCriteria: [],
          defects: [],
          remediationGuidance: []
        }
      }
    ];

    const failQwenBody = await (await fetch(baseUrl + '/workflow/cr', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'wf-fail-qwen-003',
        cr: 'CR-203: SSE backoff in RemoteAbbyClawGateway',
        requirement: 'Do not tight-loop SSE reconnects.'
      })
    })).json();
    assert.strictEqual(failQwenBody.codingFallbackUsed, true);
    assert.strictEqual(failQwenBody.codingFallbackProvider, 'gemini');
    assert.ok(failQwenBody.codeArtifact.indexOf('fallbackRecoverAndStream') !== -1);
    assert.ok(failQwenBody.augmentedRequirement.indexOf('recoverAndStream') !== -1, 'Stage 1 augmentedRequirement must still be returned');
    qwenHealthStatus = 200;

    // Scenario 4: Contradictory CR blocked in Stage 1 -> STEP_FAILED at gemini_prepass without calling Qwen
    geminiCalls = 0;
    qwenCalls = 0;
    geminiQueue = [
      {
        payload: {
          prepassDecision: 'BLOCKED',
          functionalReviewNotes: ['CR asks to remove INTERNET permission while adding live HTTPS polling.'],
          augmentedRequirement: '',
          acceptanceCriteria: [],
          blockingIssues: ['Cannot perform live HTTPS calls without android.permission.INTERNET.']
        }
      }
    ];
    const blockedBody = await (await fetch(baseUrl + '/workflow/cr', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'wf-blocked-004',
        cr: 'CR-204: Drop INTERNET permission from AndroidManifest.xml',
        requirement: 'Poll https://claw.codebabe.dev directly from the APK.'
      })
    })).json();
    assert.strictEqual(blockedBody.ok, false);
    assert.strictEqual(blockedBody.workflowStatus, 'STEP_FAILED');
    assert.strictEqual(blockedBody.failedStage, 'gemini_prepass');
    assert.strictEqual(qwenCalls, 0, 'Qwen must not be invoked when Stage 1 blocks the CR');

    // Scenario 5: Fail-closed guard — Gemini returns verdict=PASS with non-empty unmetCriteria -> downgraded to STEP_FAILED
    geminiQueue = [
      {
        payload: {
          prepassDecision: 'READY',
          functionalReviewNotes: ['Check AEAD self-heal.'],
          augmentedRequirement: 'Wipe corrupted Tink keyset on GeneralSecurityException.',
          acceptanceCriteria: ['AC-1: Catch GeneralSecurityException and clear corrupted preference key.'],
          blockingIssues: []
        }
      },
      {
        payload: {
          verdict: 'PASS',
          summary: 'Looks mostly fine.',
          metCriteria: [],
          unmetCriteria: ['AC-1: Catch GeneralSecurityException and clear corrupted preference key.'],
          defects: [],
          remediationGuidance: ['Add try/catch around AeadConfig/AndroidKeysetManager.']
        }
      }
    ];
    qwenQueue = [{ content: 'class EncryptedClawTokenStore { /* missing catch */ }' }];
    const downgradedBody = await (await fetch(baseUrl + '/workflow/cr', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'wf-downgrade-005',
        cr: 'CR-205: Tink Keystore self-healing',
        requirement: 'Recover from Android Keystore AEAD corruption.'
      })
    })).json();
    assert.strictEqual(downgradedBody.ok, false);
    assert.strictEqual(downgradedBody.workflowStatus, 'STEP_FAILED');
    assert.strictEqual(downgradedBody.failedStage, 'gemini_gate_review');
    assert.strictEqual(downgradedBody.gateReview.downgradedFromPass, true);

    console.log('PASS: All D-055 CR workflow scenarios passed (PASSED happy path, STEP_FAILED gate rejection dossier, Qwen offline reviewer-independence guard, Stage 1 BLOCKED prepass, fail-closed PASS downgrade, and D-028 /rpc order).');
  } finally {
    await closeServer(app.server);
    await closeServer(mockUpstream);
  }
}

runTests().catch(function (err) {
  console.error('FAIL: D-055 workflow test suite failed:', err);
  process.exit(1);
});
