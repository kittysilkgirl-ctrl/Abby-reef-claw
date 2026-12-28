'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_COLAB_CLI_HOME,
  DEFAULT_PYTHON_KEYRING_BACKEND,
  buildColabCliEnv,
  prepareColabCliSpawn,
  resolvePythonKeyringBackend
} = require('../colab_cli_env.js');
const { defaultExecFile } = require('../qwen_provisioner.js');
const {
  createNetworkStatus,
  DEFAULT_CADDY_HEALTH_URL,
  DEFAULT_SURREAL_HEALTH_URL
} = require('../network_status.js');
const { createHemmingwayWriter } = require('../hemmingway_writer.js');
const { buildConfig, createEdgeApp } = require('../server.js');

const ROOT = path.join(__dirname, '..', '..');

function readRepo(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    json: async function () { return body || {}; },
    text: async function () { return JSON.stringify(body || {}); }
  };
}

describe('AR-89 / D-087 claw-vm keyring, probes, and Hemmingway default URL', function () {
  it('records D-087 and keeps systemd hardening plus matching claw-vm templates', function () {
    const log = readRepo('.okf/decision-log.md');
    assert.ok(log.indexOf('### D-087 (Jira AR-89)') !== -1);
    assert.ok(log.indexOf('PYTHON_KEYRING_BACKEND') !== -1);
    assert.ok(log.indexOf('keyrings.alt') !== -1);
    assert.ok(log.indexOf('http://127.0.0.1:2019/config/') !== -1);
    assert.ok(log.indexOf('ABBY_SURREAL_HEALTH_URL') !== -1);
    const unit = readRepo('infra/claw-vm/systemd/abby-edge.service');
    const dropIn = readRepo('infra/claw-vm/systemd/abby-edge.service.d/abby-reef.conf');
    assert.ok(unit.indexOf('ProtectSystem=strict') !== -1);
    assert.ok(unit.indexOf('ProtectHome=true') !== -1);
    assert.ok(unit.indexOf('StateDirectory=abby-edge') !== -1);
    assert.ok(unit.indexOf('PYTHON_KEYRING_BACKEND=keyrings.alt.file.PlaintextKeyring') !== -1);
    assert.ok(dropIn.indexOf('PYTHON_KEYRING_BACKEND=keyrings.alt.file.PlaintextKeyring') !== -1);
    assert.ok(dropIn.indexOf('StateDirectory=abby-edge') !== -1);
    const reefEnv = readRepo('infra/claw-vm/env/abby-reef.env.example');
    const edgeEnv = readRepo('infra/claw-vm/env/abby-edge.env.example');
    assert.ok(reefEnv.indexOf('PYTHON_KEYRING_BACKEND=keyrings.alt.file.PlaintextKeyring') !== -1);
    assert.ok(reefEnv.indexOf('ABBY_CADDY_HEALTH_URL=http://127.0.0.1:2019/config/') !== -1);
    assert.ok(reefEnv.indexOf('ABBY_SURREAL_HEALTH_URL=http://127.0.0.1:8000/health') !== -1);
    assert.ok(edgeEnv.indexOf('HEMMINGWAY_VLLM_URL=http://colab-qwen-g4:8001/v1/chat/completions') !== -1);
    const mirrored = [
      'infra/claw-vm/env/abby-reef.env.example',
      'infra/claw-vm/env/abby-edge.env.example',
      'infra/claw-vm/systemd/abby-edge.service',
      'infra/claw-vm/systemd/abby-edge.service.d/abby-reef.conf',
      'infra/claw-vm/install-colab-cli-keyring.sh'
    ];
    mirrored.forEach(function (rel) {
      const live = readRepo(rel);
      const copy = readRepo(path.join('config-templates', rel));
      assert.strictEqual(copy, live);
    });
    const docs = readRepo('docs/CLAW_VM_COLAB_CLI_KEYRING.md');
    assert.ok(docs.indexOf('keyrings.alt') !== -1);
    assert.ok(docs.indexOf('ProtectSystem=strict') !== -1);
    assert.strictEqual(docs.indexOf('|---'), -1);
    assert.strictEqual(docs.indexOf('<table'), -1);
  });

  it('always sets PYTHON_KEYRING_BACKEND on colab-cli spawn and honours an env override', async function () {
    assert.strictEqual(DEFAULT_PYTHON_KEYRING_BACKEND, 'keyrings.alt.file.PlaintextKeyring');
    assert.strictEqual(resolvePythonKeyringBackend({}), DEFAULT_PYTHON_KEYRING_BACKEND);
    assert.strictEqual(
      resolvePythonKeyringBackend({ PYTHON_KEYRING_BACKEND: 'keyrings.alt.file.EncryptedKeyring' }),
      'keyrings.alt.file.EncryptedKeyring'
    );

    const built = buildColabCliEnv({ HOME: '/root', PATH: process.env.PATH });
    assert.strictEqual(built.HOME, DEFAULT_COLAB_CLI_HOME);
    assert.strictEqual(built.XDG_CONFIG_HOME, DEFAULT_COLAB_CLI_HOME + '/.config');
    assert.strictEqual(built.COLAB_CLI_HOME, DEFAULT_COLAB_CLI_HOME);
    assert.strictEqual(built.PYTHON_KEYRING_BACKEND, DEFAULT_PYTHON_KEYRING_BACKEND);

    const overridden = buildColabCliEnv({
      HOME: '/root',
      PYTHON_KEYRING_BACKEND: 'keyring.backends.fail.Keyring'
    });
    assert.strictEqual(overridden.PYTHON_KEYRING_BACKEND, 'keyring.backends.fail.Keyring');

    const prepared = prepareColabCliSpawn({
      env: { HOME: '/root', PATH: process.env.PATH },
      mkdirFn: function () {}
    });
    assert.strictEqual(prepared.ok, true);
    assert.strictEqual(prepared.env.PYTHON_KEYRING_BACKEND, DEFAULT_PYTHON_KEYRING_BACKEND);

    const printed = await defaultExecFile(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({backend:process.env.PYTHON_KEYRING_BACKEND,home:process.env.HOME}))'], {
      env: { HOME: '/root', PATH: process.env.PATH },
      mkdirFn: function () {}
    });
    const childEnv = JSON.parse(printed.stdout);
    assert.strictEqual(childEnv.backend, DEFAULT_PYTHON_KEYRING_BACKEND);
    assert.strictEqual(childEnv.home, DEFAULT_COLAB_CLI_HOME);

    const provisionerSrc = readRepo('abby-edge/qwen_provisioner.js');
    assert.ok(provisionerSrc.indexOf('prepareColabCliSpawn') !== -1);
    const edgeFiles = fs.readdirSync(path.join(ROOT, 'abby-edge')).filter(function (name) {
      return name.endsWith('.js');
    });
    edgeFiles.forEach(function (name) {
      const src = readRepo(path.join('abby-edge', name));
      if (src.indexOf("spawn(") === -1 && src.indexOf('spawn(') === -1) return;
      if (src.indexOf('colab') === -1 && src.indexOf('COLAB') === -1) return;
      if (name === 'qwen_provisioner.js') {
        assert.ok(src.indexOf('prepareColabCliSpawn') !== -1);
      }
    });
  });

  it('installs keyrings.alt idempotently and strictly inside the colab-cli venv', function () {
    const scriptPath = path.join(ROOT, 'infra', 'claw-vm', 'install-colab-cli-keyring.sh');
    execFileSync('bash', ['-n', scriptPath]);
    const script = fs.readFileSync(scriptPath, 'utf8');
    assert.ok(script.indexOf('/opt/colab-cli-venv/bin/pip') !== -1);
    assert.ok(script.indexOf('"${VENV_PIP}" install "${PACKAGE}"') !== -1);
    assert.ok(script.indexOf('keyrings.alt') !== -1);
    assert.ok(script.indexOf('already installed') !== -1);
    assert.strictEqual(script.indexOf('comfy-render-1'), -1);
    assert.strictEqual(script.indexOf('/usr/bin/pip'), -1);
    assert.strictEqual(script.indexOf('python3 -m pip'), -1);
  });

  it('defaults Caddy and Surreal probes to the live claw-vm endpoints', function () {
    assert.strictEqual(DEFAULT_CADDY_HEALTH_URL, 'http://127.0.0.1:2019/config/');
    assert.strictEqual(DEFAULT_SURREAL_HEALTH_URL, 'http://127.0.0.1:8000/health');
    const cfg = buildConfig({}, {});
    assert.strictEqual(cfg.caddyHealthUrl, 'http://127.0.0.1:2019/config/');
    assert.strictEqual(cfg.surrealHealthUrl, 'http://127.0.0.1:8000/health');
    const overridden = buildConfig({
      ABBY_CADDY_HEALTH_URL: 'http://127.0.0.1:2019/config/',
      ABBY_SURREAL_HEALTH_URL: 'http://127.0.0.1:8000/health'
    }, {});
    assert.strictEqual(overridden.caddyHealthUrl, 'http://127.0.0.1:2019/config/');
    assert.strictEqual(overridden.surrealHealthUrl, 'http://127.0.0.1:8000/health');
  });

  it('marks all four claw-vm indicators true on the single SurrealDB instance', async function () {
    const fetched = [];
    const probed = [];
    const net = createNetworkStatus({
      cfg: { networkStatusCacheMs: 1, comfyRenderUrl: '' },
      tailscaleStatusFn: async function () {
        return { Self: { HostName: 'claw-vm', TailscaleIPs: ['100.64.0.1'], Online: true }, Peer: {} };
      },
      fetchFn: async function (url, opts) {
        fetched.push({ url: String(url), redirect: opts && opts.redirect });
        if (String(url) === DEFAULT_CADDY_HEALTH_URL) return jsonResponse(200, { apps: {} });
        if (String(url) === DEFAULT_SURREAL_HEALTH_URL) return jsonResponse(200, { status: 'ok' });
        return jsonResponse(503, {});
      },
      tcpProbeFn: async function (host, port) {
        probed.push(port);
        return false;
      }
    });
    const body = await net.getStatus({ verify: false });
    const self = body.nodes.filter(function (n) { return n.is_self; })[0];
    assert.ok(self && self.services);
    assert.strictEqual(self.services.abby_edge, true);
    assert.strictEqual(self.services.caddy, true);
    assert.strictEqual(self.services.surrealkv_cache_8811, true);
    assert.strictEqual(self.services.surrealkv_history_8812, true);
    assert.deepStrictEqual(probed, [8812, 8811]);
    assert.ok(fetched.some(function (row) { return row.url === DEFAULT_CADDY_HEALTH_URL && row.redirect === 'manual'; }));
    assert.ok(fetched.some(function (row) { return row.url === DEFAULT_SURREAL_HEALTH_URL && row.redirect === 'manual'; }));
    assert.strictEqual(fetched.some(function (row) { return row.url === 'http://127.0.0.1/'; }), false);
  });

  it('does not treat a Caddy 308 redirect as healthy and still probes split History then Cache ports', async function () {
    const probed = [];
    const net = createNetworkStatus({
      cfg: {
        networkStatusCacheMs: 1,
        comfyRenderUrl: '',
        caddyHealthUrl: 'http://127.0.0.1/',
        surrealHealthUrl: 'http://127.0.0.1:8000/health',
        surrealCachePort: 8811,
        surrealHistoryPort: 8812
      },
      tailscaleStatusFn: async function () {
        return { Self: { HostName: 'claw-vm', TailscaleIPs: ['100.64.0.1'], Online: true }, Peer: {} };
      },
      fetchFn: async function (url) {
        if (String(url) === 'http://127.0.0.1/') return jsonResponse(308, {});
        if (String(url).indexOf('/health') !== -1) return jsonResponse(503, {});
        return jsonResponse(404, {});
      },
      tcpProbeFn: async function (host, port) {
        probed.push(port);
        return port === 8812 || port === 8811;
      }
    });
    const body = await net.getStatus({ verify: false });
    const self = body.nodes.filter(function (n) { return n.is_self; })[0];
    assert.strictEqual(self.services.caddy, false);
    assert.strictEqual(self.services.surrealkv_history_8812, true);
    assert.strictEqual(self.services.surrealkv_cache_8811, true);
    assert.deepStrictEqual(probed, [8812, 8811]);
  });

  it('treats Hemmingway as configured when the default URL is in effect', async function () {
    const writer = createHemmingwayWriter({
      cfg: { hemmingwayApiKey: '' },
      fetchFn: async function () { throw new Error('health_not_needed'); }
    });
    assert.strictEqual(writer.isConfigured(), true);

    const defaultedWriter = createHemmingwayWriter({
      cfg: { hemmingwayVllmUrl: '', hemmingwayApiKey: '' },
      fetchFn: async function () { throw new Error('health_not_needed'); }
    });
    assert.strictEqual(defaultedWriter.isConfigured(), true);

    const cfg = buildConfig({}, {});
    assert.strictEqual(cfg.hemmingwayVllmUrl, 'http://colab-qwen-g4:8001/v1/chat/completions');
    assert.strictEqual(cfg.hemmingwayHealthUrl, 'http://colab-qwen-g4:8001/health');

    const app = createEdgeApp({
      port: 0,
      clientToken: 'edge-tok-ar89',
      quietLogs: true,
      geminiKey: '',
      hemmingwayApiKey: '',
      surrealRpcUrl: 'http://127.0.0.1:9/rpc',
      surrealPass: 'surreal-p',
      qwenLifecycle: {
        snapshot: function () {
          return { activeMode: 'stopped', state: 'STOPPED', healthy: false, hostname: 'colab-qwen-g4', activeIp: '' };
        },
        refreshHealth: async function () { return this.snapshot(); },
        ensureMode: async function () { return this.snapshot(); },
        noteActivity: function () {},
        dispose: function () {}
      }
    });
    try {
      await new Promise(function (resolve, reject) {
        app.server.listen(0, '127.0.0.1', function () { resolve(); });
        app.server.once('error', reject);
      });
      const port = app.server.address().port;
      const health = await fetch('http://127.0.0.1:' + port + '/health', {
        headers: { Authorization: 'Bearer edge-tok-ar89' }
      });
      const healthJson = await health.json();
      assert.strictEqual(health.status, 200);
      assert.strictEqual(healthJson.hemmingwayConfigured, true);
      const status = await fetch('http://127.0.0.1:' + port + '/v1/writer/status', {
        headers: { Authorization: 'Bearer edge-tok-ar89' }
      });
      const statusJson = await status.json();
      assert.strictEqual(status.status, 200);
      assert.strictEqual(statusJson.hemmingwayConfigured, true);
    } finally {
      if (app.gpuLifecycle && app.gpuLifecycle.stop) app.gpuLifecycle.stop();
      if (app.qwenLifecycle && app.qwenLifecycle.dispose) app.qwenLifecycle.dispose();
      await new Promise(function (resolve) {
        try {
          if (typeof app.server.closeAllConnections === 'function') app.server.closeAllConnections();
          app.server.close(function () { resolve(); });
        } catch (e) { resolve(); }
      });
    }
  });
});
