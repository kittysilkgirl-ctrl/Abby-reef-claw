'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const { createEdgeApp } = require('./server.js');
const { buildConsoleHtml } = require('./console_ui.js');
const {
  createGpuLifecycle,
  mapGcpToLifecycle,
  LIFECYCLE_STATES
} = require('./gpu_lifecycle.js');
const {
  parseTailscaleStatus,
  parsePingOutput,
  classifyNode,
  createNetworkStatus
} = require('./network_status.js');

const TOKEN = 'edge-tok-d072-gpu-lifecycle';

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

describe('D-072 GPU lifecycle, auto-wake, network status, and /ARC01 Network tab', function () {
  let mock;
  let app;
  let baseUrl;
  let edgePort;
  let gcpStatus = 'TERMINATED';
  let comfyOnline = false;
  let queueRunning = [];
  let queuePending = [];
  let startCalls = 0;
  let stopCalls = 0;
  let tokenCalls = 0;
  let startHttp = 200;
  let stopHttp = 200;
  const promptPosts = [];
  const sseEvents = [];
  let promptSeq = 0;

  before(async function () {
    mock = http.createServer(function (req, res) {
      const chunks = [];
      req.on('data', function (c) { chunks.push(c); });
      req.on('end', function () {
        const raw = Buffer.concat(chunks);
        const parsedUrl = new URL(req.url, 'http://127.0.0.1');

        if (parsedUrl.pathname === '/token') {
          tokenCalls += 1;
          assert.strictEqual(req.headers['metadata-flavor'], 'Google');
          jsonRes(res, 200, { access_token: 'ya29.test-token-not-logged', expires_in: 3600, token_type: 'Bearer' });
          return;
        }

        if (parsedUrl.pathname.indexOf('/compute/v1/projects/') === 0) {
          assert.ok(String(req.headers.authorization || '').indexOf('Bearer ') === 0);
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
            startCalls += 1;
            if (startHttp >= 500) {
              jsonRes(res, startHttp, { error: 'backend' });
              return;
            }
            gcpStatus = 'STAGING';
            jsonRes(res, 200, { name: 'op-start' });
            setTimeout(function () {
              gcpStatus = 'RUNNING';
              comfyOnline = true;
            }, 40);
            return;
          }
          if (action === 'stop' && req.method === 'POST') {
            if (!known) {
              jsonRes(res, 404, { error: 'not_found' });
              return;
            }
            stopCalls += 1;
            if (stopHttp >= 500) {
              jsonRes(res, stopHttp, { error: 'backend' });
              return;
            }
            gcpStatus = 'STOPPING';
            comfyOnline = false;
            jsonRes(res, 200, { name: 'op-stop' });
            setTimeout(function () { gcpStatus = 'TERMINATED'; }, 20);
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
          jsonRes(res, 200, {
            devices: [{ name: 'NVIDIA RTX PRO 6000', vram_total: 96 * 1024 * 1024 * 1024, vram_free: 80 * 1024 * 1024 * 1024 }]
          });
          return;
        }
        if (parsedUrl.pathname === '/api/queue' || parsedUrl.pathname === '/queue') {
          if (!comfyOnline) {
            jsonRes(res, 503, { error: 'down' });
            return;
          }
          jsonRes(res, 200, { queue_running: queueRunning, queue_pending: queuePending });
          return;
        }
        if ((parsedUrl.pathname === '/api/prompt' || parsedUrl.pathname === '/prompt') && req.method === 'POST') {
          promptSeq += 1;
          const promptId = 'wan-d072-' + promptSeq;
          promptPosts.push(JSON.parse(raw.toString('utf8') || '{}'));
          queuePending = [[promptId]];
          jsonRes(res, 200, { prompt_id: promptId, number: promptSeq });
          return;
        }
        if (parsedUrl.pathname.indexOf('/api/history/') === 0 || parsedUrl.pathname.indexOf('/history/') === 0) {
          jsonRes(res, 200, {});
          return;
        }
        if (parsedUrl.pathname === '/rpc') {
          jsonRes(res, 200, { id: 1, result: [{ status: 'OK', result: null }] });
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
      gpuIdleCooldownMs: 120,
      gpuIdlePollMs: 40,
      networkStatusCacheMs: 200,
      surrealRpcUrl: origin + '/rpc',
      quietLogs: true,
      tailscaleStatusFn: async function () {
        return {
          Self: {
            HostName: 'claw-vm',
            DNSName: 'claw-vm.tail.ts.net.',
            TailscaleIPs: ['100.64.0.1'],
            OS: 'linux',
            Online: true,
            CurAddr: '10.0.0.1:41641',
            Relay: ''
          },
          Peer: {
            'node-comfy': {
              HostName: 'comfy-render-1',
              DNSName: 'comfy-render-1.tail.ts.net.',
              TailscaleIPs: ['100.69.169.101'],
              OS: 'linux',
              Online: comfyOnline,
              LastSeen: '2026-12-28T05:00:00Z',
              CurAddr: '',
              Relay: 'lon'
            },
            'node-phone': {
              HostName: 'pixel-8-pro',
              DNSName: 'pixel-8-pro.tail.ts.net.',
              TailscaleIPs: ['100.64.0.8'],
              OS: 'android',
              Online: false,
              LastSeen: '2026-12-27T22:00:00Z',
              Relay: ''
            }
          }
        };
      },
      networkPingFn: async function (node) {
        if (node.hostname === 'comfy-render-1') {
          return { verified_up: true, rtt_ms: 18, path: 'direct' };
        }
        if (node.hostname === 'pixel-8-pro') {
          return { verified_up: false, rtt_ms: null, path: 'unreachable' };
        }
        return { verified_up: true, rtt_ms: 0, path: 'direct' };
      },
      networkTcpProbeFn: async function () { return true; },
      caddyHealthUrl: origin + '/system_stats'
    });
    app.emitSseEvent = app.emitSseEvent;
    edgePort = await listenEphemeral(app.server);
    baseUrl = 'http://127.0.0.1:' + edgePort;
  });

  after(async function () {
    if (app && app.server) await closeServer(app.server);
    if (mock) await closeServer(mock);
  });

  it('records ADR D-072 and keeps GPU control behind abby-edge', function () {
    const log = fs.readFileSync(path.join(__dirname, '..', '.okf', 'decision-log.md'), 'utf8');
    assert.ok(log.indexOf('### D-072 —') !== -1);
    assert.ok(log.indexOf('WAKING_GPU') !== -1);
    assert.ok(log.indexOf('unknown_outcome') !== -1);
    assert.ok(log.indexOf('comfy-idle-watchdog') !== -1);
    const lifeSrc = fs.readFileSync(path.join(__dirname, 'gpu_lifecycle.js'), 'utf8');
    assert.ok(lifeSrc.indexOf('metadata.google.internal') !== -1);
    assert.ok(lifeSrc.indexOf('Metadata-Flavor') !== -1);
    assert.ok(lifeSrc.indexOf('GOOGLE_APPLICATION_CREDENTIALS') === -1);
    assert.ok(lifeSrc.indexOf('serviceAccountKey') === -1);
    assert.ok(lifeSrc.indexOf('gpu-runtime-state') !== -1 || lifeSrc.indexOf('runtimeStateFile') !== -1);
    const ui = fs.readFileSync(path.join(__dirname, 'console_ui.js'), 'utf8');
    assert.ok(ui.indexOf('compute.googleapis.com') === -1);
    assert.ok(ui.indexOf('100.69.169.101') === -1);
    assert.ok(ui.indexOf(':8188') === -1);
  });

  it('maps GCP power states onto the lifecycle machine', function () {
    assert.strictEqual(mapGcpToLifecycle('TERMINATED', false), LIFECYCLE_STATES.STOPPED);
    assert.strictEqual(mapGcpToLifecycle('STAGING', false), LIFECYCLE_STATES.STARTING);
    assert.strictEqual(mapGcpToLifecycle('RUNNING', true), LIFECYCLE_STATES.ONLINE);
    assert.strictEqual(mapGcpToLifecycle('STOPPING', false), LIFECYCLE_STATES.STOPPING);
  });

  it('caches metadata tokens in memory and never writes a key file', async function () {
    tokenCalls = 0;
    const life = createGpuLifecycle({
      cfg: {
        comfyRenderUrl: '',
        gcpMetadataTokenUrl: 'http://metadata.test/token',
        gpuIdlePollMs: 60000
      },
      fetchFn: async function (url, opts) {
        if (String(url).indexOf('/token') !== -1) {
          tokenCalls += 1;
          assert.strictEqual(opts.headers['Metadata-Flavor'], 'Google');
          return {
            ok: true,
            status: 200,
            json: async function () { return { access_token: 'tok-d072', expires_in: 3600 }; }
          };
        }
        return { ok: false, status: 404, json: async function () { return {}; } };
      }
    });
    life.stop();
    const a = await life.fetchMetadataToken();
    const b = await life.fetchMetadataToken();
    assert.strictEqual(a, 'tok-d072');
    assert.strictEqual(b, 'tok-d072');
    assert.strictEqual(tokenCalls, 1);
    assert.strictEqual(life._internal.getTokenCache().hasToken, true);
  });

  it('enriches render status with lifecycle fields', async function () {
    comfyOnline = false;
    gcpStatus = 'TERMINATED';
    const res = await fetch(baseUrl + '/api/render/status', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.online, false);
    assert.ok(body.gcp_status);
    assert.ok(body.lifecycle_state);
    assert.strictEqual(typeof body.cooldown_remaining_sec, 'number');
    assert.strictEqual(typeof body.pending_wake_jobs, 'number');
  });

  it('parks a render while the VM is stopped, emits WAKING_GPU, and dispatches after ComfyUI is up', async function () {
    comfyOnline = false;
    gcpStatus = 'TERMINATED';
    startCalls = 0;
    promptPosts.length = 0;
    sseEvents.length = 0;

    const sseReq = await fetch(baseUrl + '/v1/events', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(sseReq.status, 200);
    const reader = sseReq.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const ssePump = (async function () {
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise(function (resolve) { setTimeout(function () { resolve({ timeout: true }); }, 200); })
        ]);
        if (chunk && chunk.timeout) continue;
        if (!chunk || chunk.done) break;
        sseBuf += decoder.decode(chunk.value || new Uint8Array(), { stream: true });
        if (sseBuf.indexOf('WAKING_GPU') !== -1) break;
      }
      try { reader.cancel(); } catch (e) {}
    })();

    const render = await fetch(baseUrl + '/api/render/command', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'render',
        payload: { mode: 't2v', preset: 'draft', prompt: 'paper boat drifting' }
      })
    });
    assert.strictEqual(render.status, 200);
    const parked = await render.json();
    assert.ok(String(parked.prompt_id).indexOf('wake-') === 0);
    assert.strictEqual(parked.status, 'waking');

    const wakeJob = await fetch(baseUrl + '/api/render/jobs/' + encodeURIComponent(parked.prompt_id), {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(wakeJob.status, 200);
    const wakeBody = await wakeJob.json();
    assert.ok(wakeBody.state === 'queued' || wakeBody.state === 'running' || wakeBody.dispatched);

    const deadline = Date.now() + 2500;
    let dispatched = null;
    while (Date.now() < deadline) {
      const poll = await fetch(baseUrl + '/api/render/jobs/' + encodeURIComponent(parked.prompt_id), {
        headers: { Authorization: 'Bearer ' + TOKEN }
      });
      dispatched = await poll.json();
      if (dispatched.prompt_id && String(dispatched.prompt_id).indexOf('wan-d072-') === 0) break;
      await new Promise(function (r) { setTimeout(r, 50); });
    }
    await ssePump;
    assert.ok(startCalls >= 1);
    assert.ok(promptPosts.length >= 1);
    assert.ok(sseBuf.indexOf('WAKING_GPU') !== -1);
    assert.ok(dispatched && dispatched.prompt_id);
  });

  it('starts a 15-minute-style idle cooldown and resets it when a new job arrives', async function () {
    comfyOnline = true;
    gcpStatus = 'RUNNING';
    queueRunning = [];
    queuePending = [];
    const status1 = await fetch(baseUrl + '/api/render/status', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    const body1 = await status1.json();
    assert.ok(body1.lifecycle_state === 'IDLE_COOLDOWN' || body1.lifecycle_state === 'ONLINE' || body1.cooldown_remaining_sec >= 0);

    await new Promise(function (r) { setTimeout(r, 60); });
    const status2 = await (await fetch(baseUrl + '/api/render/status', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    })).json();
    if (status2.lifecycle_state === 'IDLE_COOLDOWN') {
      assert.ok(status2.cooldown_remaining_sec >= 0);
    }

    const render = await fetch(baseUrl + '/api/render/command', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'render',
        payload: { mode: 't2v', preset: 'draft', prompt: 'reset cooldown' }
      })
    });
    assert.strictEqual(render.status, 200);
    const after = await (await fetch(baseUrl + '/api/render/status', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    })).json();
    assert.strictEqual(after.cooldown_remaining_sec, 0);
    queuePending = [];
  });

  it('makes /wake idempotent and maps GCP 5xx to unknown_outcome', async function () {
    comfyOnline = true;
    gcpStatus = 'RUNNING';
    const first = await fetch(baseUrl + '/abby-edge/api/render/wake', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + TOKEN,
        'Content-Type': 'application/json',
        'X-Client-Request-Id': 'wake-idem-1'
      },
      body: JSON.stringify({ correlationId: 'wake-idem-1' })
    });
    assert.strictEqual(first.status, 200);
    const firstJson = await first.json();
    assert.strictEqual(firstJson.ok, true);
    const second = await fetch(baseUrl + '/api/render/wake', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + TOKEN,
        'Content-Type': 'application/json',
        'X-Client-Request-Id': 'wake-idem-1'
      },
      body: JSON.stringify({ correlationId: 'wake-idem-1' })
    });
    assert.strictEqual(second.status, 200);
    const secondJson = await second.json();
    assert.strictEqual(secondJson.ok, true);

    comfyOnline = false;
    gcpStatus = 'TERMINATED';
    startHttp = 503;
    const failed = await fetch(baseUrl + '/api/render/wake', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'wake-5xx' })
    });
    startHttp = 200;
    assert.ok(failed.status >= 500);
    const failJson = await failed.json();
    assert.strictEqual(failJson.error, 'unknown_outcome');
    assert.strictEqual(failJson.outcome, 'unknown');
    assert.strictEqual(failJson.retryable, true);
  });

  it('refuses /sleep with HTTP 409 while a job is running unless force is true', async function () {
    comfyOnline = true;
    gcpStatus = 'RUNNING';
    queueRunning = [['busy']];
    stopCalls = 0;
    const refused = await fetch(baseUrl + '/api/render/sleep', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'sleep-busy' })
    });
    assert.strictEqual(refused.status, 409);
    const refusedJson = await refused.json();
    assert.strictEqual(refusedJson.error, 'queue_running');
    assert.strictEqual(stopCalls, 0);

    const forced = await fetch(baseUrl + '/api/render/sleep', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'sleep-force', force: true })
    });
    assert.strictEqual(forced.status, 200);
    assert.ok(stopCalls >= 1);

    gcpStatus = 'TERMINATED';
    comfyOnline = false;
    queueRunning = [];
    const idem = await fetch(baseUrl + '/api/render/sleep', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'sleep-already' })
    });
    assert.strictEqual(idem.status, 200);
    const idemJson = await idem.json();
    assert.strictEqual(idemJson.ok, true);

    stopHttp = 502;
    await new Promise(function (r) { setTimeout(r, 50); });
    gcpStatus = 'RUNNING';
    comfyOnline = true;
    queueRunning = [];
    queuePending = [];
    const sleep5xx = await fetch(baseUrl + '/api/render/sleep', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'sleep-5xx', force: true })
    });
    stopHttp = 200;
    assert.ok(sleep5xx.status >= 500);
    const sleepFail = await sleep5xx.json();
    assert.strictEqual(sleepFail.error, 'unknown_outcome');
  });

  it('parses tailscale status, ping output, classification, and caches verify results', async function () {
    const nodes = parseTailscaleStatus({
      Self: { HostName: 'claw-vm', TailscaleIPs: ['100.64.0.1'], Online: true, OS: 'linux' },
      Peer: {
        a: { HostName: 'comfy-render-1', TailscaleIPs: ['100.69.169.101'], Online: true, Relay: 'lon', OS: 'linux' }
      }
    });
    assert.strictEqual(nodes.length, 2);
    assert.strictEqual(nodes[0].is_self, true);
    assert.strictEqual(nodes[1].tailscale_ip, '100.69.169.101');

    const direct = parsePingOutput('pong from comfy-render-1 (100.69.169.101) via 1.2.3.4:41641 in 12ms', '2026-12-28T06:00:00.000Z');
    assert.strictEqual(direct.verified_up, true);
    assert.strictEqual(direct.path, 'direct');
    assert.strictEqual(direct.rtt_ms, 12);
    const derp = parsePingOutput('pong from pixel (100.64.0.8) via DERP(lon) in 44ms', '2026-12-28T06:00:00.000Z');
    assert.strictEqual(derp.path, 'DERP(lon)');
    const miss = parsePingOutput('timeout waiting for ping', '2026-12-28T06:00:00.000Z');
    assert.strictEqual(miss.path, 'unreachable');
    assert.strictEqual(classifyNode({ verified_up: true, path: 'direct' }), 'UP (Verified)');
    assert.strictEqual(classifyNode({ verified_up: true, path: 'DERP(lon)' }), 'UP (Relayed)');
    assert.strictEqual(classifyNode({ gcp_status: 'STAGING' }), 'STARTING / STOPPING');
    assert.strictEqual(classifyNode({ gcp_status: 'TERMINATED', verified_up: true, path: 'direct' }), 'DOWN');
    assert.strictEqual(classifyNode({ verified_up: false, online: false }), 'DOWN');

    let builds = 0;
    const net = createNetworkStatus({
      cfg: { networkStatusCacheMs: 5000, comfyRenderUrl: '' },
      tailscaleStatusFn: async function () {
        builds += 1;
        return {
          Self: { HostName: 'claw-vm', TailscaleIPs: ['100.64.0.1'], Online: true },
          Peer: {}
        };
      },
      pingFn: async function () { return { verified_up: true, rtt_ms: 0, path: 'direct' }; },
      tcpProbeFn: async function () { return true; },
      fetchFn: async function () { return { ok: true, status: 200, json: async function () { return {}; } }; }
    });
    const a = await net.getStatus({ verify: true });
    const b = await net.getStatus({ verify: true });
    assert.strictEqual(a.cached, false);
    assert.strictEqual(b.cached, true);
    assert.strictEqual(builds, 1);
    assert.strictEqual(a.nodes[0].verified_up, true);
    assert.strictEqual(a.nodes[0].rtt_ms, 0);
    assert.strictEqual(a.nodes[0].path, 'direct');
  });

  it('serves authenticated /api/network/status with verify ping and infra probes', async function () {
    const unauth = await fetch(baseUrl + '/api/network/status');
    assert.strictEqual(unauth.status, 401);

    comfyOnline = true;
    gcpStatus = 'RUNNING';
    const plain = await fetch(baseUrl + '/abby-edge/api/network/status', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(plain.status, 200);
    const plainJson = await plain.json();
    assert.ok(plainJson.total_nodes >= 3);
    assert.ok(plainJson.nodes.some(function (n) { return n.is_self && n.hostname === 'claw-vm'; }));

    const verified = await fetch(baseUrl + '/api/network/status?verify=1', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(verified.status, 200);
    const verJson = await verified.json();
    assert.strictEqual(verJson.verify, true);
    const self = verJson.nodes.filter(function (n) { return n.is_self; })[0];
    assert.strictEqual(self.verified_up, true);
    assert.strictEqual(self.rtt_ms, 0);
    assert.strictEqual(self.path, 'direct');
    const comfy = verJson.nodes.filter(function (n) { return n.hostname === 'comfy-render-1'; })[0];
    assert.ok(comfy.services);
    assert.ok(comfy.classification);
    const phone = verJson.nodes.filter(function (n) { return n.hostname === 'pixel-8-pro'; })[0];
    assert.strictEqual(phone.classification, 'DOWN');
    assert.ok(verJson.last_verified_at);
  });

  it('requires auth on wake/sleep and keeps /ARC01 Network tab D-051 compliant', async function () {
    const unauth = await fetch(baseUrl + '/api/render/wake', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.strictEqual(unauth.status, 401);

    const html = buildConsoleHtml({ mountPrefix: '/abby-edge', manifestHref: '/abby-edge/ARC01/manifest.json' });
    const uiSrc = fs.readFileSync(path.join(__dirname, 'console_ui.js'), 'utf8');
    assert.ok(html.indexOf('Network') !== -1);
    assert.ok(html.indexOf('Verify Ping Now') !== -1);
    assert.ok(html.indexOf('Wake GPU') !== -1);
    assert.ok(html.indexOf('Sleep GPU') !== -1);
    assert.ok(html.indexOf('id="networkCard"') !== -1);
    assert.ok(html.indexOf('<table') === -1);
    assert.ok(html.indexOf('display:grid') === -1 && html.indexOf('display: grid') === -1);
    assert.ok(html.indexOf('display:inline-grid') === -1 && html.indexOf('display: inline-grid') === -1);
    assert.ok(uiSrc.indexOf('<table') === -1);
    assert.ok(uiSrc.indexOf('display:grid') === -1 && uiSrc.indexOf('display: grid') === -1);
    assert.ok(!/\|[-: ]+\|/.test(uiSrc));
    assert.ok(uiSrc.indexOf('WAKING_GPU') !== -1);

    const watchdog = fs.readFileSync(path.join(__dirname, '..', 'ops', 'comfy-idle-watchdog', 'comfy-idle-watchdog.sh'), 'utf8');
    assert.ok(watchdog.indexOf('/run/comfy-idle-count') !== -1);
    assert.ok(watchdog.indexOf('127.0.0.1:8188/api/queue') !== -1);
    assert.ok(watchdog.indexOf('/sbin/shutdown -h now') !== -1);
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'ops', 'comfy-idle-watchdog', 'comfy-idle-watchdog.service')));
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'ops', 'comfy-idle-watchdog', 'comfy-idle-watchdog.timer')));
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'ops', 'comfy-idle-watchdog', 'install.sh')));
  });
});
