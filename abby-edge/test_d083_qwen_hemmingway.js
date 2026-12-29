'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { describe, it, before, after } = require('node:test');
const { createEdgeApp } = require('./server.js');
const { buildConsoleHtml } = require('./console_ui.js');
const { createQwenLifecycle } = require('./qwen_lifecycle.js');
const { createQwenProvisioner } = require('./qwen_provisioner.js');

const TOKEN = 'edge-tok-d083-qwen-hemmingway';
const QWEN_IP = '100.101.22.44';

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

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    json: async function () { return body; },
    text: async function () { return JSON.stringify(body); }
  };
}

describe('D-083 Hemmingway on colab-qwen-g4', function () {
  it('records D-083, keeps D-081 and D-082, and documents the Colab mutual-exclusion contract', function () {
    const log = fs.readFileSync(path.join(__dirname, '..', '.okf', 'decision-log.md'), 'utf8');
    assert.ok(log.indexOf('### D-081 —') !== -1);
    assert.ok(log.indexOf('### D-082') !== -1);
    assert.ok(log.indexOf('### D-083 (Jira AR-72 + AR-78)') !== -1);
    assert.ok(log.indexOf('comfy-render-1') !== -1);
    assert.ok(log.indexOf('strictly ComfyUI-only') !== -1);
    assert.ok(log.indexOf('HemmingwayAI/Hemmingway-1.5') !== -1);
    assert.ok(log.indexOf('QWEN_BACKEND=colab|gcp_spot') !== -1);
    assert.ok(log.indexOf('#79203334') !== -1);
    const boot = fs.readFileSync(path.join(__dirname, '..', 'ops', 'qwen-colab-bootstrap.sh'), 'utf8');
    execFileSync('bash', ['-n', path.join(__dirname, '..', 'ops', 'qwen-colab-bootstrap.sh')]);
    assert.ok(boot.indexOf('HEMMINGWAY_GCS_URI') !== -1);
    assert.ok(boot.indexOf('QWEN_GCS_URI') !== -1);
    assert.ok(boot.indexOf('HEMMINGWAY_PREPULL_ON_WAKE') !== -1);
    assert.ok(boot.indexOf('Hugging Face') !== -1);
    assert.ok(boot.indexOf('HF_HUB_ENABLE_HF_TRANSFER=1') !== -1);
    assert.ok(boot.indexOf('HemmingwayAI/Hemmingway-1.5') !== -1);
    assert.ok(boot.indexOf('qwen-mode-daemon.py') !== -1);
    const daemon = fs.readFileSync(path.join(__dirname, '..', 'ops', 'qwen-mode-daemon.py'), 'utf8');
    assert.ok(daemon.indexOf('SIGTERM') !== -1);
    assert.ok(daemon.indexOf('SIGKILL') !== -1);
    assert.ok(daemon.indexOf('nvidia-smi') !== -1);
    assert.ok(daemon.indexOf('fcntl.flock') !== -1);
    assert.ok(daemon.indexOf('/mode') !== -1);
    const envExample = fs.readFileSync(path.join(__dirname, '..', 'infra', 'claw-vm', 'env', 'abby-reef.env.example'), 'utf8');
    assert.ok(envExample.indexOf('HEMMINGWAY_GCS_URI=') !== -1);
    assert.ok(envExample.indexOf('HEMMINGWAY_PREPULL_ON_WAKE=true') !== -1);
    assert.ok(envExample.indexOf('QWEN_MODE_DAEMON_PORT=8792') !== -1);
    assert.ok(envExample.indexOf('HEMMINGWAY_VLLM_URL=http://colab-qwen-g4:8001/v1/chat/completions') !== -1);
    assert.strictEqual(envExample.indexOf('comfy-render-1:8001'), -1);
    const docs = fs.readFileSync(path.join(__dirname, '..', 'docs', 'HEMMINGWAY_WRITER.md'), 'utf8');
    assert.ok(docs.indexOf('colab-qwen-g4') !== -1);
    assert.ok(docs.indexOf('ComfyUI only') !== -1);
    assert.strictEqual(docs.indexOf('|---'), -1);
  });

  it('keeps /ARC01 free of tables and grids and names colab-qwen-g4 for Writer', function () {
    const html = buildConsoleHtml({ mountPrefix: '/abby-edge', manifestHref: '/ARC01/manifest.json' });
    assert.ok(html.indexOf('colab-qwen-g4') !== -1);
    assert.ok(html.indexOf('ComfyUI only') !== -1);
    assert.ok(html.indexOf('comfy-render-1') !== -1);
    assert.strictEqual(html.indexOf('<table'), -1);
    assert.strictEqual(html.indexOf('display:grid'), -1);
    assert.strictEqual(html.indexOf('display: grid'), -1);
    assert.strictEqual(html.indexOf('inline-grid'), -1);
    assert.strictEqual(html.indexOf('|---'), -1);
  });

  it('serialises qwen and hemmingway switches and falls Qwen chat back while switching', async function () {
    let mode = 'stopped';
    let switches = 0;
    let inSwitch = 0;
    let maxConcurrent = 0;
    const provisioner = {
      resolveBackendName: function () { return 'colab'; },
      provision: async function () { mode = 'qwen'; return { ok: true }; },
      stop: async function () { mode = 'stopped'; return { ok: true }; }
    };
    const life = createQwenLifecycle({
      cfg: {
        qwenIdleTimeoutMs: 60000,
        qwenAutoWake: true,
        qwenTailscaleHostname: 'colab-qwen-g4',
        qwenModeDaemonPort: 8792,
        hemmingwayVllmPort: 8001,
        qwenG4Layout: 'exclusive'
      },
      provisioner: provisioner,
      tailscaleStatusFn: async function () {
        return { Peer: { q: { HostName: 'colab-qwen-g4', TailscaleIPs: [QWEN_IP] } } };
      },
      fetchFn: async function (url, opts) {
        const href = String(url);
        const method = (opts && opts.method) || 'GET';
        if (href.indexOf(':8792/mode') !== -1 && method === 'GET') {
          return jsonResponse(200, { activeMode: mode, healthy: mode === 'qwen' || mode === 'hemmingway' });
        }
        if (href.indexOf(':8792/mode') !== -1 && method === 'POST') {
          const body = JSON.parse(String((opts && opts.body) || '{}'));
          inSwitch += 1;
          switches += 1;
          maxConcurrent = Math.max(maxConcurrent, inSwitch);
          mode = 'switching';
          await new Promise(function (resolve) { setTimeout(resolve, 40); });
          mode = body.mode;
          inSwitch -= 1;
          return jsonResponse(200, { activeMode: mode, healthy: true });
        }
        if (href.indexOf(':8001/health') !== -1) return { status: mode === 'hemmingway' ? 200 : 503 };
        if (href.indexOf(':8000/health') !== -1) return { status: mode === 'qwen' ? 200 : 503 };
        return { status: 503 };
      }
    });
    await life.wake();
    assert.strictEqual(life.snapshot().activeMode, 'qwen');
    const first = life.ensureMode('hemmingway');
    const second = life.ensureMode('hemmingway');
    const snaps = await Promise.all([first, second]);
    assert.strictEqual(snaps[0].activeMode, 'hemmingway');
    assert.strictEqual(snaps[1].activeMode, 'hemmingway');
    assert.strictEqual(switches, 1);
    assert.strictEqual(maxConcurrent, 1);
    const prep = life.prepareForQwenInference();
    assert.strictEqual(prep.ready, false);
    assert.strictEqual(prep.reason, 'switching_to_qwen');
    await life.ensureMode('qwen');
    assert.strictEqual(life.snapshot().activeMode, 'qwen');
    assert.strictEqual(maxConcurrent, 1);
    life.dispose();
  });

  it('keeps QWEN_BACKEND=colab and gcp_spot on the same provisioner interface', async function () {
    const calls = [];
    const spot = createQwenProvisioner({
      cfg: { qwenBackend: 'gcp_spot' },
      backends: {
        colab: {
          provision: async function () { calls.push('colab'); return { ok: true }; },
          stop: async function () { return { ok: true }; }
        },
        gcp_spot: {
          provision: async function () { calls.push('gcp_spot'); return { ok: true, backend: 'gcp_spot' }; },
          stop: async function () { calls.push('gcp-stop'); return { ok: true }; }
        }
      }
    });
    const res = await spot.provision();
    assert.strictEqual(res.backend, 'gcp_spot');
    assert.deepStrictEqual(calls, ['gcp_spot']);
  });

  describe('writer routing', function () {
    let app;
    let mock;
    let baseUrl;
    let mode = 'qwen';
    const seen = [];
    let comfyTouches = 0;

    function routeFetch(url, opts) {
      const href = String(url);
      seen.push(href);
      if (href.indexOf('comfy-render-1') !== -1) comfyTouches += 1;
      const method = (opts && opts.method) || 'GET';
      if (href.indexOf(QWEN_IP + ':8792/mode') !== -1 && method === 'POST') {
        const body = JSON.parse(String((opts && opts.body) || '{}'));
        mode = body.mode;
        return Promise.resolve(jsonResponse(200, { ok: true, activeMode: mode, healthy: true }));
      }
      if (href.indexOf(':8792/mode') !== -1) {
        return Promise.resolve(jsonResponse(200, { ok: true, activeMode: mode, healthy: true }));
      }
      if (href.indexOf(':8001/health') !== -1) {
        return Promise.resolve({ status: mode === 'hemmingway' ? 200 : 503, ok: mode === 'hemmingway' });
      }
      if (href.indexOf(':8000/health') !== -1 || href.indexOf('/v1/models') !== -1) {
        return Promise.resolve({ status: mode === 'qwen' ? 200 : 503, ok: mode === 'qwen' });
      }
      if (href.indexOf(':8001/v1/chat/completions') !== -1) {
        return Promise.resolve(jsonResponse(200, {
          choices: [{ message: { content: 'Harbour prose from colab.', reasoning_content: 'trace' }, finish_reason: 'stop' }]
        }));
      }
      if (href.indexOf('/rpc') !== -1) {
        return Promise.resolve(jsonResponse(200, {
          id: 1,
          result: [
            { status: 'OK', result: null },
            { status: 'OK', result: [{ id: 'adhesive_token:d083' }] }
          ]
        }));
      }
      return Promise.resolve(jsonResponse(404, { error: 'not_found' }));
    }

    before(async function () {
      mock = http.createServer(function (req, res) {
        const chunks = [];
        req.on('data', function (c) { chunks.push(c); });
        req.on('end', function () {
          const parsedUrl = new URL(req.url, 'http://127.0.0.1');
          if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Gemini fallback reply.' }] } }] }));
            return;
          }
          if (parsedUrl.pathname === '/grok/chat/completions') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { content: 'Grok fallback reply.' } }] }));
            return;
          }
          if (parsedUrl.pathname === '/rpc') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              id: 1,
              result: [
                { status: 'OK', result: null },
                { status: 'OK', result: [{ id: 'adhesive_token:d083' }] }
              ]
            }));
            return;
          }
          res.writeHead(404);
          res.end();
        });
      });
      const mockPort = await listenEphemeral(mock);
      const origin = 'http://127.0.0.1:' + mockPort;
      app = createEdgeApp({
        port: 0,
        clientToken: TOKEN,
        quietLogs: true,
        hemmingwayApiKey: 'hemmingway-d083-key',
        vllmKey: 'vllm-k',
        geminiBaseUrl: origin + '/models',
        geminiKey: 'gem-k',
        grokUrl: origin + '/grok/chat/completions',
        xaiKey: 'xai-k',
        qwenBackend: 'colab',
        qwenG4Layout: 'exclusive',
        qwenAutoWake: true,
        surrealRpcUrl: origin + '/rpc',
        surrealPass: 'surreal-p',
        gpuFetch: routeFetch,
        qwenFetch: routeFetch,
        comfyFetch: async function (url) {
          seen.push(String(url));
          if (String(url).indexOf('comfy-render-1') !== -1) comfyTouches += 1;
          return jsonResponse(503, { error: 'comfy_unused' });
        },
        tailscaleStatusFn: async function () {
          return {
            Self: { HostName: 'claw-vm', TailscaleIPs: ['100.64.0.1'], Online: true },
            Peer: {
              q: { HostName: 'colab-qwen-g4', TailscaleIPs: [QWEN_IP], Online: true },
              c: { HostName: 'comfy-render-1', TailscaleIPs: ['100.64.0.9'], Online: true }
            }
          };
        },
        qwenProvisioner: {
          resolveBackendName: function () { return 'colab'; },
          provision: async function () { mode = 'qwen'; return { ok: true, backend: 'colab' }; },
          stop: async function () { mode = 'stopped'; return { ok: true }; }
        }
      });
      const edgePort = await listenEphemeral(app.server);
      baseUrl = 'http://127.0.0.1:' + edgePort;
    });

    after(async function () {
      if (app && app.qwenLifecycle && app.qwenLifecycle.dispose) app.qwenLifecycle.dispose();
      if (app && app.gpuLifecycle && app.gpuLifecycle.stop) app.gpuLifecycle.stop();
      if (app && app.server) await closeServer(app.server);
      if (mock) await closeServer(mock);
    });

    it('routes /v1/writer/hemmingway to the colab-qwen-g4 Tailscale IP and never touches comfy-render-1', async function () {
      seen.length = 0;
      comfyTouches = 0;
      const written = await fetch(baseUrl + '/v1/writer/hemmingway', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + TOKEN,
          'Content-Type': 'application/json',
          'X-Correlation-Id': 'd083-writer-1'
        },
        body: JSON.stringify({ mode: 'draft', prompt: 'Write about the harbour.' })
      });
      const body = await written.json();
      assert.strictEqual(written.status, 200, JSON.stringify(body));
      assert.strictEqual(body.text, 'Harbour prose from colab.');
      assert.strictEqual(body.hostname, 'colab-qwen-g4');
      assert.strictEqual(body.activeIp, QWEN_IP);
      assert.ok(seen.some(function (href) { return href.indexOf(QWEN_IP + ':8001/v1/chat/completions') !== -1; }));
      assert.ok(seen.some(function (href) { return href.indexOf(QWEN_IP + ':8792/mode') !== -1; }));
      assert.strictEqual(seen.some(function (href) { return href.indexOf('comfy-render-1') !== -1; }), false);
      assert.strictEqual(comfyTouches, 0);

      const status = await fetch(baseUrl + '/abby-edge/api/qwen/status', {
        headers: { Authorization: 'Bearer ' + TOKEN }
      });
      const snap = await status.json();
      assert.strictEqual(snap.activeMode, 'hemmingway');
      assert.strictEqual(snap.activeIp, QWEN_IP);
      assert.strictEqual(JSON.stringify(snap).indexOf('hemmingway-d083-key'), -1);
    });

    it('falls a Qwen turn back immediately while colab-qwen-g4 switches from hemmingway', async function () {
      const primed = await fetch(baseUrl + '/v1/gpu/mode', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + TOKEN,
          'Content-Type': 'application/json',
          'X-Correlation-Id': 'd083-prime'
        },
        body: JSON.stringify({ mode: 'hemmingway' })
      });
      assert.strictEqual(primed.status, 200);
      mode = 'hemmingway';
      const t0 = Date.now();
      const fan = await fetch(baseUrl + '/fanout', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correlationId: 'd083-fallback',
          query: 'Say hello',
          legs: ['qwen'],
          skipPreQuery: true,
          webSearch: false
        })
      });
      const elapsed = Date.now() - t0;
      const body = await fan.json();
      assert.ok(elapsed < 2500, 'qwen turn must not wait on the model switch, elapsed=' + elapsed);
      assert.strictEqual(fan.status, 200);
      assert.ok(body.branches && body.branches[0]);
      assert.strictEqual(body.branches[0].fallbackFrom, 'qwen');
    });
  });

  it('runs the mutual-exclusion mode daemon with single-flight switches', async function () {
    const lockFile = path.join(os.tmpdir(), 'qwen-mode-d083-' + process.pid + '.lock');
    const port = 18000 + (process.pid % 1000);
    const child = spawn('python3', [path.join(__dirname, '..', 'ops', 'qwen-mode-daemon.py')], {
      env: Object.assign({}, process.env, {
        QWEN_MODE_MOCK: '1',
        QWEN_MODE_MOCK_SWITCH_SEC: '0.15',
        QWEN_INITIAL_MODE: 'qwen',
        QWEN_MODE_DAEMON_PORT: String(port),
        QWEN_MODE_DAEMON_HOST: '127.0.0.1',
        QWEN_MODE_LOCK_FILE: lockFile,
        QWEN_MODE_DAEMON_TOKEN: 'mode-token'
      }),
      stdio: ['ignore', 'ignore', 'pipe']
    });
    const base = 'http://127.0.0.1:' + port;
    let ready = false;
    for (let i = 0; i < 40; i += 1) {
      try {
        const health = await fetch(base + '/health');
        if (health.status === 200) {
          const body = await health.json();
          if (body.activeMode === 'qwen') { ready = true; break; }
        }
      } catch (e) {}
      await new Promise(function (resolve) { setTimeout(resolve, 50); });
    }
    try {
      assert.ok(ready, 'mode daemon did not become healthy');
      const denied = await fetch(base + '/mode');
      assert.strictEqual(denied.status, 401);
      const status = await fetch(base + '/mode', { headers: { Authorization: 'Bearer mode-token' } });
      const snap = await status.json();
      assert.strictEqual(snap.activeMode, 'qwen');
      const switched = await Promise.all([
        fetch(base + '/mode', {
          method: 'POST',
          headers: { Authorization: 'Bearer mode-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'hemmingway' })
        }),
        fetch(base + '/mode', {
          method: 'POST',
          headers: { Authorization: 'Bearer mode-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'qwen' })
        })
      ]);
      assert.strictEqual(switched[0].status, 200);
      assert.strictEqual(switched[1].status, 200);
      const after = await fetch(base + '/mode', { headers: { Authorization: 'Bearer mode-token' } });
      const body = await after.json();
      assert.ok(body.activeMode === 'qwen' || body.activeMode === 'hemmingway');
      assert.strictEqual(Boolean(body.qwenHealthy && body.hemmingwayHealthy), false);
    } finally {
      child.kill('SIGTERM');
      try { fs.unlinkSync(lockFile); } catch (e) {}
    }
  });
});
