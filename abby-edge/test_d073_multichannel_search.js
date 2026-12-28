'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const {
  createEdgeApp,
  extractAntigravitySpec,
  buildGrokSearchTools,
  sanitizeGrokHttpErrorSnippet,
  buildGeminiLiveSearchGroundingInstruction,
  researchUserPromptFromPlan
} = require('./server.js');
const { buildConsoleHtml } = require('./console_ui.js');
const {
  deterministicSpellCorrect,
  deterministicCraftedQueries,
  pickFetchableSearchUrls,
  isLoginWalledUrl,
  injectEvidenceIntoPrompt
} = require('./query_planner.js');
const {
  shouldRunBrowserAugmentation,
  extractGeminiGrounding,
  extractGrokResponsesPayload
} = require('./web_research_augmenter.js');

const TOKEN = 'edge-tok-d073-search';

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

describe('D-073 query planner helpers', function () {
  it('spell-corrects the Thames catfish example without changing intent', function () {
    const corrected = deterministicSpellCorrect('wels catfsh size in river thmes near oxfrd');
    assert.strictEqual(corrected, 'wels catfish size in River Thames near Oxford');
    const crafted = deterministicCraftedQueries(corrected);
    assert.ok(crafted.google.length >= 2 && crafted.google.length <= 3);
    assert.ok(crafted.x.length >= 1 && crafted.x.length <= 2);
    assert.ok(crafted.tiktok.every(function (q) { return q.indexOf('site:tiktok.com') !== -1; }));
    assert.ok(crafted.facebook.every(function (q) { return q.indexOf('site:facebook.com') !== -1; }));
  });

  it('skips login-walled social URLs when picking browser targets', function () {
    assert.strictEqual(isLoginWalledUrl('https://www.facebook.com/somepage'), true);
    assert.strictEqual(isLoginWalledUrl('https://x.com/abby'), true);
    const picked = pickFetchableSearchUrls([
      { url: 'https://www.facebook.com/loginwall' },
      { url: 'https://www.tiktok.com/@clip' },
      { url: 'https://x.com/post/1' },
      { url: 'https://www.nhs.uk/oxfordshire', title: 'NHS' },
      { url: 'https://www.gov.uk/guidance' }
    ], 3);
    assert.deepStrictEqual(picked, ['https://www.nhs.uk/oxfordshire', 'https://www.gov.uk/guidance']);
  });

  it('runs research augmentation for CHAT when webSearch is true', function () {
    assert.strictEqual(shouldRunBrowserAugmentation('CHAT', { webSearch: true }), true);
    assert.strictEqual(shouldRunBrowserAugmentation('CHAT', {}), false);
  });

  it('parses Gemini citations and Grok Responses usage', function () {
    const gem = extractGeminiGrounding({
      candidates: [{
        groundingMetadata: {
          groundingChunks: [{ web: { title: 'NHS', uri: 'https://www.nhs.uk/cite', snippet: 'clinic' } }]
        },
        content: { parts: [{ text: 'ok', annotations: [{ url_citation: { title: 'Gov', url: 'https://www.gov.uk/x' } }] }] }
      }]
    });
    assert.ok(gem.groundingSources.some(function (s) { return s.url === 'https://www.nhs.uk/cite' && s.channel === 'google'; }));
    const grok = extractGrokResponsesPayload({
      output_text: 'Live X thread found.',
      citations: ['https://x.com/example/status/1'],
      server_side_tool_usage: { web_search_calls: 2, x_search_calls: 1 }
    });
    assert.strictEqual(grok.serverSideToolUsage.web_search_calls, 2);
    assert.strictEqual(grok.groundingSources[0].channel, 'x');
  });

  it('strips a trailing markdown fence from the Antigravity spec', function () {
    const spec = extractAntigravitySpec('ANTIGRAVITY HANDOFF SPEC\nGoal: ship\n```');
    assert.strictEqual(spec.indexOf('```'), -1);
    assert.ok(spec.indexOf('Goal: ship') !== -1);
  });

  it('injects channel-tagged evidence into the Qwen prompt', function () {
    const injected = injectEvidenceIntoPrompt('Answer from evidence.', [
      { channel: 'google', title: 'NHS', url: 'https://www.nhs.uk', snippet: 'repeat' }
    ]);
    assert.ok(injected.indexOf('LIVE SEARCH EVIDENCE') !== -1);
    assert.ok(injected.indexOf('[google]') !== -1);
  });

  it('sends exactly x_search and one web_search tool', function () {
    assert.deepStrictEqual(buildGrokSearchTools(), [
      { type: 'x_search' },
      { type: 'web_search' }
    ]);
    assert.strictEqual(buildGrokSearchTools().filter(function (t) { return t.type === 'web_search'; }).length, 1);
    assert.strictEqual(JSON.stringify(buildGrokSearchTools()).indexOf('allowed_domains'), -1);
  });

  it('sanitizes Grok HTTP error snippets without leaking secrets', function () {
    const fakeKey = 'xai-' + 'abcd'.repeat(4);
    const snippet = sanitizeGrokHttpErrorSnippet('bad\u0007tool\n{"error":"duplicate web_search","key":"' + fakeKey + '"}' + 'x'.repeat(240));
    assert.ok(snippet.length <= 200);
    assert.strictEqual(snippet.indexOf('\u0007'), -1);
    assert.strictEqual(snippet.indexOf('\n'), -1);
    assert.strictEqual(snippet.indexOf(fakeKey), -1);
    assert.ok(snippet.indexOf('[redacted]') !== -1);
  });

  it('builds a Gemini live Google Search grounding directive from the query plan', function () {
    const instruction = buildGeminiLiveSearchGroundingInstruction({
      spellCorrectedQuery: 'wels catfish size in River Thames near Oxford',
      craftedQueries: {
        google: ['wels catfish River Thames Oxford', 'catfish size Oxford'],
        tiktok: ['site:tiktok.com wels catfish'],
        facebook: ['site:facebook.com wels catfish']
      }
    }, 'wels catfsh size in river thmes near oxfrd');
    assert.ok(instruction.indexOf('LIVE GOOGLE SEARCH GROUNDING') !== -1);
    assert.ok(instruction.indexOf('Run live Google Search') !== -1);
    assert.ok(instruction.indexOf('wels catfish size in River Thames near Oxford') !== -1);
    assert.ok(instruction.indexOf('wels catfish River Thames Oxford') !== -1);
    assert.ok(instruction.indexOf('site:tiktok.com wels catfish') !== -1);
    assert.ok(instruction.indexOf('site:facebook.com wels catfish') !== -1);
  });

  it('prefers spellCorrectedQuery over the raw typo for research augmentation', function () {
    assert.strictEqual(
      researchUserPromptFromPlan({ spellCorrectedQuery: 'wels catfish size in River Thames near Oxford' }, 'wels catfsh size in river thmes near oxfrd'),
      'wels catfish size in River Thames near Oxford'
    );
    assert.strictEqual(researchUserPromptFromPlan({}, 'raw query'), 'raw query');
  });
});

