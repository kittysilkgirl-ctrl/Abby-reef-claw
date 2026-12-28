'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const { createEdgeApp } = require('./server.js');
const { buildConsoleHtml } = require('./console_ui.js');
const {
  collectMediaFromOutputs,
  isStillName,
  mimeForFilename
} = require('./comfy_render.js');
const { presetFor } = require('./prompt_assist.js');

const TOKEN = 'edge-tok-d081-studio-image';
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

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

function graphHasClass(graph, classType) {
  return Object.keys(graph || {}).some(function (id) {
    return graph[id] && graph[id].class_type === classType;
  });
}

describe('D-081 Studio Image still workflow templates and collectors', function () {
  it('records ADR D-081 and keeps Image Draft on a SaveImage still graph', function () {
    const log = fs.readFileSync(path.join(__dirname, '..', '.okf', 'decision-log.md'), 'utf8');
    assert.ok(log.indexOf('### D-081 —') !== -1);
    assert.ok(log.indexOf('### D-080 (Jira D-079 / AR-77)') !== -1);
    assert.ok(log.indexOf('wan22_t2i_14b_fp16') !== -1);

    const t2i = JSON.parse(fs.readFileSync(path.join(__dirname, 'workflows', 'wan22_t2i_14b_fp16.json'), 'utf8'));
    const t2v = JSON.parse(fs.readFileSync(path.join(__dirname, 'workflows', 'wan22_t2v_14b_fp16.json'), 'utf8'));
    assert.strictEqual(t2i['7'].class_type, 'EmptyHunyuanLatentVideo');
    assert.strictEqual(t2i['7'].inputs.length, 5);
    assert.strictEqual(t2i['12'].class_type, 'VAEDecode');
    assert.strictEqual(t2i['13'].class_type, 'ImageFromBatch');
    assert.deepStrictEqual(t2i['13'].inputs.image, ['12', 0]);
    assert.strictEqual(t2i['13'].inputs.length, 1);
    assert.strictEqual(t2i['14'].class_type, 'SaveImage');
    assert.strictEqual(t2i['14'].inputs.filename_prefix, 'wan22_t2i');
    assert.strictEqual(graphHasClass(t2i, 'CreateVideo'), false);
    assert.strictEqual(graphHasClass(t2i, 'SaveVideo'), false);
    assert.strictEqual(t2v['14'].class_type, 'SaveVideo');
    assert.strictEqual(graphHasClass(t2v, 'SaveImage'), false);

    const draft = presetFor('image', 'draft');
    assert.strictEqual(draft.width, 832);
    assert.strictEqual(draft.height, 480);
    assert.strictEqual(draft.frames, 5);
    assert.strictEqual(draft.steps, 8);
  });

  it('keeps Image jobs on stills and Video jobs on a single MP4', function () {
    const mixed = {
      '14': {
        images: [
          { filename: 'wan22_t2i_00001_.png', subfolder: '', type: 'output' },
          { filename: 'wan22_t2v_00002.mp4', subfolder: '', type: 'output' }
        ]
      }
    };
    const imageMedia = collectMediaFromOutputs(mixed, 'image');
    assert.strictEqual(imageMedia.length, 1);
    assert.strictEqual(imageMedia[0].filename, 'wan22_t2i_00001_.png');
    assert.strictEqual(isStillName(imageMedia[0].filename), true);

    const videoMedia = collectMediaFromOutputs({
      '14': {
        images: [
          { filename: 'wan22_t2v_00001_.png', subfolder: '', type: 'output' },
          { filename: 'wan22_t2v_00002.mp4', subfolder: '', type: 'output' }
        ]
      }
    }, 't2v');
    assert.strictEqual(videoMedia.length, 1);
    assert.strictEqual(videoMedia[0].filename, 'wan22_t2v_00002.mp4');

    assert.strictEqual(mimeForFilename('wan22_t2i_00001_.png', ''), 'image/png');
    assert.strictEqual(mimeForFilename('still.jpg', 'application/octet-stream'), 'image/jpeg');
    assert.strictEqual(mimeForFilename('wan22_t2v_00003_.mp4', ''), 'video/mp4');
  });

  it('renders Image mode still preview, Download, and Drive without tables or grids', function () {
    const html = buildConsoleHtml('/ARC01');
    const uiSrc = fs.readFileSync(path.join(__dirname, 'console_ui.js'), 'utf8');
    assert.ok(html.indexOf('id="studioImagePreview"') !== -1);
    assert.ok(html.indexOf('id="studioDrive"') !== -1);
    assert.ok(html.indexOf('id="studioDownload"') !== -1);
    assert.ok(uiSrc.indexOf('preferStill') !== -1);
    assert.ok(uiSrc.indexOf('state.studioMode === "image"') !== -1);
    assert.ok(uiSrc.indexOf('showStudioMedia(job.media || [], job)') !== -1);
    assert.ok(html.indexOf('<table') === -1);
    assert.ok(html.indexOf('display:grid') === -1 && html.indexOf('display: grid') === -1);
    assert.ok(html.indexOf('display:inline-grid') === -1 && html.indexOf('display: inline-grid') === -1);
    assert.ok(uiSrc.indexOf('<table') === -1);
    assert.ok(!/\|[-: ]+\|/.test(uiSrc));
  });
});

