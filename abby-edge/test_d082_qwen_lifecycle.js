'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const { createEdgeApp } = require('./server.js');
const { buildConsoleHtml } = require('./console_ui.js');
const { createQwenProvisioner, firstTailscaleIpv4, redactSecrets } = require('./qwen_provisioner.js');
const { createQwenLifecycle } = require('./qwen_lifecycle.js');

const TOKEN = 'edge-tok-d081-qwen-lifecycle';
const AUTH_KEY_SENTINEL = 'tskey-TESTONLY';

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

function jsonRes(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

describe('D-082 Qwen Colab auto-wake, self-healing, routes, and /ARC01 card', function () {
  it('records ADR D-082 and keeps D-051 markup rules', function () {
    const log = fs.readFileSync(path.join(__dirname, '..', '.okf', 'decision-log.md'), 'utf8');
    assert.ok(log.indexOf('### D-082') !== -1);
    assert.ok(log.indexOf('Jira D-081 / AR-78') !== -1);
    assert.ok(log.indexOf('google-colab-cli') !== -1);
    assert.ok(log.indexOf('QWEN_BACKEND') !== -1);
    assert.ok(log.indexOf('single-flight') !== -1);
    const boot = fs.readFileSync(path.join(__dirname, '..', 'ops', 'qwen-colab-bootstrap.sh'), 'utf8');
    assert.ok(boot.indexOf('set -euo pipefail') !== -1);
    assert.ok(boot.indexOf('tailscaled') !== -1);
    assert.ok(boot.indexOf('--tun=userspace-networking') !== -1);
    assert.ok(boot.indexOf('--hostname="$QWEN_TAILSCALE_HOSTNAME"') !== -1);
    assert.ok(boot.indexOf('--enable-prefix-caching') !== -1);
    assert.ok(boot.indexOf('echo "$TAILSCALE_AUTHKEY_QWEN"') === -1);
    const html = buildConsoleHtml({ mountPrefix: '/abby-edge', manifestHref: '/ARC01/manifest.json' });
    assert.ok(html.indexOf('id="qwenPowerCard"') !== -1);
    assert.ok(html.indexOf('Wake Qwen') !== -1);
    assert.ok(html.indexOf('Stop Qwen') !== -1);
    assert.ok(html.indexOf('/api/qwen/wake') !== -1);
    assert.ok(html.indexOf('/api/qwen/sleep') !== -1);
    assert.ok(html.indexOf('/api/qwen/status') !== -1);
    assert.strictEqual(html.indexOf('<table'), -1);
    assert.strictEqual(html.indexOf('display:grid'), -1);
    assert.strictEqual(html.indexOf('display: grid'), -1);
    assert.strictEqual(html.indexOf('inline-grid'), -1);
    assert.strictEqual(html.indexOf('|---'), -1);
    const envExample = fs.readFileSync(path.join(__dirname, '..', 'infra', 'claw-vm', 'env', 'abby-reef.env.example'), 'utf8');
    assert.ok(envExample.indexOf('QWEN_BACKEND=colab') !== -1);
    assert.ok(envExample.indexOf('TAILSCALE_AUTHKEY_QWEN=') !== -1);
    assert.ok(envExample.indexOf('QWEN_IDLE_TIMEOUT_MS=1800000') !== -1);
    assert.ok(envExample.indexOf('COLAB_CLI_BIN=colab') !== -1);
    assert.ok(envExample.indexOf('QWEN_MODEL_NAME=qwen4-35b-a3b') !== -1);
    assert.strictEqual(envExample.indexOf('tskey-'), -1);
  });

  it('redacts Tailscale auth keys and adopts 100.x IPs from tailscale status JSON', function () {
    assert.strictEqual(redactSecrets('up --authkey=' + AUTH_KEY_SENTINEL), 'up --authkey=[redacted]');
    const ip = firstTailscaleIpv4({
      Self: { HostName: 'claw-vm', TailscaleIPs: ['100.64.0.1'] },
      Peer: {
        q: { HostName: 'colab-qwen-g4', TailscaleIPs: ['100.101.22.44', 'fd7a:115c:a1e0::1'] }
      }
    }, 'colab-qwen-g4');
    assert.strictEqual(ip, '100.101.22.44');
  });

  it('dispatches QWEN_BACKEND=colab vs gcp_spot without rewriting callers', async function () {
    const calls = [];
    const colab = createQwenProvisioner({
      cfg: { qwenBackend: 'colab' },
      backends: {
        colab: {
          provision: async function () { calls.push('colab'); return { ok: true, backend: 'colab' }; },
          stop: async function () { calls.push('colab-stop'); return { ok: true }; }
        },
        gcp_spot: {
          provision: async function () { calls.push('gcp_spot'); return { ok: true, backend: 'gcp_spot' }; },
          stop: async function () { calls.push('gcp-stop'); return { ok: true }; }
        }
      }
    });
    await colab.provision();
    assert.deepStrictEqual(calls, ['colab']);

    const spot = createQwenProvisioner({
      cfg: { qwenBackend: 'gcp_spot' },
      backends: {
        colab: {
          provision: async function () { calls.push('colab-again'); return { ok: true }; },
          stop: async function () { return { ok: true }; }
        },
        gcp_spot: {
          provision: async function () { calls.push('gcp_spot'); return { ok: true, backend: 'gcp_spot' }; },
          stop: async function () { calls.push('gcp-stop'); return { ok: true }; }
        }
      }
    });
    const spotRes = await spot.provision();
    assert.strictEqual(spotRes.backend, 'gcp_spot');
    assert.ok(calls.indexOf('gcp_spot') !== -1);
    assert.strictEqual(calls.indexOf('colab-again'), -1);
  });

  it('shares one provision run across concurrent wake calls', async function () {
    let provisions = 0;
    let release;
    const gate = new Promise(function (resolve) { release = resolve; });
    const provisioner = {
      resolveBackendName: function () { return 'colab'; },
      provision: async function () {
        provisions += 1;
        await gate;
        return { ok: true };
      },
      stop: async function () { return { ok: true }; }
    };
    const life = createQwenLifecycle({
      cfg: { qwenIdleTimeoutMs: 60000, qwenAutoWake: true, qwenTailscaleHostname: 'colab-qwen-g4' },
      provisioner: provisioner,
      tailscaleStatusFn: async function () {
        return { Peer: { q: { HostName: 'colab-qwen-g4', TailscaleIPs: ['100.90.1.8'] } } };
      },
      fetchFn: async function () { return { status: 200 }; }
    });
    const a = life.wake();
    const b = life.wake();
    const c = life.triggerBackgroundWake();
    assert.strictEqual(provisions, 1);
    release();
    const snaps = await Promise.all([a, b, c]);
    assert.strictEqual(provisions, 1);
    assert.strictEqual(snaps[0].activeIp, '100.90.1.8');
    assert.strictEqual(snaps[1].healthy, true);
    life.dispose();
  });

  it('adopts a new 100.x IP and resets the circuit breaker after wake', async function () {
    let circuit = { state: 'open', failures: 2 };
    let adopted = '';
    const life = createQwenLifecycle({
      cfg: { qwenIdleTimeoutMs: 60000, qwenAutoWake: true },
      provisioner: {
        resolveBackendName: function () { return 'colab'; },
        provision: async function () { return { ok: true }; },
        stop: async function () { return { ok: true }; }
      },
      tailscaleStatusFn: async function () {
        return { Peer: { q: { HostName: 'colab-qwen-g4', TailscaleIPs: ['100.77.3.19'] } } };
      },
      fetchFn: async function (url) {
        assert.ok(String(url).indexOf('100.77.3.19') !== -1);
        return { status: 200 };
      },
      onAdoptIp: function (ip) { adopted = ip; },
      resetCircuit: function () { circuit = { state: 'closed', failures: 0 }; },
      getCircuitSnapshot: function () { return circuit; }
    });
    const snap = await life.wake();
    assert.strictEqual(adopted, '100.77.3.19');
    assert.strictEqual(snap.activeIp, '100.77.3.19');
    assert.strictEqual(snap.circuitBreaker.state, 'closed');
    assert.strictEqual(snap.healthy, true);
    life.dispose();
  });

  it('runs colab stop after the idle timeout', async function () {
    let stops = 0;
    const life = createQwenLifecycle({
      cfg: { qwenIdleTimeoutMs: 40, qwenAutoWake: true, qwenG4Layout: 'exclusive' },
      provisioner: {
        resolveBackendName: function () { return 'colab'; },
        provision: async function () { return { ok: true }; },
        stop: async function () { stops += 1; return { ok: true }; }
      },
      tailscaleStatusFn: async function () {
        return { Peer: { q: { HostName: 'colab-qwen-g4', TailscaleIPs: ['100.70.1.2'] } } };
      },
      fetchFn: async function () { return { status: 200 }; }
    });
    await life.wake();
    assert.strictEqual(life.snapshot().state, 'ONLINE');
    await new Promise(function (resolve) { setTimeout(resolve, 90); });
    assert.strictEqual(stops, 1);
    assert.strictEqual(life.snapshot().state, 'STOPPED');
    life.dispose();
  });

  describe('edge routes, immediate fallback, and secret hygiene', function () {
    let mock;
    let app;
    let baseUrl;
    let qwenHealthy = false;
    let provisionCalls = 0;
    let stopCalls = 0;
    let releaseProvision;
    let provisionGate = Promise.resolve();
    const cliCalls = [];

    before(async function () {
      mock = http.createServer(function (req, res) {
        const chunks = [];
        req.on('data', function (c) { chunks.push(c); });
        req.on('end', function () {
          const parsedUrl = new URL(req.url, 'http://127.0.0.1');
          if (parsedUrl.pathname === '/health') {
            res.writeHead(qwenHealthy ? 200 : 503, { 'Content-Type': 'text/plain' });
            res.end(qwenHealthy ? 'ok' : 'down');
            return;
          }
          if (parsedUrl.pathname === '/v1/models') {
            jsonRes(res, qwenHealthy ? 200 : 503, { data: [{ id: 'qwen4-35b-a3b' }] });
            return;
          }
          if (parsedUrl.pathname === '/v1/chat/completions') {
            jsonRes(res, 200, { choices: [{ message: { content: 'Qwen mock reply.' } }] });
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
            jsonRes(res, 200, {
              id: 1,
              result: [
                { status: 'OK', result: null },
                { status: 'OK', result: [{ id: 'adhesive_token:d081' }] }
              ]
            });
            return;
          }
          res.writeHead(404);
          res.end();
        });
      });
      const upPort = await listenEphemeral(mock);
      const origin = 'http://127.0.0.1:' + upPort;

      app = createEdgeApp({
        port: 0,
        clientToken: TOKEN,
        vllmBaseUrl: origin + '/v1',
        vllmKey: 'vllm-k',
        geminiBaseUrl: origin + '/models',
        geminiKey: 'gem-k',
        grokUrl: origin + '/grok/chat/completions',
        xaiKey: 'xai-k',
        surrealRpcUrl: origin + '/rpc',
        surrealPass: 'surreal-p',
        qwenConnectTimeoutMs: 200,
        qwenCbThreshold: 1,
        qwenCbCooldownMs: 60000,
        qwenAutoWake: true,
        qwenIdleTimeoutMs: 1800000,
        tailscaleAuthKeyQwen: AUTH_KEY_SENTINEL,
        quietLogs: true,
        qwenFetch: async function () {
          return { status: qwenHealthy ? 200 : 503 };
        },
        tailscaleStatusFn: async function () {
          return {
            Self: { HostName: 'claw-vm', TailscaleIPs: ['100.64.0.1'], Online: true },
            Peer: { q: { HostName: 'colab-qwen-g4', TailscaleIPs: ['100.88.9.10'], Online: true } }
          };
        },
        qwenProvisioner: {
          resolveBackendName: function () { return 'colab'; },
          provision: async function () {
            provisionCalls += 1;
            await provisionGate;
            qwenHealthy = true;
            return { ok: true, backend: 'colab' };
          },
          stop: async function () {
            stopCalls += 1;
            qwenHealthy = false;
            return { ok: true };
          }
        }
      });
      const edgePort = await listenEphemeral(app.server);
      baseUrl = 'http://127.0.0.1:' + edgePort;
    });

    after(async function () {
      if (app && app.qwenLifecycle && app.qwenLifecycle.dispose) app.qwenLifecycle.dispose();
      if (app && app.server) await closeServer(app.server);
      if (mock) await closeServer(mock);
    });

    it('requires auth and never exposes secrets on /api/qwen/status', async function () {
      const unauth = await fetch(baseUrl + '/api/qwen/status');
      assert.strictEqual(unauth.status, 401);
      const res = await fetch(baseUrl + '/abby-edge/api/qwen/status', {
        headers: { Authorization: 'Bearer ' + TOKEN }
      });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.backend, 'colab');
      assert.ok(body.hostname === 'colab-qwen-g4');
      assert.ok(Object.prototype.hasOwnProperty.call(body, 'circuitBreaker'));
      assert.ok(Object.prototype.hasOwnProperty.call(body, 'idleRemainingSec'));
      const raw = JSON.stringify(body);
      assert.strictEqual(raw.indexOf(AUTH_KEY_SENTINEL), -1);
      assert.strictEqual(raw.indexOf('tskey-'), -1);
    });

    it('falls back immediately on Qwen-only fanout while a delayed wake runs in the background', async function () {
      qwenHealthy = false;
      provisionCalls = 0;
      provisionGate = new Promise(function (resolve) { releaseProvision = resolve; });
      const t0 = Date.now();
      const fan = await fetch(baseUrl + '/fanout', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correlationId: 'd081-fallback',
          query: 'Write a one-line hello function',
          legs: ['qwen'],
          skipPreQuery: true,
          webSearch: false
        })
      });
      const elapsed = Date.now() - t0;
      const body = await fan.json();
      assert.ok(elapsed < 2500, 'active turn must not wait on Colab wake, elapsed=' + elapsed);
      assert.strictEqual(fan.status, 200);
      assert.ok(body.branches && body.branches[0]);
      assert.strictEqual(body.branches[0].ok, true);
      assert.ok(String(body.branches[0].reply || '').indexOf('Gemini fallback reply') !== -1);
      assert.strictEqual(body.branches[0].fallbackFrom, 'qwen');
      assert.ok(provisionCalls >= 1);
      releaseProvision();
      await app.qwenLifecycle.wake();
      const status = await fetch(baseUrl + '/api/qwen/status', {
        headers: { Authorization: 'Bearer ' + TOKEN }
      });
      const snap = await status.json();
      assert.strictEqual(snap.activeIp, '100.88.9.10');
      assert.strictEqual(snap.healthy, true);
      assert.strictEqual(snap.circuitBreaker.state, 'closed');
      assert.strictEqual(JSON.stringify(snap).indexOf(AUTH_KEY_SENTINEL), -1);
    });

    it('wakes and sleeps through authenticated POST routes', async function () {
      provisionGate = Promise.resolve();
      qwenHealthy = true;
      const wake = await fetch(baseUrl + '/api/qwen/wake', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      assert.ok(wake.status === 200 || wake.status === 202);
      const woke = await wake.json();
      assert.strictEqual(woke.ok, true);
      let wokeSnap = woke;
      for (let i = 0; i < 40 && wokeSnap.activeIp !== '100.88.9.10'; i += 1) {
        await new Promise(function (resolve) { setTimeout(resolve, 25); });
        const status = await fetch(baseUrl + '/api/qwen/status', {
          headers: { Authorization: 'Bearer ' + TOKEN }
        });
        wokeSnap = await status.json();
      }
      assert.strictEqual(wokeSnap.activeIp, '100.88.9.10');

      const sleep = await fetch(baseUrl + '/abby-edge/api/qwen/sleep', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      assert.strictEqual(sleep.status, 200);
      const slept = await sleep.json();
      assert.strictEqual(slept.state, 'STOPPED');
      assert.ok(stopCalls >= 1);
      void cliCalls;
    });
  });
});
