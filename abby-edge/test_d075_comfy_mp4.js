'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const { createEdgeApp } = require('./server.js');
const { collectMediaFromOutputs } = require('./comfy_render.js');

const TOKEN = 'edge-tok-d075-comfy-mp4';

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

describe('D-075 workflow templates and MP4 collector', function () {
  it('wires CreateVideo to SaveVideo mp4/h264 and drops T2V SaveImage', function () {
    const t2v = JSON.parse(fs.readFileSync(path.join(__dirname, 'workflows', 'wan22_t2v_14b_fp16.json'), 'utf8'));
    const i2v = JSON.parse(fs.readFileSync(path.join(__dirname, 'workflows', 'wan22_i2v_14b_fp16.json'), 'utf8'));
    assert.strictEqual(t2v['12'].class_type, 'VAEDecode');
    assert.strictEqual(t2v['13'].class_type, 'CreateVideo');
    assert.strictEqual(t2v['13'].inputs.fps, 16);
    assert.deepStrictEqual(t2v['13'].inputs.images, ['12', 0]);
    assert.strictEqual(t2v['14'].class_type, 'SaveVideo');
    assert.strictEqual(t2v['14'].inputs.format, 'mp4');
    assert.strictEqual(t2v['14'].inputs.codec, 'h264');
    assert.strictEqual(t2v['14'].inputs.filename_prefix, 'wan22_t2v');
    assert.strictEqual(t2v['15'], undefined);
    Object.keys(t2v).forEach(function (id) {
      assert.notStrictEqual(t2v[id].class_type, 'SaveImage');
    });
    assert.strictEqual(i2v['13'].class_type, 'VAEDecode');
    assert.strictEqual(i2v['14'].class_type, 'CreateVideo');
    assert.strictEqual(i2v['14'].inputs.fps, 16);
    assert.strictEqual(i2v['15'].class_type, 'SaveVideo');
    assert.strictEqual(i2v['15'].inputs.format, 'mp4');
    assert.strictEqual(i2v['15'].inputs.codec, 'h264');
    assert.strictEqual(i2v['15'].inputs.filename_prefix, 'wan22_i2v');
  });

  it('extracts mp4 assets from both videos and images arrays', function () {
    const fromVideos = collectMediaFromOutputs({
      '14': { videos: [{ filename: 'wan22_t2v_00001.mp4', subfolder: '', type: 'output' }] }
    });
    assert.strictEqual(fromVideos.length, 1);
    assert.strictEqual(fromVideos[0].filename, 'wan22_t2v_00001.mp4');

    const fromImages = collectMediaFromOutputs({
      '14': {
        images: [
          { filename: 'wan22_t2v_00001_.png', subfolder: '', type: 'output' },
          { filename: 'wan22_t2v_00002.mp4', subfolder: '', type: 'output' }
        ]
      }
    });
    assert.strictEqual(fromImages.length, 1);
    assert.strictEqual(fromImages[0].filename, 'wan22_t2v_00002.mp4');
  });
});

describe('D-075 ComfyUI /api routes and Studio MP4 job', function () {
  let mock;
  let app;
  let baseUrl;
  const seen = [];
  const jobs = {};

  before(async function () {
    mock = http.createServer(function (req, res) {
      const chunks = [];
      req.on('data', function (c) { chunks.push(c); });
      req.on('end', function () {
        const raw = Buffer.concat(chunks);
        const parsedUrl = new URL(req.url, 'http://127.0.0.1');
        seen.push(parsedUrl.pathname);
        if (parsedUrl.pathname === '/api/system_stats') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ devices: [{ name: 'NVIDIA RTX PRO 6000', vram_total: 1, vram_free: 1 }] }));
          return;
        }
        if (parsedUrl.pathname === '/api/queue') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
          return;
        }
        if (parsedUrl.pathname === '/api/prompt' && req.method === 'POST') {
          jobs['wan-d075-1'] = {
            status: { status_str: 'success', completed: true },
            outputs: {
              '14': { images: [{ filename: 'wan22_t2v_00001.mp4', subfolder: '', type: 'output' }] }
            }
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ prompt_id: 'wan-d075-1' }));
          return;
        }
        if (parsedUrl.pathname === '/api/history/wan-d075-1') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ 'wan-d075-1': jobs['wan-d075-1'] }));
          return;
        }
        if (parsedUrl.pathname === '/api/view') {
          res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': 8 });
          res.end(Buffer.from('mp4d075!'));
          return;
        }
        if (parsedUrl.pathname === '/rpc') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 1, result: [{ status: 'OK', result: null }, { status: 'OK', result: [{ id: 'adhesive_token:d075' }] }] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    const upPort = await listenEphemeral(mock);
    app = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      comfyRenderUrl: 'http://127.0.0.1:' + upPort,
      surrealRpcUrl: 'http://127.0.0.1:' + upPort + '/rpc',
      surrealPass: 'surreal-p',
      quietLogs: true
    });
    const edgePort = await listenEphemeral(app.server);
    baseUrl = 'http://127.0.0.1:' + edgePort;
  });

  after(async function () {
    if (app && app.server) await closeServer(app.server);
    if (mock) await closeServer(mock);
  });

  it('calls prefixed ComfyUI /api routes and returns the MP4 job media', async function () {
    const render = await fetch(baseUrl + '/api/render/command', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'render',
        payload: { mode: 't2v', preset: 'draft', prompt: 'paper boat drifting' }
      })
    });
    assert.strictEqual(render.status, 200);
    const renderJson = await render.json();
    const job = await fetch(baseUrl + '/api/render/jobs/' + encodeURIComponent(renderJson.prompt_id), {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    const jobJson = await job.json();
    assert.strictEqual(jobJson.state, 'completed');
    assert.strictEqual(jobJson.media[0].filename, 'wan22_t2v_00001.mp4');
    assert.ok(jobJson.media[0].url.indexOf('/api/render/media?') !== -1);
    assert.ok(seen.indexOf('/api/prompt') !== -1);
    assert.ok(seen.indexOf('/api/history/wan-d075-1') !== -1);
    assert.ok(seen.indexOf('/api/system_stats') !== -1 || seen.indexOf('/api/queue') !== -1);
    assert.strictEqual(seen.indexOf('/prompt'), -1);
    assert.strictEqual(seen.indexOf('/history/wan-d075-1'), -1);
  });
});
