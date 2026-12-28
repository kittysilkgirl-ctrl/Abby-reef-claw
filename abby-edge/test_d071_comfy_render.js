'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const { createEdgeApp } = require('./server.js');
const { buildConsoleHtml } = require('./console_ui.js');
const { validateMediaParams } = require('./comfy_render.js');
const { buildSystemPrompt, createPromptAssist } = require('./prompt_assist.js');

const TOKEN = 'edge-tok-d071-comfy-render';

function listenEphemeral(srv) {
  return new Promise(function (resolve, reject) {
    srv.listen(0, '127.0.0.1', function () {
      resolve(srv.address().port);
    });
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

function parseSetCookie(header) {
  const raw = Array.isArray(header) ? header.join(';') : String(header || '');
  const m = raw.match(/abby_session=([^;]*)/);
  return m ? m[1] : '';
}

describe('D-071 ADR, Grok media deprecation, Qwen Prompt Director, Comfy proxy, and Studio UI', function () {
  let mockUpstream;
  let app;
  let offlineApp;
  let baseUrl;
  let offlineBase;
  let edgePort;
  let comfyOnline = true;
  let qwenOnline = true;
  const promptPosts = [];
  const uploadCalls = [];
  const interruptCalls = [];
  const viewCalls = [];
  const jobs = {};
  let promptSeq = 0;

  before(async function () {
    mockUpstream = http.createServer(function (req, res) {
      const chunks = [];
      req.on('data', function (c) { chunks.push(c); });
      req.on('end', function () {
        const raw = Buffer.concat(chunks);
        const parsedUrl = new URL(req.url, 'http://127.0.0.1');

        if (parsedUrl.pathname === '/health' || parsedUrl.pathname === '/v1/models') {
          if (!qwenOnline) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'down' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok' }));
          return;
        }

        if (parsedUrl.pathname === '/v1/chat/completions') {
          if (!qwenOnline) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'qwen_down' }));
            return;
          }
          let body = {};
          try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) { body = {}; }
          const user = (((body.messages || []).filter(function (m) { return m.role === 'user'; })[0] || {}).content) || '';
          const i2v = String(user).indexOf('Mode: i2v') !== -1;
          const payload = {
            reply: i2v
              ? 'Keep the still as it is. One action, one camera move, calm pace.'
              : 'Wan T2V prompt ready in the required order.',
            ready_command: {
              mode: i2v ? 'i2v' : 't2v',
              preset: 'draft',
              prompt: i2v
                ? 'Subject stays. One Action: she turns toward the window. Explicit Camera Move: slow push-in. Pace/Mood: calm.'
                : 'Subject: paper boat. Scene: Isis at dusk. Single Continuous Motion: drifting downstream. Shot Size + Angle + One Camera Move: medium, eye level, slow push-in. Lighting + Colour Tone: warm dusk. Style: cinematic.',
              negative_prompt: 'slideshow, jitter',
              width: 832,
              height: 480,
              frames: 49,
              steps: 8
            }
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(payload) } }]
          }));
          return;
        }

        if (parsedUrl.pathname === '/rpc') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 1,
            result: [
              { status: 'OK', result: null },
              { status: 'OK', result: [{ id: 'adhesive_token:hist_d071_001' }] }
            ]
          }));
          return;
        }

        if (!comfyOnline) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'comfy_down' }));
          return;
        }

        if (parsedUrl.pathname === '/api/system_stats' || parsedUrl.pathname === '/system_stats') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            devices: [{
              name: 'NVIDIA RTX PRO 6000',
              vram_total: 96 * 1024 * 1024 * 1024,
              vram_free: 80 * 1024 * 1024 * 1024
            }]
          }));
          return;
        }

        if (parsedUrl.pathname === '/api/queue' || parsedUrl.pathname === '/queue') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
          return;
        }

        if ((parsedUrl.pathname === '/api/upload/image' || parsedUrl.pathname === '/upload/image') && req.method === 'POST') {
          uploadCalls.push({ contentType: req.headers['content-type'] || '', bytes: raw.length });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ name: 'wan22_i2v_source.png', subfolder: '', type: 'input' }));
          return;
        }

        if ((parsedUrl.pathname === '/api/prompt' || parsedUrl.pathname === '/prompt') && req.method === 'POST') {
          let body = {};
          try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) { body = {}; }
          promptSeq += 1;
          const promptId = 'wan-job-' + promptSeq;
          promptPosts.push(body);
          jobs[promptId] = {
            status: { status_str: 'success', completed: true },
            outputs: {
              '14': {
                images: [{ filename: 'wan22_t2v_0001.mp4', subfolder: '', type: 'output' }],
                videos: [{ filename: 'wan22_t2v_0001.mp4', subfolder: '', type: 'output' }]
              }
            },
            graph: body.prompt
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ prompt_id: promptId, number: promptSeq }));
          return;
        }

        if ((parsedUrl.pathname === '/api/interrupt' || parsedUrl.pathname === '/interrupt') && req.method === 'POST') {
          interruptCalls.push(true);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        const hist = parsedUrl.pathname.match(/^\/(?:api\/)?history\/([^/]+)$/);
        if (hist) {
          const id = decodeURIComponent(hist[1]);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(jobs[id] ? { [id]: jobs[id] } : {}));
          return;
        }

        if (parsedUrl.pathname === '/api/view' || parsedUrl.pathname === '/view') {
          viewCalls.push({
            filename: parsedUrl.searchParams.get('filename'),
            range: req.headers.range || ''
          });
          const body = Buffer.from('fake-mp4-bytes-d071');
          if (req.headers.range === 'bytes=0-3') {
            res.writeHead(206, {
              'Content-Type': 'video/mp4',
              'Content-Length': 4,
              'Accept-Ranges': 'bytes',
              'Content-Range': 'bytes 0-3/' + body.length
            });
            res.end(body.slice(0, 4));
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'video/mp4',
            'Content-Length': body.length,
            'Accept-Ranges': 'bytes'
          });
          res.end(body);
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
      });
    });

    const upPort = await listenEphemeral(mockUpstream);
    app = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      vllmBaseUrl: 'http://127.0.0.1:' + upPort + '/v1',
      vllmKey: 'vllm-d071',
      comfyRenderUrl: 'http://127.0.0.1:' + upPort,
      surrealRpcUrl: 'http://127.0.0.1:' + upPort + '/rpc',
      quietLogs: true
    });
    offlineApp = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      vllmBaseUrl: 'http://127.0.0.1:' + upPort + '/v1',
      vllmKey: 'vllm-d071',
      comfyRenderUrl: '',
      surrealRpcUrl: 'http://127.0.0.1:' + upPort + '/rpc',
      quietLogs: true
    });
    edgePort = await listenEphemeral(app.server);
    const offlinePort = await listenEphemeral(offlineApp.server);
    baseUrl = 'http://127.0.0.1:' + edgePort;
    offlineBase = 'http://127.0.0.1:' + offlinePort;
  });

  after(async function () {
    if (app && app.server) await closeServer(app.server);
    if (offlineApp && offlineApp.server) await closeServer(offlineApp.server);
    if (mockUpstream) await closeServer(mockUpstream);
  });

  it('records ADR D-071 in the decision log before the render migration', function () {
    const log = fs.readFileSync(path.join(__dirname, '..', '.okf', 'decision-log.md'), 'utf8');
    assert.ok(log.indexOf('### D-071 —') !== -1);
    assert.ok(log.indexOf('comfy-render-1') !== -1);
    assert.ok(log.indexOf('COMFY_RENDER_URL') !== -1);
    assert.ok(log.indexOf('HTTP 410') !== -1);
  });

  it('returns HTTP 410 on legacy Grok media routes for both path prefixes', async function () {
    const img = await fetch(baseUrl + '/v1/images/grok', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'd071-img', prompt: 'harbour' })
    });
    assert.strictEqual(img.status, 410);
    const imgJson = await img.json();
    assert.strictEqual(imgJson.error, 'grok_media_deprecated');

    const vid = await fetch(baseUrl + '/abby-edge/v1/grok/video/generate', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'd071-vid', prompt: 'harbour clip' })
    });
    assert.strictEqual(vid.status, 410);
  });

  it('co-writes T2V and I2V prompts with Qwen and falls back when Qwen is offline', async function () {
    const t2vSys = buildSystemPrompt('t2v');
    assert.ok(t2vSys.indexOf('Subject, Scene, Single Continuous Motion') !== -1);
    const i2vSys = buildSystemPrompt('i2v');
    assert.ok(i2vSys.indexOf('do NOT re-describe static details') !== -1);

    const t2v = await fetch(baseUrl + '/api/render/prompt-assist', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json', 'X-Correlation-Id': 'd071-assist-t2v' },
      body: JSON.stringify({ user_idea: 'paper boat on the Isis', mode: 't2v' })
    });
    assert.strictEqual(t2v.status, 200);
    assert.strictEqual(t2v.headers.get('cache-control'), 'no-store');
    assert.strictEqual(t2v.headers.get('x-correlation-id'), 'd071-assist-t2v');
    const t2vJson = await t2v.json();
    assert.ok(t2vJson.reply);
    assert.strictEqual(t2vJson.ready_command.mode, 't2v');
    assert.strictEqual(t2vJson.ready_command.preset, 'draft');
    assert.ok(t2vJson.ready_command.prompt.indexOf('Single Continuous Motion') !== -1);
    assert.strictEqual(t2vJson.ready_command.width, 832);

    const i2v = await fetch(baseUrl + '/abby-edge/api/render/prompt-assist', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_idea: 'animate this portrait', mode: 'i2v', current_prompt: '' })
    });
    assert.strictEqual(i2v.status, 200);
    const i2vJson = await i2v.json();
    assert.strictEqual(i2vJson.ready_command.mode, 'i2v');
    assert.ok(i2vJson.ready_command.prompt.indexOf('One Action') !== -1);

    qwenOnline = false;
    const offline = await fetch(baseUrl + '/api/render/prompt-assist', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_idea: 'quiet canal', mode: 't2v' })
    });
    qwenOnline = true;
    assert.strictEqual(offline.status, 200);
    const offlineJson = await offline.json();
    assert.strictEqual(offlineJson.provider, 'deterministic');
    assert.ok(offlineJson.ready_command.prompt);
  });

  it('reports render status offline and online, including unset COMFY_RENDER_URL', async function () {
    const unset = await fetch(offlineBase + '/api/render/status', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(unset.status, 200);
    const unsetJson = await unset.json();
    assert.strictEqual(unsetJson.online, false);

    comfyOnline = false;
    const down = await fetch(baseUrl + '/api/render/status', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    comfyOnline = true;
    assert.strictEqual(down.status, 200);
    assert.strictEqual((await down.json()).online, false);

    const up = await fetch(baseUrl + '/abby-edge/api/render/status', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(up.status, 200);
    const upJson = await up.json();
    assert.strictEqual(upJson.online, true);
    assert.ok(String(upJson.gpu_name).indexOf('RTX PRO 6000') !== -1);
    assert.ok(upJson.vram_total_mb >= 90000);
    assert.strictEqual(typeof upJson.queue_running, 'number');
  });

  it('queues render, reroll, promote_master, I2V upload, and interrupt', async function () {
    promptPosts.length = 0;
    uploadCalls.length = 0;
    const render = await fetch(baseUrl + '/api/render/command', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'render',
        payload: {
          mode: 't2v',
          preset: 'draft',
          prompt: 'paper boat drifting',
          negative_prompt: 'jitter'
        }
      })
    });
    assert.strictEqual(render.status, 200);
    const renderJson = await render.json();
    assert.ok(renderJson.prompt_id);
    assert.strictEqual(renderJson.preset, 'draft');
    assert.strictEqual(renderJson.status, 'queued');
    assert.ok(Number.isFinite(renderJson.seed));
    const t2vGraph = promptPosts[0].prompt;
    assert.strictEqual(t2vGraph['3'].inputs.clip_name, 'umt5_xxl_fp16.safetensors');
    assert.strictEqual(t2vGraph['4'].inputs.vae_name, 'wan_2.1_vae.safetensors');
    assert.ok(String(t2vGraph['1'].inputs.unet_name).indexOf('14B_fp16') !== -1);
    assert.strictEqual(t2vGraph['7'].inputs.width, 832);
    assert.strictEqual(t2vGraph['10'].inputs.steps, 8);
    assert.strictEqual(t2vGraph['13'].class_type, 'CreateVideo');
    assert.strictEqual(t2vGraph['13'].inputs.fps, 16);
    assert.strictEqual(t2vGraph['14'].class_type, 'SaveVideo');
    assert.strictEqual(t2vGraph['14'].inputs.format, 'mp4');
    assert.strictEqual(t2vGraph['14'].inputs.codec, 'h264');
    assert.strictEqual(t2vGraph['14'].inputs.filename_prefix, 'wan22_t2v');
    assert.strictEqual(t2vGraph['15'], undefined);

    const reroll = await fetch(baseUrl + '/api/render/command', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'reroll',
        payload: { mode: 't2v', preset: 'draft', prompt: 'paper boat drifting', seed: renderJson.seed }
      })
    });
    const rerollJson = await reroll.json();
    assert.strictEqual(reroll.status, 200);
    assert.notStrictEqual(rerollJson.seed, renderJson.seed);

    const master = await fetch(baseUrl + '/api/render/command', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'promote_master',
        payload: { mode: 't2v', prompt: 'paper boat drifting', seed: renderJson.seed }
      })
    });
    const masterJson = await master.json();
    assert.strictEqual(master.status, 200);
    assert.strictEqual(masterJson.seed, renderJson.seed);
    assert.strictEqual(masterJson.preset, 'master');
    const masterGraph = promptPosts[promptPosts.length - 1].prompt;
    assert.strictEqual(masterGraph['7'].inputs.width, 1280);
    assert.strictEqual(masterGraph['10'].inputs.steps, 20);
    assert.strictEqual(masterGraph['10'].inputs.noise_seed, renderJson.seed);

    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const i2v = await fetch(baseUrl + '/api/render/command', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'render',
        payload: {
          mode: 'i2v',
          preset: 'draft',
          prompt: 'she turns toward the window, static camera, calm pace',
          image_base64: 'data:image/png;base64,' + png.toString('base64')
        }
      })
    });
    assert.strictEqual(i2v.status, 200);
    assert.strictEqual(uploadCalls.length, 1);
    const i2vGraph = promptPosts[promptPosts.length - 1].prompt;
    assert.strictEqual(i2vGraph['5'].class_type, 'LoadImage');
    assert.strictEqual(i2vGraph['5'].inputs.image, 'wan22_i2v_source.png');
    assert.ok(String(i2vGraph['1'].inputs.unet_name).indexOf('i2v_high_noise_14B_fp16') !== -1);
    assert.strictEqual(i2vGraph['14'].class_type, 'CreateVideo');
    assert.strictEqual(i2vGraph['15'].class_type, 'SaveVideo');
    assert.strictEqual(i2vGraph['15'].inputs.format, 'mp4');
    assert.strictEqual(i2vGraph['15'].inputs.codec, 'h264');
    assert.strictEqual(i2vGraph['15'].inputs.filename_prefix, 'wan22_i2v');

    interruptCalls.length = 0;
    const halt = await fetch(baseUrl + '/api/render/command', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'interrupt', payload: {} })
    });
    assert.strictEqual(halt.status, 200);
    assert.strictEqual(interruptCalls.length, 1);

    const job = await fetch(baseUrl + '/api/render/jobs/' + encodeURIComponent(renderJson.prompt_id), {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(job.status, 200);
    const jobJson = await job.json();
    assert.strictEqual(jobJson.state, 'completed');
    assert.strictEqual(jobJson.seed, renderJson.seed);
    assert.strictEqual(jobJson.preset, 'draft');
    assert.ok(jobJson.media[0].url.indexOf('/api/render/media?') !== -1);
  });

  it('blocks media path traversal and streams Range responses', async function () {
    assert.strictEqual(validateMediaParams('../etc/passwd', '', 'output').ok, false);
    assert.strictEqual(validateMediaParams('clip.mp4', '..', 'output').ok, false);
    assert.strictEqual(validateMediaParams('clip.mp4', '', 'secret').ok, false);

    const bad = await fetch(baseUrl + '/api/render/media?filename=' + encodeURIComponent('../secret.mp4') + '&subfolder=&type=output', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(bad.status, 400);

    const ranged = await fetch(baseUrl + '/api/render/media?filename=wan22_t2v_0001.mp4&subfolder=&type=output', {
      headers: { Authorization: 'Bearer ' + TOKEN, Range: 'bytes=0-3' }
    });
    assert.strictEqual(ranged.status, 206);
    assert.strictEqual(ranged.headers.get('content-type'), 'video/mp4');
    assert.strictEqual(ranged.headers.get('accept-ranges'), 'bytes');
    assert.ok(String(ranged.headers.get('content-range') || '').indexOf('bytes 0-3/') === 0);
    const buf = Buffer.from(await ranged.arrayBuffer());
    assert.strictEqual(buf.length, 4);
    assert.strictEqual(viewCalls[viewCalls.length - 1].range, 'bytes=0-3');
  });

  it('requires auth on render routes and keeps Studio UI D-051 compliant', async function () {
    const unauth = await fetch(baseUrl + '/api/render/status');
    assert.strictEqual(unauth.status, 401);

    const minted = await fetch(baseUrl + '/v1/console/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN })
    });
    const cookie = 'abby_session=' + parseSetCookie(minted.headers.get('set-cookie'));
    const csrfMissing = await fetch(baseUrl + '/api/render/command', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:' + edgePort
      },
      body: JSON.stringify({ action: 'interrupt', payload: {} })
    });
    assert.strictEqual(csrfMissing.status, 403);

    const html = buildConsoleHtml({ mountPrefix: '/abby-edge', manifestHref: '/abby-edge/ARC01/manifest.json' });
    const uiSrc = fs.readFileSync(path.join(__dirname, 'console_ui.js'), 'utf8');
    assert.ok(html.indexOf('Studio / Render') !== -1);
    assert.ok(html.indexOf('RTX PRO 6000') !== -1);
    assert.ok(html.indexOf('RENDER BOX OFFLINE') !== -1);
    assert.ok(html.indexOf('Qwen Prompt Co-Writer') !== -1);
    assert.ok(html.indexOf('Send to Render Box') !== -1);
    assert.ok(html.indexOf('<video') !== -1);
    assert.ok(html.indexOf('playsinline') !== -1);
    assert.ok(html.indexOf('<table') === -1);
    assert.ok(html.indexOf('display:grid') === -1 && html.indexOf('display: grid') === -1);
    assert.ok(html.indexOf('display:inline-grid') === -1 && html.indexOf('display: inline-grid') === -1);
    assert.ok(uiSrc.indexOf('<table') === -1);
    assert.ok(uiSrc.indexOf('display:grid') === -1 && uiSrc.indexOf('display: grid') === -1);
    assert.ok(!/\|[-: ]+\|/.test(uiSrc));
    assert.ok(html.indexOf('min-height:var(--tap)') !== -1);

    const assist = createPromptAssist({
      cfg: {},
      invokeQwenRaw: async function () { return { ok: false, error: 'qwen_failed' }; }
    });
    const fallback = await assist.assist({ user_idea: 'canal', mode: 'image' }, 'unit');
    assert.strictEqual(fallback.ok, true);
    assert.strictEqual(fallback.ready_command.mode, 'image');
  });
});
