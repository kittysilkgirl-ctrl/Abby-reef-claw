'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createEdgeApp, buildConfig } = require('../server.js');

const TOKEN = 'edge-tok-ar91-query-fallback';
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

async function withQueryApp(opts, fn) {
  const o = opts || {};
  let openclawCalls = 0;
  let provisions = 0;
  const mock = http.createServer(function (req, res) {
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    if (parsedUrl.pathname === '/health' || parsedUrl.pathname === '/v1/models') {
      res.writeHead(o.qwenHealthy ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: o.qwenHealthy ? 'ok' : 'down' }));
      return;
    }
    if (parsedUrl.pathname === '/openclaw' || parsedUrl.pathname.indexOf('/v1/chat/completions') !== -1 && parsedUrl.pathname.indexOf('/openclaw') !== -1) {
      openclawCalls += 1;
      if (o.openclawHangMs) {
        setTimeout(function () {
          jsonRes(res, 200, { choices: [{ message: { content: 'OpenClaw late reply.' } }] });
        }, o.openclawHangMs);
        return;
      }
      if (o.openclawUp === false) {
        jsonRes(res, 503, { error: 'openclaw_down' });
        return;
      }
      jsonRes(res, 200, { choices: [{ message: { content: 'OpenClaw Abby reply.' } }] });
      return;
    }
    if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
      jsonRes(res, 200, { candidates: [{ content: { parts: [{ text: 'Gemini fallback reply.' }] } }] });
      return;
    }
    if (parsedUrl.pathname === '/grok/chat/completions') {
      jsonRes(res, 200, { choices: [{ message: { content: 'Grok fallback reply.' } }] });
      return;
    }
    if (parsedUrl.pathname === '/rpc') {
      jsonRes(res, 200, { id: 1, result: [{ status: 'OK', result: null }, { status: 'OK', result: [{ id: 'adhesive_token:qfb' }] }] });
      return;
    }
    jsonRes(res, 404, { error: 'missing' });
  });
  const upPort = await listenEphemeral(mock);
  const origin = 'http://127.0.0.1:' + upPort;
  const app = createEdgeApp({
    port: 0,
    clientToken: TOKEN,
    gatewayUrl: origin + '/openclaw',
    gatewayToken: 'gw-secret-token',
    gatewayTimeoutMs: o.gatewayTimeoutMs || 400,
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
    qwenFetch: async function () { return { status: o.qwenHealthy ? 200 : 503 }; },
    qwenProvisioner: {
      resolveBackendName: function () { return 'colab'; },
      provision: async function () { provisions += 1; return { ok: true }; },
      stop: async function () { return { ok: true }; }
    }
  });
  const edgePort = await listenEphemeral(app.server);
  try {
    await fn({
      baseUrl: 'http://127.0.0.1:' + edgePort,
      app: app,
      counts: function () { return { openclawCalls: openclawCalls, provisions: provisions }; }
    });
  } finally {
    if (app.qwenLifecycle && app.qwenLifecycle.dispose) app.qwenLifecycle.dispose();
    await closeServer(app.server);
    await closeServer(mock);
  }
}

