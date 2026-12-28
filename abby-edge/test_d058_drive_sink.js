'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd058-test-'));
  const rootIdCacheFile = path.join(tmpDir, 'drive-root-folder.id');

  const rpcCalls = [];
  const storedHistoryDocs = [];
  const driveUploads = [];
  const driveDeletes = [];
  const driveFoldersCreated = [];
  const qwenBodies = [];
  const geminiBodies = [];
  let geminiQueue = [];
  let qwenQueue = [];
  let qwenHealthStatus = 200;
  let failNextHistoryRpc = false;
  let oauthGrantedScope = 'https://www.googleapis.com/auth/drive.file';
  let fileCounter = 100;
  let folderCounter = 500;

  const mockUpstream = http.createServer(function (req, res) {
    const chunks = [];
    req.on('data', function (c) { chunks.push(c); });
    req.on('end', function () {
      const rawBuf = Buffer.concat(chunks);
      const raw = rawBuf.toString('utf8');
      const parsedUrl = new URL(req.url, 'http://127.0.0.1');

      if (parsedUrl.pathname === '/health') {
        res.writeHead(qwenHealthStatus, { 'Content-Type': 'text/plain' });
        res.end(qwenHealthStatus === 200 ? 'ok' : 'down');
        return;
      }

      // Mock Google OAuth2 Token endpoint
      if (parsedUrl.pathname === '/oauth/token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          access_token: 'mock_drive_file_access_tok',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: oauthGrantedScope
        }));
        return;
      }

      // Mock Google Drive v3 Metadata & Delete API
      if (parsedUrl.pathname.startsWith('/drive/v3/files')) {
        if (req.method === 'DELETE') {
          const delId = decodeURIComponent(parsedUrl.pathname.split('/').pop());
          driveDeletes.push(delId);
          res.writeHead(204);
          res.end();
          return;
        }
        if (req.method === 'GET') {
          const q = parsedUrl.searchParams.get('q') || '';
          const hit = driveFoldersCreated.find(function (f) {
            return q.indexOf("'" + f.parentId + "' in parents") !== -1 && q.indexOf("name = '" + f.name + "'") !== -1;
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ files: hit ? [{ id: hit.id, name: hit.name }] : [] }));
          return;
        }
        if (req.method === 'POST') {
          const body = JSON.parse(raw);
          folderCounter += 1;
          const folderRec = {
            id: 'fld_' + folderCounter,
            name: body.name,
            parentId: (body.parents && body.parents[0]) || 'root'
          };
          // Small 15ms delay to verify concurrent lock deduplication!
          setTimeout(function () {
            driveFoldersCreated.push(folderRec);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: folderRec.id, name: folderRec.name }));
          }, 15);
          return;
        }
      }

      // Mock Google Drive v3 Multipart Upload API
      if (parsedUrl.pathname === '/upload/drive/v3/files') {
        fileCounter += 1;
        const fid = 'drv_file_' + fileCounter;
        driveUploads.push({ id: fid, rawBody: raw, byteLength: rawBuf.length });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: fid,
          webViewLink: 'https://drive.google.com/file/d/' + fid + '/view'
        }));
        return;
      }

      // Mock SurrealDB /rpc
      if (parsedUrl.pathname === '/rpc') {
        const body = raw ? JSON.parse(raw) : {};
        rpcCalls.push(body);
        const sql = (body.params && body.params[0]) || '';
        const vars = (body.params && body.params[1]) || {};

        if (sql.indexOf('SELECT mediaPointers FROM adhesive_token') !== -1) {
          const wantedKey = vars.assetKey;
          const matchDoc = storedHistoryDocs.find(function (d) {
            return Array.isArray(d.assetKeys) && d.assetKeys.indexOf(wantedKey) !== -1;
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 1,
            result: [
              { status: 'OK', result: null },
              { status: 'OK', result: matchDoc ? [{ mediaPointers: matchDoc.mediaPointers }] : [] }
            ]
          }));
          return;
        }

        if (vars.doc && vars.doc.facet === 'history') {
          if (failNextHistoryRpc) {
            failNextHistoryRpc = false;
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end('simulated_surreal_disk_fault');
            return;
          }
          storedHistoryDocs.push(vars.doc);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 1,
            result: [
              { status: 'OK', result: null },
              { status: 'OK', result: [{ id: 'adhesive_token:hist_d058_' + storedHistoryDocs.length }] }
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

      if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
        const body = JSON.parse(raw);
        geminiBodies.push(body);
        const gemPrompt = (((((body.contents || [])[0] || {}).parts || [])[0] || {}).text) || '';
        if (String(gemPrompt).indexOf('Extract confirmed subject facts') !== -1 || String(gemPrompt).indexOf('Extract a strict JSON object') !== -1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"facts":[],"userFacts":[]}' }] } }]
          }));
          return;
        }
        const nextGem = geminiQueue.shift();
        res.writeHead((nextGem && nextGem.httpStatus) || 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          candidates: [{
            finishReason: (nextGem && nextGem.finishReason) || 'STOP',
            content: {
              parts: [
                { thought: true, text: 'internal thought' },
                { text: typeof nextGem.payload === 'string' ? nextGem.payload : JSON.stringify(nextGem.payload) }
              ]
            }
          }]
        }));
        return;
      }

      if (parsedUrl.pathname === '/v1/chat/completions') {
        const body = JSON.parse(raw);
        qwenBodies.push(body);
        const nextQwen = qwenQueue.shift();
        res.writeHead((nextQwen && nextQwen.httpStatus) || 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            finish_reason: (nextQwen && nextQwen.finishReason) || 'stop',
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
  const TOKEN = 'test-edge-secret-d058-live';
  const app = createEdgeApp({
    port: 0,
    clientToken: TOKEN,
    vllmBaseUrl: 'http://127.0.0.1:' + upPort + '/v1',
    vllmKey: 'vllm-live-secret-999',
    geminiBaseUrl: 'http://127.0.0.1:' + upPort + '/models',
    geminiKey: 'gem-live-secret-888',
    grokUrl: 'http://127.0.0.1:' + upPort + '/grok/chat/completions',
    xaiKey: 'xai-live-secret-777',
    surrealRpcUrl: 'http://127.0.0.1:' + upPort + '/rpc',
    surrealPass: 'surreal-live-pass-666',
    driveRootFolderId: 'pinned_root_abby_assets_01',
    driveRootFolderIdCacheFile: rootIdCacheFile,
    driveClientId: 'oauth-client-id.apps.googleusercontent.com',
    driveClientSecret: 'oauth-client-secret-555',
    driveRefreshToken: 'oauth-refresh-tok-444',
    driveTokenUrl: 'http://127.0.0.1:' + upPort + '/oauth/token',
    driveApiBaseUrl: 'http://127.0.0.1:' + upPort + '/drive/v3',
    driveUploadBaseUrl: 'http://127.0.0.1:' + upPort + '/upload/drive/v3',
    qwenConnectTimeoutMs: 250,
    quietLogs: true
  });

  const edgePort = await listenEphemeral(app.server);
  const baseUrl = 'http://127.0.0.1:' + edgePort;

  try {
    // 1. Health check verifies d058, drive.file adapter configured, and cloudDefaultMaxTokens=4096
    const hBody = await (await fetch(baseUrl + '/health', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    })).json();
    assert.ok(['d058', 'd059', 'd060', 'd061', 'd064', 'd065', 'd066', 'd067', 'd068', 'd069', 'd070', 'd071', 'd072', 'd073', 'd074', 'd075'].includes(hBody.version));
    assert.strictEqual(hBody.driveAssetSink.adapterMode, 'oauth2_drive_file_rest');
    assert.strictEqual(hBody.driveAssetSink.configured, true);
    assert.strictEqual(hBody.driveAssetSink.pinnedRootFolderIdSet, true);
    assert.strictEqual(hBody.limits.cloudDefaultMaxTokens, 4096);

    // 2. Concurrent uploads to same new subfolder ('codegen/a.py' and 'codegen/b.py') create 'codegen' ONCE (lock verified)
    const [upA, upB] = await Promise.all([
      fetch(baseUrl + '/v1/assets/drive', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correlationId: 'd058-conc-a',
          relativePath: 'codegen/a.py',
          content: 'def alpha():\n    return 1\n'
        })
      }).then(function (r) { return r.json(); }),
      fetch(baseUrl + '/v1/assets/drive', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correlationId: 'd058-conc-b',
          relativePath: 'codegen/b.py',
          content: 'def beta():\n    return 2\n'
        })
      }).then(function (r) { return r.json(); })
    ]);
    assert.strictEqual(upA.ok, true);
    assert.strictEqual(upB.ok, true);
    assert.strictEqual(driveFoldersCreated.filter(function (f) { return f.name === 'codegen'; }).length, 1,
      'Per-subfolder concurrency lock must prevent duplicate codegen folders');
    assert.ok(upA.driveUri.startsWith('gdrive://file/drv_file_'), 'driveUri must be immutable fileId-based');
    assert.strictEqual(upA.reef.committed, true);

    // 3. Idempotent retry of identical (relativePath, sha256) deduplicates with zero extra Drive upload
    const beforeUpCount = driveUploads.length;
    const dedupRes = await (await fetch(baseUrl + '/v1/assets/drive', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd058-dedup-a',
        relativePath: 'codegen/a.py',
        content: 'def alpha():\n    return 1\n'
      })
    })).json();
    assert.strictEqual(dedupRes.ok, true);
    assert.strictEqual(dedupRes.deduplicated, true);
    assert.strictEqual(dedupRes.fileId, upA.fileId);
    assert.strictEqual(driveUploads.length, beforeUpCount, 'Deduplicated save must perform zero new Drive uploads');

    // 4. Path traversal, .env/.key filenames, and opaque .zip archives rejected at HTTP 400
    for (const badPath of ['../escape.py', '/abs/path.py', 'secrets/.env', 'keys/id_rsa', 'bundle/payload.zip']) {
      const r = await fetch(baseUrl + '/v1/assets/drive', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ correlationId: 'd058-badpath', relativePath: badPath, content: 'clean text' })
      });
      assert.strictEqual(r.status, 400, 'Expected 400 for ' + badPath);
    }

    // 5. Secret scanner blocks raw API keys, base64-encoded keys, AND live runtime env tokens at HTTP 422 without echoing!
    const syntheticAiza = 'AI' + 'za' + 'K'.repeat(34);
    const b64WrappedXai = Buffer.from('token=' + 'xai-' + 'Q'.repeat(26), 'utf8').toString('base64');
    const b64LiveEdgeTok = Buffer.from(TOKEN, 'utf8').toString('base64');

    for (const secretPayload of [
      { content: 'key = "' + syntheticAiza + '"' },
      { content: 'hidden = "' + b64WrappedXai + '"' },
      { contentBase64: b64LiveEdgeTok }
    ]) {
      const sr = await fetch(baseUrl + '/v1/assets/drive', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({
          correlationId: 'd058-sec-block',
          relativePath: 'notes/attempt.txt'
        }, secretPayload))
      });
      assert.strictEqual(sr.status, 422);
      const sRaw = await sr.text();
      assert.ok(sRaw.indexOf(syntheticAiza) === -1, '422 body must never echo matched secret');
      assert.ok(sRaw.indexOf(TOKEN) === -1, '422 body must never echo runtime token');
      const sJson = JSON.parse(sRaw);
      assert.strictEqual(sJson.error, 'drive_secret_detected');
      assert.ok(Boolean(sJson.rule));
    }

    // 6. Compensating Drive DELETE when sequence=1 (8812 History) fails on SurrealDB
    failNextHistoryRpc = true;
    const beforeDelCount = driveDeletes.length;
    const rollbackRes = await fetch(baseUrl + '/v1/assets/drive', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd058-orphan-rollback',
        relativePath: 'codegen/rollback_me.py',
        content: 'print("ephemeral")\n'
      })
    });
    assert.strictEqual(rollbackRes.status, 502);
    const rbBody = await rollbackRes.json();
    assert.strictEqual(rbBody.error, 'reef_history_commit_failed_drive_rolled_back');
    assert.strictEqual(rbBody.orphanCleaned, true);
    assert.strictEqual(driveDeletes.length, beforeDelCount + 1, 'Must issue compensating DELETE to Drive on 8812 failure');

    // 7. CR Workflow + saveToDrive: skips Drive on STEP_FAILED, uploads verified code strictly on Stage 3 PASSED
    const preFailUploads = driveUploads.length;
    geminiQueue = [
      {
        payload: {
          prepassDecision: 'READY',
          deliverableMode: 'SINGLE_FILE_CODE',
          functionalReviewNotes: [],
          augmentedRequirement: 'Return 7',
          acceptanceCriteria: ['AC-1: Return 7'],
          implementationTraps: [],
          blockingIssues: []
        }
      },
      {
        payload: {
          verdict: 'FAIL',
          summary: 'Returned 0 instead of 7.',
          metCriteria: [],
          unmetCriteria: ['AC-1'],
          defects: ['Wrong return constant'],
          remediationGuidance: ['Return 7']
        }
      }
    ];
    qwenQueue = [{ content: '```python\ndef f(): return 0\n```' }];
    const wfFail = await (await fetch(baseUrl + '/workflow/cr', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd058-wf-fail-nodrive',
        cr: 'CR-FAIL',
        requirement: 'Return 7',
        saveToDrive: 'codegen/should_not_exist.py'
      })
    })).json();
    assert.strictEqual(wfFail.workflowStatus, 'STEP_FAILED');
    assert.strictEqual(wfFail.driveAsset, null);
    assert.strictEqual(driveUploads.length, preFailUploads, 'Failed CR workflow must NEVER upload to Drive');

    geminiQueue = [
      {
        payload: {
          prepassDecision: 'READY',
          deliverableMode: 'SINGLE_FILE_CODE',
          functionalReviewNotes: [],
          augmentedRequirement: 'Return 7',
          acceptanceCriteria: ['AC-1: Return 7'],
          implementationTraps: [],
          blockingIssues: []
        }
      },
      {
        payload: {
          verdict: 'PASS',
          summary: 'Verified clean.',
          metCriteria: ['AC-1'],
          unmetCriteria: [],
          defects: [],
          remediationGuidance: []
        }
      }
    ];
    qwenQueue = [{ content: '<think>ok</think>\n```python\ndef seven():\n    return 7\n```' }];
    const wfPass = await (await fetch(baseUrl + '/workflow/cr', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd058-wf-pass-drive',
        cr: 'CR-PASS',
        requirement: 'Return 7',
        saveToDrive: 'codegen/seven.py'
      })
    })).json();
    assert.strictEqual(wfPass.ok, true);
    assert.strictEqual(wfPass.workflowStatus, 'PASSED');
    assert.strictEqual(wfPass.driveAsset.ok, true);
    assert.strictEqual(wfPass.driveAsset.relativePath, 'codegen/seven.py');
    assert.ok(wfPass.driveAsset.driveUri.startsWith('gdrive://file/'));

    // 8. Overly broad OAuth scope (full drive) is refused at 403 to enforce drive.file containment
    oauthGrantedScope = 'https://www.googleapis.com/auth/drive';
    const appBroad = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      surrealRpcUrl: 'http://127.0.0.1:' + upPort + '/rpc',
      surrealPass: 'surreal-live-pass-666',
      driveRootFolderId: 'pinned_root_abby_assets_01',
      driveClientId: 'cid',
      driveClientSecret: 'csec',
      driveRefreshToken: 'rtok',
      driveTokenUrl: 'http://127.0.0.1:' + upPort + '/oauth/token',
      driveApiBaseUrl: 'http://127.0.0.1:' + upPort + '/drive/v3',
      driveUploadBaseUrl: 'http://127.0.0.1:' + upPort + '/upload/drive/v3',
      quietLogs: true
    });
    const broadPort = await listenEphemeral(appBroad.server);
    try {
      const br = await fetch('http://127.0.0.1:' + broadPort + '/v1/assets/drive', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ correlationId: 'd058-broad', relativePath: 'notes/ok.txt', content: 'hello' })
      });
      assert.strictEqual(br.status, 403);
      assert.strictEqual((await br.json()).error, 'drive_scope_too_broad_must_be_drive_file');
    } finally {
      await closeServer(appBroad.server);
    }

    console.log('PASS: All D-058 hardened Drive Asset Sink scenarios passed (drive.file scope enforcement, subfolder mutex, (path,sha256) dedup, byte/base64/env secret guard, 8812 failure rollback, Stage-3-only CR upload, and 4096 cloud fanout default).');
  } finally {
    await closeServer(app.server);
    await closeServer(mockUpstream);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch(function (err) {
  console.error('FAIL: D-058 test suite failed:', err);
  process.exit(1);
});
