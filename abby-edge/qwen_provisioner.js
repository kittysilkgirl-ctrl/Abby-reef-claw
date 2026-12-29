'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const {
  prepareColabCliSpawn,
  sanitizeColabCliFailure,
  looksLikeColabCapacityFailure
} = require('./colab_cli_env.js');

const LARGE_COLAB_GPUS = {
  G4: true,
  H100: true,
  'A100-80GB': true,
  A100_80GB: true,
  A10080: true
};

function parseGpuFallbacks(raw) {
  return String(raw || '')
    .split(/[,\s]+/)
    .map(function (part) { return String(part || '').trim(); })
    .filter(Boolean);
}

function gpuFitsCoresident(gpu) {
  const key = String(gpu || '').trim().toUpperCase();
  return Boolean(LARGE_COLAB_GPUS[key]);
}

function isCapacityError(err) {
  if (!err) return false;
  if (err.error === 'capacity_unavailable' || err.code === 'capacity_unavailable') return true;
  if (err.structured && err.structured.error === 'capacity_unavailable') return true;
  return looksLikeColabCapacityFailure([err.stderr, err.stdout, err.message].filter(Boolean).join('\n'));
}

const SECRET_PATTERNS = [
  /tskey-[0-9A-Za-z_-]{8,}/g,
  /ya29\.[0-9A-Za-z._-]+/g,
  /Bearer\s+[0-9A-Za-z._\-]+/gi,
  /TAILSCALE_AUTHKEY_QWEN=\S+/g
];

function redactSecrets(text) {
  let out = String(text || '');
  SECRET_PATTERNS.forEach(function (re) {
    out = out.replace(re, '[redacted]');
  });
  return out;
}

function firstTailscaleIpv4(statusJson, hostname) {
  const data = statusJson && typeof statusJson === 'object' ? statusJson : {};
  const want = String(hostname || 'colab-qwen-g4').toLowerCase();
  const nodes = [];
  if (data.Self) nodes.push(data.Self);
  const peers = data.Peer && typeof data.Peer === 'object' ? data.Peer : {};
  Object.keys(peers).forEach(function (key) {
    nodes.push(peers[key]);
  });
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i] || {};
    const host = String(node.HostName || (node.Hostinfo && node.Hostinfo.Hostname) || '').replace(/\.$/, '').toLowerCase();
    const dns = String(node.DNSName || '').replace(/\.$/, '').toLowerCase();
    if (host !== want && dns.indexOf(want) !== 0) continue;
    const ips = node.TailscaleIPs || node.AllowedIPs || [];
    for (let j = 0; j < ips.length; j += 1) {
      const ip = String(ips[j] || '').split('/')[0];
      if (/^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) return ip;
    }
  }
  return '';
}

function defaultExecFile(bin, args, opts) {
  const options = opts || {};
  const prepared = prepareColabCliSpawn({
    env: options.env || process.env,
    colabCliHome: options.colabCliHome,
    mkdirFn: options.mkdirFn
  });
  if (!prepared.ok) {
    return Promise.reject(prepared.error);
  }
  return new Promise(function (resolve, reject) {
    const child = spawn(bin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: prepared.env
    });
    let stdout = '';
    let stderr = '';
    const timeoutMs = Number(options.timeout) > 0 ? Number(options.timeout) : 120000;
    let timedOut = false;
    const timer = setTimeout(function () {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch (e) {}
    }, timeoutMs);
    child.stdout.on('data', function (chunk) { stdout += String(chunk); });
    child.stderr.on('data', function (chunk) { stderr += String(chunk); });
    child.on('error', function (err) {
      clearTimeout(timer);
      err.stdout = stdout;
      err.stderr = stderr;
      reject(err);
    });
    child.on('close', function (code) {
      clearTimeout(timer);
      if (code !== 0) {
        const combined = redactSecrets(stderr + '\n' + stdout + (timedOut ? '\ncolab_cli_timeout' : ''));
        const structured = sanitizeColabCliFailure({
          stderr: combined,
          stdout: redactSecrets(stdout),
          exitCode: code
        });
        if (timedOut && structured.error !== 'capacity_unavailable' && looksLikeColabCapacityFailure(combined)) {
          structured.error = 'capacity_unavailable';
          structured.message = 'capacity_unavailable';
        }
        const err = new Error(structured.message);
        err.code = structured.error;
        err.error = structured.error;
        err.exitCode = structured.exitCode;
        err.status = 502;
        err.stdout = stdout;
        err.stderr = stderr;
        err.structured = structured;
        reject(err);
        return;
      }
      resolve({ stdout: stdout, stderr: stderr });
    });
    if (options.stdin) {
      child.stdin.end(String(options.stdin));
    } else {
      child.stdin.end();
    }
  });
}

