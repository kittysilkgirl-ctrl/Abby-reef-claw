'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_COLAB_CLI_HOME = '/var/lib/abby-edge/colab-home';
const DEFAULT_PYTHON_KEYRING_BACKEND = 'keyrings.alt.file.PlaintextKeyring';
const TRACEBACK_RE = /Traceback \(most recent call last\)|File "[^"]+", line \d+|^\s*OSError:|^\s*\w+Error:/m;

function isRootHome(value) {
  const home = String(value || '').trim();
  return home === '/root' || home.indexOf('/root/') === 0;
}

function resolveColabCliHome(env, explicitHome) {
  const source = env && typeof env === 'object' ? env : {};
  const raw = String(explicitHome || source.COLAB_CLI_HOME || DEFAULT_COLAB_CLI_HOME).trim();
  if (!raw || isRootHome(raw)) return DEFAULT_COLAB_CLI_HOME;
  return raw;
}

function colabCliConfigDir(colabHome) {
  return path.join(String(colabHome || DEFAULT_COLAB_CLI_HOME), '.config', 'colab-cli');
}

function ensureColabCliHome(colabHome, mkdirFn) {
  const home = resolveColabCliHome({ COLAB_CLI_HOME: colabHome }, colabHome);
  const configDir = colabCliConfigDir(home);
  const mkdir = typeof mkdirFn === 'function' ? mkdirFn : fs.mkdirSync;
  try {
    mkdir(configDir, { recursive: true });
    return { ok: true, home: home, configDir: configDir, xdgConfigHome: path.join(home, '.config') };
  } catch (err) {
    return {
      ok: false,
      home: home,
      configDir: configDir,
      error: 'colab_cli_home_unwritable',
      message: 'Colab CLI needs a writable home under /var/lib/abby-edge.',
      detail: String((err && err.code) || (err && err.message) || 'mkdir_failed')
    };
  }
}

function resolvePythonKeyringBackend(env, explicitBackend) {
  const source = env && typeof env === 'object' ? env : {};
  const raw = String(explicitBackend || source.PYTHON_KEYRING_BACKEND || DEFAULT_PYTHON_KEYRING_BACKEND).trim();
  return raw || DEFAULT_PYTHON_KEYRING_BACKEND;
}

function buildColabCliEnv(baseEnv, opts) {
  const options = opts || {};
  const source = baseEnv && typeof baseEnv === 'object' ? baseEnv : process.env;
  const env = Object.assign({}, source);
  const home = resolveColabCliHome(env, options.colabCliHome);
  env.HOME = home;
  env.XDG_CONFIG_HOME = path.join(home, '.config');
  env.COLAB_CLI_HOME = home;
  env.PYTHON_KEYRING_BACKEND = resolvePythonKeyringBackend(source, options.pythonKeyringBackend);
  return env;
}

function looksLikePythonTraceback(text) {
  return TRACEBACK_RE.test(String(text || ''));
}

function looksLikeColabCapacityFailure(text) {
  const raw = String(text || '');
  if (!raw) return false;
  if (/oauth|unauthori[sz]ed|sign[- ]?in|login required|credentials/i.test(raw) && !/\/tun\/m\/assign|capacity|no g4|tos not accepted/i.test(raw)) {
    return false;
  }
  return /\/tun\/m\/assign|capacity[_\s-]?unavailable|no g4|g4.*(unavailable|capacity|free)|http\s*503|\b503\b|tos not accepted|terms of service/i.test(raw);
}

function sanitizeColabCliFailure(input) {
  const src = input || {};
  const exitCode = src.exitCode !== undefined && src.exitCode !== null
    ? src.exitCode
    : (src.code !== undefined && src.code !== null && src.code !== 'ENOENT' ? src.code : null);
  const raw = String(src.stderr || src.message || src.stdout || '');
  if (looksLikeColabCapacityFailure(raw)) {
    return {
      ok: false,
      error: 'capacity_unavailable',
      message: 'capacity_unavailable',
      exitCode: exitCode === undefined ? null : exitCode
    };
  }
  const traceback = looksLikePythonTraceback(raw);
  const message = traceback || !raw
    ? 'Colab CLI failed while talking to colab-qwen-g4.'
    : raw.replace(/\s+/g, ' ').trim().slice(0, 240);
  return {
    ok: false,
    error: 'colab_cli_failed',
    message: message,
    exitCode: exitCode === undefined ? null : exitCode
  };
}

function prepareColabCliSpawn(opts) {
  const options = opts || {};
  const env = buildColabCliEnv(options.env || process.env, { colabCliHome: options.colabCliHome });
  const ensured = ensureColabCliHome(env.HOME, options.mkdirFn);
  if (!ensured.ok) {
    const err = new Error(ensured.message);
    err.status = 503;
    err.code = ensured.error;
    err.error = ensured.error;
    err.exitCode = null;
    err.structured = {
      ok: false,
      error: ensured.error,
      message: ensured.message,
      exitCode: null
    };
    return { ok: false, error: err, env: env };
  }
  return { ok: true, env: env, home: ensured.home, configDir: ensured.configDir };
}

module.exports = {
  DEFAULT_COLAB_CLI_HOME: DEFAULT_COLAB_CLI_HOME,
  DEFAULT_PYTHON_KEYRING_BACKEND: DEFAULT_PYTHON_KEYRING_BACKEND,
  resolveColabCliHome: resolveColabCliHome,
  resolvePythonKeyringBackend: resolvePythonKeyringBackend,
  colabCliConfigDir: colabCliConfigDir,
  ensureColabCliHome: ensureColabCliHome,
  buildColabCliEnv: buildColabCliEnv,
  looksLikePythonTraceback: looksLikePythonTraceback,
  looksLikeColabCapacityFailure: looksLikeColabCapacityFailure,
  sanitizeColabCliFailure: sanitizeColabCliFailure,
  prepareColabCliSpawn: prepareColabCliSpawn
};
