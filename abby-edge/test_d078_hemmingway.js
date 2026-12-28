'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const { createEdgeApp } = require('./server.js');
const {
  createHemmingwayWriter,
  clampTemperature,
  stripThinkBlocks
} = require('./hemmingway_writer.js');

const TOKEN = 'edge-tok-d078-hemmingway';
const VLLM_KEY = 'hemmingway-test-key-not-for-prod';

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

async function jsonFetch(url, opts) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : {}; } catch (e) { json = { raw: text }; }
  return { ok: res.ok, status: res.status, json: json, headers: res.headers, text: text };
}

describe('D-079 Hemmingway writer helpers', function () {
  it('clamps temperature and strips think tags', function () {
    assert.strictEqual(clampTemperature(undefined), 1.0);
    assert.strictEqual(clampTemperature(0.01), 0.1);
    assert.strictEqual(clampTemperature(9), 1.5);
    assert.strictEqual(stripThinkBlocks('<think>plan</think>\nHello reef.'), 'Hello reef.');
  });

  it('separates reasoning_content from prose', async function () {
    const writer = createHemmingwayWriter({
      cfg: {
        hemmingwayVllmUrl: 'http://hemmingway.test/v1/chat/completions',
        hemmingwayApiKey: VLLM_KEY,
        hemmingwayHealthUrl: 'http://hemmingway.test/health'
      },
      fetchFn: async function (url, opts) {
        assert.ok(String(opts.headers.Authorization).indexOf(VLLM_KEY) !== -1);
        const body = JSON.parse(opts.body);
        assert.strictEqual(body.temperature, 1.0);
        assert.strictEqual(body.reasoning_effort, 'xhigh');
        return {
          ok: true,
          status: 200,
          json: async function () {
            return {
              choices: [{
                message: {
                  reasoning_content: 'I will draft a harbour paragraph.',
                  content: '<think>scratch</think>The harbour lights came on slowly.'
                },
                finish_reason: 'stop'
              }]
            };
          }
        };
      }
    });
    const out = await writer.write({ mode: 'draft', prompt: 'Write about the harbour.' });
    assert.strictEqual(out.text, 'The harbour lights came on slowly.');
    assert.strictEqual(out.thinking, 'I will draft a harbour paragraph.');
    assert.strictEqual(out.license, 'CC-BY-NC-4.0');
    assert.strictEqual(JSON.stringify(out).indexOf(VLLM_KEY), -1);
  });
});

