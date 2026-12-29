'use strict';

const { execFile } = require('child_process');
const net = require('net');

const DEFAULT_CACHE_MS = 20000;
const PING_CONCURRENCY = 4;
const PING_TIMEOUT = '2s';
const PROBE_TIMEOUT_MS = 2000;
const DEFAULT_CADDY_HEALTH_URL = 'http://127.0.0.1:2019/config/';
const DEFAULT_SURREAL_HEALTH_URL = 'http://127.0.0.1:8000/health';

function isoNow(nowFn) {
  return new Date(nowFn()).toISOString();
}

function firstIpv4(addrs) {
  const list = Array.isArray(addrs) ? addrs : [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = String(list[i] || '');
    const ip = raw.split('/')[0];
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return ip;
  }
  return list.length ? String(list[0]).split('/')[0] : '';
}

function nodeFromPeer(peer, isSelf) {
  const p = peer || {};
  const hostname = String(p.HostName || p.Hostinfo && p.Hostinfo.Hostname || p.DNSName || '');
  const dnsName = String(p.DNSName || '');
  const ips = p.TailscaleIPs || p.AllowedIPs || [];
  return {
    hostname: hostname.replace(/\.$/, '') || dnsName.replace(/\.$/, ''),
    dns_name: dnsName,
    tailscale_ip: firstIpv4(ips),
    os: String(p.OS || (p.Hostinfo && p.Hostinfo.OS) || ''),
    online: Boolean(p.Online),
    last_seen: p.LastSeen || p.LastHandshake || null,
    cur_addr: String(p.CurAddr || ''),
    relay: String(p.Relay || ''),
    is_self: Boolean(isSelf)
  };
}

function parseTailscaleStatus(raw) {
  const data = typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
  const nodes = [];
  if (data.Self) nodes.push(nodeFromPeer(data.Self, true));
  const peers = data.Peer && typeof data.Peer === 'object' ? data.Peer : {};
  Object.keys(peers).forEach(function (key) {
    nodes.push(nodeFromPeer(peers[key], false));
  });
  return nodes;
}

function parsePingOutput(text, nowIso) {
  const out = String(text || '');
  const checked_at = nowIso;
  if (/pong from/i.test(out)) {
    const rttMatch = out.match(/in\s+([0-9]+(?:\.[0-9]+)?)\s*ms/i);
    const derpMatch = out.match(/DERP\(([^)]+)\)/i);
    const rtt = rttMatch ? Number(rttMatch[1]) : null;
    if (derpMatch) {
      return {
        verified_up: true,
        rtt_ms: Number.isFinite(rtt) ? rtt : null,
        path: 'DERP(' + derpMatch[1] + ')',
        checked_at: checked_at
      };
    }
    return {
      verified_up: true,
      rtt_ms: Number.isFinite(rtt) ? rtt : null,
      path: 'direct',
      checked_at: checked_at
    };
  }
  return {
    verified_up: false,
    rtt_ms: null,
    path: 'unreachable',
    checked_at: checked_at
  };
}

function classifyNode(node) {
  const gcp = String((node.services && node.services.gcp_status) || node.gcp_status || '').toUpperCase();
  if (gcp === 'STAGING' || gcp === 'PROVISIONING' || gcp === 'STOPPING' || gcp === 'SUSPENDING' || gcp === 'REPAIRING') {
    return 'STARTING / STOPPING';
  }
  if (gcp === 'TERMINATED' || gcp === 'STOPPED' || gcp === 'SUSPENDED') {
    return 'DOWN';
  }
  const life = String(node.lifecycle_state || '');
  if (life === 'STARTING' || life === 'STOPPING') return 'STARTING / STOPPING';
  if (node.verified_up === true && String(node.path || '') === 'direct') return 'UP (Verified)';
  if (node.verified_up === true && String(node.path || '').indexOf('DERP(') === 0) return 'UP (Relayed)';
  if (node.verified_up === true) return 'UP (Verified)';
  if (node.verified_up === false) return 'DOWN';
  if (node.online && node.relay) return 'UP (Relayed)';
  if (node.online) return 'UP (Verified)';
  return 'DOWN';
}

function defaultExecFile(cmd, args, opts) {
  return new Promise(function (resolve) {
    execFile(cmd, args, Object.assign({ timeout: 8000, maxBuffer: 2 * 1024 * 1024 }, opts || {}), function (err, stdout, stderr) {
      resolve({
        ok: !err,
        code: err && err.code,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err ? String(err.message || err) : ''
      });
    });
  });
}

function tcpProbe(host, port, timeoutMs) {
  return new Promise(function (resolve) {
    const socket = net.connect({ host: host, port: port });
    let done = false;
    function finish(ok) {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch (e) {}
      resolve(Boolean(ok));
    }
    socket.setTimeout(timeoutMs || PROBE_TIMEOUT_MS);
    socket.on('connect', function () { finish(true); });
    socket.on('timeout', function () { finish(false); });
    socket.on('error', function () { finish(false); });
  });
}