describe('D-073 fan-out integration', function () {
  let mockUpstream;
  let app;
  let baseUrl;
  const llmPayloads = { gemini: [], grok: [], qwen: [], browser: [], responses: [] };

  before(async function () {
    mockUpstream = http.createServer(function (req, res) {
      const chunks = [];
      req.on('data', function (c) { chunks.push(c); });
      req.on('end', function () {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch (e) { body = {}; }
        const parsedUrl = new URL(req.url, 'http://127.0.0.1');

        if (parsedUrl.pathname === '/health' || parsedUrl.pathname === '/v1/models') {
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
              { status: 'OK', result: [{ id: 'adhesive_token:hist_d073' }] }
            ]
          }));
          return;
        }
        if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
          llmPayloads.gemini.push(body);
          const prompt = ((((body.contents || [])[0] || {}).parts || [])[0] || {}).text || '';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (String(prompt).indexOf('Return strict JSON only') !== -1) {
            res.end(JSON.stringify({
              candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"spellCorrectedQuery":"wels catfish size in River Thames near Oxford","craftedQueries":{"google":["wels catfish River Thames Oxford","catfish size Oxford"],"x":["wels catfish Thames"],"tiktok":["site:tiktok.com wels catfish"],"facebook":["site:facebook.com wels catfish"]}}' }] } }]
            }));
            return;
          }
          res.end(JSON.stringify({
            candidates: [{
              finishReason: 'STOP',
              content: { parts: [{ text: 'Gemini grounded reply about wels catfish.' }] },
              groundingMetadata: Array.isArray(body.tools) ? {
                groundingChunks: [
                  { web: { title: 'Thames Angling', uri: 'https://www.example.org/thames-catfish', snippet: 'large wels' } },
                  { web: { title: 'FB wall', uri: 'https://www.facebook.com/walled' } }
                ],
                webSearchQueries: ['wels catfish River Thames']
              } : undefined
            }]
          }));
          return;
        }
        if (parsedUrl.pathname === '/grok/responses') {
          llmPayloads.responses.push(body);
          llmPayloads.grok.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            output_text: 'Grok found a public X thread.',
            citations: [
              { title: 'X thread', url: 'https://x.com/angler/status/1' },
              { title: 'Open page', url: 'https://www.example.org/open-catfish' }
            ],
            server_side_tool_usage: { web_search_calls: 2, x_search_calls: 1 }
          }));
          return;
        }
        if (parsedUrl.pathname === '/grok/chat/completions') {
          llmPayloads.grok.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'Grok chat reply.' } }] }));
          return;
        }
        if (parsedUrl.pathname === '/v1/chat/completions') {
          llmPayloads.qwen.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'Qwen reasoned over shared evidence.' } }] }));
          return;
        }
        if (parsedUrl.pathname === '/browser/run') {
          llmPayloads.browser.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ final_response: 'Browser excerpt from https://www.example.org/thames-catfish' }));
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
      vllmKey: 'vllm-k',
      geminiBaseUrl: 'http://127.0.0.1:' + upPort + '/models',
      geminiKey: 'gem-k',
      grokUrl: 'http://127.0.0.1:' + upPort + '/grok/chat/completions',
      xaiKey: 'xai-k',
      browserUrl: 'http://127.0.0.1:' + upPort + '/browser/run',
      browserToken: 'browser-k',
      surrealRpcUrl: 'http://127.0.0.1:' + upPort + '/rpc',
      surrealPass: 'surreal-p',
      qwenConnectTimeoutMs: 400,
      queryPlanTimeoutMs: 800,
      quietLogs: true
    });
    const edgePort = await listenEphemeral(app.server);
    baseUrl = 'http://127.0.0.1:' + edgePort;
  });

  after(async function () {
    if (app && app.server) await closeServer(app.server);
    if (mockUpstream) await closeServer(mockUpstream);
  });

  it('runs CHAT webSearch without mode_exempt_chat and returns crafted queries', async function () {
    llmPayloads.gemini.length = 0;
    llmPayloads.responses.length = 0;
    llmPayloads.qwen.length = 0;
    llmPayloads.browser.length = 0;
    const res = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd073-chat-search',
        query: 'wels catfsh size in river thmes near oxfrd',
        mode: 'CHAT',
        webSearch: true,
        legs: ['gemini', 'grok', 'qwen', 'browser']
      })
    });
    assert.strictEqual(res.status, 200);
    const json = await res.json();
    assert.strictEqual(json.webSearch, true);
    assert.ok(String(json.spellCorrectedQuery).toLowerCase().indexOf('catfish') !== -1);
    assert.ok(json.craftedQueries.google.length >= 2);
    assert.ok(json.craftedQueries.x.length >= 1);
    assert.ok(json.craftedQueries.tiktok[0].indexOf('site:tiktok.com') !== -1);
    assert.ok(json.craftedQueries.facebook[0].indexOf('site:facebook.com') !== -1);
    assert.notStrictEqual(json.researchAugmentation.reason, 'mode_exempt_chat');
    assert.strictEqual(json.researchAugmentation.ran, true);
    const researchHaystack = [
      json.researchAugmentation.googleQuery,
      json.researchAugmentation.googleUrl,
      json.researchAugmentation.manufacturedPrompt
    ].join('\n').toLowerCase();
    assert.ok(researchHaystack.indexOf('catfish') !== -1);
    assert.ok(researchHaystack.indexOf('thames') !== -1);
    assert.ok(researchHaystack.indexOf('oxford') !== -1);
    assert.strictEqual(researchHaystack.indexOf('catfsh'), -1);
    assert.strictEqual(researchHaystack.indexOf('thmes'), -1);
    assert.strictEqual(researchHaystack.indexOf('oxfrd'), -1);

    const gemCall = llmPayloads.gemini.find(function (p) { return Array.isArray(p.tools); });
    assert.ok(gemCall);
    assert.deepStrictEqual(gemCall.tools, [{ google_search: {} }]);
    const gemPrompt = ((((gemCall.contents || [])[0] || {}).parts || [])[0] || {}).text || '';
    assert.ok(gemPrompt.indexOf('LIVE GOOGLE SEARCH GROUNDING') !== -1);
    assert.ok(gemPrompt.indexOf('Run live Google Search') !== -1);
    assert.ok(gemPrompt.indexOf(json.spellCorrectedQuery) !== -1);
    assert.ok(gemPrompt.indexOf(json.craftedQueries.google[0]) !== -1);
    assert.ok(gemPrompt.indexOf('site:tiktok.com') !== -1);
    assert.ok(gemPrompt.indexOf('site:facebook.com') !== -1);

    const grokCall = llmPayloads.responses[0];
    assert.ok(grokCall);
    assert.strictEqual(grokCall.search_parameters, undefined);
    assert.deepStrictEqual(grokCall.tools, [{ type: 'x_search' }, { type: 'web_search' }]);
    assert.strictEqual(grokCall.tool_choice, 'required');
    const grokUser = ((grokCall.input || []).filter(function (m) { return m.role === 'user'; })[0] || {}).content || '';
    assert.ok(String(grokUser).indexOf('MUST invoke live web_search and/or x_search') !== -1);

    const grokBranch = json.branches.find(function (b) { return b.leg === 'grok'; });
    assert.ok(grokBranch.groundingSources.some(function (s) { return s.channel === 'x'; }));
    assert.strictEqual(grokBranch.serverSideToolUsage.x_search_calls, 1);

    const gemBranch = json.branches.find(function (b) { return b.leg === 'gemini'; });
    assert.ok(gemBranch.groundingSources.some(function (s) { return s.url === 'https://www.example.org/thames-catfish'; }));

    const qwenSawEvidence = llmPayloads.qwen.some(function (payload) {
      const qwenUser = ((payload.messages || []).filter(function (m) { return m.role === 'user'; })[0] || {}).content || '';
      return String(qwenUser).indexOf('LIVE SEARCH EVIDENCE') !== -1;
    });
    assert.ok(qwenSawEvidence, 'Qwen fan-out prompt must include channel-tagged search evidence');

    const browserBranch = json.branches.find(function (b) { return b.leg === 'browser'; });
    assert.strictEqual(browserBranch.ok, true);
    assert.ok(llmPayloads.browser.length >= 1);
    const startUrl = String(llmPayloads.browser[0].start_url || '');
    assert.ok(startUrl.indexOf('facebook.com') === -1);
    assert.ok(startUrl.indexOf('tiktok.com') === -1);
    assert.ok(startUrl.indexOf('x.com') === -1);
    assert.ok(startUrl.indexOf('google.com/search') === -1);
    assert.ok(startUrl.indexOf('https://www.example.org/') === 0);
  });

  it('attaches a sanitized Grok HTTP error snippet on Responses 400', async function () {
    const failUpstream = http.createServer(function (req, res) {
      const chunks = [];
      req.on('data', function (c) { chunks.push(c); });
      req.on('end', function () {
        const parsedUrl = new URL(req.url, 'http://127.0.0.1');
        if (parsedUrl.pathname === '/health' || parsedUrl.pathname === '/v1/models') {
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
              { status: 'OK', result: [{ id: 'adhesive_token:hist_d073_400' }] }
            ]
          }));
          return;
        }
        if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"spellCorrectedQuery":"oxford insulin","craftedQueries":{"google":["oxford insulin"],"x":["oxford insulin"],"tiktok":["site:tiktok.com oxford insulin"],"facebook":["site:facebook.com oxford insulin"]}}' }] } }]
          }));
          return;
        }
        if (parsedUrl.pathname === '/grok/responses') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end('duplicate\u0001 web_search tool ' + ('xai-' + 'abcd'.repeat(4)) + ' ' + 'z'.repeat(220));
          return;
        }
        if (parsedUrl.pathname === '/v1/chat/completions') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'Qwen skip.' } }] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    const failPort = await listenEphemeral(failUpstream);
    const failApp = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      vllmBaseUrl: 'http://127.0.0.1:' + failPort + '/v1',
      vllmKey: 'vllm-k',
      geminiBaseUrl: 'http://127.0.0.1:' + failPort + '/models',
      geminiKey: 'gem-k',
      grokUrl: 'http://127.0.0.1:' + failPort + '/grok/chat/completions',
      xaiKey: 'xai-k',
      browserUrl: 'http://127.0.0.1:' + failPort + '/browser/run',
      browserToken: 'browser-k',
      surrealRpcUrl: 'http://127.0.0.1:' + failPort + '/rpc',
      surrealPass: 'surreal-p',
      qwenConnectTimeoutMs: 400,
      queryPlanTimeoutMs: 800,
      quietLogs: true
    });
    const failEdgePort = await listenEphemeral(failApp.server);
    try {
      const res = await fetch('http://127.0.0.1:' + failEdgePort + '/v1/fanout', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correlationId: 'd073-grok-400',
          query: 'oxford insulin',
          mode: 'CHAT',
          webSearch: true,
          legs: ['grok'],
          skipBrowserAugmentation: true
        })
      });
      const json = await res.json();
      const grokBranch = (json.branches || []).find(function (b) { return b.leg === 'grok'; }) || json.branches[0];
      assert.ok(grokBranch);
      assert.strictEqual(grokBranch.ok, false);
      assert.ok(String(grokBranch.error).indexOf('grok_http_400:') === 0);
      assert.ok(String(grokBranch.error).indexOf('duplicate') !== -1);
      assert.ok(String(grokBranch.error).length <= 'grok_http_400:'.length + 200);
      assert.strictEqual(String(grokBranch.error).indexOf('\u0001'), -1);
      assert.strictEqual(String(grokBranch.error).indexOf('xai-' + 'abcd'.repeat(4)), -1);
    } finally {
      await closeServer(failApp.server);
      await closeServer(failUpstream);
    }
  });

  it('skips the browser leg only when webSearch is false and the target URL is blank', async function () {
    const res = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd073-browser-skip',
        query: 'No URL and no search.',
        mode: 'CHAT',
        webSearch: false,
        legs: ['browser', 'gemini']
      })
    });
    const json = await res.json();
    const browser = json.branches.find(function (b) { return b.leg === 'browser'; });
    assert.strictEqual(browser.status, 'skipped');
    assert.strictEqual(browser.error, 'browser_skipped_no_target_url');
  });
});

describe('D-073 /ARC01 D-051 UI', function () {
  it('defaults AG off in CHAT, shows channel badges, and stays free of tables and grids', function () {
    const html = buildConsoleHtml({ mountPrefix: '', manifestHref: '/ARC01/manifest.json' });
    const uiSrc = fs.readFileSync(path.join(__dirname, 'console_ui.js'), 'utf8');
    assert.ok(html.indexOf('geminiUseAntigravity: false') !== -1);
    assert.ok(uiSrc.indexOf('if (state.mode === "CHAT") state.geminiUseAntigravity = false;') !== -1);
    assert.ok(html.indexOf('Crafted search queries') !== -1);
    assert.ok(html.indexOf('TikTok') !== -1);
    assert.ok(html.indexOf('Facebook') !== -1);
    assert.ok(html.indexOf('<table') === -1);
    assert.ok(html.indexOf('display:grid') === -1 && html.indexOf('display: grid') === -1);
    assert.ok(html.indexOf('display:inline-grid') === -1 && html.indexOf('display: inline-grid') === -1);
    assert.ok(!/\|[-: ]+\|/.test(uiSrc));
  });
});
