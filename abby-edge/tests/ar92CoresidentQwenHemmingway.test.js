'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { createEdgeApp, buildConfig } = require('../server.js');
const { buildConsoleHtml, writerIsAwake, writerWriteButtonLabel } = require('../console_ui.js');
const {
  createQwenLifecycle,
  parseG4Layout,
  parseBackoffMs,
  DEFAULT_REWAKE_BACKOFF_MS
} = require('../qwen_lifecycle.js');
const { createWriterRoutes } = require('../writer_routes.js');
const { createQwenProvisioner } = require('../qwen_provisioner.js');
const { looksLikeColabCapacityFailure, sanitizeColabCliFailure } = require('../colab_cli_env.js');
const { qwenWakeFailureText } = require('../console_ui.js');

const TOKEN = 'edge-tok-ar92-coresident';
const QWEN_IP = '100.101.22.92';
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

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    json: async function () { return body; },
    text: async function () { return JSON.stringify(body); }
  };
}

describe('AR-92 co-resident Qwen and Hemmingway', function () {
  it('parses layout defaults and records D-092 without D-051 tables', function () {
    assert.strictEqual(parseG4Layout(undefined), 'coresident');
    assert.strictEqual(parseG4Layout(''), 'coresident');
    assert.strictEqual(parseG4Layout('CORESIDENT'), 'coresident');
    assert.strictEqual(parseG4Layout('exclusive'), 'exclusive');
    assert.strictEqual(parseG4Layout('other'), 'coresident');
    assert.deepStrictEqual(parseBackoffMs(''), DEFAULT_REWAKE_BACKOFF_MS);
    const cfg = buildConfig({}, {});
    assert.strictEqual(cfg.qwenG4Layout, 'coresident');
    assert.strictEqual(cfg.qwenWakeTimeoutMs, 900000);
    assert.strictEqual(cfg.qwenColabGpuFallbacks, '');
    assert.strictEqual(cfg.qwenAutoRewake, true);
    assert.strictEqual(cfg.qwenGpuMemFraction, 0.46);
    assert.strictEqual(cfg.hemmingwayGpuMemFraction, 0.46);
    assert.strictEqual(cfg.qwenMaxModelLen, 32768);
    const exclusive = buildConfig({}, { qwenG4Layout: 'exclusive' });
    assert.strictEqual(exclusive.qwenG4Layout, 'exclusive');
    const log = fs.readFileSync(path.join(ROOT, '.okf', 'decision-log.md'), 'utf8');
    assert.ok(log.indexOf('### D-092 (Jira AR-92)') !== -1);
    assert.ok(log.indexOf('QWEN_G4_LAYOUT=coresident|exclusive') !== -1);
    const html = buildConsoleHtml({ mountPrefix: '/abby-edge', manifestHref: '/ARC01/manifest.json' });
    assert.ok(html.indexOf('Always on (no idle sleep)') !== -1);
    assert.ok(html.indexOf('Hemmingway runs alongside Qwen') !== -1);
    assert.ok(html.indexOf('id="qwenLayoutCaption"') !== -1);
    assert.ok(html.indexOf('id="qwenModelHealthCaption"') !== -1);
    assert.strictEqual(html.indexOf('<table'), -1);
    assert.strictEqual(html.indexOf('display:grid'), -1);
    assert.strictEqual(html.indexOf('inline-grid'), -1);
    assert.strictEqual(html.indexOf('|---'), -1);
    assert.strictEqual(writerIsAwake({ layout: 'coresident', activeMode: 'coresident', hemmingwayHealthy: true }), true);
    assert.strictEqual(writerWriteButtonLabel({ layout: 'coresident', hemmingwayHealthy: true }), 'Write with Hemmingway');
    const envExample = fs.readFileSync(path.join(ROOT, 'infra', 'claw-vm', 'env', 'abby-reef.env.example'), 'utf8');
    const mirrored = fs.readFileSync(path.join(ROOT, 'config-templates', 'infra', 'claw-vm', 'env', 'abby-reef.env.example'), 'utf8');
    assert.ok(envExample.indexOf('QWEN_G4_LAYOUT=coresident') !== -1);
    assert.ok(mirrored.indexOf('QWEN_G4_LAYOUT=coresident') !== -1);
    assert.ok(envExample.indexOf('QWEN_AUTO_REWAKE=true') !== -1);
    assert.ok(envExample.indexOf('QWEN_WAKE_TIMEOUT_MS=900000') !== -1);
    assert.ok(envExample.indexOf('QWEN_COLAB_GPU_FALLBACKS=') !== -1);
    assert.ok(html.indexOf('Colab has no G4 free right now. Retrying automatically.') !== -1);
    assert.strictEqual(envExample.indexOf('tskey-'), -1);
  });

  it('keeps bootstrap co-resident flags, sequential start, and secret hygiene', function () {
    const bootPath = path.join(ROOT, 'ops', 'qwen-colab-bootstrap.sh');
    execFileSync('bash', ['-n', bootPath]);
    const boot = fs.readFileSync(bootPath, 'utf8');
    assert.ok(boot.indexOf('QWEN_G4_LAYOUT') !== -1);
    assert.ok(boot.indexOf('--quantization') !== -1);
    assert.ok(boot.indexOf('QWEN_QUANTIZATION') !== -1);
    assert.ok(boot.indexOf('HEMMINGWAY_QUANTIZATION') !== -1);
    assert.ok(boot.indexOf('QWEN_GPU_MEM_FRACTION') !== -1);
    assert.ok(boot.indexOf('HEMMINGWAY_GPU_MEM_FRACTION') !== -1);
    assert.ok(boot.indexOf('--max-model-len') !== -1);
    assert.ok(boot.indexOf('--enable-prefix-caching') !== -1);
    assert.ok(boot.indexOf('--reasoning-parser qwen3') !== -1);
    assert.ok(boot.indexOf('start_qwen_vllm') !== -1);
    assert.ok(boot.indexOf('start_hemmingway_vllm') !== -1);
    assert.ok(boot.indexOf('wait_for_health "$QWEN_VLLM_PORT" "Qwen"') !== -1);
    assert.ok(boot.indexOf('supervise_coresident_vllm') !== -1);
    assert.ok(boot.indexOf('--supervise-only') !== -1);
    assert.ok(boot.indexOf('start_mode_daemon') !== -1);
    assert.strictEqual(boot.indexOf('echo "$TAILSCALE_AUTHKEY_QWEN"'), -1);
    assert.strictEqual(boot.indexOf('echo $TAILSCALE_AUTHKEY_QWEN'), -1);
    const docs = fs.readFileSync(path.join(ROOT, 'docs', 'HEMMINGWAY_WRITER.md'), 'utf8');
    assert.ok(docs.indexOf('coresident') !== -1);
    assert.strictEqual(docs.indexOf('|---'), -1);
  });

  it('routes co-resident chat to 8000 and writer to 8001 without a mode switch', async function () {
    const seen = [];
    let modePosts = 0;
    const life = createQwenLifecycle({
      cfg: {
        qwenG4Layout: 'coresident',
        qwenIdleTimeoutMs: 40,
        qwenAutoWake: true,
        qwenTailscaleHostname: 'colab-qwen-g4',
        hemmingwayVllmPort: 8001
      },
      provisioner: {
        resolveBackendName: function () { return 'colab'; },
        provision: async function () { return { ok: true }; },
        stop: async function () { return { ok: true }; }
      },
      tailscaleStatusFn: async function () {
        return { Peer: { q: { HostName: 'colab-qwen-g4', TailscaleIPs: [QWEN_IP] } } };
      },
      fetchFn: async function (url, opts) {
        const href = String(url);
        seen.push(href);
        const method = (opts && opts.method) || 'GET';
        if (href.indexOf(':8792/mode') !== -1 && method === 'POST') {
          modePosts += 1;
          return jsonResponse(200, { activeMode: 'hemmingway' });
        }
        if (href.indexOf(':8000/health') !== -1 || href.indexOf(':8001/health') !== -1) {
          return { status: 200 };
        }
        return { status: 503 };
      }
    });
    const snap = await life.wake();
    assert.strictEqual(snap.layout, 'coresident');
    assert.strictEqual(snap.activeMode, 'coresident');
    assert.strictEqual(snap.qwenHealthy, true);
    assert.strictEqual(snap.hemmingwayHealthy, true);
    assert.strictEqual(snap.healthy, true);
    assert.strictEqual(snap.alwaysOn, true);
    const prep = life.prepareForQwenInference();
    assert.strictEqual(prep.ready, true);
    const writerSnap = await life.ensureMode('hemmingway');
    assert.strictEqual(writerSnap.activeMode, 'coresident');
    assert.strictEqual(modePosts, 0);
    await new Promise(function (resolve) { setTimeout(resolve, 90); });
    assert.strictEqual(life.snapshot().state, 'ONLINE');
    life.dispose();
  });

  it('reports per-model health and falls back only for the unhealthy model', async function () {
    const life = createQwenLifecycle({
      cfg: { qwenG4Layout: 'coresident', qwenTailscaleHostname: 'colab-qwen-g4' },
      provisioner: {
        resolveBackendName: function () { return 'colab'; },
        provision: async function () { return { ok: true }; },
        stop: async function () { return { ok: true }; }
      },
      tailscaleStatusFn: async function () {
        return { Peer: { q: { HostName: 'colab-qwen-g4', TailscaleIPs: [QWEN_IP] } } };
      },
      fetchFn: async function (url) {
        const href = String(url);
        if (href.indexOf(':8000/health') !== -1) return { status: 200 };
        if (href.indexOf(':8001/health') !== -1) return { status: 503 };
        return { status: 503 };
      }
    });
    const snap = await life.wake();
    assert.strictEqual(snap.qwenHealthy, true);
    assert.strictEqual(snap.hemmingwayHealthy, false);
    assert.strictEqual(snap.healthy, false);
    await assert.rejects(function () { return life.ensureMode('hemmingway'); });
    const qwenSnap = await life.ensureMode('qwen');
    assert.strictEqual(qwenSnap.qwenHealthy, true);
    life.dispose();
  });

  it('does not idle-stop a co-resident runtime', async function () {
    let stops = 0;
    const life = createQwenLifecycle({
      cfg: { qwenG4Layout: 'coresident', qwenIdleTimeoutMs: 40, qwenAutoWake: true },
      provisioner: {
        resolveBackendName: function () { return 'colab'; },
        provision: async function () { return { ok: true }; },
        stop: async function () { stops += 1; return { ok: true }; }
      },
      tailscaleStatusFn: async function () {
        return { Peer: { q: { HostName: 'colab-qwen-g4', TailscaleIPs: [QWEN_IP] } } };
      },
      fetchFn: async function () { return { status: 200 }; }
    });
    await life.wake();
    await new Promise(function (resolve) { setTimeout(resolve, 90); });
    assert.strictEqual(stops, 0);
    assert.strictEqual(life.snapshot().state, 'ONLINE');
    assert.strictEqual(life.snapshot().idleRemainingSec, 0);
    life.dispose();
  });

  it('re-wakes after an unexpected loss with backoff and single-flight', async function () {
    let provisions = 0;
    let healthy = true;
    let now = 1000;
    const life = createQwenLifecycle({
      cfg: {
        qwenG4Layout: 'coresident',
        qwenAutoRewake: true,
        qwenRewakeBackoffMs: [50, 80],
        qwenTailscaleHostname: 'colab-qwen-g4'
      },
      nowFn: function () { return now; },
      provisioner: {
        resolveBackendName: function () { return 'colab'; },
        provision: async function () {
          provisions += 1;
          healthy = true;
          return { ok: true };
        },
        stop: async function () { healthy = false; return { ok: true }; },
        listSessions: async function () { return healthy ? 'colab-qwen-g4' : ''; }
      },
      tailscaleStatusFn: async function () {
        return { Peer: { q: { HostName: 'colab-qwen-g4', TailscaleIPs: [QWEN_IP] } } };
      },
      fetchFn: async function () { return { status: healthy ? 200 : 503 }; }
    });
    await life.wake();
    assert.strictEqual(provisions, 1);
    healthy = false;
    await life.watchdogTick();
    assert.strictEqual(provisions, 1);
    assert.ok(life.snapshot().lastLossReason === 'lost' || life.snapshot().lastLossReason === 'recycled');
    now += 60;
    const first = life.watchdogTick();
    const second = life.watchdogTick();
    await Promise.all([first, second]);
    assert.strictEqual(provisions, 2);
    assert.ok(life.snapshot().lastRewakeAt > 0);
    life.dispose();
  });

  it('does not re-wake after a deliberate stop and persists the flag across restart', async function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar92-intent-'));
    let provisions = 0;
    let healthy = true;
    function makeLife() {
      return createQwenLifecycle({
        cfg: {
          qwenG4Layout: 'coresident',
          qwenAutoRewake: true,
          qwenStateDir: dir,
          qwenRewakeBackoffMs: [10],
          qwenTailscaleHostname: 'colab-qwen-g4'
        },
        provisioner: {
          resolveBackendName: function () { return 'colab'; },
          provision: async function () {
            provisions += 1;
            healthy = true;
            return { ok: true };
          },
          stop: async function () { healthy = false; return { ok: true }; },
          listSessions: async function () { return ''; }
        },
        tailscaleStatusFn: async function () {
          return { Peer: { q: { HostName: 'colab-qwen-g4', TailscaleIPs: [QWEN_IP] } } };
        },
        fetchFn: async function () { return { status: healthy ? 200 : 503 }; }
      });
    }
    const first = makeLife();
    await first.wake();
    assert.strictEqual(first.snapshot().shouldBeUp, true);
    first.dispose();
    const restored = makeLife();
    assert.strictEqual(restored.snapshot().shouldBeUp, true);
    healthy = false;
    await restored.start();
    assert.ok(provisions >= 2);
    await restored.sleep({ reason: 'manual' });
    assert.strictEqual(restored.snapshot().shouldBeUp, false);
    assert.strictEqual(restored.snapshot().lastLossReason, 'deliberate_stop');
    restored.dispose();
    const afterStop = makeLife();
    const before = provisions;
    healthy = false;
    await afterStop.start();
    await afterStop.watchdogTick();
    assert.strictEqual(provisions, before);
    assert.strictEqual(afterStop.snapshot().shouldBeUp, false);
    afterStop.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('lets allowGpuWake false use Hemmingway in co-resident layout when port 8001 is healthy', async function () {
    let ensureCalls = 0;
    const writer = {
      isConfigured: function () { return true; },
      probeHealth: async function () { return { ok: true }; },
      write: async function () {
        return {
          text: 'Hemmingway alongside Qwen.',
          thinking: '',
          license: 'CC-BY-NC-4.0',
          modelTarget: 'hemmingway-1.5',
          model: 'hemmingway-1.5',
          mode: 'draft',
          thinkingLevel: 'medium',
          temperature: 1,
          fallbackUsed: false
        };
      }
    };
    const routes = createWriterRoutes({
      cfg: { maxBody: 65536, qwenG4Layout: 'coresident' },
      writer: writer,
      qwenLifecycle: {
        snapshot: function () {
          return {
            activeMode: 'coresident',
            layout: 'coresident',
            state: 'ONLINE',
            healthy: true,
            qwenHealthy: true,
            hemmingwayHealthy: true,
            hostname: 'colab-qwen-g4',
            activeIp: QWEN_IP
          };
        },
        refreshHealth: async function () {},
        ensureMode: async function () {
          ensureCalls += 1;
          throw new Error('ensureMode_should_not_run');
        }
      },
      authoriseRequest: function () { return { ok: true }; },
      sendJson: function (res, status, body) { res.status = status; res.body = body; },
      readJsonBody: async function (req) { return { ok: true, parsed: req.parsed }; },
      commitD028Reef: async function () { return { committed: true }; }
    });
    const res = { headers: {} };
    await routes.handle({
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-correlation-id': 'ar92-writer-1' },
      parsed: { mode: 'draft', prompt: 'Write about the harbour.', allowGpuWake: false }
    }, res, '/v1/writer/hemmingway', Date.now());
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.fallbackUsed, false);
    assert.strictEqual(res.body.text, 'Hemmingway alongside Qwen.');
    assert.strictEqual(ensureCalls, 0);
  });

  describe('edge status fields', function () {
    let app;
    let mock;
    let baseUrl;

    before(async function () {
      mock = http.createServer(function (req, res) {
        res.writeHead(404);
        res.end();
      });
      const mockPort = await listenEphemeral(mock);
      app = createEdgeApp({
        port: 0,
        clientToken: TOKEN,
        quietLogs: true,
        qwenG4Layout: 'coresident',
        vllmKey: 'vllm-k',
        surrealRpcUrl: 'http://127.0.0.1:' + mockPort + '/rpc',
        surrealPass: 'surreal-p',
        qwenFetch: async function (url) {
          const href = String(url);
          if (href.indexOf(':8000/health') !== -1 || href.indexOf(':8001/health') !== -1) {
            return { status: 200 };
          }
          return { status: 503 };
        },
        tailscaleStatusFn: async function () {
          return { Peer: { q: { HostName: 'colab-qwen-g4', TailscaleIPs: [QWEN_IP], Online: true } } };
        },
        qwenProvisioner: {
          resolveBackendName: function () { return 'colab'; },
          provision: async function () { return { ok: true }; },
          stop: async function () { return { ok: true }; },
          listSessions: async function () { return 'colab-qwen-g4'; }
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

    it('exposes layout and per-model health on GET /api/qwen/status', async function () {
      const wake = await fetch(baseUrl + '/api/qwen/wake', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      assert.ok(wake.status === 200 || wake.status === 202);
      let body = {};
      for (let i = 0; i < 40; i += 1) {
        const status = await fetch(baseUrl + '/abby-edge/api/qwen/status', {
          headers: { Authorization: 'Bearer ' + TOKEN }
        });
        body = await status.json();
        if (body.qwenHealthy && body.hemmingwayHealthy) break;
        await new Promise(function (resolve) { setTimeout(resolve, 25); });
      }
      assert.strictEqual(body.layout, 'coresident');
      assert.strictEqual(body.qwenHealthy, true);
      assert.strictEqual(body.hemmingwayHealthy, true);
      assert.strictEqual(body.activeMode, 'coresident');
      assert.strictEqual(body.alwaysOn, true);
    });
  });

  it('classifies Colab 503 assign failures as capacity_unavailable, not auth', function () {
    assert.strictEqual(looksLikeColabCapacityFailure('HTTP 503 from POST /tun/m/assign'), true);
    assert.strictEqual(sanitizeColabCliFailure({ stderr: '503 Service Unavailable /tun/m/assign', exitCode: 1 }).error, 'capacity_unavailable');
    assert.strictEqual(sanitizeColabCliFailure({ stderr: 'oauth login required', exitCode: 1 }).error, 'colab_cli_failed');
    assert.strictEqual(
      qwenWakeFailureText({ lastError: 'capacity_unavailable' }),
      'Colab has no G4 free right now. Retrying automatically.'
    );
    assert.strictEqual(qwenWakeFailureText({ error: 'Colab sign-in needed' }), 'Wake failed: Colab sign-in needed');
  });

  it('tries GPU fallbacks after G4 capacity failure and uses exclusive layout on a smaller card', async function () {
    const calls = [];
    const provisioner = createQwenProvisioner({
      cfg: {
        qwenBackend: 'colab',
        colabGpu: 'G4',
        qwenColabGpuFallbacks: 'A100,L4',
        qwenG4Layout: 'coresident',
        qwenWakeTimeoutMs: 900000,
        quietLogs: true
      },
      execFileFn: async function (bin, args) {
        calls.push(args.slice());
        if (args.indexOf('new') !== -1) {
          const gpu = args[args.indexOf('--gpu') + 1];
          if (gpu === 'G4' || gpu === 'A100') {
            const err = new Error('HTTP 503 POST /tun/m/assign');
            err.stderr = 'HTTP 503 POST /tun/m/assign';
            err.status = 503;
            throw err;
          }
          return { stdout: 'created', stderr: '' };
        }
        return { stdout: 'ok', stderr: '' };
      }
    });
    const result = await provisioner.provision();
    assert.strictEqual(result.gpu, 'L4');
    assert.strictEqual(result.layout, 'exclusive');
    assert.ok(calls.some(function (args) { return args.indexOf('G4') !== -1; }));
    assert.ok(calls.some(function (args) { return args.indexOf('L4') !== -1; }));
    const newCall = calls.find(function (args) { return args.indexOf('new') !== -1 && args.indexOf('G4') !== -1; });
    assert.ok(newCall);
  });

  it('retries capacity_unavailable on the co-resident watchdog while should-be-up stays set', async function () {
    let provisions = 0;
    let now = 5000;
    const life = createQwenLifecycle({
      cfg: {
        qwenG4Layout: 'coresident',
        qwenAutoRewake: true,
        qwenRewakeBackoffMs: [40, 80],
        qwenTailscaleHostname: 'colab-qwen-g4'
      },
      nowFn: function () { return now; },
      provisioner: {
        resolveBackendName: function () { return 'colab'; },
        provision: async function () {
          provisions += 1;
          const err = new Error('capacity_unavailable');
          err.error = 'capacity_unavailable';
          err.code = 'capacity_unavailable';
          throw err;
        },
        stop: async function () { return { ok: true }; },
        listSessions: async function () { return ''; }
      },
      tailscaleStatusFn: async function () { return {}; },
      fetchFn: async function () { return { status: 503 }; }
    });
    await assert.rejects(function () { return life.wake({ source: 'manual' }); });
    assert.strictEqual(life.snapshot().lastError, 'capacity_unavailable');
    assert.strictEqual(life.snapshot().shouldBeUp, true);
    assert.strictEqual(provisions, 1);
    await life.watchdogTick();
    assert.strictEqual(provisions, 1);
    now += 50;
    await life.watchdogTick();
    assert.strictEqual(provisions, 2);
    assert.strictEqual(life.snapshot().lastLossReason, 'capacity_unavailable');
    await life.sleep({ reason: 'manual' });
    assert.strictEqual(life.snapshot().shouldBeUp, false);
    now += 100;
    await life.watchdogTick();
    assert.strictEqual(provisions, 2);
    life.dispose();
  });

  it('returns 202 waking from POST /api/qwen/wake without waiting for provision', async function () {
    let release;
    const gate = new Promise(function (resolve) { release = resolve; });
    const mock = http.createServer(function (req, res) {
      res.writeHead(404);
      res.end();
    });
    const mockPort = await listenEphemeral(mock);
    const app = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      quietLogs: true,
      qwenG4Layout: 'coresident',
      vllmKey: 'vllm-k',
      surrealRpcUrl: 'http://127.0.0.1:' + mockPort + '/rpc',
      surrealPass: 'surreal-p',
      qwenFetch: async function () { return { status: 200 }; },
      tailscaleStatusFn: async function () {
        return { Peer: { q: { HostName: 'colab-qwen-g4', TailscaleIPs: [QWEN_IP], Online: true } } };
      },
      qwenProvisioner: {
        resolveBackendName: function () { return 'colab'; },
        provision: async function () {
          await gate;
          return { ok: true, gpu: 'G4', layout: 'coresident' };
        },
        stop: async function () { return { ok: true }; }
      }
    });
    const edgePort = await listenEphemeral(app.server);
    const baseUrl = 'http://127.0.0.1:' + edgePort;
    try {
      const t0 = Date.now();
      const wake = await fetch(baseUrl + '/api/qwen/wake', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      const elapsed = Date.now() - t0;
      const body = await wake.json();
      assert.strictEqual(wake.status, 202);
      assert.ok(elapsed < 1000, 'wake HTTP must return before provision finishes, elapsed=' + elapsed);
      assert.strictEqual(body.state, 'WAKING');
      assert.strictEqual(body.waking, true);
      release();
      await app.qwenLifecycle.wake({ source: 'manual' });
    } finally {
      if (app.qwenLifecycle && app.qwenLifecycle.dispose) app.qwenLifecycle.dispose();
      await closeServer(app.server);
      await closeServer(mock);
    }
  });
});