describe('AR-91 D-089 addendum: /query skips OpenClaw when Qwen is down', function () {
  it('records the D-089 addendum and configurable OpenClaw gateway keys', function () {
    const log = fs.readFileSync(path.join(ROOT, '.okf', 'decision-log.md'), 'utf8');
    assert.ok(log.indexOf('D-089 addendum') !== -1);
    assert.ok(log.indexOf('OPENCLAW_GATEWAY_URL') !== -1);
    assert.ok(log.indexOf('OPENCLAW_GATEWAY_TIMEOUT_MS') !== -1);
    assert.strictEqual(log.indexOf('|---'), -1);
    const reefEnv = fs.readFileSync(path.join(ROOT, 'infra', 'claw-vm', 'env', 'abby-reef.env.example'), 'utf8');
    const tmplEnv = fs.readFileSync(path.join(ROOT, 'config-templates', 'infra', 'claw-vm', 'env', 'abby-reef.env.example'), 'utf8');
    assert.strictEqual(reefEnv, tmplEnv);
    assert.ok(reefEnv.indexOf('OPENCLAW_GATEWAY_URL=http://127.0.0.1:18789/v1/chat/completions') !== -1);
    assert.ok(reefEnv.indexOf('OPENCLAW_GATEWAY_TIMEOUT_MS=45000') !== -1);
    const cfg = buildConfig({}, {});
    assert.strictEqual(cfg.gatewayUrl, 'http://127.0.0.1:18789/v1/chat/completions');
    assert.strictEqual(cfg.gatewayTimeoutMs, 45000);
    const overridden = buildConfig({
      OPENCLAW_GATEWAY_URL: 'http://127.0.0.1:19999/v1/chat/completions',
      OPENCLAW_GATEWAY_TIMEOUT_MS: '12000'
    }, {});
    assert.strictEqual(overridden.gatewayUrl, 'http://127.0.0.1:19999/v1/chat/completions');
    assert.strictEqual(overridden.gatewayTimeoutMs, 12000);
  });

  it('answers a bearer /query via Gemini quickly when G4 is stopped, with no OpenClaw call and no wake', async function () {
    await withQueryApp({ qwenHealthy: false, openclawUp: true }, async function (ctx) {
      const t0 = Date.now();
      const res = await fetch(ctx.baseUrl + '/query', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correlationId: 'ar91-g4-stopped-bearer',
          query: 'Say hello while G4 is stopped',
          skipPreQuery: true,
          webSearch: false
        })
      });
      const elapsed = Date.now() - t0;
      const body = await res.json();
      assert.strictEqual(res.status, 200);
      assert.ok(elapsed < 1500, 'stopped G4 must not wait on OpenClaw Qwen retries, elapsed=' + elapsed);
      assert.strictEqual(body.fallbackUsed, true);
      assert.ok(String(body.reply || '').indexOf('Gemini fallback reply') !== -1);
      assert.strictEqual(ctx.counts().openclawCalls, 0);
      await new Promise(function (resolve) { setTimeout(resolve, 30); });
      assert.strictEqual(ctx.counts().provisions, 0);
      assert.strictEqual(ctx.app.qwenLifecycle.snapshot().waking, false);
    });
  });

  it('falls back after an OpenClaw timeout unless explicitly opted out', async function () {
    await withQueryApp({ qwenHealthy: true, openclawHangMs: 800, gatewayTimeoutMs: 120 }, async function (ctx) {
      const res = await fetch(ctx.baseUrl + '/query', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correlationId: 'ar91-openclaw-timeout',
          query: 'Say hello after a gateway timeout',
          skipPreQuery: true,
          webSearch: false
        })
      });
      const body = await res.json();
      assert.strictEqual(res.status, 200);
      assert.strictEqual(body.fallbackUsed, true);
      assert.ok(String(body.reply || '').indexOf('Gemini fallback reply') !== -1);
      assert.ok(ctx.counts().openclawCalls >= 1);

      const strict = await fetch(ctx.baseUrl + '/query', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correlationId: 'ar91-openclaw-timeout-strict',
          query: 'Stay on OpenClaw only',
          allowGeminiFallback: false,
          skipPreQuery: true,
          webSearch: false
        })
      });
      assert.strictEqual(strict.status, 502);
      const strictBody = await strict.json();
      assert.strictEqual(strictBody.error, 'openclaw_timeout');
    });
  });

  it('keeps the OpenClaw path when Qwen is already healthy', async function () {
    await withQueryApp({ qwenHealthy: true, openclawUp: true }, async function (ctx) {
      const res = await fetch(ctx.baseUrl + '/query', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correlationId: 'ar91-qwen-healthy-openclaw',
          query: 'Say hello through OpenClaw',
          skipPreQuery: true,
          webSearch: false
        })
      });
      const body = await res.json();
      assert.strictEqual(res.status, 200);
      assert.strictEqual(body.fallbackUsed, false);
      assert.strictEqual(body.reply, 'OpenClaw Abby reply.');
      assert.strictEqual(ctx.counts().openclawCalls, 1);
      assert.strictEqual(ctx.counts().provisions, 0);
    });
  });
});
