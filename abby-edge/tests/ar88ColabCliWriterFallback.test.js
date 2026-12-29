'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_COLAB_CLI_HOME,
  buildColabCliEnv,
  resolveColabCliHome,
  prepareColabCliSpawn
} = require('../colab_cli_env.js');
const { defaultExecFile, createColabBackend } = require('../qwen_provisioner.js');
const { createQwenLifecycle } = require('../qwen_lifecycle.js');
const { createWriterRoutes } = require('../writer_routes.js');
const { createHemmingwayWriter } = require('../hemmingway_writer.js');
const {
  shouldShowWriterSwitchingBanner,
  buildConsoleHtml
} = require('../console_ui.js');
const { createEdgeApp } = require('../server.js');
const { FALLBACK_UNCONFIGURED_MESSAGE } = require('../writer_fallback.js');

const TOKEN = 'edge-tok-ar88-writer-fallback';
const PYTHON_TRACEBACK = [
  'Traceback (most recent call last):',
  '  File "/opt/colab-cli-venv/lib/python3.12/site-packages/colab_cli/common.py", line 252, in setup_logging',
  '    os.makedirs(os.path.expanduser("~/.config/colab-cli"), exist_ok=True)',
  "OSError: [Errno 30] Read-only file system: '/root/.config'"
].join('\n');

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