function createColabBackend(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const execFileFn = typeof d.execFileFn === 'function'
    ? d.execFileFn
    : (cfg.quietLogs
      ? async function () {
        const err = new Error('colab_cli_unavailable_in_test_mode');
        err.status = 503;
        throw err;
      }
      : defaultExecFile);
  const logFn = typeof d.logFn === 'function' ? d.logFn : function () {};
  const cliBin = String(cfg.colabCliBin || 'colab');
  const sessionName = String(cfg.colabSessionName || 'colab-qwen-g4');
  const gpu = String(cfg.colabGpu || 'G4');
  const extraNewArgs = String(cfg.colabNewArgs || '').trim();
  const bootstrapPath = String(cfg.qwenBootstrapScript || path.join(__dirname, '..', 'ops', 'qwen-colab-bootstrap.sh'));
  const authMode = String(cfg.colabAuth || 'oauth2');

  function cliArgs(rest) {
    const args = [];
    if (authMode) args.push('--auth=' + authMode);
    return args.concat(rest);
  }

  async function runCli(rest, opts) {
    const args = cliArgs(rest);
    logFn({ msg: 'qwen_colab_cli', bin: cliBin, args: args.filter(function (a) { return String(a).indexOf('tskey-') === -1; }) });
    try {
      const spawnOpts = Object.assign({}, opts || {});
      if (!spawnOpts.colabCliHome && cfg.colabCliHome) spawnOpts.colabCliHome = cfg.colabCliHome;
      return await execFileFn(cliBin, args, spawnOpts);
    } catch (err) {
      const structured = (err && err.structured) || sanitizeColabCliFailure({
        stderr: err && err.stderr,
        message: err && err.message,
        exitCode: err && (err.exitCode !== undefined ? err.exitCode : err.code)
      });
      const wrapped = new Error(structured.message);
      wrapped.status = (err && err.status) || 502;
      wrapped.code = structured.error;
      wrapped.error = structured.error;
      wrapped.exitCode = structured.exitCode;
      wrapped.structured = structured;
      throw wrapped;
    }
  }

  async function assignRuntime() {
    const fallbacks = parseGpuFallbacks(cfg.qwenColabGpuFallbacks);
    const candidates = [gpu].concat(fallbacks.filter(function (item) {
      return String(item).toUpperCase() !== String(gpu).toUpperCase();
    }));
    const timeout = Number(cfg.qwenWakeTimeoutMs) > 0 ? Number(cfg.qwenWakeTimeoutMs) : 900000;
    let lastCapacity = null;
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      const newArgs = ['new', '-s', sessionName, '--gpu', candidate];
      if (extraNewArgs) {
        extraNewArgs.split(/\s+/).forEach(function (part) {
          if (part) newArgs.push(part);
        });
      }
      try {
        await runCli(newArgs, { timeout: timeout });
        return candidate;
      } catch (err) {
        if (!isCapacityError(err)) throw err;
        lastCapacity = err;
        logFn({ msg: 'qwen_colab_capacity_unavailable', gpu: candidate, fallbackRemaining: candidates.length - i - 1 });
      }
    }
    const failed = lastCapacity || new Error('capacity_unavailable');
    failed.error = 'capacity_unavailable';
    failed.code = 'capacity_unavailable';
    failed.status = 503;
    throw failed;
  }

  async function provision() {
    const assignedGpu = await assignRuntime();
    const requestedLayout = String(cfg.qwenG4Layout || 'coresident').trim().toLowerCase() === 'exclusive' ? 'exclusive' : 'coresident';
    let layout = requestedLayout;
    if (requestedLayout === 'coresident' && !gpuFitsCoresident(assignedGpu)) {
      layout = 'exclusive';
      logFn({
        msg: 'qwen_layout_fallback_exclusive',
        gpu: assignedGpu,
        reason: 'gpu_memory_below_coresident_budget'
      });
    }

    const remoteScript = '/content/qwen-colab-bootstrap.sh';
    if (fs.existsSync(bootstrapPath)) {
      await runCli(['upload', '-s', sessionName, bootstrapPath, remoteScript]);
    }
    const daemonPath = String(cfg.qwenModeDaemonScript || path.join(path.dirname(bootstrapPath), 'qwen-mode-daemon.py'));
    if (fs.existsSync(daemonPath)) {
      await runCli(['upload', '-s', sessionName, daemonPath, '/content/qwen-mode-daemon.py']);
    }

    const authKey = String(cfg.tailscaleAuthKeyQwen || '');
    const modelName = String(cfg.qwenModelName || cfg.qwenModel || 'qwen4-35b-a3b');
    const hfModel = String(cfg.qwenHfModel || modelName);
    const port = String(cfg.qwenVllmPort || 8000);
    const hostname = String(cfg.qwenTailscaleHostname || 'colab-qwen-g4');
    const extraVllm = String(cfg.qwenVllmExtraArgs || '--enable-prefix-caching');
    const hemmingwayPort = String(cfg.hemmingwayVllmPort || 8001);
    const modePort = String(cfg.qwenModeDaemonPort || 8792);
    const initialMode = String(cfg.qwenInitialMode || 'qwen');
    const prepull = cfg.hemmingwayPrepullOnWake === false ? 'false' : 'true';
    const hemmingwayGcs = String(cfg.hemmingwayGcsUri || '');
    const qwenGcs = String(cfg.qwenGcsUri || '');
    const modeToken = String(cfg.qwenModeDaemonToken || cfg.gpuModeDaemonToken || '');
    const hemmingwayKey = String(cfg.hemmingwayApiKey || '');
    const qwenQuant = String(cfg.qwenQuantization || 'fp8');
    const hemmingwayQuant = String(cfg.hemmingwayQuantization || 'fp8');
    const qwenMaxLen = String(cfg.qwenMaxModelLen || 32768);
    const hemmingwayMaxLen = String(cfg.hemmingwayMaxModelLen || 32768);
    const qwenMem = String(cfg.qwenGpuMemFraction || 0.46);
    const hemmingwayMem = String(cfg.hemmingwayGpuMemFraction || 0.46);

    const remoteCmd = [
      'IFS= read -r TAILSCALE_AUTHKEY_QWEN',
      'IFS= read -r HEMMINGWAY_VLLM_API_KEY',
      'IFS= read -r QWEN_MODE_DAEMON_TOKEN',
      'export TAILSCALE_AUTHKEY_QWEN HEMMINGWAY_VLLM_API_KEY QWEN_MODE_DAEMON_TOKEN',
      'export QWEN_MODEL_NAME=' + JSON.stringify(modelName),
      'export QWEN_HF_MODEL=' + JSON.stringify(hfModel),
      'export QWEN_VLLM_PORT=' + JSON.stringify(port),
      'export QWEN_TAILSCALE_HOSTNAME=' + JSON.stringify(hostname),
      'export QWEN_VLLM_EXTRA_ARGS=' + JSON.stringify(extraVllm),
      'export HEMMINGWAY_VLLM_PORT=' + JSON.stringify(hemmingwayPort),
      'export QWEN_MODE_DAEMON_PORT=' + JSON.stringify(modePort),
      'export QWEN_INITIAL_MODE=' + JSON.stringify(initialMode),
      'export HEMMINGWAY_PREPULL_ON_WAKE=' + JSON.stringify(prepull),
      'export HEMMINGWAY_GCS_URI=' + JSON.stringify(hemmingwayGcs),
      'export QWEN_GCS_URI=' + JSON.stringify(qwenGcs),
      'export QWEN_MODE_DAEMON_PY=/content/qwen-mode-daemon.py',
      'export QWEN_G4_LAYOUT=' + JSON.stringify(layout),
      'export QWEN_QUANTIZATION=' + JSON.stringify(qwenQuant),
      'export HEMMINGWAY_QUANTIZATION=' + JSON.stringify(hemmingwayQuant),
      'export QWEN_MAX_MODEL_LEN=' + JSON.stringify(qwenMaxLen),
      'export HEMMINGWAY_MAX_MODEL_LEN=' + JSON.stringify(hemmingwayMaxLen),
      'export QWEN_GPU_MEM_FRACTION=' + JSON.stringify(qwenMem),
      'export HEMMINGWAY_GPU_MEM_FRACTION=' + JSON.stringify(hemmingwayMem),
      'bash ' + remoteScript
    ].join('; ');

    await runCli(['ssh', '-s', sessionName, '--', 'bash', '-lc', remoteCmd], {
      timeout: Number(cfg.qwenBootstrapTimeoutMs) > 0 ? Number(cfg.qwenBootstrapTimeoutMs) : 900000,
      stdin: authKey + '\n' + hemmingwayKey + '\n' + modeToken + '\n'
    });

    return {
      ok: true,
      backend: 'colab',
      sessionName: sessionName,
      hostname: hostname,
      gpu: assignedGpu,
      layout: layout
    };
  }

  async function stop() {
    await runCli(['stop', '-s', sessionName], { timeout: 120000 });
    return { ok: true, backend: 'colab', stopped: true };
  }

  async function listSessions() {
    const result = await runCli(['sessions'], { timeout: 30000 });
    return String((result && result.stdout) || '');
  }

  return {
    name: 'colab',
    provision: provision,
    stop: stop,
    listSessions: listSessions
  };
}