async function mapPool(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  async function run() {
    while (next < items.length) {
      const idx = next;
      next += 1;
      out[idx] = await worker(items[idx], idx);
    }
  }
  const n = Math.max(1, Math.min(limit, items.length || 1));
  const runners = [];
  for (let i = 0; i < n; i += 1) runners.push(run());
  await Promise.all(runners);
  return out;
}

function hostnameKey(name) {
  return String(name || '').toLowerCase().replace(/\.$/, '').split('.')[0];
}

function createNetworkStatus(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const nowFn = typeof d.nowFn === 'function' ? d.nowFn : Date.now;
  const execFileFn = typeof d.execFileFn === 'function' ? d.execFileFn : defaultExecFile;
  const fetchFn = typeof d.fetchFn === 'function' ? d.fetchFn : fetch;
  const tcpProbeFn = typeof d.tcpProbeFn === 'function' ? d.tcpProbeFn : tcpProbe;
  const gpuLifecycle = d.gpuLifecycle || null;
  const cacheMs = Number(cfg.networkStatusCacheMs) > 0 ? Number(cfg.networkStatusCacheMs) : DEFAULT_CACHE_MS;
  const comfyUrl = String(cfg.comfyRenderUrl || '').replace(/\/+$/, '');
  const cachePort = Number(cfg.surrealCachePort || 8811);
  const historyPort = Number(cfg.surrealHistoryPort || 8812);
  const caddyUrl = String(cfg.caddyHealthUrl || DEFAULT_CADDY_HEALTH_URL);
  const surrealHealthUrl = String(cfg.surrealHealthUrl || DEFAULT_SURREAL_HEALTH_URL);

  let cache = { at: 0, verify: false, body: null };

  async function readTailscaleStatus() {
    if (typeof d.tailscaleStatusFn === 'function') {
      return parseTailscaleStatus(await d.tailscaleStatusFn());
    }
    const ran = await execFileFn('tailscale', ['status', '--json']);
    if (!ran.ok || !ran.stdout) {
      const err = new Error('tailscale_status_failed');
      err.status = 503;
      throw err;
    }
    return parseTailscaleStatus(ran.stdout);
  }

  async function pingNode(node) {
    const checked_at = isoNow(nowFn);
    if (node.is_self) {
      return { verified_up: true, rtt_ms: 0, path: 'direct', checked_at: checked_at };
    }
    if (!node.tailscale_ip) {
      return { verified_up: false, rtt_ms: null, path: 'unreachable', checked_at: checked_at };
    }
    if (typeof d.pingFn === 'function') {
      return Object.assign({ checked_at: checked_at }, await d.pingFn(node));
    }
    const ran = await execFileFn('tailscale', ['ping', '-c', '1', '--timeout=' + PING_TIMEOUT, node.tailscale_ip], { timeout: 4000 });
    return parsePingOutput((ran.stdout || '') + '\n' + (ran.stderr || ''), checked_at);
  }

  async function httpOk(url) {
    try {
      const res = await fetchFn(url, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        redirect: 'manual'
      });
      const status = res && res.status ? Number(res.status) : 0;
      const ok = Boolean(res && (res.ok || (status >= 200 && status < 300)));
      return { ok: ok, status: status };
    } catch (e) {
      return { ok: false, status: 0 };
    }
  }

  async function probeComfyServices() {
    const services = {
      comfy_system_stats: false,
      comfy_queue: false,
      gcp_status: 'UNKNOWN',
      queue_running: 0,
      queue_pending: 0
    };
    if (gpuLifecycle && typeof gpuLifecycle.refreshGcpStatus === 'function') {
      services.gcp_status = await gpuLifecycle.refreshGcpStatus();
    }
    const liveComfyUrl = (gpuLifecycle && typeof gpuLifecycle.getActiveComfyUrl === 'function')
      ? (gpuLifecycle.getActiveComfyUrl() || comfyUrl)
      : comfyUrl;
    if (!liveComfyUrl) return services;
    const stats = await httpOk(liveComfyUrl + '/api/system_stats');
    services.comfy_system_stats = stats.ok;
    try {
      const queueRes = await fetchFn(liveComfyUrl + '/api/queue', { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      services.comfy_queue = Boolean(queueRes && queueRes.ok);
      if (queueRes && queueRes.ok) {
        const queue = await queueRes.json();
        services.queue_running = Array.isArray(queue.queue_running) ? queue.queue_running.length : 0;
        services.queue_pending = Array.isArray(queue.queue_pending) ? queue.queue_pending.length : 0;
      }
    } catch (e) {
      services.comfy_queue = false;
    }
    return services;
  }

  async function probeClawServices() {
    const caddy = await httpOk(caddyUrl);
    const surrealHealth = await httpOk(surrealHealthUrl);
    // D-028: probe History (8812) before Cache (8811) when split ports are in use.
    const historyTcp = await tcpProbeFn('127.0.0.1', historyPort, PROBE_TIMEOUT_MS);
    const cacheTcp = await tcpProbeFn('127.0.0.1', cachePort, PROBE_TIMEOUT_MS);
    const healthOk = Boolean(surrealHealth.ok);
    return {
      abby_edge: true,
      caddy: Boolean(caddy.ok),
      surrealkv_cache_8811: Boolean(cacheTcp || healthOk),
      surrealkv_history_8812: Boolean(historyTcp || healthOk)
    };
  }

  async function buildStatus(verify) {
    const nodes = await readTailscaleStatus();
    const checkedAt = isoNow(nowFn);
    if (verify) {
      await mapPool(nodes, PING_CONCURRENCY, async function (node) {
        const ping = await pingNode(node);
        node.verified_up = ping.verified_up;
        node.rtt_ms = ping.rtt_ms;
        node.path = ping.path;
        node.checked_at = ping.checked_at;
        return node;
      });
    } else {
      nodes.forEach(function (node) {
        node.verified_up = node.is_self ? true : Boolean(node.online);
        node.rtt_ms = node.is_self ? 0 : null;
        node.path = node.is_self ? 'direct' : (node.relay ? ('DERP(' + node.relay + ')') : (node.online ? 'direct' : 'unreachable'));
        node.checked_at = checkedAt;
      });
    }

    const comfyServices = await probeComfyServices();
    const clawServices = await probeClawServices();
    let life = gpuLifecycle && typeof gpuLifecycle.snapshot === 'function' ? gpuLifecycle.snapshot() : {};
    const qwenSnap = typeof d.getQwenSnapshot === 'function' ? (d.getQwenSnapshot() || {}) : {};

    nodes.forEach(function (node) {
      const key = hostnameKey(node.hostname);
      if (key === 'comfy-render-1') {
        node.services = comfyServices;
        node.gcp_status = comfyServices.gcp_status;
        node.lifecycle_state = life.lifecycle_state;
        node.gpuMode = 'comfyui';
        node.role = 'comfyui-only';
        node.hemmingwayHealthy = false;
        node.cooldown_remaining_sec = life.cooldown_remaining_sec || 0;
        node.activeZone = life.activeZone || '';
        node.activeInstanceName = life.activeInstanceName || '';
        node.activeIp = life.activeIp || '';
        node.billingTier = life.billingTier || '';
      } else if (key === 'colab-qwen-g4') {
        node.activeMode = qwenSnap.activeMode || 'stopped';
        node.gpuMode = qwenSnap.activeMode || 'stopped';
        node.layout = qwenSnap.layout || 'coresident';
        node.qwenHealthy = Boolean(qwenSnap.qwenHealthy || (qwenSnap.healthy && qwenSnap.activeMode === 'qwen'));
        node.hemmingwayHealthy = Boolean(qwenSnap.hemmingwayHealthy || (qwenSnap.healthy && qwenSnap.activeMode === 'hemmingway'));
        node.alwaysOn = Boolean(qwenSnap.alwaysOn || qwenSnap.layout === 'coresident');
        node.lifecycle_state = qwenSnap.state || 'STOPPED';
        node.activeIp = qwenSnap.activeIp || node.tailscale_ip || '';
      } else if (key === 'claw-vm' || node.is_self) {
        node.services = clawServices;
      }
      node.classification = classifyNode(node);
    });

    const verifiedUp = nodes.filter(function (n) { return n.classification === 'UP (Verified)' || n.classification === 'UP (Relayed)'; }).length;
    const down = nodes.filter(function (n) { return n.classification === 'DOWN'; }).length;
    return {
      ok: true,
      verify: Boolean(verify),
      total_nodes: nodes.length,
      verified_up: verifiedUp,
      down: down,
      last_verified_at: checkedAt,
      activeZone: life.activeZone || '',
      activeInstanceName: life.activeInstanceName || '',
      activeIp: life.activeIp || '',
      billingTier: life.billingTier || '',
      nodes: nodes
    };
  }

  async function getStatus(opts) {
    const verify = Boolean(opts && opts.verify);
    const now = nowFn();
    if (cache.body && cache.verify === verify && (now - cache.at) < cacheMs) {
      return Object.assign({ cached: true }, cache.body);
    }
    const body = await buildStatus(verify);
    cache = { at: now, verify: verify, body: body };
    return Object.assign({ cached: false }, body);
  }

  function clearCache() {
    cache = { at: 0, verify: false, body: null };
  }

  return {
    getStatus: getStatus,
    clearCache: clearCache,
    parseTailscaleStatus: parseTailscaleStatus,
    parsePingOutput: parsePingOutput,
    classifyNode: classifyNode
  };
}

module.exports = {
  createNetworkStatus: createNetworkStatus,
  parseTailscaleStatus: parseTailscaleStatus,
  parsePingOutput: parsePingOutput,
  classifyNode: classifyNode,
  nodeFromPeer: nodeFromPeer,
  DEFAULT_CADDY_HEALTH_URL: DEFAULT_CADDY_HEALTH_URL,
  DEFAULT_SURREAL_HEALTH_URL: DEFAULT_SURREAL_HEALTH_URL
};
