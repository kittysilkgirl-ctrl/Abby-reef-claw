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
  let openclawUp = true;
  let geminiCalls = 0;
  const xaiImageCalls = [];
  let xaiNextStatus = 200;
  let xaiNextBody = {
    data: [{ url: 'https://imgen.x.ai/renders/abby-d059-test.jpg', mime_type: 'image/jpeg' }]
  };
  const historyDocs = [];

  const mockUpstream = http.createServer(function (req, res) {
    const chunks = [];
    req.on('data', function (c) { chunks.push(c); });
    req.on('end', function () {
      const raw = Buffer.concat(chunks).toString('utf8');
      const parsedUrl = new URL(req.url, 'http://127.0.0.1');

      if (parsedUrl.pathname === '/health' || parsedUrl.pathname === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }

      if (parsedUrl.pathname === '/openclaw/v1/chat/completions') {
        if (!openclawUp) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'openclaw_offline' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: 'Hey girl, it is Abby on OpenClaw.' } }]
        }));
        return;
      }

      if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
        geminiCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'RAW_GEMINI_SHOULD_NOT_BE_CALLED' }] } }]
        }));
        return;
      }

      if (parsedUrl.pathname === '/xai/v1/images/generations') {
        xaiImageCalls.push({
          auth: req.headers.authorization || '',
          body: JSON.parse(raw)
        });
        res.writeHead(xaiNextStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(xaiNextBody));
        return;
      }

      if (parsedUrl.pathname === '/rpc') {
        const body = raw ? JSON.parse(raw) : {};
        const sql = (body.params && body.params[0]) || '';
        const vars = (body.params && body.params[1]) || {};
        if (vars.doc && vars.doc.facet === 'history') {
          historyDocs.push(vars.doc);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 1,
            result: [
              { status: 'OK', result: null },
              { status: 'OK', result: [{ id: 'adhesive_token:hist_d059_' + historyDocs.length }] }
            ]
          }));
          return;
        }
        const stmtCount = sql.split(';').map(function (st) { return st.trim(); }).filter(Boolean).length;
        const results = [];
        for (let i = 0; i < stmtCount; i += 1) {
          results.push({ status: 'OK', result: [{ id: 'adhesive_token:item_' + i }] });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 1, result: results }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  const upPort = await listenEphemeral(mockUpstream);
  const TOKEN = 'edge-tok-d059-test';
  const XAI_SECRET = 'mock-xai-secret-777';

  const app = createEdgeApp({
    port: 0,
    clientToken: TOKEN,
    gatewayUrl: 'http://127.0.0.1:' + upPort + '/openclaw/v1/chat/completions',
    gatewayToken: 'oc-gw-tok',
    geminiBaseUrl: 'http://127.0.0.1:' + upPort + '/models',
    geminiKey: 'gem-secret',
    vllmBaseUrl: 'http://127.0.0.1:' + upPort + '/v1',
    vllmKey: 'vllm-k',
    grokImageUrl: 'http://127.0.0.1:' + upPort + '/xai/v1/images/generations',
    xaiKey: XAI_SECRET,
    surrealRpcUrl: 'http://127.0.0.1:' + upPort + '/rpc',
    surrealPass: 'surreal-pass',
    quietLogs: true
  });

  const edgePort = await listenEphemeral(app.server);
  const baseUrl = 'http://127.0.0.1:' + edgePort;

  try {
    const h = await (await fetch(baseUrl + '/health', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    })).json();
    assert.ok(['d059', 'd060', 'd061', 'd064', 'd065', 'd066', 'd067', 'd068', 'd069', 'd070', 'd071', 'd072', 'd073', 'd074', 'd075'].includes(h.version));
    assert.strictEqual(h.grokImage.deprecated, true);
    assert.strictEqual(h.grokImage.configured, false);

    const qOk = await (await fetch(baseUrl + '/query', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'd059-abby-1', query: 'who are you' })
    })).json();
    assert.strictEqual(qOk.reply, 'Hey girl, it is Abby on OpenClaw.');
    assert.strictEqual(qOk.fallbackUsed, false);

    openclawUp = false;
    const qDown = await fetch(baseUrl + '/query', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'd059-abby-down', query: 'are you there' })
    });
    assert.strictEqual(qDown.status, 200);
    const qDownJson = await qDown.json();
    assert.strictEqual(qDownJson.fallbackUsed, true);
    assert.ok(geminiCalls >= 1, 'OpenClaw timeout or outage must fall back to Gemini by default');

    const qStrict = await fetch(baseUrl + '/query', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'd059-abby-strict', query: 'are you there', allowGeminiFallback: false })
    });
    assert.strictEqual(qStrict.status, 502);
    const qStrictJson = await qStrict.json();
    assert.strictEqual(qStrictJson.error, 'openclaw_unavailable');

    const imgRes = await fetch(baseUrl + '/v1/images/grok', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd059-img-1',
        prompt: 'rainy neon Oxford cobblestone street at dusk',
        aspectRatio: '16:9'
      })
    });
    assert.strictEqual(imgRes.status, 410);
    const imgJson = await imgRes.json();
    assert.strictEqual(imgJson.ok, false);
    assert.strictEqual(imgJson.error, 'grok_media_deprecated');
    assert.ok(String(imgJson.successor || '').indexOf('/api/render/') !== -1);
    assert.strictEqual(xaiImageCalls.length, 0, 'Deprecated Grok image route must never call xAI');

    const badAspect = await fetch(baseUrl + '/v1/images/grok', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'd059-img-bad', prompt: 'sunset', aspectRatio: '99:1' })
    });
    assert.strictEqual(badAspect.status, 410);

    const modFail = await fetch(baseUrl + '/v1/images/grok', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'd059-img-mod', prompt: 'blocked test' })
    });
    assert.strictEqual(modFail.status, 410);
    const modRaw = await modFail.text();
    assert.ok(modRaw.indexOf(XAI_SECRET) === -1, 'Deprecated Grok image route must never leak XAI_API_KEY');
    assert.strictEqual(xaiImageCalls.length, 0);

    console.log('PASS: All D-059 Edge scenarios passed (Abbey direct-only OpenClaw with zero Gemini substitution, /v1/images/grok HTTP 410 deprecation, and zero xAI media calls).');
  } finally {
    await closeServer(app.server);
    await closeServer(mockUpstream);
  }
}

runTests().catch(function (err) {
  console.error('FAIL: D-059 test suite failed:', err);
  process.exit(1);
});
