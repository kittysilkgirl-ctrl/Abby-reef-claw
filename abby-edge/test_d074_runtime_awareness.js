'use strict';

const assert = require('assert');
const http = require('http');
const { describe, it, before, after } = require('node:test');
const { createEdgeApp, normalizeReefDomainTerms } = require('./server.js');
const {
  formatRuntimeStateBlock,
  formatTodayLedgerBlock,
  injectRuntimeContext
} = require('./runtime_awareness.js');

const TOKEN = 'edge-tok-d074-runtime';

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

describe('D-074 runtime helpers', function () {
  it('formats RUNTIME_STATE and unavailable ledger honestly', function () {
    const runtime = formatRuntimeStateBlock({
      compute: { online: false, gcp_status: 'TERMINATED', lifecycle_state: 'STOPPED', queue_running: 0, queue_pending: 0 },
      storage: { cacheStatus: 'ok', cacheCount: 3, historyStatus: 'unavailable', historyCount: null, bindStatus: 'ok', surrealBind: 'configured', driveConfigured: true },
      legs: ['Gemini', 'Qwen', 'Grok', 'Browser'],
      ledger_status: 'unavailable'
    });
    assert.ok(runtime.indexOf('RUNTIME_STATE') !== -1);
    assert.ok(runtime.indexOf('comfy-render-1') !== -1);
    assert.ok(runtime.indexOf('drive.file') !== -1);
    assert.ok(runtime.indexOf('ledger_status: unavailable') !== -1);
    const ledger = formatTodayLedgerBlock({ ledger_status: 'unavailable', utcDay: '2026-12-28' });
    assert.ok(ledger.indexOf('Do not assume zero requests happened today') !== -1);
    const injected = injectRuntimeContext('hello', { runtimeState: runtime, todayLedger: ledger, shapedFacts: 'VERIFIED FACTS' });
    assert.ok(injected.indexOf('RUNTIME_STATE') !== -1);
    assert.ok(injected.indexOf('hello') !== -1);
  });

  it('cleans mobile typos without adding scope', function () {
    const cleaned = normalizeReefDomainTerms('can you check what request your going to deal with today if');
    assert.ok(cleaned.indexOf('what requests') !== -1);
    assert.ok(cleaned.indexOf("you're going") !== -1);
  });
});