describe('AR-88 / D-086 colab-cli HOME, switching rollback, Gemini fallback', function () {
  it('records D-086 and keeps systemd hardening plus matching claw-vm templates', function () {
    const log = fs.readFileSync(path.join(__dirname, '..', '..', '.okf', 'decision-log.md'), 'utf8');
    assert.ok(log.indexOf('### D-086 (Jira AR-88)') !== -1);
    assert.ok(log.indexOf('ProtectSystem=strict') !== -1);
    assert.ok(log.indexOf('ProtectHome=true') !== -1);
    assert.ok(log.indexOf('StateDirectory=abby-edge') !== -1);
    const unit = fs.readFileSync(path.join(__dirname, '..', '..', 'infra', 'claw-vm', 'systemd', 'abby-edge.service'), 'utf8');
    const dropIn = fs.readFileSync(path.join(__dirname, '..', '..', 'infra', 'claw-vm', 'systemd', 'abby-edge.service.d', 'abby-reef.conf'), 'utf8');
    const envExample = fs.readFileSync(path.join(__dirname, '..', '..', 'infra', 'claw-vm', 'env', 'abby-reef.env.example'), 'utf8');
    [unit, dropIn].forEach(function (text) {
      assert.ok(text.indexOf('ProtectSystem=strict') !== -1 || text.indexOf('ReadWritePaths=/var/lib/abby-edge') !== -1);
      assert.ok(text.indexOf('StateDirectory=abby-edge') !== -1);
      assert.ok(text.indexOf('HOME=/var/lib/abby-edge/colab-home') !== -1);
    });
    assert.ok(unit.indexOf('ProtectSystem=strict') !== -1);
    assert.ok(unit.indexOf('ProtectHome=true') !== -1);
    assert.ok(envExample.indexOf('COLAB_CLI_HOME=/var/lib/abby-edge/colab-home') !== -1);
    assert.ok(unit.indexOf('ProtectHome=true') !== -1);
    assert.ok(unit.indexOf('ProtectSystem=strict') !== -1);
  });

  it('spawns colab-cli with writable HOME and XDG_CONFIG_HOME under /var/lib/abby-edge, never /root', async function () {
    assert.strictEqual(DEFAULT_COLAB_CLI_HOME, '/var/lib/abby-edge/colab-home');
    assert.strictEqual(resolveColabCliHome({ HOME: '/root', COLAB_CLI_HOME: '/root' }), DEFAULT_COLAB_CLI_HOME);
    const built = buildColabCliEnv({ HOME: '/root', PATH: process.env.PATH });
    assert.strictEqual(built.HOME, '/var/lib/abby-edge/colab-home');
    assert.strictEqual(built.XDG_CONFIG_HOME, '/var/lib/abby-edge/colab-home/.config');
    assert.notStrictEqual(built.HOME, '/root');

    const created = [];
    const prepared = prepareColabCliSpawn({
      env: { HOME: '/root', PATH: process.env.PATH },
      mkdirFn: function (dir) { created.push(dir); }
    });
    assert.strictEqual(prepared.ok, true);
    assert.strictEqual(prepared.env.HOME, '/var/lib/abby-edge/colab-home');
    assert.strictEqual(created[0], '/var/lib/abby-edge/colab-home/.config/colab-cli');

    const printed = await defaultExecFile(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({home:process.env.HOME,xdg:process.env.XDG_CONFIG_HOME}))'], {
      env: { HOME: '/root', PATH: process.env.PATH },
      mkdirFn: function () {}
    });
    const childEnv = JSON.parse(printed.stdout);
    assert.strictEqual(childEnv.home, '/var/lib/abby-edge/colab-home');
    assert.strictEqual(childEnv.xdg, '/var/lib/abby-edge/colab-home/.config');
    assert.notStrictEqual(childEnv.home, '/root');
  });

  it('turns a non-zero colab-cli exit into structured JSON and clears the switching lock', async function () {
    const fakeCli = path.join(os.tmpdir(), 'ar88-fake-colab-' + process.pid + '.js');
    fs.writeFileSync(fakeCli, 'process.stderr.write(' + JSON.stringify(PYTHON_TRACEBACK) + '); process.exit(17);\n');
    let thrown = null;
    try {
      await defaultExecFile(process.execPath, [fakeCli], {
        env: { HOME: '/root', PATH: process.env.PATH },
        mkdirFn: function () {}
      });
    } catch (err) {
      thrown = err;
    } finally {
      try { fs.unlinkSync(fakeCli); } catch (e) {}
    }
    assert.ok(thrown);
    assert.strictEqual(thrown.structured.error, 'colab_cli_failed');
    assert.strictEqual(thrown.structured.exitCode, 17);
    assert.ok(thrown.structured.message);
    assert.strictEqual(String(thrown.structured.message).indexOf('Traceback'), -1);
    assert.strictEqual(String(thrown.message).indexOf('Traceback'), -1);
    assert.strictEqual(String(thrown.message).indexOf('/root/.config'), -1);

    const backend = createColabBackend({
      cfg: { colabCliBin: process.execPath, quietLogs: false, colabAuth: '' },
      execFileFn: async function () {
        const err = new Error(PYTHON_TRACEBACK);
        err.stderr = PYTHON_TRACEBACK;
        err.exitCode = 17;
        throw err;
      }
    });
    let provisionErr = null;
    try {
      await backend.provision();
    } catch (err) {
      provisionErr = err;
    }
    assert.ok(provisionErr);
    assert.strictEqual(provisionErr.structured.error, 'colab_cli_failed');
    assert.strictEqual(String(provisionErr.message).indexOf('Traceback'), -1);

    const life = createQwenLifecycle({
      cfg: {
        qwenIdleTimeoutMs: 60000,
        qwenAutoWake: true,
        qwenTailscaleHostname: 'colab-qwen-g4'
      },
      provisioner: {
        resolveBackendName: function () { return 'colab'; },
        provision: async function () {
          const err = new Error(PYTHON_TRACEBACK);
          err.stderr = PYTHON_TRACEBACK;
          err.structured = {
            ok: false,
            error: 'colab_cli_failed',
            message: 'Colab CLI failed while talking to colab-qwen-g4.',
            exitCode: 17
          };
          throw err;
        },
        stop: async function () { return { ok: true }; }
      },
      tailscaleStatusFn: async function () {
        return { Peer: { q: { HostName: 'colab-qwen-g4', TailscaleIPs: ['100.101.22.44'] } } };
      },
      fetchFn: async function () { return { status: 503 }; }
    });
    let wakeErr = null;
    try {
      await life.wake();
    } catch (err) {
      wakeErr = err;
    }
    const snap = life.snapshot();
    assert.ok(wakeErr);
    assert.notStrictEqual(snap.activeMode, 'switching');
    assert.strictEqual(String(snap.lastError || '').indexOf('Traceback'), -1);
    life.dispose();

    let mode = 'qwen';
    const switchLife = createQwenLifecycle({
      cfg: {
        qwenIdleTimeoutMs: 60000,
        qwenTailscaleHostname: 'colab-qwen-g4',
        qwenModeDaemonPort: 8792,
        qwenG4Layout: 'exclusive'
      },
      provisioner: {
        resolveBackendName: function () { return 'colab'; },
        provision: async function () { mode = 'qwen'; return { ok: true }; },
        stop: async function () { mode = 'stopped'; return { ok: true }; }
      },
      tailscaleStatusFn: async function () {
        return { Peer: { q: { HostName: 'colab-qwen-g4', TailscaleIPs: ['100.101.22.44'] } } };
      },
      fetchFn: async function (url, opts) {
        const href = String(url);
        const method = (opts && opts.method) || 'GET';
        if (href.indexOf(':8792/mode') !== -1 && method === 'GET') {
          return jsonResponse(200, { activeMode: mode === 'switching' ? 'qwen' : mode, healthy: true });
        }
        if (href.indexOf(':8792/mode') !== -1 && method === 'POST') {
          const err = new Error(PYTHON_TRACEBACK);
          err.status = 502;
          throw err;
        }
        if (href.indexOf(':8000/health') !== -1) return { status: 200 };
        if (href.indexOf(':8001/health') !== -1) return { status: 503 };
        return { status: 503 };
      }
    });
    await switchLife.wake();
    assert.strictEqual(switchLife.snapshot().activeMode, 'qwen');
    let switchErr = null;
    try {
      await switchLife.ensureMode('hemmingway');
    } catch (err) {
      switchErr = err;
    }
    assert.ok(switchErr);
    assert.notStrictEqual(switchLife.snapshot().activeMode, 'switching');
    assert.strictEqual(switchLife.snapshot().activeMode, 'qwen');
    switchLife.dispose();
  });

  it('falls Writer back to Gemini when GEMMA_VLLM_URL is unset, and returns a structured error when no fallback exists', async function () {
    const geminiCalls = [];
    const writer = createHemmingwayWriter({
      cfg: { gemmaVllmUrl: '', hemmingwayApiKey: '' },
      fetchFn: async function () { throw new Error('vllm_should_not_run'); }
    });
    const routes = createWriterRoutes({
      cfg: {
        gemmaVllmUrl: '',
        geminiKey: 'gem-k',
        geminiModel: 'gemini-test',
        maxBody: 65536
      },
      writer: writer,
      qwenLifecycle: {
        snapshot: function () { return { activeMode: 'qwen', hostname: 'colab-qwen-g4' }; },
        ensureMode: async function () { throw new Error('should_not_switch_for_gemma'); }
      },
      authoriseRequest: function () { return { ok: true }; },
      sendJson: function (res, status, body) { res.status = status; res.body = body; },
      readJsonBody: async function (req) { return { ok: true, parsed: req.parsed }; },
      commitD028Reef: async function () { return { committed: true }; },
      invokeGeminiCall: async function (opts) {
        geminiCalls.push(opts);
        return { ok: true, text: 'Gemini fallback prose.', model: 'gemini-test', finishReason: 'STOP' };
      }
    });

    const geminiRes = { headers: {} };
    await routes.handle({
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-correlation-id': 'ar88-gemini-1' },
      parsed: { mode: 'draft', prompt: 'Write about the harbour.', modelTarget: 'gemma-4-31b' }
    }, geminiRes, '/v1/writer/hemmingway', Date.now());
    assert.strictEqual(geminiRes.status, 200, JSON.stringify(geminiRes.body));
    assert.strictEqual(geminiRes.body.text, 'Gemini fallback prose.');
    assert.strictEqual(geminiRes.body.fallbackUsed, true);
    assert.strictEqual(geminiRes.body.fallbackProvider, 'gemini');
    assert.strictEqual(JSON.stringify(geminiRes.body).indexOf('gemma_not_configured'), -1);
    assert.strictEqual(geminiCalls.length, 1);

    const bareRoutes = createWriterRoutes({
      cfg: { gemmaVllmUrl: '', geminiKey: '', maxBody: 65536 },
      writer: writer,
      qwenLifecycle: {
        snapshot: function () { return { activeMode: 'stopped' }; },
        ensureMode: async function () {
          const err = new Error('writer_primary_unavailable');
          err.status = 503;
          err.fallbackEligible = true;
          throw err;
        }
      },
      authoriseRequest: function () { return { ok: true }; },
      sendJson: function (res, status, body) { res.status = status; res.body = body; },
      readJsonBody: async function (req) { return { ok: true, parsed: req.parsed }; },
      commitD028Reef: async function () { return { committed: true }; },
      invokeGeminiCall: async function () { throw new Error('gemini_should_not_run'); }
    });
    const bareRes = { headers: {} };
    await bareRoutes.handle({
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-correlation-id': 'ar88-none-1' },
      parsed: { mode: 'draft', prompt: 'Write about the harbour.', modelTarget: 'gemma-4-31b' }
    }, bareRes, '/v1/writer/hemmingway', Date.now());
    assert.strictEqual(bareRes.status, 503);
    assert.strictEqual(bareRes.body.error, 'writer_fallback_not_configured');
    assert.strictEqual(bareRes.body.message, FALLBACK_UNCONFIGURED_MESSAGE);
    assert.strictEqual(JSON.stringify(bareRes.body).indexOf('gemma_not_configured'), -1);
  });

  it('does not treat generic 503 Writer errors as the switching banner', function () {
    assert.strictEqual(shouldShowWriterSwitchingBanner(503, { error: 'gemma_not_configured' }), false);
    assert.strictEqual(shouldShowWriterSwitchingBanner(503, { error: 'writer_fallback_not_configured', message: FALLBACK_UNCONFIGURED_MESSAGE }), false);
    assert.strictEqual(shouldShowWriterSwitchingBanner(503, { error: 'writer_primary_unavailable' }), false);
    assert.strictEqual(shouldShowWriterSwitchingBanner(503, { error: 'hemmingway_unreachable' }), false);
    assert.strictEqual(shouldShowWriterSwitchingBanner(409, { error: 'gpu_mode_busy' }), true);
    assert.strictEqual(shouldShowWriterSwitchingBanner(503, { error: 'switching', activeMode: 'switching' }), true);
    assert.strictEqual(shouldShowWriterSwitchingBanner(503, { error: 'switching_to_hemmingway' }), true);
    const html = buildConsoleHtml({ mountPrefix: '/abby-edge', manifestHref: '/ARC01/manifest.json' });
    assert.ok(html.indexOf('shouldShowWriterSwitchingBanner') !== -1);
    assert.ok(html.indexOf('Write still uses Gemini until Hemmingway is ready.') !== -1);
    assert.strictEqual(html.indexOf('Qwen chat falls back to Gemini or Grok until the card is free.'), -1);
    assert.strictEqual(html.indexOf('r.status === 409 || r.status === 503'), -1);
    assert.strictEqual(html.indexOf('<table'), -1);
    assert.strictEqual(html.indexOf('display:grid'), -1);
    assert.strictEqual(html.indexOf('display: grid'), -1);
  });

  describe('HTTP GPU mode structured error', function () {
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
        geminiKey: '',
        gemmaVllmUrl: '',
        hemmingwayApiKey: 'hemmingway-ar88-key',
        surrealRpcUrl: 'http://127.0.0.1:' + mockPort + '/rpc',
        surrealPass: 'surreal-p',
        qwenLifecycle: {
          snapshot: function () {
            return { activeMode: 'qwen', state: 'ONLINE', healthy: true, hostname: 'colab-qwen-g4', activeIp: '100.101.22.44' };
          },
          refreshHealth: async function () { return this.snapshot(); },
          ensureMode: async function () {
            const err = new Error(PYTHON_TRACEBACK);
            err.status = 502;
            err.structured = {
              ok: false,
              error: 'colab_cli_failed',
              message: 'Colab CLI failed while talking to colab-qwen-g4.',
              exitCode: 17
            };
            throw err;
          },
          noteActivity: function () {},
          dispose: function () {}
        }
      });
      const edgePort = await listenEphemeral(app.server);
      baseUrl = 'http://127.0.0.1:' + edgePort;
    });

    after(async function () {
      if (app && app.gpuLifecycle && app.gpuLifecycle.stop) app.gpuLifecycle.stop();
      if (app && app.server) await closeServer(app.server);
      if (mock) await closeServer(mock);
    });

    it('returns structured JSON from POST /v1/gpu/mode without a Python traceback', async function () {
      const res = await fetch(baseUrl + '/v1/gpu/mode', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + TOKEN,
          'Content-Type': 'application/json',
          'X-Correlation-Id': 'ar88-gpu-1'
        },
        body: JSON.stringify({ mode: 'hemmingway' })
      });
      const body = await res.json();
      assert.strictEqual(res.status, 502);
      assert.strictEqual(body.ok, false);
      assert.strictEqual(body.error, 'colab_cli_failed');
      assert.strictEqual(body.exitCode, 17);
      assert.ok(body.message);
      assert.strictEqual(JSON.stringify(body).indexOf('Traceback'), -1);
      assert.strictEqual(JSON.stringify(body).indexOf('/root/.config'), -1);
    });
  });
});