describe('D-081 Image vs Video dispatch, payload, and output handling', function () {
  let mock;
  let app;
  let baseUrl;
  const promptPosts = [];
  const driveUploads = [];
  const jobs = {};
  let promptSeq = 0;

  before(async function () {
    mock = http.createServer(function (req, res) {
      const chunks = [];
      req.on('data', function (c) { chunks.push(c); });
      req.on('end', function () {
        const raw = Buffer.concat(chunks);
        const parsedUrl = new URL(req.url, 'http://127.0.0.1');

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
          let body = {};
          try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) { body = {}; }
          promptSeq += 1;
          const promptId = 'wan-d081-' + promptSeq;
          promptPosts.push(body);
          const graph = body.prompt || {};
          const still = graphHasClass(graph, 'SaveImage');
          jobs[promptId] = {
            status: { status_str: 'success', completed: true },
            outputs: still
              ? { '14': { images: [{ filename: 'wan22_t2i_0000' + promptSeq + '_.png', subfolder: '', type: 'output' }] } }
              : { '14': { images: [{ filename: 'wan22_t2v_0000' + promptSeq + '_.mp4', subfolder: '', type: 'output' }] } },
            graph: graph
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ prompt_id: promptId }));
          return;
        }
        const hist = parsedUrl.pathname.match(/^\/api\/history\/([^/]+)$/);
        if (hist) {
          const id = decodeURIComponent(hist[1]);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(jobs[id] ? { [id]: jobs[id] } : {}));
          return;
        }
        if (parsedUrl.pathname === '/api/view') {
          const filename = String(parsedUrl.searchParams.get('filename') || '');
          if (/\.png$/i.test(filename)) {
            res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': PNG_1X1.length });
            res.end(PNG_1X1);
            return;
          }
          const mp4 = Buffer.from('fake-mp4-d081');
          res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': mp4.length });
          res.end(mp4);
          return;
        }
        if (parsedUrl.pathname === '/rpc') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 1,
            result: [
              { status: 'OK', result: null },
              { status: 'OK', result: [] }
            ]
          }));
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
      quietLogs: true,
      driveRootFolderId: 'root-d081',
      driveStorageAdapter: {
        mode: 'memory',
        isConfigured: function () { return true; },
        getPinnedRootFolderId: function () { return 'root-d081'; },
        uploadBytes: async function (req) {
          driveUploads.push({
            relativePath: req.relativePath,
            mimeType: req.mimeType,
            bytes: req.bytes ? req.bytes.length : 0
          });
          return {
            fileId: 'drv-d081-' + driveUploads.length,
            rootFolderId: 'root-d081',
            viewUrl: 'https://drive.google.com/file/d/drv-d081-' + driveUploads.length + '/view'
          };
        },
        deleteFile: async function () { return true; }
      }
    });
    const edgePort = await listenEphemeral(app.server);
    baseUrl = 'http://127.0.0.1:' + edgePort;
  });

  after(async function () {
    if (app && app.server) await closeServer(app.server);
    if (mock) await closeServer(mock);
  });

  it('dispatches Image Draft as a still PNG workflow and Video Draft as Wan T2V MP4', async function () {
    promptPosts.length = 0;
    driveUploads.length = 0;

    const image = await fetch(baseUrl + '/api/render/command', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'render',
        payload: {
          mode: 'image',
          preset: 'draft',
          prompt: 'A paper boat on the Isis at dusk',
          negative_prompt: 'blurry, watermark',
          width: 832,
          height: 480,
          frames: 5,
          steps: 8
        }
      })
    });
    assert.strictEqual(image.status, 200);
    const imageJson = await image.json();
    assert.ok(imageJson.prompt_id);
    assert.strictEqual(imageJson.mode, 'image');
    assert.strictEqual(imageJson.preset, 'draft');
    const imageGraph = promptPosts[0].prompt;
    assert.strictEqual(imageGraph['5'].inputs.text, 'A paper boat on the Isis at dusk');
    assert.strictEqual(imageGraph['7'].inputs.width, 832);
    assert.strictEqual(imageGraph['7'].inputs.height, 480);
    assert.strictEqual(imageGraph['7'].inputs.length, 5);
    assert.strictEqual(imageGraph['10'].inputs.steps, 8);
    assert.strictEqual(imageGraph['13'].class_type, 'ImageFromBatch');
    assert.strictEqual(imageGraph['14'].class_type, 'SaveImage');
    assert.strictEqual(imageGraph['14'].inputs.filename_prefix, 'wan22_t2i');
    assert.strictEqual(graphHasClass(imageGraph, 'SaveVideo'), false);
    assert.strictEqual(graphHasClass(imageGraph, 'CreateVideo'), false);

    const imageJob = await fetch(baseUrl + '/api/render/jobs/' + encodeURIComponent(imageJson.prompt_id), {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(imageJob.status, 200);
    const imageJobJson = await imageJob.json();
    assert.strictEqual(imageJobJson.state, 'completed');
    assert.strictEqual(imageJobJson.mode, 'image');
    assert.strictEqual(imageJobJson.media.length, 1);
    assert.ok(/\.png$/i.test(imageJobJson.media[0].filename));
    assert.ok(imageJobJson.media[0].url.indexOf('/api/render/media?') !== -1);
    assert.ok(String(imageJobJson.driveUri || '').indexOf('gdrive://file/') === 0);
    assert.ok(String(imageJobJson.driveViewUrl || '').indexOf('https://drive.google.com/') === 0);
    assert.strictEqual(driveUploads.length, 1);
    assert.strictEqual(driveUploads[0].mimeType, 'image/png');
    assert.ok(String(driveUploads[0].relativePath).indexOf('renders/wan22_t2i_') === 0);

    const still = await fetch(baseUrl + imageJobJson.media[0].url, {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(still.status, 200);
    assert.strictEqual(still.headers.get('content-type'), 'image/png');
    const stillBuf = Buffer.from(await still.arrayBuffer());
    assert.strictEqual(stillBuf.equals(PNG_1X1), true);

    const video = await fetch(baseUrl + '/api/render/command', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'render',
        payload: {
          mode: 't2v',
          preset: 'draft',
          prompt: 'paper boat drifting',
          width: 832,
          height: 480,
          frames: 49,
          steps: 8
        }
      })
    });
    assert.strictEqual(video.status, 200);
    const videoJson = await video.json();
    assert.strictEqual(videoJson.mode, 't2v');
    const videoGraph = promptPosts[1].prompt;
    assert.strictEqual(videoGraph['7'].inputs.length, 49);
    assert.strictEqual(videoGraph['13'].class_type, 'CreateVideo');
    assert.strictEqual(videoGraph['14'].class_type, 'SaveVideo');
    assert.strictEqual(videoGraph['14'].inputs.format, 'mp4');
    assert.strictEqual(videoGraph['14'].inputs.codec, 'h264');
    assert.strictEqual(graphHasClass(videoGraph, 'SaveImage'), false);

    const videoJob = await fetch(baseUrl + '/api/render/jobs/' + encodeURIComponent(videoJson.prompt_id), {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    const videoJobJson = await videoJob.json();
    assert.strictEqual(videoJobJson.state, 'completed');
    assert.strictEqual(videoJobJson.mode, 't2v');
    assert.strictEqual(videoJobJson.media.length, 1);
    assert.ok(/\.mp4$/i.test(videoJobJson.media[0].filename));
    assert.strictEqual(videoJobJson.media.filter(function (item) { return /\.png$/i.test(item.filename); }).length, 0);
    assert.strictEqual(driveUploads.length, 2);
    assert.strictEqual(driveUploads[1].mimeType, 'video/mp4');
  });

  it('fills Image Draft dimensions from the still preset when the payload omits them', async function () {
    promptPosts.length = 0;
    const image = await fetch(baseUrl + '/abby-edge/api/render/command', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'render',
        payload: { mode: 'image', preset: 'draft', prompt: 'quiet canal still' }
      })
    });
    assert.strictEqual(image.status, 200);
    const graph = promptPosts[0].prompt;
    assert.strictEqual(graph['7'].inputs.width, 832);
    assert.strictEqual(graph['7'].inputs.height, 480);
    assert.strictEqual(graph['7'].inputs.length, 5);
    assert.strictEqual(graph['10'].inputs.steps, 8);
    assert.strictEqual(graph['14'].class_type, 'SaveImage');
  });
});