describe('D-074 /query and shaper integration', function () {
  let mockUpstream;
  let app;
  let baseUrl;
  let historyDown = false;
  let shapeMode = 'stop';
  const openclawPayloads = [];
  const geminiPayloads = [];
  const logs = [];

  before(async function () {
    mockUpstream = http.createServer(function (req, res) {
      const chunks = [];
      req.on('data', function (c) { chunks.push(c); });
      req.on('end', function () {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch (e) { body = {}; }
        const parsedUrl = new URL(req.url, 'http://127.0.0.1');

        if (parsedUrl.pathname === '/openclaw') {
          openclawPayloads.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'Abby reply with runtime context.' } }] }));
          return;
        }
        if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
          geminiPayloads.push(body);
          const prompt = ((((body.contents || [])[0] || {}).parts || [])[0] || {}).text || '';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (String(prompt).indexOf('Rewrite the user request') !== -1) {
            if (shapeMode === 'truncated') {
              res.end(JSON.stringify({
                candidates: [{
                  finishReason: 'MAX_TOKENS',
                  content: { parts: [{ text: 'TL;DR:\nCheck what requests\n\nFACTS:\n- clipped\n\nDIRECTIVES:\n- dealt with today if' }] }
                }]
              }));
              return;
            }
            res.end(JSON.stringify({
              candidates: [{
                finishReason: 'STOP',
                content: { parts: [{ text: 'TL;DR:\nCheck what requests you are going to deal with today.\nScope: keep the original ask.\n\nFACTS:\n- The user asked what requests remain today.\n\nDIRECTIVES:\n- Answer the normalised request exactly.' }] }
              }]
            }));
            return;
          }
          res.end(JSON.stringify({
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"userFacts":[],"entities":[],"claimsToVerify":[],"searchHints":[]}' }] } }]
          }));
          return;
        }
        if (parsedUrl.pathname === '/health' || parsedUrl.pathname === '/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok' }));
          return;
        }
        if (parsedUrl.pathname === '/v1/chat/completions') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: '{"userFacts":[],"entities":["Kitty"],"claimsToVerify":[],"searchHints":[]}' } }] }));
          return;
        }
        if (parsedUrl.pathname === '/rpc') {
          if (historyDown) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'history_down' }));
            return;
          }
          const sql = String((body.params && body.params[0]) || '');
          let resultRows = [];
          if (sql.indexOf('subject_fact') !== -1 || (body.params && body.params[1] && body.params[1].facet === 'subject_fact')) {
            resultRows = [
              { subject: 'Kitty', facts: ['SK is Kitty'], gravity: 'PINNED', facet: 'subject_fact', searchText: 'Kitty SK' }
            ];
          } else if (sql.indexOf('facet = $facet') !== -1 || sql.indexOf('8812') !== -1 || sql.indexOf('history') !== -1) {
            resultRows = [
              {
                correlationId: 'job-today-1',
                route: 'fanout',
                mode: 'STUDIO',
                status: 'committed',
                seed: 42,
                committedIso: new Date().toISOString(),
                query: 'render a clip',
                mediaPointers: [{ driveUri: 'gdrive://file/abc' }]
              }
            ];
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 1,
            result: [
              { status: 'OK', result: null },
              { status: 'OK', result: resultRows.length ? resultRows : [{ id: 'adhesive_token:hist_d074' }] }
            ]
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    const upPort = await listenEphemeral(mockUpstream);
    app = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      gatewayUrl: 'http://127.0.0.1:' + upPort + '/openclaw',
      gatewayToken: 'gw-k',
      vllmBaseUrl: 'http://127.0.0.1:' + upPort + '/v1',
      vllmKey: 'vllm-k',
      geminiBaseUrl: 'http://127.0.0.1:' + upPort + '/models',
      geminiKey: 'gem-k',
      grokUrl: 'http://127.0.0.1:' + upPort + '/grok/chat/completions',
      xaiKey: 'xai-k',
      surrealRpcUrl: 'http://127.0.0.1:' + upPort + '/rpc',
      surrealPass: 'surreal-p',
      qwenConnectTimeoutMs: 400,
      quietLogs: true
    });
    const edgePort = await listenEphemeral(app.server);
    baseUrl = 'http://127.0.0.1:' + edgePort;
  });

  after(async function () {
    if (app && app.server) await closeServer(app.server);
    if (mockUpstream) await closeServer(mockUpstream);
  });

  it('injects RUNTIME_STATE and TODAY_LEDGER on /query and falls back to PINNED facts', async function () {
    historyDown = false;
    openclawPayloads.length = 0;
    const res = await fetch(baseUrl + '/query', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd074-query-runtime',
        query: 'completely unrelated zebra spaceship question'
      })
    });
    assert.strictEqual(res.status, 200);
    const json = await res.json();
    assert.ok(json.preQuery);
    assert.ok(Array.isArray(json.preQuery.shapedFactList));
    assert.ok(json.preQuery.shapedFactList.length >= 1);
    assert.ok(json.todayLedger);
    const sent = (((openclawPayloads[0] || {}).messages || [])[0] || {}).content || '';
    assert.ok(String(sent).indexOf('RUNTIME_STATE') !== -1);
    assert.ok(String(sent).indexOf('TODAY_LEDGER') !== -1);
    assert.ok(String(sent).indexOf('shapedFactList') !== -1);
  });

  it('sets ledger_status unavailable when History is unreachable', async function () {
    historyDown = true;
    const res = await fetch(baseUrl + '/query', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'd074-ledger-down', query: 'What is on the ledger?' })
    });
    historyDown = false;
    assert.strictEqual(res.status, 200);
    const json = await res.json();
    assert.strictEqual(json.runtimeState.ledger_status, 'unavailable');
    assert.strictEqual(json.todayLedger.ledger_status, 'unavailable');
  });

  it('rejects truncated MAX_TOKENS shaper output and returns STOP on a complete wrap', async function () {
    shapeMode = 'truncated';
    const clipped = await fetch(baseUrl + '/v1/shape', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawInput: 'can you check what request your going to deal with today if' })
    });
    const clippedJson = await clipped.json();
    assert.strictEqual(clippedJson.truncated, true);
    assert.strictEqual(clippedJson.fallbackUsed, true);
    assert.ok(String(clippedJson.shaped).indexOf('dealt with today if') === -1);

    shapeMode = 'stop';
    geminiPayloads.length = 0;
    const ok = await fetch(baseUrl + '/v1/shape', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawInput: 'can you check what request your going to deal with today if' })
    });
    const okJson = await ok.json();
    assert.strictEqual(okJson.finishReason, 'STOP');
    assert.strictEqual(okJson.truncated, false);
    assert.ok(String(okJson.shaped).indexOf('what requests') !== -1);
    const shapeCall = geminiPayloads.find(function (p) {
      const text = ((((p.contents || [])[0] || {}).parts || [])[0] || {}).text || '';
      return String(text).indexOf('Rewrite the user request') !== -1;
    });
    assert.ok(shapeCall);
    assert.ok(shapeCall.generationConfig.maxOutputTokens >= 4096);
  });
});