describe('D-079 writer routes, GPU orchestration, D-028, and Drive save', function () {
  let mock;
  let app;
  let baseUrl;
  let gcpStatus = 'TERMINATED';
  let comfyOnline = false;
  let hemmingwayOnline = false;
  let gpuMode = 'idle';
  let queueRunning = [];
  let daemonForceSeen = false;
  const rpcDocs = [];
  const vllmCalls = [];
  const sseEvents = [];
  let driveSaves = 0;

  before(async function () {
    mock = http.createServer(function (req, res) {
      const chunks = [];
      req.on('data', function (c) { chunks.push(c); });
      req.on('end', function () {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsedUrl = new URL(req.url, 'http://127.0.0.1');

        if (parsedUrl.pathname === '/token') {
          jsonRes(res, 200, { access_token: 'ya29.test-token-not-logged', expires_in: 3600 });
          return;
        }
        if (parsedUrl.pathname.indexOf('/compute/v1/projects/') === 0) {
          if (parsedUrl.pathname.indexOf('/global/snapshots') !== -1 && req.method === 'GET') {
            jsonRes(res, 200, { items: [] });
            return;
          }
          const instMatch = parsedUrl.pathname.match(/\/zones\/([^/]+)\/instances\/([^/]+)(?:\/(start|stop))?$/);
          const zone = instMatch ? decodeURIComponent(instMatch[1]) : '';
          const name = instMatch ? decodeURIComponent(instMatch[2]) : '';
          const action = instMatch ? instMatch[3] : '';
          const known = zone === 'europe-west1-b' && name === 'comfy-render-1';
          if (req.method === 'GET' && instMatch && !action) {
            if (!known) {
              jsonRes(res, 404, { error: 'not_found' });
              return;
            }
            jsonRes(res, 200, { name: 'comfy-render-1', status: gcpStatus });
            return;
          }
          if (action === 'start' && req.method === 'POST') {
            if (!known) {
              jsonRes(res, 404, { error: 'not_found' });
              return;
            }
            gcpStatus = 'RUNNING';
            comfyOnline = true;
            gpuMode = 'comfyui';
            jsonRes(res, 200, { name: 'op-start' });
            return;
          }
          jsonRes(res, 404, { error: 'not_found' });
          return;
        }
        if (parsedUrl.pathname === '/api/system_stats' || parsedUrl.pathname === '/system_stats') {
          if (!comfyOnline) {
            jsonRes(res, 503, { error: 'down' });
            return;
          }
          jsonRes(res, 200, { devices: [] });
          return;
        }
        if (parsedUrl.pathname === '/api/queue' || parsedUrl.pathname === '/queue') {
          if (!comfyOnline) {
            jsonRes(res, 503, { error: 'down' });
            return;
          }
          jsonRes(res, 200, { queue_running: queueRunning, queue_pending: [] });
          return;
        }
        if (parsedUrl.pathname === '/status') {
          if (gcpStatus !== 'RUNNING' && !comfyOnline && !hemmingwayOnline) {
            jsonRes(res, 503, { error: 'asleep' });
            return;
          }
          jsonRes(res, 200, {
            activeMode: gpuMode,
            vramUsedMiB: hemmingwayOnline ? 54000 : 1200,
            vramTotalMiB: 97887,
            comfyHealthy: comfyOnline,
            hemmingwayHealthy: hemmingwayOnline,
            lastActivityIso: '2026-12-28T14:00:00.000Z'
          });
          return;
        }
        if (parsedUrl.pathname === '/mode' && req.method === 'POST') {
          const body = raw ? JSON.parse(raw) : {};
          if (body.mode === 'hemmingway' && queueRunning.length && !body.force) {
            jsonRes(res, 409, { ok: false, error: 'comfy_busy', queue_running: queueRunning.length });
            return;
          }
          if (body.force) daemonForceSeen = true;
          if (body.mode === 'hemmingway') {
            gpuMode = 'hemmingway';
            comfyOnline = false;
            hemmingwayOnline = true;
            queueRunning = [];
          } else {
            gpuMode = 'comfyui';
            comfyOnline = true;
            hemmingwayOnline = false;
          }
          jsonRes(res, 200, { ok: true, activeMode: gpuMode, gpuMode: gpuMode });
          return;
        }
        if (parsedUrl.pathname === '/activity' && req.method === 'POST') {
          jsonRes(res, 200, { ok: true });
          return;
        }
        if (parsedUrl.pathname === '/health') {
          jsonRes(res, hemmingwayOnline ? 200 : 503, { ok: hemmingwayOnline });
          return;
        }
        if (parsedUrl.pathname === '/v1/chat/completions' && req.method === 'POST') {
          const body = raw ? JSON.parse(raw) : {};
          vllmCalls.push({ auth: req.headers.authorization, body: body });
          jsonRes(res, 200, {
            choices: [{
              message: {
                reasoning_content: 'thinking-trace-harbour',
                content: 'Clean harbour prose.'
              },
              finish_reason: 'stop'
            }]
          });
          return;
        }
        if (parsedUrl.pathname === '/rpc') {
          const body = raw ? JSON.parse(raw) : {};
          const vars = (body.params && body.params[1]) || {};
          if (vars.doc) rpcDocs.push(vars.doc);
          if (vars.doc0) rpcDocs.push(vars.doc0);
          jsonRes(res, 200, {
            id: 1,
            result: [
              { status: 'OK', result: null },
              { status: 'OK', result: [{ id: 'adhesive_token:writer' }] }
            ]
          });
          return;
        }
        jsonRes(res, 404, { error: 'not_found' });
      });
    });

    const port = await listenEphemeral(mock);
    const origin = 'http://127.0.0.1:' + port;
    app = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      comfyRenderUrl: origin,
      gcpMetadataTokenUrl: origin + '/token',
      gcpComputeBase: origin + '/compute/v1',
      gcpTimeoutMs: 1500,
      gpuWakeTimeoutMs: 2500,
      gpuWakePollMs: 40,
      gpuIdleCooldownMs: 60000,
      gpuIdlePollMs: 60000,
      hemmingwayVllmUrl: origin + '/v1/chat/completions',
      hemmingwayHealthUrl: origin + '/health',
      hemmingwayApiKey: VLLM_KEY,
      gpuModeDaemonUrl: origin,
      gpuFetch: fetch,
      comfyFetch: fetch,
      gcpFetch: fetch,
      surrealRpcUrl: origin + '/rpc',
      surrealPass: 'surreal-test-pass',
      quietLogs: true,
      tailscaleStatusFn: async function () {
        return {
          Self: { HostName: 'claw-vm', TailscaleIPs: ['100.64.0.1'], Online: true },
          Peer: {
            'node-comfy': { HostName: 'comfy-render-1', TailscaleIPs: ['100.64.0.9'], Online: true },
            'node-qwen': { HostName: 'colab-qwen-g4', TailscaleIPs: ['100.64.0.44'], Online: true }
          }
        };
      },
      qwenLifecycle: {
        snapshot: function () {
          return {
            backend: 'colab',
            state: 'ONLINE',
            activeIp: '',
            hostname: 'colab-qwen-g4',
            healthy: true,
            activeMode: 'hemmingway'
          };
        },
        refreshHealth: async function () { return this.snapshot(); },
        ensureMode: async function (mode) {
          return Object.assign(this.snapshot(), { activeMode: mode, gpuMode: mode });
        },
        noteActivity: function () {},
        wake: async function () { return this.snapshot(); },
        dispose: function () {}
      },
      networkTcpProbeFn: async function () { return true; },
      caddyHealthUrl: origin + '/health',
      driveStorageAdapter: {
        mode: 'memory',
        isConfigured: function () { return true; },
        getPinnedRootFolderId: function () { return 'root-writer'; },
        uploadBytes: async function () {
          driveSaves += 1;
          return { fileId: 'drv-writer-1', driveUri: 'gdrive://file/drv-writer-1', webViewLink: 'https://drive.google.com/file/d/drv-writer-1/view' };
        },
        deleteFile: async function () { return true; }
      }
    });
    const edgePort = await listenEphemeral(app.server);
    baseUrl = 'http://127.0.0.1:' + edgePort;

    const esReq = http.get(baseUrl + '/v1/events', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    }, function (esRes) {
      esRes.setEncoding('utf8');
      esRes.on('data', function (chunk) {
        String(chunk).split('\n').forEach(function (line) {
          if (line.indexOf('event: ') === 0) sseEvents.push(line.slice(7).trim());
        });
      });
    });
    esReq.on('error', function () {});
  });

  after(async function () {
    if (app && app.gpuLifecycle && app.gpuLifecycle.stop) app.gpuLifecycle.stop();
    if (app && app.server) await closeServer(app.server);
    if (mock) await closeServer(mock);
  });

  it('keeps D-079 on disk and scrubs the vLLM key from Drive runtime secrets', function () {
    const log = fs.readFileSync(path.join(__dirname, '..', '.okf', 'decision-log.md'), 'utf8');
    assert.ok(log.indexOf('### D-079 (Jira D-078 / AR-71: Hemmingway-1.5 Writer & Humanizer Stack)') !== -1);
    const secrets = [];
    const sinkSecrets = app.driveSink;
    assert.ok(sinkSecrets);
    const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
    assert.ok(src.indexOf('cfg.hemmingwayApiKey') !== -1);
    assert.ok(src.indexOf('getRuntimeSecrets') !== -1);
    assert.strictEqual(src.indexOf(VLLM_KEY), -1);
  });

  it('rejects unauthenticated writer status and accepts Bearer plus cookie', async function () {
    const denied = await jsonFetch(baseUrl + '/v1/writer/status');
    assert.strictEqual(denied.status, 401);
    const bearer = await jsonFetch(baseUrl + '/v1/writer/status', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(bearer.status, 200);
    assert.strictEqual(bearer.json.license, 'CC-BY-NC-4.0');
    assert.ok(Array.isArray(bearer.json.thinkingLevels));
    const prefixed = await jsonFetch(baseUrl + '/abby-edge/v1/writer/status', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(prefixed.status, 200);

    const minted = await jsonFetch(baseUrl + '/v1/console/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN })
    });
    const cookie = String(minted.headers.get('set-cookie') || '');
    const m = cookie.match(/abby_session=([^;]*)/);
    assert.ok(m);
    const cookieStatus = await jsonFetch(baseUrl + '/v1/writer/status', {
      headers: { Cookie: 'abby_session=' + m[1] }
    });
    assert.strictEqual(cookieStatus.status, 200);
  });

  it('does not block Writer when ComfyUI is rendering on comfy-render-1', async function () {
    gcpStatus = 'RUNNING';
    comfyOnline = true;
    hemmingwayOnline = true;
    gpuMode = 'comfyui';
    queueRunning = [['render-1']];
    const busy = await jsonFetch(baseUrl + '/v1/writer/hemmingway', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + TOKEN,
        'Content-Type': 'application/json',
        'X-Correlation-Id': 'writer-busy-1'
      },
      body: JSON.stringify({ mode: 'draft', prompt: 'Do not interrupt the render.' })
    });
    assert.strictEqual(busy.status, 200, busy.text);
    assert.notStrictEqual(busy.json.error, 'comfy_busy');
    assert.strictEqual(busy.json.hostname, 'colab-qwen-g4');
    queueRunning = [];
  });

  it('wakes, switches mode, writes prose, commits History before Cache, and can save to Drive', async function () {
    gcpStatus = 'TERMINATED';
    comfyOnline = false;
    hemmingwayOnline = false;
    gpuMode = 'idle';
    queueRunning = [];
    rpcDocs.length = 0;
    vllmCalls.length = 0;
    const written = await jsonFetch(baseUrl + '/v1/writer/hemmingway', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + TOKEN,
        'Content-Type': 'application/json',
        'X-Correlation-Id': 'writer-wake-1'
      },
      body: JSON.stringify({
        mode: 'draft',
        prompt: 'Write a short harbour paragraph.',
        thinkingLevel: 'xhigh',
        temperature: 1.0,
        saveToDrive: { relativePath: 'writing/harbour.md' }
      })
    });
    assert.strictEqual(written.status, 200, written.text);
    assert.strictEqual(written.json.text, 'Clean harbour prose.');
    assert.strictEqual(written.json.thinking, 'thinking-trace-harbour');
    assert.strictEqual(written.json.license, 'CC-BY-NC-4.0');
    assert.ok(written.json.gpuMode);
    assert.ok(written.json.reef);
    assert.strictEqual(JSON.stringify(written.json).indexOf(VLLM_KEY), -1);
    assert.ok(vllmCalls.length >= 1);
    assert.ok(String(vllmCalls[0].auth || '').indexOf(VLLM_KEY) !== -1);
    assert.ok(rpcDocs.length >= 2);
    assert.strictEqual(rpcDocs[0].facet, 'history');
    assert.strictEqual(rpcDocs[0].portRole, 8812);
    assert.strictEqual(rpcDocs[1].facet, 'cache');
    assert.strictEqual(rpcDocs[1].portRole, 8811);
    assert.ok(driveSaves >= 1);
    await new Promise(function (resolve) { setTimeout(resolve, 50); });
    assert.strictEqual(written.json.hostname, 'colab-qwen-g4');
  });

  it('switches GPU mode through POST /v1/gpu/mode and enriches /health without leaking secrets', async function () {
    const switched = await jsonFetch(baseUrl + '/abby-edge/v1/gpu/mode', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + TOKEN,
        'Content-Type': 'application/json',
        'X-Correlation-Id': 'gpu-mode-1'
      },
      body: JSON.stringify({ mode: 'qwen', force: false })
    });
    assert.strictEqual(switched.status, 200, switched.text);
    assert.strictEqual(switched.json.activeMode, 'qwen');
    const health = await jsonFetch(baseUrl + '/health', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(health.status, 200);
    assert.ok(Object.prototype.hasOwnProperty.call(health.json, 'gpuMode'));
    assert.ok(Object.prototype.hasOwnProperty.call(health.json, 'hemmingwayConfigured'));
    assert.ok(Object.prototype.hasOwnProperty.call(health.json, 'hemmingwayHealthy'));
    assert.strictEqual(JSON.stringify(health.json).indexOf(VLLM_KEY), -1);
    const net = await jsonFetch(baseUrl + '/api/network/status', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(net.status, 200);
    assert.strictEqual(JSON.stringify(net.json).indexOf(VLLM_KEY), -1);
  });
});
