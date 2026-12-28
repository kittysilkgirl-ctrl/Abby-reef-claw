'use strict';

const assert = require('assert');
const http = require('http');
const { describe, it, before, after } = require('node:test');
const {
  createEdgeApp,
  grokSearchUserPrompt
} = require('./server.js');
const {
  pickFetchableSearchUrls,
  isLoginWalledUrl,
  isGoogleSearchOrSorryUrl,
  isVertexGroundingRedirectUrl,
  isFetchableOpenUrl,
  resolveGroundingRedirectUrl,
  resolveGroundingSources
} = require('./query_planner.js');
const {
  extractGrokResponsesPayload,
  deterministicPass1Queries,
  createWebResearchAugmenter
} = require('./web_research_augmenter.js');

const TOKEN = 'edge-tok-d076-search';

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

describe('D-076 Grok Responses search forcing and citation parsing', function () {
  it('adds an explicit live-search directive to the Grok search prompt', function () {
    const prompt = grokSearchUserPrompt('Verify Oxford insulin repeats.', {
      spellCorrectedQuery: 'Verify Oxford insulin repeats.',
      craftedQueries: { google: ['Oxford insulin'], x: ['Oxford insulin'], tiktok: [], facebook: [] }
    });
    assert.ok(prompt.indexOf('MUST invoke live web_search and/or x_search') !== -1);
    assert.ok(prompt.indexOf('cite real URLs') !== -1);
    assert.ok(prompt.indexOf('model weights') !== -1);
  });

  it('counts usage.server_side_tool_usage and output tool-call items, and extracts URL citations', function () {
    const parsed = extractGrokResponsesPayload({
      output_text: 'Live sources confirm the clinic rule.',
      usage: { server_side_tool_usage: { web_search_calls: 2, x_search_calls: 1 } },
      output: [
        { type: 'web_search_call', status: 'completed' },
        { type: 'x_search_call', status: 'completed' },
        {
          type: 'message',
          content: [{
            type: 'output_text',
            text: 'Live sources confirm the clinic rule.',
            annotations: [{ type: 'url_citation', title: 'NHS', url: 'https://www.nhs.uk/oxfordshire' }]
          }]
        }
      ]
    });
    assert.strictEqual(parsed.serverSideToolUsage.web_search_calls, 2);
    assert.strictEqual(parsed.serverSideToolUsage.x_search_calls, 1);
    assert.ok(parsed.groundingSources.some(function (s) { return s.url === 'https://www.nhs.uk/oxfordshire'; }));

    const counted = extractGrokResponsesPayload({
      output: [
        { type: 'web_search_call' },
        { type: 'web_search_call' },
        { type: 'x_search_call' },
        { type: 'message', content: [{ type: 'output_text', text: 'Cited.', annotations: [{ url_citation: { url: 'https://www.gov.uk/cite' } }] }] }
      ]
    });
    assert.strictEqual(counted.serverSideToolUsage.web_search_calls, 2);
    assert.strictEqual(counted.serverSideToolUsage.x_search_calls, 1);
    assert.strictEqual(counted.groundingSources[0].url, 'https://www.gov.uk/cite');
  });
});