function createGcpSpotBackend(deps) {
  const d = deps || {};
  const injected = d.gcpSpotBackend || null;

  async function provision() {
    if (injected && typeof injected.provision === 'function') return injected.provision();
    const err = new Error('gcp_spot_not_configured');
    err.status = 501;
    throw err;
  }

  async function stop() {
    if (injected && typeof injected.stop === 'function') return injected.stop();
    const err = new Error('gcp_spot_not_configured');
    err.status = 501;
    throw err;
  }

  return {
    name: 'gcp_spot',
    provision: provision,
    stop: stop
  };
}

function createQwenProvisioner(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const backends = {
    colab: (d.backends && d.backends.colab) || createColabBackend(d),
    gcp_spot: (d.backends && d.backends.gcp_spot) || createGcpSpotBackend(d)
  };

  function resolveBackendName() {
    const raw = String(cfg.qwenBackend || 'colab').trim().toLowerCase();
    return raw === 'gcp_spot' ? 'gcp_spot' : 'colab';
  }

  function getBackend() {
    return backends[resolveBackendName()];
  }

  async function provision() {
    return getBackend().provision();
  }

  async function stop() {
    return getBackend().stop();
  }

  async function listSessions() {
    const backend = getBackend();
    if (backend && typeof backend.listSessions === 'function') return backend.listSessions();
    return '';
  }

  return {
    resolveBackendName: resolveBackendName,
    getBackend: getBackend,
    provision: provision,
    stop: stop,
    listSessions: listSessions,
    firstTailscaleIpv4: firstTailscaleIpv4,
    redactSecrets: redactSecrets
  };
}

module.exports = {
  createQwenProvisioner: createQwenProvisioner,
  createColabBackend: createColabBackend,
  createGcpSpotBackend: createGcpSpotBackend,
  firstTailscaleIpv4: firstTailscaleIpv4,
  redactSecrets: redactSecrets,
  defaultExecFile: defaultExecFile,
  prepareColabCliSpawn: prepareColabCliSpawn,
  sanitizeColabCliFailure: sanitizeColabCliFailure,
  parseGpuFallbacks: parseGpuFallbacks,
  gpuFitsCoresident: gpuFitsCoresident,
  isCapacityError: isCapacityError
};
