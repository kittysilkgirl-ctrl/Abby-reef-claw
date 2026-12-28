'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const { createEdgeApp } = require('./server.js');
const { buildConsoleHtml } = require('./console_ui.js');
const {
  resolveProviderChain,
  validateBuildRequest,
  buildSystemPrompt,
  buildUserPrompt,
  formatGrokBotBrief,
  validateWebhookUrl,
  createPromptBuilder
} = require('./prompt_builder.js');

const TOKEN = 'edge-tok-d069-prompt-builder';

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

function imageJson(label) {
  return JSON.stringify({
    title: label + ' still',
    prompt: label + ' image prompt: subject, 50mm framing, soft window light, muted teal palette, calm mood, 3:4, photographic style. If this uses SK\'s own photos, keep the exact likeness and do not substitute generic lookalikes.',
    negativePrompt: 'generic lookalikes, watermark, extra fingers',
    technicalNotes: 'British English still-image prompt for Grok Image.'
  });
}

function filmJson(label, seedance, trauma) {
  let prompt = label + ' film prompt with continuous motion, never a slideshow. Shot 1: slow dolly in. Lighting continuity across cuts. Pacing is measured. Audible mid-range sound cues from 300 Hz to 2 kHz for Android phone speakers.';
  if (seedance) {
    prompt += ' Seedance guidance: camera choreography, motion vectors, physics, texture, lighting continuity, and temporal stability.';
  }
  if (trauma) {
    prompt += ' Trauma-informed gentle mode: gentle dissolves or dip-to-dark fades, softened luminance glare, no flashing, locked caption zone.';
  }
  return JSON.stringify({
    title: label + ' film',
    prompt: prompt,
    negativePrompt: 'slideshow, frozen frames, flashing lights',
    technicalNotes: seedance ? 'Seedance complex motion guidance.' : 'Grok Video continuous motion.'
  });
}

describe('D-069 helper units', function () {
  it('builds a Qwen-first chain and honours an explicit Grok or Gemini override', function () {
    assert.deepStrictEqual(resolveProviderChain('qwen', false), ['qwen', 'grok', 'gemini']);
    assert.deepStrictEqual(resolveProviderChain('grok', true), ['grok']);
    assert.deepStrictEqual(resolveProviderChain('gemini', true), ['gemini']);
    const imageReq = validateBuildRequest({ mode: 'image', brief: 'harbour at dusk' });
    assert.strictEqual(imageReq.ok, true);
    assert.strictEqual(imageReq.target, 'grok-image');
    const filmSys = buildSystemPrompt({ mode: 'film', target: 'seedance', traumaInformed: true });
    assert.ok(filmSys.indexOf('never a slideshow') !== -1 || filmSys.indexOf('Never describe a slideshow') !== -1);
    assert.ok(filmSys.indexOf('300 Hz') !== -1);
    assert.ok(filmSys.indexOf('Seedance') !== -1);
    assert.ok(filmSys.indexOf('camera choreography') !== -1);
    assert.ok(filmSys.indexOf('dip-to-dark') !== -1);
    const imageSys = buildSystemPrompt({ mode: 'image', target: 'grok-image' });
    assert.ok(imageSys.indexOf('British English') !== -1);
    assert.ok(imageSys.indexOf('generic lookalikes') !== -1);
    const refined = buildUserPrompt({
      mode: 'image',
      target: 'grok-image',
      brief: 'harbour',
      previousPrompt: 'old prompt',
      refinementInstruction: 'warmer light',
      iterative: true,
      traumaInformed: false
    });
    assert.ok(refined.indexOf('iterative refinement') !== -1);
    assert.ok(refined.indexOf('old prompt') !== -1);
    assert.ok(refined.indexOf('warmer light') !== -1);
    const brief = formatGrokBotBrief({
      title: 'Harbour',
      mode: 'image',
      target: 'grok-image',
      prompt: 'A quiet harbour',
      negativePrompt: 'watermark',
      technicalNotes: '3:4',
      timestamp: '2026-12-27T21:00:00.000Z'
    });
    assert.ok(brief.indexOf('Grok Bot handoff') !== -1);
    assert.ok(brief.indexOf('A quiet harbour') !== -1);
    assert.strictEqual(validateWebhookUrl('https://example.test/hook').ok, true);
    assert.strictEqual(validateWebhookUrl('http://127.0.0.1:9/hook').ok, true);
    assert.strictEqual(validateWebhookUrl('http://evil.example/hook').ok, false);
  });
});