describe('D-076 direct open-web browser targets', function () {
  it('skips google.com/search, login walls, and unresolved Vertex redirects', function () {
    assert.strictEqual(isGoogleSearchOrSorryUrl('https://www.google.com/search?q=catfish'), true);
    assert.strictEqual(isGoogleSearchOrSorryUrl('https://www.google.com/sorry/index'), true);
    assert.strictEqual(isLoginWalledUrl('https://www.instagram.com/p/abc'), true);
    assert.strictEqual(isLoginWalledUrl('https://www.linkedin.com/in/example'), true);
    assert.strictEqual(isVertexGroundingRedirectUrl('https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc'), true);
    assert.strictEqual(isFetchableOpenUrl('https://www.google.com/search?q=catfish'), false);
    const picked = pickFetchableSearchUrls([
      { url: 'https://www.google.com/search?q=wels+catfish' },
      { url: 'https://www.instagram.com/p/walled' },
      { url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc' },
      { url: 'https://www.nhs.uk/oxfordshire' }
    ], 3);
    assert.deepStrictEqual(picked, ['https://www.nhs.uk/oxfordshire']);
  });

  it('resolves Vertex grounding redirects and drops login-walled Location targets', async function () {
    const redirect = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc123';
    const resolved = await resolveGroundingRedirectUrl(redirect, async function () {
      return {
        url: redirect,
        headers: { get: function (name) { return name === 'location' ? 'https://www.example.org/thames-catfish' : ''; } }
      };
    }, 3000);
    assert.strictEqual(resolved, 'https://www.example.org/thames-catfish');

    const blocked = await resolveGroundingRedirectUrl(redirect, async function () {
      return {
        url: redirect,
        headers: { get: function () { return 'https://www.facebook.com/login'; } }
      };
    }, 3000);
    assert.strictEqual(blocked, '');

    const sources = await resolveGroundingSources([
      { url: redirect, title: 'Gemini cite' },
      { url: 'https://www.gov.uk/guidance', title: 'Gov' }
    ], async function () {
      return {
        url: redirect,
        headers: { get: function () { return 'https://www.example.org/open-catfish'; } }
      };
    }, 3000);
    assert.ok(sources.some(function (s) { return s.url === 'https://www.example.org/open-catfish'; }));
    assert.ok(sources.some(function (s) { return s.url === 'https://www.gov.uk/guidance'; }));
  });

  it('never expands unrelated profile facts such as Kitty Kat into research queries', function () {
    const queries = deterministicPass1Queries({
      userPrompt: 'wels catfish size in River Thames near Oxford',
      spellCorrectedQuery: 'wels catfish size in River Thames near Oxford',
      craftedQueries: { google: ['wels catfish River Thames Oxford'], x: [], tiktok: [], facebook: [] },
      shapedFactList: ['Kitty Kat', 'Kat Martin', 'SK confirmed Cat Magic Baits'],
      legReturns: [{ leg: 'gemini', ok: true, reply: 'Gemini cites Thames angling notes for wels catfish.' }]
    });
    const hay = queries.join('\n');
    assert.ok(hay.toLowerCase().indexOf('catfish') !== -1);
    assert.strictEqual(hay.indexOf('Kitty Kat'), -1);
    assert.strictEqual(hay.indexOf('Kat Martin'), -1);
  });

  it('research augmentation visits grounding URLs and ignores profile-fact query bait', async function () {
    const browserCalls = [];
    const augmenter = createWebResearchAugmenter({
      cfg: {
        browserUrl: 'http://browser.test/run',
        browserToken: 'browser-k',
        browserTimeoutMs: 2000,
        prequeryTimeoutMs: 200
      },
      fetchImpl: async function (url, opts) {
        if (String(url).indexOf('browser.test') !== -1) {
          browserCalls.push(JSON.parse(opts.body));
          return {
            ok: true,
            json: async function () { return { final_response: 'Open page confirms Thames wels notes.' }; }
          };
        }
        throw new Error('unexpected_fetch_' + url);
      },
      invokeQwenRaw: async function () { return { ok: false, error: 'qwen_offline' }; },
      invokeGrokCall: async function () { return { ok: true, text: 'Augmented from https://www.example.org/thames-catfish', groundingSources: [] }; },
      invokeGeminiCall: async function () { return { ok: false, error: 'gemini_unused' }; },
      isQwenCircuitOpen: function () { return true; }
    });
    const research = await augmenter.runBrowserResearchAugmentation({
      mode: 'RESEARCH',
      userPrompt: 'wels catfish size in River Thames near Oxford',
      spellCorrectedQuery: 'wels catfish size in River Thames near Oxford',
      craftedQueries: { google: ['wels catfish River Thames Oxford'], x: [], tiktok: [], facebook: [] },
      shapedFactList: ['Kitty Kat', 'Kat Martin'],
      groundingSources: [
        { url: 'https://www.example.org/thames-catfish', title: 'Thames Angling' },
        { url: 'https://www.google.com/search?q=Kitty+Kat', title: 'bad' }
      ],
      legReturns: [{
        leg: 'gemini',
        ok: true,
        reply: 'Gemini cites Thames angling notes.',
        groundingSources: [{ url: 'https://www.example.org/thames-catfish' }]
      }],
      opts: { webSearch: true }
    });
    assert.strictEqual(research.ran, true);
    assert.ok(browserCalls.length >= 1);
    assert.strictEqual(browserCalls[0].start_url, 'https://www.example.org/thames-catfish');
    assert.ok(browserCalls.every(function (c) { return String(c.start_url).indexOf('google.com/search') === -1; }));
    assert.strictEqual(JSON.stringify(research).indexOf('Kitty Kat'), -1);
    assert.strictEqual(research.browserStatus, 'ok');
  });
});

describe('D-076 fan-out Grok tool_choice retry and direct browser URLs', function () {
  let mockUpstream;
  let app;
  let baseUrl;
  const payloads = { responses: [], browser: [] };
  let rejectToolChoiceOnce = true;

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
              { status: 'OK', result: [{ id: 'adhesive_token:hist_d076' }] }
            ]
          }));
          return;
        }
        if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
          const prompt = ((((body.contents || [])[0] || {}).parts || [])[0] || {}).text || '';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (String(prompt).indexOf('Return strict JSON only') !== -1) {
            res.end(JSON.stringify({
              candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"spellCorrectedQuery":"wels catfish size in River Thames near Oxford","craftedQueries":{"google":["wels catfish River Thames Oxford"],"x":["wels catfish"],"tiktok":["site:tiktok.com wels catfish"],"facebook":["site:facebook.com wels catfish"]}}' }] } }]
            }));
            return;
          }
          res.end(JSON.stringify({
            candidates: [{
              finishReason: 'STOP',
              content: { parts: [{ text: 'Gemini grounded reply about wels catfish.' }] },
              groundingMetadata: {
                groundingChunks: [
                  { web: { title: 'Thames Angling', uri: 'https://www.example.org/thames-catfish' } },
                  { web: { title: 'Search page', uri: 'https://www.google.com/search?q=wels+catfish' } }
                ]
              }
            }]
          }));
          return;
        }
        if (parsedUrl.pathname === '/grok/responses') {
          payloads.responses.push(body);
          if (rejectToolChoiceOnce && body.tool_choice === 'required') {
            rejectToolChoiceOnce = false;
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'tool_choice required is not supported for server-side tools' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            output_text: 'Grok cited an open Thames page.',
            citations: [{ title: 'Open page', url: 'https://www.example.org/open-catfish' }],
            usage: { server_side_tool_usage: { web_search_calls: 1, x_search_calls: 1 } }
          }));
          return;
        }
        if (parsedUrl.pathname === '/v1/chat/completions') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'Qwen used shared evidence.' } }] }));
          return;
        }
        if (parsedUrl.pathname === '/browser/run') {
          payloads.browser.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ final_response: 'Browser excerpt from ' + body.start_url }));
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

  it('retries Grok without tool_choice after a 400 and sends the browser to a direct open-web URL', async function () {
    payloads.responses.length = 0;
    payloads.browser.length = 0;
    rejectToolChoiceOnce = true;
    const res = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd076-retry-browser',
        query: 'wels catfish size in River Thames near Oxford',
        mode: 'CHAT',
        webSearch: true,
        legs: ['gemini', 'grok', 'browser']
      })
    });
    assert.strictEqual(res.status, 200);
    const json = await res.json();
    assert.ok(payloads.responses.length >= 2);
    assert.strictEqual(payloads.responses[0].tool_choice, 'required');
    assert.strictEqual(payloads.responses[1].tool_choice, undefined);
    const grokUser = ((payloads.responses[0].input || []).filter(function (m) { return m.role === 'user'; })[0] || {}).content || '';
    assert.ok(String(grokUser).indexOf('MUST invoke live web_search and/or x_search') !== -1);
    const grokBranch = json.branches.find(function (b) { return b.leg === 'grok'; });
    assert.strictEqual(grokBranch.ok, true);
    assert.strictEqual(grokBranch.serverSideToolUsage.web_search_calls, 1);
    assert.ok(grokBranch.groundingSources.some(function (s) { return s.url === 'https://www.example.org/open-catfish'; }));
    const browserBranch = json.branches.find(function (b) { return b.leg === 'browser'; });
    assert.strictEqual(browserBranch.ok, true);
    assert.ok(payloads.browser.length >= 1);
    payloads.browser.forEach(function (body) {
      const start = String(body.start_url || '');
      assert.ok(start.indexOf('google.com/search') === -1);
      assert.ok(start.indexOf('https://www.example.org/') === 0);
    });
    assert.strictEqual(json.researchAugmentation.ran, true);
    assert.ok(String(json.researchAugmentation.googleUrl || '').indexOf('google.com/search') === -1);
  });
});
