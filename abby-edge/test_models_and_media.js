'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const { createEdgeApp } = require('./server.js');
const { buildConsoleHtml } = require('./console_ui.js');

const TOKEN = 'edge-tok-d067-models-media';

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

describe('D-067 per-query models, Grok image options, Grok video, and /ARC01 UI', function () {
  let mockUpstream;
  let app;
  let baseUrl;
  let edgePort;
  let configFile;
  const llmPayloads = { gemini: [], grok: [], qwen: [] };
  const imageCalls = [];
  const videoCalls = [];
  const videoStatusCalls = [];
  let videoGenerateSeq = 0;
  const historyDocs = [];
  let imageRejectOptionalOnce = false;

  before(async function () {
    configFile = path.join(os.tmpdir(), 'abby-d067-grok-video-config-' + process.pid + '.json');
    try { fs.unlinkSync(configFile); } catch (e) {}

    mockUpstream = http.createServer(function (req, res) {
      const chunks = [];
      req.on('data', function (c) { chunks.push(c); });
      req.on('end', function () {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsedUrl = new URL(req.url, 'http://127.0.0.1');
        const body = raw ? (function () { try { return JSON.parse(raw); } catch (e) { return {}; } })() : {};

        if (parsedUrl.pathname === '/health' || parsedUrl.pathname === '/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok' }));
          return;
        }

        if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
          llmPayloads.gemini.push({ url: parsedUrl.pathname, body: body });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Gemini model reply.' }] } }]
          }));
          return;
        }

        if (parsedUrl.pathname === '/grok/chat/completions') {
          llmPayloads.grok.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { content: 'Grok model reply.' } }]
          }));
          return;
        }

        if (parsedUrl.pathname === '/v1/chat/completions') {
          llmPayloads.qwen.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { content: 'Qwen model reply.' } }]
          }));
          return;
        }

        if (parsedUrl.pathname === '/xai/v1/images/generations') {
          imageCalls.push(body);
          if (imageRejectOptionalOnce && (body.quality || body.style)) {
            imageRejectOptionalOnce = false;
            res.writeHead(422, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'unsupported optional field' } }));
            return;
          }
          const item = body.response_format === 'b64_json'
            ? { b64_json: 'ZmFrZS1pbWFnZQ==', mime_type: 'image/jpeg' }
            : { url: 'https://imgen.x.ai/renders/abby-d067-test.jpg', mime_type: 'image/jpeg' };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [item] }));
          return;
        }

        if (parsedUrl.pathname === '/xai/v1/videos/generations') {
          videoCalls.push(body);
          videoGenerateSeq += 1;
          const requestId = 'vidreq_d067_' + String(videoGenerateSeq).padStart(3, '0');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ request_id: requestId, status: 'pending' }));
          return;
        }

        if (parsedUrl.pathname.indexOf('/xai/v1/videos/') === 0) {
          videoStatusCalls.push(parsedUrl.pathname);
          const statusId = parsedUrl.pathname.split('/').pop();
          const clip = statusId === 'vidreq_d067_001'
            ? 'https://vidgen.x.ai/renders/abby-d067.mp4'
            : ('https://vidgen.x.ai/renders/' + statusId + '.mp4');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            status: 'done',
            model: 'grok-imagine-video',
            video: { url: clip, duration: 8 }
          }));
          return;
        }

        if (parsedUrl.pathname === '/rpc') {
          const vars = (body.params && body.params[1]) || {};
          const sql = (body.params && body.params[0]) || '';
          if (vars.doc && vars.doc.facet === 'history') historyDocs.push(vars.doc);
          const stmtCount = String(sql).split(';').map(function (st) { return st.trim(); }).filter(Boolean).length || 1;
          const results = [];
          for (let i = 0; i < stmtCount; i += 1) {
            results.push({ status: 'OK', result: [{ id: 'adhesive_token:item_d067_' + i }] });
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 1, result: results }));
          return;
        }

        res.writeHead(404);
        res.end();
      });
    });

    const upPort = await listenEphemeral(mockUpstream);
    app = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      vllmBaseUrl: 'http://127.0.0.1:' + upPort + '/v1',
      vllmHealthUrl: 'http://127.0.0.1:' + upPort + '/health',
      vllmKey: 'vllm-k',
      geminiBaseUrl: 'http://127.0.0.1:' + upPort + '/models',
      geminiKey: 'gem-k',
      grokUrl: 'http://127.0.0.1:' + upPort + '/grok/chat/completions',
      grokImageUrl: 'http://127.0.0.1:' + upPort + '/xai/v1/images/generations',
      grokVideoUrl: 'http://127.0.0.1:' + upPort + '/xai/v1/videos/generations',
      grokVideoStatusUrl: 'http://127.0.0.1:' + upPort + '/xai/v1/videos',
      grokVideoConfigFile: configFile,
      xaiKey: 'xai-k',
      surrealRpcUrl: 'http://127.0.0.1:' + upPort + '/rpc',
      surrealPass: 'surreal-p',
      qwenConnectTimeoutMs: 400,
      quietLogs: true
    });
    edgePort = await listenEphemeral(app.server);
    baseUrl = 'http://127.0.0.1:' + edgePort;
  });

  after(async function () {
    if (app && app.server) await closeServer(app.server);
    if (mockUpstream) await closeServer(mockUpstream);
    try { fs.unlinkSync(configFile); } catch (e) {}
  });

  it('honours per-query models, per-leg spec.model precedence, invalid IDs, and health presets', async function () {
    const health = await (await fetch(baseUrl + '/health', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    })).json();
    assert.strictEqual(health.version, 'd070');
    assert.ok(health.models);
    assert.strictEqual(health.models.defaults.gemini, 'gemini-3.8-flash');
    assert.strictEqual(health.models.defaults.grok, 'grok-4.3');
    assert.strictEqual(health.models.defaults.qwen, 'qwen4-35b-a3b');
    assert.strictEqual(health.models.defaults.grokImage, 'grok-imagine-image');
    assert.strictEqual(health.models.defaults.grokVideo, 'grok-imagine-video');
    assert.ok(health.models.presets.gemini.indexOf('gemini-3.8-flash') !== -1);
    assert.ok(health.models.presets.grokImage.indexOf('grok-2-image-1212') !== -1);
    assert.ok(JSON.stringify(health).indexOf('xai-k') === -1);
    assert.ok(JSON.stringify(health).indexOf(TOKEN) === -1);

    llmPayloads.gemini.length = 0;
    llmPayloads.grok.length = 0;
    llmPayloads.qwen.length = 0;
    const fan = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd067-models-1',
        query: 'Name the model used on each leg.',
        mode: 'CHAT',
        legs: ['gemini', 'grok', 'qwen'],
        models: { gemini: 'gemini-2.5-flash', grok: 'grok-3', qwen: 'Qwen3.8-27B' },
        branches: {
          gemini: { prompt: 'Name the model used on each leg.', model: 'gemini-2.5-pro' },
          grok: { prompt: 'Name the model used on each leg.' },
          qwen: { prompt: 'Name the model used on each leg.' }
        }
      })
    });
    assert.strictEqual(fan.status, 200);
    const fanJson = await fan.json();
    const byLeg = {};
    (fanJson.branches || []).forEach(function (b) { byLeg[b.leg] = b; });
    assert.strictEqual(byLeg.gemini.model, 'gemini-2.5-pro');
    assert.strictEqual(byLeg.grok.model, 'grok-3');
    assert.strictEqual(byLeg.qwen.model, 'Qwen3.8-27B');
    const gemModelCall = llmPayloads.gemini.find(function (p) { return String(p.url).indexOf('gemini-2.5-pro') !== -1; });
    assert.ok(gemModelCall, 'Gemini leg must use the per-leg model');
    const grokModelCall = llmPayloads.grok.find(function (p) { return p.model === 'grok-3'; });
    assert.ok(grokModelCall, 'Grok leg must use the selected model');
    const qwenModelCall = llmPayloads.qwen.find(function (p) { return p.model === 'Qwen3.8-27B'; });
    assert.ok(qwenModelCall, 'Qwen leg must use the selected model');
    const hist = historyDocs[historyDocs.length - 1];
    assert.ok(hist);
    const histGemini = (hist.branches || []).find(function (b) { return b.leg === 'gemini'; });
    assert.strictEqual(histGemini.model, 'gemini-2.5-pro');

    const bad = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd067-models-bad',
        query: 'Reject this model id.',
        mode: 'CHAT',
        legs: ['gemini'],
        models: { gemini: 'bad model id!' }
      })
    });
    assert.strictEqual(bad.status, 400);
    const badJson = await bad.json();
    assert.strictEqual(badJson.error, 'invalid_model_id');
  });

  it('forwards validated Grok image options and retries after 400/422 optional-field rejection', async function () {
    imageCalls.length = 0;
    const img = await fetch(baseUrl + '/v1/images/grok', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd067-img-1',
        prompt: 'Oxford cobbles at dusk',
        model: 'grok-2-image-1212',
        n: 3,
        aspect_ratio: '16:9',
        resolution: '2k',
        response_format: 'url',
        quality: 'hd',
        style: 'vivid'
      })
    });
    assert.strictEqual(img.status, 200);
    const imgJson = await img.json();
    assert.strictEqual(imgJson.ok, true);
    assert.strictEqual(imgJson.model, 'grok-2-image-1212');
    assert.strictEqual(imgJson.url, 'https://imgen.x.ai/renders/abby-d067-test.jpg');
    assert.strictEqual(imageCalls.length, 1);
    assert.strictEqual(imageCalls[0].model, 'grok-2-image-1212');
    assert.strictEqual(imageCalls[0].n, 3);
    assert.strictEqual(imageCalls[0].aspect_ratio, '16:9');
    assert.strictEqual(imageCalls[0].resolution, '2k');
    assert.strictEqual(imageCalls[0].response_format, 'url');
    assert.strictEqual(imageCalls[0].quality, 'hd');
    assert.strictEqual(imageCalls[0].style, 'vivid');

    imageCalls.length = 0;
    imageRejectOptionalOnce = true;
    const retry = await fetch(baseUrl + '/v1/images/grok', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd067-img-retry',
        prompt: 'Retry without optional fields',
        quality: 'high',
        style: 'natural'
      })
    });
    assert.strictEqual(retry.status, 200);
    const retryJson = await retry.json();
    assert.strictEqual(retryJson.ok, true);
    assert.strictEqual(retryJson.strippedOptional, true);
    assert.strictEqual(imageCalls.length, 2);
    assert.strictEqual(imageCalls[0].quality, 'high');
    assert.strictEqual(imageCalls[0].style, 'natural');
    assert.strictEqual(imageCalls[1].quality, undefined);
    assert.strictEqual(imageCalls[1].style, undefined);

    const badN = await fetch(baseUrl + '/v1/images/grok', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd067-img-n',
        prompt: 'Clamp count',
        n: 99
      })
    });
    assert.strictEqual(badN.status, 200);
    assert.strictEqual(imageCalls[imageCalls.length - 1].n, 10);
  });

  it('persists Grok video config, applies sub-agent profile, polls status, and enforces auth/CSRF', async function () {
    const unauth = await fetch(baseUrl + '/v1/grok/video/config');
    assert.strictEqual(unauth.status, 401);

    const saved = await fetch(baseUrl + '/v1/grok/video/config', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'grok-imagine-video',
        defaultDurationSec: 6,
        defaultAspectRatio: '9:16',
        defaultResolution: '720p',
        subAgentRole: 'Night continuity director',
        botSystemPrompt: 'Keep the camera calm and the subject readable.',
        motionGuidance: 'Slow push-in only.',
        autoSaveToDrive: false,
        filenamePrefix: 'reef-cut'
      })
    });
    assert.strictEqual(saved.status, 200);
    const savedJson = await saved.json();
    assert.strictEqual(savedJson.ok, true);
    assert.strictEqual(savedJson.config.defaultDurationSec, 6);
    assert.strictEqual(savedJson.config.defaultAspectRatio, '9:16');
    assert.strictEqual(savedJson.config.filenamePrefix.indexOf('v1-'), 0);
    assert.ok(fs.existsSync(configFile));

    const loaded = await (await fetch(baseUrl + '/v1/grok/video/config', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    })).json();
    assert.strictEqual(loaded.config.subAgentRole, 'Night continuity director');
    assert.strictEqual(loaded.config.defaultResolution, '720p');

    videoCalls.length = 0;
    const gen = await fetch(baseUrl + '/v1/grok/video/generate', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd067-vid-1',
        prompt: 'A paper boat on the Isis at dusk',
        subAgentProfile: true
      })
    });
    assert.strictEqual(gen.status, 200);
    assert.strictEqual(gen.headers.get('cache-control'), 'no-store');
    const genJson = await gen.json();
    assert.strictEqual(genJson.requestId, 'vidreq_d067_001');
    assert.strictEqual(genJson.status, 'pending');
    assert.strictEqual(genJson.model, 'grok-imagine-video');
    assert.ok(genJson.appliedConfig);
    assert.strictEqual(genJson.appliedConfig.subAgentApplied, true);
    assert.strictEqual(videoCalls.length, 1);
    assert.ok(String(videoCalls[0].prompt).indexOf('Night continuity director') !== -1);
    assert.ok(String(videoCalls[0].prompt).indexOf('Slow push-in only.') !== -1);
    assert.strictEqual(videoCalls[0].duration, 6);
    assert.strictEqual(videoCalls[0].aspect_ratio, '9:16');
    assert.strictEqual(videoCalls[0].resolution, '720p');
    assert.ok(historyDocs.some(function (doc) { return doc.route === 'grok_video'; }));

    const poll = await fetch(baseUrl + '/v1/grok/video/status/vidreq_d067_001', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(poll.status, 200);
    assert.strictEqual(poll.headers.get('cache-control'), 'no-store');
    const pollJson = await poll.json();
    assert.strictEqual(pollJson.requestId, 'vidreq_d067_001');
    assert.strictEqual(pollJson.status, 'done');
    assert.strictEqual(pollJson.videoUrl, 'https://vidgen.x.ai/renders/abby-d067.mp4');
    assert.strictEqual(pollJson.duration, 8);
    assert.strictEqual(pollJson.model, 'grok-imagine-video');

    const badId = await fetch(baseUrl + '/v1/grok/video/status/' + encodeURIComponent('bad id!'), {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(badId.status, 400);

    const minted = await fetch(baseUrl + '/v1/console/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN })
    });
    assert.strictEqual(minted.status, 200);
    const cookie = 'abby_session=' + parseSetCookie(minted.headers.get('set-cookie'));
    const csrfMissing = await fetch(baseUrl + '/v1/grok/video/generate', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:' + edgePort
      },
      body: JSON.stringify({ correlationId: 'd067-vid-csrf', prompt: 'csrf check' })
    });
    assert.strictEqual(csrfMissing.status, 403);
    const csrfJson = await csrfMissing.json();
    assert.strictEqual(csrfJson.error, 'csrf_rejected');
  });

  it('renders /ARC01 model pickers, en-GB voice hook, Grok media controls, and D-051 compliance', function () {
    const html = buildConsoleHtml({ mountPrefix: '', manifestHref: '/ARC01/manifest.json' });
    const uiSrc = fs.readFileSync(path.join(__dirname, 'console_ui.js'), 'utf8');
    assert.ok(html.indexOf('id="modelsBar"') !== -1);
    assert.ok(html.indexOf('Reset to Defaults') !== -1);
    assert.ok(html.indexOf('id="modelGemini"') !== -1);
    assert.ok(html.indexOf('id="modelGrok"') !== -1);
    assert.ok(html.indexOf('id="modelQwen"') !== -1);
    assert.ok(html.indexOf('collectSelectedModels()') !== -1);
    assert.ok(html.indexOf('SpeechRecognition') !== -1);
    assert.ok(html.indexOf('webkitSpeechRecognition') !== -1);
    assert.ok(html.indexOf("lang = \"en-GB\"") !== -1);
    assert.ok(html.indexOf('interimResults = true') !== -1);
    assert.ok(html.indexOf('continuous = true') !== -1);
    assert.ok(html.indexOf('Mic / Voice') !== -1);
    assert.ok(html.indexOf('Listening...') !== -1);
    assert.ok(html.indexOf('id="imgQuality"') !== -1);
    assert.ok(html.indexOf('id="imgStyle"') !== -1);
    assert.ok(html.indexOf('id="imgResolution"') !== -1);
    assert.ok(html.indexOf('id="btnGenerateVideo"') !== -1);
    assert.ok(html.indexOf('id="btnPollVideo"') !== -1);
    assert.ok(html.indexOf('id="btnSaveVideoConfig"') !== -1);
    assert.ok(html.indexOf('id="btnVideoCleanReset"') !== -1);
    assert.ok(html.indexOf('New / Clean Reset') !== -1);
    assert.ok(html.indexOf('id="btnVideoRegenFresh"') !== -1);
    assert.ok(html.indexOf('Regenerate Fresh') !== -1);
    assert.ok(html.indexOf('videoGenSeq') !== -1);
    assert.ok(html.indexOf('isStaleVideoJob') !== -1);
    assert.ok(html.indexOf('cancelVideoPoll') !== -1);
    assert.ok(html.indexOf('cacheBustVideoUrl') !== -1);
    assert.ok(html.indexOf('Save Config') !== -1);
    assert.ok(html.indexOf('<table') === -1);
    assert.ok(html.indexOf('display:grid') === -1 && html.indexOf('display: grid') === -1);
    assert.ok(html.indexOf('display:inline-grid') === -1 && html.indexOf('display: inline-grid') === -1);
    assert.ok(uiSrc.indexOf('<table') === -1);
    assert.ok(uiSrc.indexOf('display:grid') === -1 && uiSrc.indexOf('display: grid') === -1);
    assert.ok(!/\|[-: ]+\|/.test(uiSrc));
    assert.ok(html.indexOf('min-height:var(--tap)') !== -1);
    assert.ok(html.indexOf('#0B0E14') !== -1);
    assert.ok(html.indexOf('min-height:var(--tap)') !== -1);
  });

  it('sets Cache-Control no-store and issues a fresh requestId when the prompt is edited', async function () {
    videoCalls.length = 0;
    const first = await fetch(baseUrl + '/v1/grok/video/generate', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd070-vid-a',
        prompt: 'A paper boat on the Isis at dusk',
        requestId: 'vidreq_should_not_reuse'
      })
    });
    assert.strictEqual(first.status, 200);
    assert.strictEqual(first.headers.get('cache-control'), 'no-store');
    const firstJson = await first.json();
    assert.ok(firstJson.requestId);
    assert.notStrictEqual(firstJson.requestId, 'vidreq_should_not_reuse');

    const second = await fetch(baseUrl + '/v1/grok/video/generate', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd070-vid-b',
        prompt: 'A heron lifting off the Isis at dawn',
        requestId: firstJson.requestId
      })
    });
    assert.strictEqual(second.status, 200);
    assert.strictEqual(second.headers.get('cache-control'), 'no-store');
    const secondJson = await second.json();
    assert.ok(secondJson.requestId);
    assert.notStrictEqual(secondJson.requestId, firstJson.requestId);
    assert.strictEqual(videoCalls.length, 2);
    assert.ok(String(videoCalls[0].prompt).indexOf('paper boat') !== -1);
    assert.ok(String(videoCalls[1].prompt).indexOf('heron lifting off') !== -1);
    assert.notStrictEqual(videoCalls[0].prompt, videoCalls[1].prompt);

    const statusA = await fetch(baseUrl + '/v1/grok/video/status/' + encodeURIComponent(firstJson.requestId) + '?_ts=1&seq=1', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    const statusB = await fetch(baseUrl + '/v1/grok/video/status/' + encodeURIComponent(secondJson.requestId) + '?_ts=2&seq=2', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(statusA.status, 200);
    assert.strictEqual(statusB.status, 200);
    assert.strictEqual(statusA.headers.get('cache-control'), 'no-store');
    assert.strictEqual(statusB.headers.get('cache-control'), 'no-store');
    const statusAJson = await statusA.json();
    const statusBJson = await statusB.json();
    assert.strictEqual(statusAJson.requestId, firstJson.requestId);
    assert.strictEqual(statusBJson.requestId, secondJson.requestId);
    assert.notStrictEqual(statusAJson.videoUrl, statusBJson.videoUrl);
  });

  it('renders /ARC01 clean video reset controls with a stale-poll guard and D-051 compliance', function () {
    const html = buildConsoleHtml({ mountPrefix: '', manifestHref: '/ARC01/manifest.json' });
    const uiSrc = fs.readFileSync(path.join(__dirname, 'console_ui.js'), 'utf8');
    assert.ok(html.indexOf('id="btnVideoCleanReset"') !== -1);
    assert.ok(html.indexOf('New / Clean Reset') !== -1);
    assert.ok(html.indexOf('id="vidPrompt"') !== -1);
    assert.ok(html.indexOf('id="vidPlayer"') !== -1);
    assert.ok(html.indexOf('videoGenSeq') !== -1);
    assert.ok(html.indexOf('isStaleVideoJob') !== -1);
    assert.ok(html.indexOf('beginFreshVideoJob') !== -1);
    assert.ok(html.indexOf('cache: "no-store"') !== -1);
    assert.ok(html.indexOf('<table') === -1);
    assert.ok(html.indexOf('display:grid') === -1 && html.indexOf('display: grid') === -1);
    assert.ok(html.indexOf('display:inline-grid') === -1 && html.indexOf('display: inline-grid') === -1);
    assert.ok(uiSrc.indexOf('<table') === -1);
    assert.ok(uiSrc.indexOf('display:grid') === -1 && uiSrc.indexOf('display: grid') === -1);
    assert.ok(!/\|[-: ]+\|/.test(uiSrc));
  });
});