describe('D-069 prompt builder IoC failover', function () {
  it('selects Qwen first and fails over to Grok when Qwen is unreachable', async function () {
    const calls = [];
    const live = createPromptBuilder({
      cfg: { qwenModel: 'qwen-test', promptBuilderGrokModel: 'grok-3-mini', promptBuilderGeminiModel: 'gemini-2.5-flash-lite' },
      invokeQwenRaw: async function () {
        calls.push('qwen');
        return { ok: true, reply: imageJson('Qwen'), model: 'qwen-test' };
      },
      invokeGrokCall: async function () {
        calls.push('grok');
        return { ok: true, text: imageJson('Grok'), model: 'grok-3-mini' };
      },
      invokeGeminiCall: async function () {
        calls.push('gemini');
        return { ok: false, error: 'should_not_run' };
      }
    });
    const qwenBuilt = await live.buildPrompt({ mode: 'image', brief: 'Oxford canal at dusk' }, 'ioc-qwen');
    assert.strictEqual(qwenBuilt.provider, 'qwen');
    assert.strictEqual(qwenBuilt.usedFailover, false);
    assert.strictEqual(qwenBuilt.failoverReason, '');
    assert.deepStrictEqual(calls, ['qwen']);

    calls.length = 0;
    const failover = createPromptBuilder({
      cfg: { qwenModel: 'qwen-test', promptBuilderGrokModel: 'grok-3-mini', promptBuilderGeminiModel: 'gemini-2.5-flash-lite' },
      invokeQwenRaw: async function () {
        calls.push('qwen');
        return { ok: false, error: 'qwen_health_UNREACHABLE', model: 'qwen-test' };
      },
      invokeGrokCall: async function () {
        calls.push('grok');
        return { ok: true, text: imageJson('Grok'), model: 'grok-3-mini' };
      },
      invokeGeminiCall: async function () {
        calls.push('gemini');
        return { ok: true, text: imageJson('Gemini'), model: 'gemini-2.5-flash-lite' };
      }
    });
    const grokBuilt = await failover.buildPrompt({ mode: 'image', brief: 'Oxford canal at dusk' }, 'ioc-grok');
    assert.strictEqual(grokBuilt.provider, 'grok');
    assert.strictEqual(grokBuilt.model, 'grok-3-mini');
    assert.strictEqual(grokBuilt.usedFailover, true);
    assert.ok(String(grokBuilt.failoverReason).indexOf('qwen:') === 0);
    assert.deepStrictEqual(calls, ['qwen', 'grok']);
  });

  it('emits Seedance and trauma-informed film guidance and supports iterative refinement', async function () {
    const prompts = [];
    const mod = createPromptBuilder({
      cfg: { qwenModel: 'qwen-test' },
      invokeQwenRaw: async function (prompt) {
        prompts.push(String(prompt || ''));
        if (String(prompt).indexOf('iterative refinement') !== -1) {
          return { ok: true, reply: filmJson('Refined', true, true), model: 'qwen-test' };
        }
        if (String(prompt).indexOf('Target: seedance') !== -1) {
          return { ok: true, reply: filmJson('Seedance', true, String(prompt).indexOf('Trauma-informed gentle mode: on') !== -1), model: 'qwen-test' };
        }
        return { ok: true, reply: filmJson('Film', false, false), model: 'qwen-test' };
      },
      invokeGrokCall: async function () { return { ok: false, error: 'unused' }; },
      invokeGeminiCall: async function () { return { ok: false, error: 'unused' }; }
    });
    const seedance = await mod.buildPrompt({
      mode: 'film',
      target: 'seedance',
      brief: 'A paper boat on the Isis',
      traumaInformed: true,
      durationSec: 8
    }, 'ioc-seedance');
    assert.strictEqual(seedance.ok, true);
    assert.ok(seedance.prompt.indexOf('continuous motion') !== -1);
    assert.ok(seedance.prompt.indexOf('slideshow') !== -1);
    assert.ok(seedance.prompt.indexOf('300 Hz') !== -1);
    assert.ok(seedance.prompt.indexOf('camera choreography') !== -1);
    assert.ok(seedance.prompt.indexOf('dip-to-dark') !== -1);
    const refined = await mod.buildPrompt({
      mode: 'film',
      target: 'seedance',
      brief: 'A paper boat on the Isis',
      previousPrompt: seedance.prompt,
      refinementInstruction: 'Slow the camera and keep the caption zone locked',
      traumaInformed: true
    }, 'ioc-refine');
    assert.strictEqual(refined.iterative, true);
    assert.ok(prompts.some(function (p) { return p.indexOf('Slow the camera') !== -1; }));
  });
});

