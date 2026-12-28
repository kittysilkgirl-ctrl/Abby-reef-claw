'use strict';

const http = require('http');
const { createGpuModeController } = require('./gpu_mode_core.js');

function readBody(req, limit) {
  return new Promise(function (resolve) {
    const chunks = [];
    let received = 0;
    let tooLarge = false;
    req.on('data', function (chunk) {
      received += chunk.length;
      if (received > limit) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', function () {
      if (tooLarge) {
        resolve({ ok: false, status: 413, error: 'body_too_large' });
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8') || '{}';
      try {
        resolve({ ok: true, parsed: JSON.parse(raw) });
      } catch (e) {
        resolve({ ok: false, status: 400, error: 'invalid_json' });
      }
    });
    req.on('error', function () {
      resolve({ ok: false, status: 400, error: 'invalid_json' });
    });
  });
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

function bearerOk(req, expected) {
  if (!expected) return true;
  const header = String(req.headers.authorization || '');
  return header === ('Bearer ' + expected);
}

function createGpuModeDaemon(opts) {
  const o = opts || {};
  const host = o.host || process.env.GPU_MODE_DAEMON_HOST || '0.0.0.0';
  const port = o.port !== undefined ? Number(o.port) : Number(process.env.GPU_MODE_DAEMON_PORT || 8199);
  const apiKey = o.apiKey !== undefined ? String(o.apiKey || '') : String(process.env.HEMMINGWAY_VLLM_API_KEY || '');
  const controller = o.controller || createGpuModeController(o.controllerDeps || {});
  const metricsUrl = o.metricsUrl || process.env.HEMMINGWAY_METRICS_URL || 'http://127.0.0.1:8001/metrics';
  const fetchFn = o.fetchFn || fetch;
  let lastMetricCount = null;
  let metricsTimer = null;

  async function pollHemmingwayActivity() {
    try {
      const res = await fetchFn(metricsUrl, { signal: AbortSignal.timeout(2500) });
      if (!res || !res.ok) return;
      const text = await res.text();
      const match = String(text || '').match(/vllm:request_success_total(?:\{[^}]*\})?\s+([0-9.]+)/);
      if (!match) return;
      const count = Number(match[1]);
      if (!Number.isFinite(count)) return;
      if (lastMetricCount !== null && count > lastMetricCount) {
        controller.noteActivity();
      }
      lastMetricCount = count;
    } catch (e) {}
  }

  const server = http.createServer(function (req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    if (req.method === 'GET' && (pathname === '/health' || pathname === '/status')) {
      controller.status().then(function (body) {
        if (pathname === '/health') {
          sendJson(res, 200, { ok: true, status: 'ok', activeMode: body.activeMode });
          return;
        }
        sendJson(res, 200, body);
      }).catch(function (err) {
        sendJson(res, 500, { ok: false, error: String((err && err.message) || 'status_failed') });
      });
      return;
    }

    if (req.method === 'POST' && (pathname === '/mode' || pathname === '/activity')) {
      if (!bearerOk(req, apiKey)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      readBody(req, 65536).then(async function (bodyRes) {
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
          return;
        }
        try {
          if (pathname === '/activity') {
            const iso = controller.noteActivity();
            sendJson(res, 200, { ok: true, lastActivityIso: iso });
            return;
          }
          const parsed = bodyRes.parsed || {};
          const mode = String(parsed.mode || '').trim().toLowerCase();
          const result = await controller.switchMode(mode, { force: Boolean(parsed.force) });
          sendJson(res, 200, result);
        } catch (err) {
          const status = (err && err.status) || 500;
          const payload = (err && err.body) ? err.body : {
            ok: false,
            error: String((err && err.message) || 'mode_switch_failed')
          };
          sendJson(res, status, payload);
        }
      });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not_found' });
  });

  function startMetricsPoll() {
    if (metricsTimer) return;
    metricsTimer = setInterval(function () {
      pollHemmingwayActivity().catch(function () {});
    }, Number(o.metricsPollMs) > 0 ? Number(o.metricsPollMs) : 5000);
    if (metricsTimer && typeof metricsTimer.unref === 'function') metricsTimer.unref();
  }

  function listen() {
    return new Promise(function (resolve, reject) {
      server.once('error', reject);
      server.listen(port, host, function () {
        startMetricsPoll();
        resolve(server.address());
      });
    });
  }

  function close() {
    return new Promise(function (resolve) {
      if (metricsTimer) {
        clearInterval(metricsTimer);
        metricsTimer = null;
      }
      try {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(function () { resolve(); });
      } catch (e) {
        resolve();
      }
    });
  }

  return {
    server: server,
    controller: controller,
    listen: listen,
    close: close,
    pollHemmingwayActivity: pollHemmingwayActivity
  };
}

if (require.main === module) {
  const daemon = createGpuModeDaemon();
  daemon.listen().then(function (addr) {
    process.stdout.write(JSON.stringify({
      ts: new Date().toISOString(),
      msg: 'gpu-mode-daemon listening',
      host: addr.address,
      port: addr.port
    }) + '\n');
  }).catch(function (err) {
    process.stderr.write(String((err && err.message) || err) + '\n');
    process.exit(1);
  });
}

module.exports = {
  createGpuModeDaemon: createGpuModeDaemon
};
