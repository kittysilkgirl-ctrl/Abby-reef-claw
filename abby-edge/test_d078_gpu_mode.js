'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const {
  createGpuModeController,
  watchdogShouldStayAwake,
  parseNvidiaSmi
} = require('../ops/gpu_mode_core.js');
const { createGpuModeDaemon } = require('../ops/gpu-mode-daemon.js');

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

describe('D-079 GPU mode switcher, daemon busy guard, VRAM wait, and watchdog activity', function () {
  it('records ADR D-079 without overwriting D-078', function () {
    const log = fs.readFileSync(path.join(__dirname, '..', '.okf', 'decision-log.md'), 'utf8');
    assert.ok(log.indexOf('### D-078 —') !== -1);
    assert.ok(log.indexOf('### D-079 (Jira D-078 / AR-71: Hemmingway-1.5 Writer & Humanizer Stack)') !== -1);
    const unit = fs.readFileSync(path.join(__dirname, '..', 'ops', 'hemmingway-vllm.service'), 'utf8');
    assert.ok(unit.indexOf('--model HemmingwayAI/Hemmingway-1.5') !== -1);
    assert.ok(unit.indexOf('--served-model-name hemmingway-1.5') !== -1);
    assert.ok(unit.indexOf('--dtype bfloat16') !== -1);
    assert.ok(unit.indexOf('--max-model-len 65536') !== -1);
    assert.ok(unit.indexOf('--gpu-memory-utilization 0.88') !== -1);
    assert.ok(unit.indexOf('--enable-prefix-caching') !== -1);
    assert.ok(unit.indexOf('--reasoning-parser qwen3') !== -1);
    assert.ok(unit.indexOf('/etc/abby-reef/hemmingway.env') !== -1);
    assert.ok(unit.indexOf('8001') !== -1);
    const watchdog = fs.readFileSync(path.join(__dirname, '..', 'ops', 'comfy-idle-watchdog', 'comfy-idle-watchdog.sh'), 'utf8');
    assert.ok(watchdog.indexOf('/run/abby-reef/gpu-last-activity') !== -1);
    assert.ok(watchdog.indexOf('IDLE_LIMIT=3') !== -1);
  });

  it('parses nvidia-smi memory lines', function () {
    const parsed = parseNvidiaSmi('1536, 97887\n');
    assert.strictEqual(parsed.vramUsedMiB, 1536);
    assert.strictEqual(parsed.vramTotalMiB, 97887);
  });

  it('returns HTTP 409 when ComfyUI is busy and force is false', async function () {
    const ctl = createGpuModeController({
      skipLock: true,
      comfyUrl: 'http://comfy.test',
      fetchFn: async function (url) {
        if (String(url).indexOf('/queue') !== -1) {
          return {
            ok: true,
            status: 200,
            json: async function () { return { queue_running: [['job-1']], queue_pending: [] }; }
          };
        }
        return { ok: false, status: 503, json: async function () { return {}; } };
      },
      execFileFn: async function () { return { stdout: 'inactive\n' }; }
    });
    await assert.rejects(function () {
      return ctl.switchMode('hemmingway', { force: false });
    }, function (err) {
      assert.strictEqual(err.status, 409);
      assert.strictEqual(err.message, 'comfy_busy');
      return true;
    });
  });

  it('honours --force and waits for VRAM release before starting Hemmingway', async function () {
    const calls = [];
    let vramReads = 0;
    let hemmingwayHealth = false;
    const activityFile = path.join(os.tmpdir(), 'gpu-last-activity-d079-' + Date.now());
    const ctl = createGpuModeController({
      skipLock: true,
      activityFile: activityFile,
      comfyUrl: 'http://comfy.test',
      hemmingwayHealthUrl: 'http://hemmingway.test/health',
      healthTimeoutMs: 200,
      vramWaitMs: 200,
      pollMs: 10,
      sleepFn: async function () {},
      nowFn: (function () {
        let t = 1000;
        return function () { t += 20; return t; };
      })(),
      fetchFn: async function (url) {
        const href = String(url);
        if (href.indexOf('/queue') !== -1) {
          return {
            ok: true,
            status: 200,
            json: async function () { return { queue_running: [['job-busy']], queue_pending: [] }; }
          };
        }
        if (href.indexOf('/health') !== -1) {
          return { ok: hemmingwayHealth, status: hemmingwayHealth ? 200 : 503, json: async function () { return {}; } };
        }
        if (href.indexOf('system_stats') !== -1) {
          return { ok: true, status: 200, json: async function () { return {}; } };
        }
        return { ok: false, status: 404, json: async function () { return {}; } };
      },
      execFileFn: async function (cmd, args) {
        calls.push([cmd].concat(args || []).join(' '));
        if (cmd === 'nvidia-smi') {
          vramReads += 1;
          if (vramReads < 3) return { stdout: '12000, 97887\n' };
          return { stdout: '512, 97887\n' };
        }
        if (cmd === 'systemctl' && args[0] === 'is-active') {
          return { stdout: args[1] === 'comfyui.service' ? 'active\n' : 'inactive\n' };
        }
        if (cmd === 'systemctl' && args[0] === 'start' && args[1] === 'hemmingway-vllm.service') {
          hemmingwayHealth = true;
        }
        return { stdout: '' };
      }
    });
    const result = await ctl.switchMode('hemmingway', { force: true });
    assert.strictEqual(result.ok, true);
    assert.ok(calls.some(function (c) { return c.indexOf('systemctl stop comfyui.service') !== -1; }));
    assert.ok(calls.some(function (c) { return c.indexOf('systemctl start hemmingway-vllm.service') !== -1; }));
    assert.ok(vramReads >= 3);
    assert.ok(fs.existsSync(activityFile));
    try { fs.unlinkSync(activityFile); } catch (e) {}
  });

  it('switches back to comfyui after stopping Hemmingway and waiting for VRAM', async function () {
    let vramReads = 0;
    let comfyHealthy = false;
    const ctl = createGpuModeController({
      skipLock: true,
      activityFile: path.join(os.tmpdir(), 'gpu-last-activity-comfy-' + Date.now()),
      comfyUrl: 'http://comfy.test',
      hemmingwayHealthUrl: 'http://hemmingway.test/health',
      healthTimeoutMs: 200,
      vramWaitMs: 200,
      pollMs: 10,
      sleepFn: async function () {},
      fetchFn: async function (url) {
        const href = String(url);
        if (href.indexOf('/health') !== -1) {
          return { ok: !comfyHealthy, status: comfyHealthy ? 503 : 200, json: async function () { return {}; } };
        }
        if (href.indexOf('system_stats') !== -1) {
          return { ok: comfyHealthy, status: comfyHealthy ? 200 : 503, json: async function () { return {}; } };
        }
        if (href.indexOf('/queue') !== -1) {
          return { ok: comfyHealthy, status: comfyHealthy ? 200 : 503, json: async function () { return { queue_running: [], queue_pending: [] }; } };
        }
        return { ok: false, status: 404, json: async function () { return {}; } };
      },
      execFileFn: async function (cmd, args) {
        if (cmd === 'nvidia-smi') {
          vramReads += 1;
          return { stdout: vramReads < 2 ? '8000, 97887\n' : '400, 97887\n' };
        }
        if (cmd === 'systemctl' && args[0] === 'is-active') {
          return { stdout: args[1] === 'hemmingway-vllm.service' && !comfyHealthy ? 'active\n' : 'inactive\n' };
        }
        if (cmd === 'systemctl' && args[0] === 'start' && args[1] === 'comfyui.service') {
          comfyHealthy = true;
        }
        return { stdout: '' };
      }
    });
    const result = await ctl.switchMode('comfyui', {});
    assert.strictEqual(result.ok, true);
    assert.ok(vramReads >= 2);
    assert.strictEqual(comfyHealthy, true);
  });

  it('status JSON reports the canonical GPU fields', async function () {
    const ctl = createGpuModeController({
      skipLock: true,
      activityFile: path.join(os.tmpdir(), 'missing-activity-d079'),
      comfyUrl: 'http://comfy.test',
      hemmingwayHealthUrl: 'http://hemmingway.test/health',
      fetchFn: async function (url) {
        if (String(url).indexOf('system_stats') !== -1) {
          return { ok: true, status: 200, json: async function () { return {}; } };
        }
        return { ok: false, status: 503, json: async function () { return {}; } };
      },
      execFileFn: async function (cmd) {
        if (cmd === 'nvidia-smi') return { stdout: '1024, 97887\n' };
        return { stdout: 'inactive\n' };
      }
    });
    const body = await ctl.status();
    assert.strictEqual(body.activeMode, 'comfyui');
    assert.strictEqual(body.vramUsedMiB, 1024);
    assert.strictEqual(body.vramTotalMiB, 97887);
    assert.strictEqual(body.comfyHealthy, true);
    assert.strictEqual(body.hemmingwayHealthy, false);
    assert.ok(Object.prototype.hasOwnProperty.call(body, 'lastActivityIso'));
  });

  it('watchdog stays awake for a busy ComfyUI queue or recent Hemmingway activity', function () {
    const now = Date.parse('2026-12-28T14:00:00.000Z');
    const busy = watchdogShouldStayAwake({
      nowMs: now,
      queueRunning: 1,
      lastActivityIso: '2026-12-28T12:00:00.000Z'
    });
    assert.strictEqual(busy.stayAwake, true);
    const recent = watchdogShouldStayAwake({
      nowMs: now,
      queueRunning: 0,
      queuePending: 0,
      lastActivityIso: '2026-12-28T13:50:00.000Z'
    });
    assert.strictEqual(recent.stayAwake, true);
    assert.strictEqual(recent.reason, 'recent_gpu_activity');
    const idle = watchdogShouldStayAwake({
      nowMs: now,
      queueRunning: 0,
      queuePending: 0,
      lastActivityIso: '2026-12-28T13:40:00.000Z'
    });
    assert.strictEqual(idle.stayAwake, false);
  });

  describe('gpu-mode-daemon HTTP surface', function () {
    let daemon;
    let baseUrl;
    let busy = true;

    before(async function () {
      const controller = {
        status: async function () {
          return {
            activeMode: busy ? 'comfyui' : 'hemmingway',
            vramUsedMiB: 100,
            vramTotalMiB: 97887,
            comfyHealthy: busy,
            hemmingwayHealthy: !busy,
            lastActivityIso: '2026-12-28T14:00:00.000Z'
          };
        },
        switchMode: async function (mode, opts) {
          if (mode === 'hemmingway' && busy && !(opts && opts.force)) {
            const err = new Error('comfy_busy');
            err.status = 409;
            err.body = { ok: false, error: 'comfy_busy', queue_running: 1 };
            throw err;
          }
          busy = mode !== 'hemmingway';
          return { ok: true, activeMode: mode };
        },
        noteActivity: function () { return '2026-12-28T14:01:00.000Z'; }
      };
      daemon = createGpuModeDaemon({
        host: '127.0.0.1',
        port: 0,
        apiKey: 'daemon-test-key',
        controller: controller,
        metricsPollMs: 60000
      });
      const addr = await daemon.listen();
      baseUrl = 'http://127.0.0.1:' + addr.port;
    });

    after(async function () {
      if (daemon) await daemon.close();
    });

    it('returns status JSON and HTTP 409 without force', async function () {
      const statusRes = await fetch(baseUrl + '/status');
      assert.strictEqual(statusRes.status, 200);
      const status = await statusRes.json();
      assert.strictEqual(status.activeMode, 'comfyui');
      const denied = await fetch(baseUrl + '/mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'hemmingway', force: false })
      });
      assert.strictEqual(denied.status, 401);
      const busyRes = await fetch(baseUrl + '/mode', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer daemon-test-key'
        },
        body: JSON.stringify({ mode: 'hemmingway', force: false })
      });
      assert.strictEqual(busyRes.status, 409);
      const forced = await fetch(baseUrl + '/mode', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer daemon-test-key'
        },
        body: JSON.stringify({ mode: 'hemmingway', force: true })
      });
      assert.strictEqual(forced.status, 200);
    });
  });
});