describe('D-069 /v1/prompt-builder HTTP, webhook relay, and /health', function () {
  const llmPayloads = { qwen: [], gemini: [], grok: [], webhook: [] };
  let qwenMode = 'json';
  let grokMode = 'json';
  let geminiMode = 'json';
  let mockUpstream;
  let app;
  let webhookApp;
  let baseUrl;
  let webhookBase;
  let edgePort;
  const bearer = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };

  before(async function () {
    mockUpstream = http.createServer(function (req, res) {
      const chunks = [];
      req.on('data', function (c) { chunks.push(c); });
      req.on('end', function () {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? (function () { try { return JSON.parse(raw); } catch (e) { return {}; } })() : {};
        const parsedUrl = new URL(req.url, 'http://127.0.0.1');

        if (parsedUrl.pathname === '/health' || parsedUrl.pathname === '/v1/models') {
          if (qwenMode === 'offline') {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'down' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok' }));
          return;
        }

        if (parsedUrl.pathname === '/rpc') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 1,
            result: [
              { status: 'OK', result: null },
              { status: 'OK', result: [{ id: 'adhesive_token:hist_d069_001' }] }
            ]
          }));
          return;
        }

        if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
          llmPayloads.gemini.push(body);
          if (geminiMode === 'fail') {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'gemini_down' }));
            return;
          }
          const prompt = ((((body.contents || [])[0] || {}).parts || [])[0] || {}).text || '';
          const sys = (((body.systemInstruction || {}).parts || [])[0] || {}).text || '';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          const film = String(prompt).indexOf('Mode: film') !== -1 || String(sys).indexOf('Film Prompt Builder') !== -1;
          const seedance = String(prompt).indexOf('Target: seedance') !== -1;
          const trauma = String(prompt).indexOf('Trauma-informed gentle mode: on') !== -1;
          res.end(JSON.stringify({
            candidates: [{
              finishReason: 'STOP',
              content: { parts: [{ text: film ? filmJson('Gemini', seedance, trauma) : imageJson('Gemini') }] }
            }]
          }));
          return;
        }

        if (parsedUrl.pathname === '/grok/chat/completions') {
          llmPayloads.grok.push(body);
          if (grokMode === 'fail') {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'grok_down' }));
            return;
          }
          const user = ((body.messages || []).filter(function (m) { return m.role === 'user'; })[0] || {}).content || '';
          const sys = ((body.messages || []).filter(function (m) { return m.role === 'system'; })[0] || {}).content || '';
          const film = String(user).indexOf('Mode: film') !== -1 || String(sys).indexOf('Film Prompt Builder') !== -1;
          const seedance = String(user).indexOf('Target: seedance') !== -1;
          const trauma = String(user).indexOf('Trauma-informed gentle mode: on') !== -1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { content: film ? filmJson('Grok', seedance, trauma) : imageJson('Grok') } }]
          }));
          return;
        }

        if (parsedUrl.pathname === '/v1/chat/completions') {
          llmPayloads.qwen.push(body);
          if (qwenMode === 'offline') {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'qwen_offline' }));
            return;
          }
          const user = ((body.messages || []).filter(function (m) { return m.role === 'user'; })[0] || {}).content || '';
          const sys = ((body.messages || []).filter(function (m) { return m.role === 'system'; })[0] || {}).content || '';
          const film = String(user).indexOf('Mode: film') !== -1 || String(sys).indexOf('Film Prompt Builder') !== -1;
          const seedance = String(user).indexOf('Target: seedance') !== -1;
          const trauma = String(user).indexOf('Trauma-informed gentle mode: on') !== -1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { content: film ? filmJson('Qwen', seedance, trauma) : imageJson('Qwen') } }]
          }));
          return;
        }

        if (parsedUrl.pathname === '/grokbot/hook') {
          llmPayloads.webhook.push({ headers: req.headers, body: body });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, accepted: true }));
          return;
        }

        res.writeHead(404);
        res.end();
      });
    });

    const upPort = await listenEphemeral(mockUpstream);
    const common = {
      port: 0,
      clientToken: TOKEN,
      vllmBaseUrl: 'http://127.0.0.1:' + upPort + '/v1',
      vllmKey: 'vllm-k',
      geminiBaseUrl: 'http://127.0.0.1:' + upPort + '/models',
      geminiKey: 'gem-k',
      grokUrl: 'http://127.0.0.1:' + upPort + '/grok/chat/completions',
      xaiKey: 'xai-k',
      surrealRpcUrl: 'http://127.0.0.1:' + upPort + '/rpc',
      surrealPass: 'surreal-p',
      qwenConnectTimeoutMs: 400,
      quietLogs: true
    };
    app = createEdgeApp(common);
    edgePort = await listenEphemeral(app.server);
    baseUrl = 'http://127.0.0.1:' + edgePort;

    webhookApp = createEdgeApp(Object.assign({}, common, {
      grokBotWebhookUrl: 'http://127.0.0.1:' + upPort + '/grokbot/hook',
      grokBotWebhookToken: 'hook-secret-token'
    }));
    const webhookPort = await listenEphemeral(webhookApp.server);
    webhookBase = 'http://127.0.0.1:' + webhookPort;
  });

  after(async function () {
    if (app && app.server) await closeServer(app.server);
    if (webhookApp && webhookApp.server) await closeServer(webhookApp.server);
    if (mockUpstream) await closeServer(mockUpstream);
  });

  it('exposes prompt builder capability on /health without secrets and rejects unauthenticated builds', async function () {
    const health = await (await fetch(baseUrl + '/health', { headers: { Authorization: 'Bearer ' + TOKEN } })).json();
    assert.strictEqual(health.version, 'd071');
    assert.ok(health.promptBuilder);
    assert.strictEqual(health.promptBuilder.available, true);
    assert.strictEqual(health.promptBuilder.defaultProvider, 'qwen');
    assert.strictEqual(health.promptBuilder.defaultModels.grok, 'grok-3-mini');
    assert.strictEqual(health.promptBuilder.defaultModels.gemini, 'gemini-2.5-flash-lite');
    assert.strictEqual(health.promptBuilder.grokBotWebhookConfigured, false);
    const dumped = JSON.stringify(health);
    assert.ok(dumped.indexOf('vllm-k') === -1);
    assert.ok(dumped.indexOf('xai-k') === -1);
    assert.ok(dumped.indexOf(TOKEN) === -1);
    assert.ok(dumped.indexOf('hook-secret-token') === -1);

    const unauth = await fetch(baseUrl + '/v1/prompt-builder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'd069-unauth', mode: 'image', brief: 'canal' })
    });
    assert.strictEqual(unauth.status, 401);
  });

  it('builds with Qwen first, failovers when Qwen is unreachable, and honours an explicit Gemini override', async function () {
    qwenMode = 'json';
    grokMode = 'json';
    geminiMode = 'json';
    llmPayloads.qwen.length = 0;
    const qwenRes = await fetch(baseUrl + '/v1/prompt-builder', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd069-qwen-first',
        mode: 'image',
        target: 'grok-image',
        brief: 'Use my own photo of the Oxford canal at dusk'
      })
    });
    assert.strictEqual(qwenRes.status, 200);
    const qwenJson = await qwenRes.json();
    assert.strictEqual(qwenJson.ok, true);
    assert.strictEqual(qwenJson.provider, 'qwen');
    assert.strictEqual(qwenJson.usedFailover, false);
    assert.strictEqual(qwenJson.failoverReason, '');
    assert.ok(qwenJson.prompt.indexOf('generic lookalikes') !== -1);
    assert.ok(llmPayloads.qwen.length >= 1);

    qwenMode = 'offline';
    llmPayloads.grok.length = 0;
    const grokRes = await fetch(baseUrl + '/v1/prompt-builder', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd069-failover-grok',
        mode: 'image',
        brief: 'Harbour lights on the Thames'
      })
    });
    const grokJson = await grokRes.json();
    assert.strictEqual(grokJson.provider, 'grok');
    assert.strictEqual(grokJson.model, 'grok-3-mini');
    assert.strictEqual(grokJson.usedFailover, true);
    assert.ok(String(grokJson.failoverReason).length > 0);
    assert.ok(llmPayloads.grok.length >= 1);

    qwenMode = 'json';
    llmPayloads.gemini.length = 0;
    llmPayloads.qwen.length = 0;
    const gemRes = await fetch(baseUrl + '/v1/prompt-builder', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd069-gemini-override',
        mode: 'image',
        brief: 'A quiet studio portrait',
        provider: 'gemini'
      })
    });
    const gemJson = await gemRes.json();
    assert.strictEqual(gemJson.provider, 'gemini');
    assert.strictEqual(gemJson.usedFailover, false);
    assert.ok(llmPayloads.gemini.length >= 1);
    assert.strictEqual(llmPayloads.qwen.length, 0);
  });

  it('builds film, Seedance, trauma-informed, and iterative refinement prompts', async function () {
    qwenMode = 'json';
    const filmRes = await fetch(baseUrl + '/v1/prompt-builder', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd069-film',
        mode: 'film',
        target: 'grok-video',
        brief: 'A paper boat drifting under Folly Bridge',
        durationSec: 8
      })
    });
    const filmJsonBody = await filmRes.json();
    assert.strictEqual(filmJsonBody.mode, 'film');
    assert.ok(filmJsonBody.prompt.indexOf('continuous motion') !== -1);
    assert.ok(filmJsonBody.prompt.indexOf('300 Hz') !== -1);
    assert.ok(filmJsonBody.negativePrompt.indexOf('slideshow') !== -1);

    const seedRes = await fetch(baseUrl + '/v1/prompt-builder', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd069-seedance',
        mode: 'film',
        target: 'seedance',
        brief: 'A paper boat drifting under Folly Bridge',
        traumaInformed: true
      })
    });
    const seedJson = await seedRes.json();
    assert.strictEqual(seedJson.target, 'seedance');
    assert.ok(seedJson.prompt.indexOf('camera choreography') !== -1);
    assert.ok(seedJson.prompt.indexOf('dip-to-dark') !== -1);

    const refineRes = await fetch(baseUrl + '/v1/prompt-builder', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd069-refine',
        mode: 'film',
        target: 'seedance',
        brief: 'A paper boat drifting under Folly Bridge',
        previousPrompt: seedJson.prompt,
        refinementInstruction: 'Slow the dolly and keep the caption zone locked',
        traumaInformed: true
      })
    });
    const refineJson = await refineRes.json();
    assert.strictEqual(refineJson.iterative, true);
    assert.ok(refineJson.prompt.length > 20);
  });

  it('returns an honest clipboard fallback when no webhook is configured and relays when a webhook is set', async function () {
    const local = await fetch(baseUrl + '/v1/prompt-builder/send-to-grokbot', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd069-no-hook',
        title: 'Canal still',
        mode: 'image',
        target: 'grok-image',
        prompt: 'Oxford canal at dusk, exact likeness from my photo',
        negativePrompt: 'generic lookalikes',
        technicalNotes: '3:4'
      })
    });
    assert.strictEqual(local.status, 200);
    const localJson = await local.json();
    assert.strictEqual(localJson.ok, true);
    assert.strictEqual(localJson.relayed, false);
    assert.strictEqual(localJson.reason, 'no_webhook_configured');
    assert.ok(String(localJson.formattedBrief).indexOf('Oxford canal at dusk') !== -1);
    assert.ok(String(localJson.formattedBrief).indexOf('Grok Bot handoff') !== -1);

    llmPayloads.webhook.length = 0;
    const relayed = await fetch(webhookBase + '/v1/prompt-builder/send-to-grokbot', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd069-hook',
        title: 'Canal still',
        mode: 'image',
        target: 'grok-image',
        prompt: 'Oxford canal at dusk, exact likeness from my photo',
        negativePrompt: 'generic lookalikes',
        technicalNotes: '3:4'
      })
    });
    assert.strictEqual(relayed.status, 200);
    const relayJson = await relayed.json();
    assert.strictEqual(relayJson.ok, true);
    assert.strictEqual(relayJson.relayed, true);
    assert.ok(String(relayJson.formattedBrief).indexOf('Grok Bot handoff') !== -1);
    assert.strictEqual(llmPayloads.webhook.length, 1);
    assert.strictEqual(llmPayloads.webhook[0].headers.authorization, 'Bearer hook-secret-token');
    assert.ok(JSON.stringify(relayJson).indexOf('hook-secret-token') === -1);

    const healthHook = await (await fetch(webhookBase + '/health', { headers: { Authorization: 'Bearer ' + TOKEN } })).json();
    assert.strictEqual(healthHook.promptBuilder.grokBotWebhookConfigured, true);
    assert.ok(JSON.stringify(healthHook).indexOf('grokbot/hook') === -1);
    assert.ok(JSON.stringify(healthHook).indexOf('hook-secret-token') === -1);
  });

  it('protects cookie POSTs with CSRF and keeps /ARC01 prompt builder D-051 compliant', async function () {
    const mint = await fetch(baseUrl + '/v1/console/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN })
    });
    assert.strictEqual(mint.status, 200);
    const cookie = 'abby_session=' + parseSetCookie(mint.headers.get('set-cookie'));
    const csrfMissing = await fetch(baseUrl + '/v1/prompt-builder', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:' + edgePort
      },
      body: JSON.stringify({ correlationId: 'd069-csrf', mode: 'image', brief: 'canal' })
    });
    assert.strictEqual(csrfMissing.status, 403);

    const html = buildConsoleHtml({ mountPrefix: '', manifestHref: '/ARC01/manifest.json' });
    const uiSrc = fs.readFileSync(path.join(__dirname, 'console_ui.js'), 'utf8');
    assert.ok(html.indexOf('Prompt Builder') !== -1);
    assert.ok(html.indexOf('Film / Video') !== -1);
    assert.ok(html.indexOf('Qwen (default, auto-failover)') !== -1);
    assert.ok(html.indexOf('Send to Grok Bot') !== -1);
    assert.ok(html.indexOf('Use in Studio as image') !== -1);
    assert.ok(html.indexOf('Use in Studio as T2V') !== -1);
    assert.ok(html.indexOf('Trauma-informed gentle mode') !== -1);
    assert.ok(html.indexOf('id="btnPbBuild"') !== -1);
    assert.ok(html.indexOf('<table') === -1);
    assert.ok(html.indexOf('display:grid') === -1 && html.indexOf('display: grid') === -1);
    assert.ok(html.indexOf('display:inline-grid') === -1 && html.indexOf('display: inline-grid') === -1);
    assert.ok(uiSrc.indexOf('<table') === -1);
    assert.ok(uiSrc.indexOf('display:grid') === -1 && uiSrc.indexOf('display: grid') === -1);
    assert.ok(!/\|[-: ]+\|/.test(uiSrc), 'D-051 forbids Markdown pipe tables');
    assert.ok(html.indexOf('min-height:var(--tap)') !== -1);
  });
});
