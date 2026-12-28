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
  buildHyperdiskInsertPayload,
  isCapacityError,
  parseFallbackZones,
  DEFAULT_FALLBACK_ZONES
} = require('./gpu_lifecycle.js');

const TOKEN = 'edge-tok-d079-gpu-failover';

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

function jsonRes(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function capacityBody(code) {
  return {
    error: {
      code: 503,
      message: code,
      errors: [{ reason: code, message: code }]
    }
  };
}

describe('D-080 (Jira D-079 / AR-77) GPU Spot to On-Demand failover', function () {
  it('records ADR D-080 without overwriting D-078 or D-079', function () {
    const log = fs.readFileSync(path.join(__dirname, '..', '.okf', 'decision-log.md'), 'utf8');
    assert.ok(log.indexOf('### D-078 —') !== -1);
    assert.ok(log.indexOf('### D-079 (Jira D-078 / AR-71: Hemmingway-1.5 Writer & Humanizer Stack)') !== -1);
    assert.ok(log.indexOf('### D-080 (Jira D-079 / AR-77)') !== -1);
    const req = fs.readFileSync(path.join(__dirname, '..', '.okf', 'requirements', 'd079-multi-region-spot-ondemand-gpu-failover.yaml'), 'utf8');
    assert.ok(req.indexOf('heroic-grove-515423-t1') !== -1);
    assert.ok(req.indexOf('hyperdisk-balanced') !== -1);
    assert.ok(req.indexOf('machineImages') !== -1);
    assert.ok(req.indexOf('|---') === -1);
    assert.ok(req.indexOf('europe-west2-a') === -1);
    assert.ok(req.indexOf('europe-north1-c') !== -1);
    assert.strictEqual(DEFAULT_FALLBACK_ZONES.length, 11);
    assert.strictEqual(DEFAULT_FALLBACK_ZONES.indexOf('europe-west2-a'), -1);
    assert.ok(DEFAULT_FALLBACK_ZONES.indexOf('europe-west1-d') !== -1);
    assert.ok(DEFAULT_FALLBACK_ZONES.indexOf('europe-north1-c') !== -1);
    const envExample = fs.readFileSync(path.join(__dirname, '..', 'infra', 'claw-vm', 'env', 'abby-reef.env.example'), 'utf8');
    assert.ok(envExample.indexOf('europe-west2-a') === -1);
    assert.ok(envExample.indexOf('COMFY_FALLBACK_ZONES=europe-west1-d,europe-west1-c,europe-west1-b,europe-west2-b,europe-west2-c,europe-north1-a,europe-north1-b,europe-north1-c,europe-west8-b,europe-west8-c,europe-west10-b') !== -1);
    const lifeSrc = fs.readFileSync(path.join(__dirname, 'gpu_lifecycle.js'), 'utf8');
    assert.ok(lifeSrc.indexOf('machineImages') === -1);
    assert.ok(lifeSrc.indexOf('mayaguideme-codebabe') === -1);
    assert.ok(lifeSrc.indexOf('metadata.google.internal') !== -1);
    const snap = fs.readFileSync(path.join(__dirname, '..', 'ops', 'refresh-gpu-snapshots.sh'), 'utf8');
    assert.ok(snap.indexOf('--storage-location=eu') !== -1 || snap.indexOf('storageLocations') !== -1);
    assert.ok(snap.indexOf('comfy-render-golden-snap') !== -1);
    assert.ok(snap.indexOf('machineImages') === -1);
    assert.ok(snap.indexOf('heroic-grove-515423-t1') !== -1);
  });

  it('builds a Hyperdisk Balanced insert payload from an EU Standard Disk Snapshot and never uses machineImages', function () {
    const payload = buildHyperdiskInsertPayload({
      project: 'heroic-grove-515423-t1',
      zone: 'europe-west1-d',
      name: 'comfy-render-1',
      billingTier: 'SPOT',
      bootSnapshot: 'comfy-render-golden-snap-boot-1',
      dataSnapshots: ['comfy-render-golden-snap-data-1'],
      network: 'global/networks/default',
      subnetName: 'default'
    });
    assert.strictEqual(payload.machineType, 'zones/europe-west1-d/machineTypes/g4-standard-48');
    assert.strictEqual(payload.scheduling.provisioningModel, 'SPOT');
    assert.strictEqual(payload.scheduling.instanceTerminationAction, 'STOP');
    assert.strictEqual(payload.disks[0].initializeParams.diskType, 'zones/europe-west1-d/diskTypes/hyperdisk-balanced');
    assert.strictEqual(payload.disks[0].initializeParams.sourceSnapshot, 'projects/heroic-grove-515423-t1/global/snapshots/comfy-render-golden-snap-boot-1');
    assert.strictEqual(payload.disks[1].initializeParams.sourceSnapshot, 'projects/heroic-grove-515423-t1/global/snapshots/comfy-render-golden-snap-data-1');
    assert.strictEqual(payload.networkInterfaces[0].subnetwork, 'projects/heroic-grove-515423-t1/regions/europe-west1/subnetworks/default');
    const encoded = JSON.stringify(payload);
    assert.ok(encoded.indexOf('machineImages') === -1);
    assert.ok(encoded.indexOf('hyperdisk-balanced') !== -1);
    const od = buildHyperdiskInsertPayload({
      project: 'heroic-grove-515423-t1',
      zone: 'europe-west2-b',
      name: 'comfy-render-1-od',
      billingTier: 'STANDARD_ON_DEMAND',
      bootSnapshot: 'comfy-render-golden-snap-boot-1'
    });
    assert.strictEqual(od.scheduling.provisioningModel, 'STANDARD');
    assert.strictEqual(od.scheduling.automaticRestart, false);
    assert.strictEqual(od.scheduling.onHostMaintenance, 'TERMINATE');
    assert.deepStrictEqual(parseFallbackZones(''), DEFAULT_FALLBACK_ZONES);
    assert.strictEqual(isCapacityError(503, capacityBody('ZONE_RESOURCE_POOL_EXHAUSTED')), true);
    assert.strictEqual(isCapacityError(503, capacityBody('ZONE_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS')), true);
    assert.strictEqual(isCapacityError(503, { error: 'backend' }), false);
  });

  it('fails over Spot zone to zone on ZONE_RESOURCE_POOL_EXHAUSTED and adopts a running VM without launching a second', async function () {
    const instances = {
      'europe-west1-b/comfy-render-1': {
        name: 'comfy-render-1',
        status: 'TERMINATED',
        scheduling: { provisioningModel: 'SPOT' },
        networkInterfaces: [{ networkIP: '10.0.0.8' }]
      }
    };
    const starts = [];
    const inserts = [];
    const sse = [];
    const life = createGpuLifecycle({
      cfg: {
        comfyRenderUrl: '',
        gcpMetadataTokenUrl: 'http://metadata.test/token',
        gcpComputeBase: 'http://compute.test/compute/v1',
        gpuIdlePollMs: 60000,
        gcpTimeoutMs: 1500,
        comfyFallbackZones: 'europe-west1-b,europe-west1-d,europe-west1-c',
        comfyAllowOndemandFallback: true,
        comfyGoldenSnapshotPrefix: 'comfy-render-golden-snap'
      },
      emitSseEvent: function (name, data) { sse.push({ name: name, data: data }); },
      fetchFn: async function (url, opts) {
        const href = String(url);
        if (href.indexOf('/token') !== -1) {
          return { ok: true, status: 200, json: async function () { return { access_token: 'tok', expires_in: 3600 }; } };
        }
        if (href.indexOf('/global/snapshots') !== -1) {
          return {
            ok: true,
            status: 200,
            json: async function () {
              return {
                items: [{
                  name: 'comfy-render-golden-snap-boot-1',
                  status: 'READY',
                  creationTimestamp: '2026-12-28T12:00:00.000Z'
                }]
              };
            }
          };
        }
        const parsed = new URL(href);
        const instMatch = parsed.pathname.match(/\/zones\/([^/]+)\/instances(?:\/([^/]+))?(?:\/(start|stop))?$/);
        const zone = instMatch ? decodeURIComponent(instMatch[1]) : '';
        const name = instMatch && instMatch[2] ? decodeURIComponent(instMatch[2]) : '';
        const action = instMatch ? instMatch[3] : '';
        const key = zone + '/' + name;
        if ((opts && opts.method) === 'GET' && name) {
          const inst = instances[key];
          if (!inst) return { ok: false, status: 404, json: async function () { return { error: 'not_found' }; } };
          return { ok: true, status: 200, json: async function () { return inst; } };
        }
        if (action === 'start') {
          starts.push(key);
          if (zone === 'europe-west1-b') {
            return { ok: false, status: 503, json: async function () { return capacityBody('ZONE_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS'); } };
          }
          if (instances[key]) {
            instances[key].status = 'RUNNING';
            return { ok: true, status: 200, json: async function () { return { name: 'op-start' }; } };
          }
          return { ok: false, status: 404, json: async function () { return { error: 'not_found' }; } };
        }
        if ((opts && opts.method) === 'POST' && !name) {
          const body = JSON.parse((opts && opts.body) || '{}');
          inserts.push({ zone: zone, body: body });
          if (zone === 'europe-west1-d') {
            instances[zone + '/' + body.name] = {
              name: body.name,
              status: 'RUNNING',
              scheduling: body.scheduling,
              networkInterfaces: [{ networkIP: '10.0.0.9' }]
            };
            return { ok: true, status: 200, json: async function () { return { name: 'op-insert' }; } };
          }
          return { ok: false, status: 503, json: async function () { return capacityBody('ZONE_RESOURCE_POOL_EXHAUSTED'); } };
        }
        return { ok: false, status: 404, json: async function () { return {}; } };
      }
    });
    life.stop();
    const started = await life.startVmIdempotent();
    assert.strictEqual(started.started, true);
    assert.ok(starts.indexOf('europe-west1-b/comfy-render-1') !== -1);
    assert.ok(inserts.some(function (item) { return item.zone === 'europe-west1-d' && item.body.name === 'comfy-render-1'; }));
    const snap = life.snapshot();
    assert.strictEqual(snap.activeZone, 'europe-west1-d');
    assert.strictEqual(snap.activeInstanceName, 'comfy-render-1');
    assert.strictEqual(snap.billingTier, 'SPOT');
    assert.ok(sse.some(function (ev) {
      return ev.name === 'WAKING_GPU' && ev.data && ev.data.zone === 'europe-west1-b' && ev.data.billingTier === 'SPOT';
    }));
    const insertPayload = inserts.filter(function (item) { return item.zone === 'europe-west1-d'; })[0].body;
    assert.strictEqual(insertPayload.disks[0].initializeParams.diskType, 'zones/europe-west1-d/diskTypes/hyperdisk-balanced');
    assert.ok(JSON.stringify(insertPayload).indexOf('machineImages') === -1);

    const startsBefore = starts.length;
    const insertsBefore = inserts.length;
    const adopted = await life.startVmIdempotent();
    assert.strictEqual(adopted.adopted, true);
    assert.strictEqual(starts.length, startsBefore);
    assert.strictEqual(inserts.length, insertsBefore);
    const liveCount = Object.keys(instances).filter(function (key) {
      return instances[key].status === 'RUNNING';
    }).length;
    assert.strictEqual(liveCount, 1);
  });

  it('falls back to Standard On-Demand when every Spot zone is exhausted and honours COMFY_ALLOW_ONDEMAND_FALLBACK=false', async function () {
    function makeLife(allowOd, instances, inserts) {
      return createGpuLifecycle({
        cfg: {
          comfyRenderUrl: '',
          gcpMetadataTokenUrl: 'http://metadata.test/token',
          gcpComputeBase: 'http://compute.test/compute/v1',
          gpuIdlePollMs: 60000,
          gcpTimeoutMs: 1500,
          comfyFallbackZones: 'europe-west1-b,europe-west1-d',
          comfyAllowOndemandFallback: allowOd,
          comfyGoldenSnapshotPrefix: 'comfy-render-golden-snap'
        },
        fetchFn: async function (url, opts) {
          const href = String(url);
          if (href.indexOf('/token') !== -1) {
            return { ok: true, status: 200, json: async function () { return { access_token: 'tok', expires_in: 3600 }; } };
          }
          if (href.indexOf('/global/snapshots') !== -1) {
            return {
              ok: true,
              status: 200,
              json: async function () {
                return { items: [{ name: 'comfy-render-golden-snap-boot-1', status: 'READY', creationTimestamp: '2026-12-28T12:00:00.000Z' }] };
              }
            };
          }
          const parsed = new URL(href);
          const instMatch = parsed.pathname.match(/\/zones\/([^/]+)\/instances(?:\/([^/]+))?(?:\/(start|stop))?$/);
          const zone = instMatch ? decodeURIComponent(instMatch[1]) : '';
          const name = instMatch && instMatch[2] ? decodeURIComponent(instMatch[2]) : '';
          const action = instMatch ? instMatch[3] : '';
          const key = zone + '/' + name;
          if ((opts && opts.method) === 'GET' && name) {
            const inst = instances[key];
            if (!inst) return { ok: false, status: 404, json: async function () { return {}; } };
            return { ok: true, status: 200, json: async function () { return inst; } };
          }
          if (action === 'start') {
            return { ok: false, status: 503, json: async function () { return capacityBody('ZONE_RESOURCE_POOL_EXHAUSTED'); } };
          }
          if ((opts && opts.method) === 'POST' && !name) {
            const body = JSON.parse((opts && opts.body) || '{}');
            inserts.push({ zone: zone, body: body });
            if (body.scheduling && body.scheduling.provisioningModel === 'STANDARD' && zone === 'europe-west1-d') {
              instances[zone + '/' + body.name] = {
                name: body.name,
                status: 'RUNNING',
                scheduling: body.scheduling,
                networkInterfaces: [{ networkIP: '10.0.0.11' }]
              };
              return { ok: true, status: 200, json: async function () { return { name: 'op-od' }; } };
            }
            return { ok: false, status: 503, json: async function () { return capacityBody('RESOURCE_POOL_EXHAUSTED'); } };
          }
          return { ok: false, status: 404, json: async function () { return {}; } };
        }
      });
    }

    const instances = {
      'europe-west1-b/comfy-render-1': { name: 'comfy-render-1', status: 'TERMINATED', scheduling: { provisioningModel: 'SPOT' } }
    };
    const inserts = [];
    const life = makeLife(true, instances, inserts);
    life.stop();
    await life.startVmIdempotent();
    const snap = life.snapshot();
    assert.strictEqual(snap.billingTier, 'STANDARD_ON_DEMAND');
    assert.strictEqual(snap.activeInstanceName, 'comfy-render-1-od');
    assert.strictEqual(snap.activeZone, 'europe-west1-d');
    assert.ok(inserts.some(function (item) {
      return item.body.name === 'comfy-render-1-od' && item.body.scheduling.provisioningModel === 'STANDARD';
    }));

    const blockedInserts = [];
    const blocked = makeLife(false, {
      'europe-west1-b/comfy-render-1': { name: 'comfy-render-1', status: 'TERMINATED', scheduling: { provisioningModel: 'SPOT' } }
    }, blockedInserts);
    blocked.stop();
    await assert.rejects(function () { return blocked.startVmIdempotent(); }, function (err) {
      assert.ok(err.capacity || err.status === 503);
      return true;
    });
    assert.ok(!blockedInserts.some(function (item) { return item.body.name === 'comfy-render-1-od'; }));
  });
});

describe('D-080 SSE, network status, and /ARC01 Network tab', function () {
  let mock;
  let app;
  let baseUrl;
  const instances = {
    'europe-west1-b/comfy-render-1': {
      name: 'comfy-render-1',
      status: 'TERMINATED',
      scheduling: { provisioningModel: 'SPOT' }
    }
  };
  let comfyOnline = false;

  before(async function () {
    mock = http.createServer(function (req, res) {
      const chunks = [];
      req.on('data', function (c) { chunks.push(c); });
      req.on('end', function () {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsedUrl = new URL(req.url, 'http://127.0.0.1');
        if (parsedUrl.pathname === '/token') {
          jsonRes(res, 200, { access_token: 'ya29.test-token-not-logged', expires_in: 3600 });
          return;
        }
        if (parsedUrl.pathname.indexOf('/global/snapshots') !== -1) {
          jsonRes(res, 200, {
            items: [{ name: 'comfy-render-golden-snap-boot-1', status: 'READY', creationTimestamp: '2026-12-28T12:00:00.000Z' }]
          });
          return;
        }
        if (parsedUrl.pathname.indexOf('/compute/v1/projects/') === 0) {
          const instMatch = parsedUrl.pathname.match(/\/zones\/([^/]+)\/instances(?:\/([^/]+))?(?:\/(start|stop))?$/);
          const zone = instMatch ? decodeURIComponent(instMatch[1]) : '';
          const name = instMatch && instMatch[2] ? decodeURIComponent(instMatch[2]) : '';
          const action = instMatch ? instMatch[3] : '';
          const key = zone + '/' + name;
          if (req.method === 'GET' && name) {
            if (!instances[key]) {
              jsonRes(res, 404, { error: 'not_found' });
              return;
            }
            jsonRes(res, 200, instances[key]);
            return;
          }
          if (action === 'start') {
            jsonRes(res, 503, capacityBody('ZONE_RESOURCE_POOL_EXHAUSTED'));
            return;
          }
          if (req.method === 'POST' && !name) {
            const body = JSON.parse(raw || '{}');
            if (zone !== 'europe-west1-d') {
              jsonRes(res, 503, capacityBody('ZONE_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS'));
              return;
            }
            instances[zone + '/' + body.name] = {
              name: body.name,
              status: 'RUNNING',
              scheduling: body.scheduling,
              networkInterfaces: [{ networkIP: '10.0.0.21' }]
            };
            comfyOnline = true;
            jsonRes(res, 200, { name: 'op-insert' });
            return;
          }
          if (action === 'stop') {
            if (instances[key]) instances[key].status = 'TERMINATED';
            comfyOnline = false;
            jsonRes(res, 200, { name: 'op-stop' });
            return;
          }
        }
        if (parsedUrl.pathname === '/api/system_stats') {
          if (!comfyOnline) {
            jsonRes(res, 503, { error: 'down' });
            return;
          }
          jsonRes(res, 200, { devices: [{ name: 'NVIDIA RTX PRO 6000' }] });
          return;
        }
        if (parsedUrl.pathname === '/api/queue') {
          jsonRes(res, 200, { queue_running: [], queue_pending: [] });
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
      gpuIdleCooldownMs: 60000,
      gpuIdlePollMs: 60000,
      comfyFallbackZones: 'europe-west1-b,europe-west1-d',
      comfyAllowOndemandFallback: true,
      surrealRpcUrl: origin + '/rpc',
      quietLogs: true,
      tailscaleStatusFn: async function () {
        return {
          Self: { HostName: 'claw-vm', TailscaleIPs: ['100.64.0.1'], Online: true },
          Peer: {
            comfy: { HostName: 'comfy-render-1', TailscaleIPs: ['100.69.169.101'], Online: comfyOnline }
          }
        };
      },
      networkTcpProbeFn: async function () { return true; },
      caddyHealthUrl: origin + '/api/system_stats'
    });
    baseUrl = 'http://127.0.0.1:' + (await listenEphemeral(app.server));
  });

  after(async function () {
    if (app && app.server) await closeServer(app.server);
    if (mock) await closeServer(mock);
  });

  it('emits WAKING_GPU zone and billingTier events and exposes runtime state on status routes and /ARC01', async function () {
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
        if (sseBuf.indexOf('STANDARD_ON_DEMAND') !== -1 || sseBuf.indexOf('europe-west1-d') !== -1) break;
      }
      try { reader.cancel(); } catch (e) {}
    })();

    const wake = await fetch(baseUrl + '/abby-edge/api/render/wake', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'd079-wake' })
    });
    assert.strictEqual(wake.status, 200);
    await ssePump;
    assert.ok(sseBuf.indexOf('WAKING_GPU') !== -1);
    assert.ok(sseBuf.indexOf('europe-west1-d') !== -1 || sseBuf.indexOf('SPOT') !== -1);

    const net = await fetch(baseUrl + '/abby-edge/api/network/status', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(net.status, 200);
    const netJson = await net.json();
    assert.ok(netJson.activeZone);
    assert.ok(netJson.activeInstanceName);
    assert.ok(netJson.billingTier === 'SPOT' || netJson.billingTier === 'STANDARD_ON_DEMAND');

    const health = await fetch(baseUrl + '/health', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    const healthJson = await health.json();
    assert.ok(healthJson.activeZone);
    assert.ok(healthJson.billingTier);

    const writer = await fetch(baseUrl + '/v1/writer/status', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(writer.status, 200);
    const writerJson = await writer.json();
    assert.ok(writerJson.activeZone);
    assert.ok(writerJson.billingTier);

    const html = buildConsoleHtml({ mountPrefix: '/abby-edge', manifestHref: '/abby-edge/ARC01/manifest.json' });
    assert.ok(html.indexOf('id="gpuActiveZoneCaption"') !== -1);
    assert.ok(html.indexOf('id="gpuActiveInstanceCaption"') !== -1);
    assert.ok(html.indexOf('id="gpuBillingTierBadge"') !== -1);
    assert.ok(html.indexOf('Standard On-Demand fallback is active') !== -1);
    assert.ok(html.indexOf('Active zone:') !== -1);
    assert.ok(html.indexOf('function comfyPowerNode') !== -1);
    assert.ok(html.indexOf('node.gcp_status') !== -1);
    assert.ok(html.indexOf('node.lifecycle_state') !== -1);
    assert.ok(html.indexOf('services.gcp_status') !== -1);
    assert.ok(html.indexOf('gpu.gcp_status') !== -1);
    assert.ok(html.indexOf('gpu.lifecycle_state') !== -1);
    const powerStart = html.indexOf('function comfyPowerNode');
    const powerEnd = html.indexOf('async function refreshGpuPower');
    assert.ok(powerStart !== -1);
    assert.ok(powerEnd > powerStart);
    const powerSrc = html.slice(powerStart, powerEnd);
    const badge = { textContent: 'GCP UNKNOWN' };
    const caption = { textContent: 'Lifecycle: UNKNOWN' };
    const els = {
      gpuPowerBadge: badge,
      gpuLifecycleCaption: caption,
      gpuActiveZoneCaption: { textContent: '' },
      gpuActiveInstanceCaption: { textContent: '' },
      gpuBillingTierBadge: { textContent: '', className: 'badge' },
      gpuOnDemandBanner: { classList: { remove: function () {}, add: function () {} } },
      gpuCooldownCaption: { textContent: '' }
    };
    const renderGpuPower = new Function('$', powerSrc + '\nreturn renderGpuPower;')(function (id) { return els[id]; });
    renderGpuPower({
      activeZone: 'europe-north1-c',
      activeInstanceName: 'comfy-render-1',
      billingTier: 'SPOT',
      nodes: [{
        hostname: 'comfy-render-1',
        gcp_status: 'TERMINATED',
        lifecycle_state: 'STOPPED',
        services: { gcp_status: 'TERMINATED' }
      }]
    });
    assert.strictEqual(badge.textContent, 'GCP TERMINATED');
    assert.strictEqual(caption.textContent, 'Lifecycle: STOPPED');
    renderGpuPower({
      gcp_status: 'RUNNING',
      lifecycle_state: 'ONLINE'
    });
    assert.strictEqual(badge.textContent, 'GCP RUNNING');
    assert.strictEqual(caption.textContent, 'Lifecycle: ONLINE');
    assert.strictEqual(html.indexOf('<table'), -1);
    assert.strictEqual(html.indexOf('display:grid'), -1);
    assert.strictEqual(html.indexOf('display: grid'), -1);
    assert.strictEqual(html.indexOf('inline-grid'), -1);
  });
});
