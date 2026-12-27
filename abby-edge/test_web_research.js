'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const { createEdgeApp } = require('./server.js');
const { buildConsoleHtml } = require('./console_ui.js');
const {
  shouldRunBrowserAugmentation,
  buildResearchPromptFromReturns,
  shouldAttachGeminiGoogleSearch,
  extractGeminiGrounding,
  extractGrokCitations
} = require('./web_research_augmenter.js');

const TOKEN = 'edge-tok-d066-web-research';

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

describe('D-066 web research augmenter helpers', function () {
  it('skips CHAT and CR modes and runs on other fanout modes', function () {
    assert.strictEqual(shouldRunBrowserAugmentation('CHAT', {}), false);
    assert.strictEqual(shouldRunBrowserAugmentation('chat', {}), false);
    assert.strictEqual(shouldRunBrowserAugmentation('--cr', {}), false);
    assert.strictEqual(shouldRunBrowserAugmentation('CR', {}), false);
    assert.strictEqual(shouldRunBrowserAugmentation('DEV_CR', {}), false);
    assert.strictEqual(shouldRunBrowserAugmentation('DEV', {}), false);
    assert.strictEqual(shouldRunBrowserAugmentation('CODE_REVIEW', {}), false);
    assert.strictEqual(shouldRunBrowserAugmentation('RESEARCH', { skipBrowserAugmentation: true }), false);
    assert.strictEqual(shouldRunBrowserAugmentation('RESEARCH', {}), true);
    assert.strictEqual(shouldRunBrowserAugmentation('GENERAL', {}), true);
    assert.strictEqual(shouldRunBrowserAugmentation('SYNTHESIS', {}), true);
    assert.strictEqual(shouldRunBrowserAugmentation('FACT_CHECK', {}), true);
    assert.strictEqual(shouldRunBrowserAugmentation('DOCS', {}), true);
    assert.strictEqual(shouldRunBrowserAugmentation('', {}), true);
  });

  it('builds a manufactured prompt whose source is the actual leg returns', function () {
    const built = buildResearchPromptFromReturns({
      userPrompt: 'What is the current NHS insulin prescription rule in Oxford?',
      legReturns: [
        { leg: 'gemini', ok: true, status: 'ok', reply: 'Gemini claims the Oxford NHS repeat is 56 days for Humalog.' },
        { leg: 'grok', ok: true, status: 'ok', reply: 'Grok says Tresiba pens need a named GP review in Oxfordshire.' },
        { leg: 'qwen', ok: true, status: 'ok', reply: 'Qwen notes LibreLink mmol/L logs should stay with the clinic letter.' }
      ]
    });
    assert.ok(built.googleQuery.length > 0);
    assert.ok(built.googleQuery.length <= 180);
    assert.ok(built.googleQuery.toLowerCase().indexOf('grok') === -1);
    assert.ok(built.googleQuery.toLowerCase().indexOf('qwen') === -1);
    assert.ok(built.googleQuery.toLowerCase().indexOf('gemini') === -1);
    assert.ok(built.googleUrl.indexOf('https://www.google.com/search?q=') === 0);
    assert.ok(built.googleUrl.indexOf(encodeURIComponent(built.googleQuery)) !== -1);
    assert.ok(built.manufacturedPrompt.indexOf('Research via Google, verify claims, fill any gaps, and augment these initial model returns') !== -1);
    assert.ok(built.manufacturedPrompt.indexOf('Gemini claims the Oxford NHS repeat is 56 days for Humalog.') !== -1);
    assert.ok(built.manufacturedPrompt.indexOf('Grok says Tresiba pens need a named GP review in Oxfordshire.') !== -1);
    assert.ok(built.manufacturedPrompt.indexOf('Qwen notes LibreLink mmol/L logs should stay with the clinic letter.') !== -1);
    assert.ok(built.manufacturedPrompt.indexOf('What is the current NHS insulin prescription rule in Oxford?') !== -1);
    const shaped = buildResearchPromptFromReturns({
      userPrompt: 'TL;DR: Verify Oxford NHS insulin repeat rules. Scope: preserve the normalised request. FACTS: The request was cleaned of mobile typos.',
      legReturns: [
        { leg: 'gemini', ok: true, status: 'ok', reply: 'Gemini claims the Oxford NHS repeat is 56 days for Humalog.' }
      ]
    });
    assert.ok(shaped.googleQuery.indexOf('Verify Oxford NHS insulin repeat rules') !== -1);
    assert.ok(shaped.googleQuery.indexOf('FACTS:') === -1);
    assert.ok(shaped.googleQuery.indexOf('Verify Oxford NHS insulin repeat rules. Verify') === -1);
    assert.ok(shaped.googleQuery.toLowerCase().indexOf('grok') === -1);
    assert.ok(shaped.googleQuery.length <= 180);
    assert.ok(built.manufacturedPrompt.indexOf('<table') === -1);
    assert.ok(!/\|[-: ]+\|/.test(built.manufacturedPrompt));
  });

  it('parses Gemini grounding chunks and omits google_search for JSON or non-webSearch', function () {
    assert.strictEqual(shouldAttachGeminiGoogleSearch({ webSearch: true }), true);
    assert.strictEqual(shouldAttachGeminiGoogleSearch({ webSearch: true, responseMimeType: 'application/json' }), false);
    assert.strictEqual(shouldAttachGeminiGoogleSearch({ webSearch: false }), false);
    const parsed = extractGeminiGrounding({
      candidates: [{
        groundingMetadata: {
          groundingChunks: [
            { web: { title: 'NHS Oxfordshire', uri: 'https://www.nhs.uk/oxfordshire' } },
            { web: { title: 'NHS Oxfordshire', uri: 'https://www.nhs.uk/oxfordshire' } }
          ],
          webSearchQueries: ['NHS insulin Oxford']
        }
      }]
    });
    assert.strictEqual(parsed.groundingSources[0].title, 'NHS Oxfordshire');
    assert.strictEqual(parsed.groundingSources[0].uri, 'https://www.nhs.uk/oxfordshire');
    assert.ok(parsed.webSearchQueries.indexOf('NHS insulin Oxford') !== -1);
  });

  it('parses Grok citation URLs', function () {
    const sources = extractGrokCitations({
      citations: [
        'https://www.gov.uk/insulin',
        { url: 'https://www.nhs.uk/conditions/type-1-diabetes/', title: 'NHS T1' }
      ]
    });
    assert.strictEqual(sources.length, 2);
    assert.strictEqual(sources[0].url, 'https://www.gov.uk/insulin');
    assert.strictEqual(sources[1].title, 'NHS T1');
  });
});

describe('D-066 /v1/fanout live search and post-return research', function () {
  const llmPayloads = { qwen: [], gemini: [], grok: [], browser: [] };
  const rpcDocs = [];
  let grokRejectSearchOnce = false;
  let grokRejectSearchStatus = 400;
  let grokSawSearch = 0;
  let grokSawRetryWithoutSearch = 0;
  let crJsonMode = false;
  const crGeminiBodies = [];
  let mockUpstream;
  let app;
  let baseUrl;
  const bearer = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };

  before(async function () {
    mockUpstream = http.createServer(function (req, res) {
      const chunks = [];
      req.on('data', function (c) { chunks.push(c); });
      req.on('end', function () {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? JSON.parse(raw) : {};
        const parsedUrl = new URL(req.url, 'http://127.0.0.1');

        if (parsedUrl.pathname === '/health' || parsedUrl.pathname === '/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok' }));
          return;
        }

        if (parsedUrl.pathname === '/rpc') {
          const vars = (body.params && body.params[1]) || {};
          if (vars.doc) rpcDocs.push(vars.doc);
          if (vars.doc0) rpcDocs.push(vars.doc0);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 1,
            result: [
              { status: 'OK', result: null },
              { status: 'OK', result: [{ id: 'adhesive_token:hist_d066_001' }] }
            ]
          }));
          return;
        }

        if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
          llmPayloads.gemini.push(body);
          if (crJsonMode) {
            crGeminiBodies.push(body);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              candidates: [{
                content: {
                  parts: [{
                    text: JSON.stringify({
                      prepassDecision: 'BLOCKED',
                      functionalReviewNotes: ['Need a narrower CR.'],
                      augmentedRequirement: 'Stop.',
                      acceptanceCriteria: ['AC-1'],
                      blockingIssues: ['Too broad.']
                    })
                  }]
                }
              }]
            }));
            return;
          }
          const prompt = ((((body.contents || [])[0] || {}).parts || [])[0] || {}).text || '';
          const grounded = Array.isArray(body.tools);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (String(prompt).indexOf('Research via Google, verify claims') !== -1) {
            res.end(JSON.stringify({
              candidates: [{
                finishReason: 'STOP',
                content: { parts: [{ text: 'Augmented reply: Oxford NHS insulin repeats stay clinic-led. Source https://www.nhs.uk/oxfordshire' }] },
                groundingMetadata: {
                  groundingChunks: [{ web: { title: 'NHS Oxfordshire', uri: 'https://www.nhs.uk/oxfordshire' } }],
                  webSearchQueries: ['Oxford NHS insulin']
                }
              }]
            }));
            return;
          }
          res.end(JSON.stringify({
            candidates: [{
              finishReason: 'STOP',
              content: { parts: [{ text: 'Gemini return: Humalog 56-day Oxford repeat.' }] },
              groundingMetadata: grounded ? {
                groundingChunks: [{ web: { title: 'Gemini cite', uri: 'https://www.nhs.uk/gemini-cite' } }],
                webSearchQueries: ['Humalog Oxford']
              } : undefined
            }]
          }));
          return;
        }

        if (parsedUrl.pathname === '/grok/chat/completions') {
          llmPayloads.grok.push(body);
          if (body.search_parameters) grokSawSearch += 1;
          if (grokRejectSearchOnce && body.search_parameters) {
            grokRejectSearchOnce = false;
            res.writeHead(grokRejectSearchStatus, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'unsupported search_parameters' }));
            return;
          }
          if (!body.search_parameters && grokSawSearch > 0) grokSawRetryWithoutSearch += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { content: 'Grok return: Tresiba needs named GP review.' } }],
            citations: body.search_parameters ? ['https://www.gov.uk/grok-cite'] : []
          }));
          return;
        }

        if (parsedUrl.pathname === '/v1/chat/completions') {
          llmPayloads.qwen.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { content: 'Qwen return: keep LibreLink mmol/L with the clinic letter.' } }]
          }));
          return;
        }

        if (parsedUrl.pathname === '/browser/run') {
          llmPayloads.browser.push({ headers: req.headers, body: body });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            final_response: 'Browser found https://www.nhs.uk/browser-cite for Oxford insulin repeats.'
          }));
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
      quietLogs: true
    });
    const edgePort = await listenEphemeral(app.server);
    baseUrl = 'http://127.0.0.1:' + edgePort;
  });

  after(async function () {
    if (app && app.server) await closeServer(app.server);
    if (mockUpstream) await closeServer(mockUpstream);
  });

  it('attaches Gemini google_search and Grok search_parameters on RESEARCH fanout', async function () {
    llmPayloads.gemini.length = 0;
    llmPayloads.grok.length = 0;
    llmPayloads.browser.length = 0;
    grokSawSearch = 0;
    const res = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd066-research-search',
        query: 'Verify Oxford NHS insulin repeat rules.',
        mode: 'RESEARCH',
        legs: ['gemini', 'grok', 'qwen']
      })
    });
    assert.strictEqual(res.status, 200);
    const json = await res.json();
    const gemLegCall = llmPayloads.gemini.find(function (p) {
      const text = ((((p.contents || [])[0] || {}).parts || [])[0] || {}).text || '';
      return text.indexOf('Verify Oxford NHS insulin repeat rules.') !== -1 && text.indexOf('Research via Google') === -1 && Array.isArray(p.tools);
    });
    assert.ok(gemLegCall, 'Gemini leg call must be recorded');
    assert.deepStrictEqual(gemLegCall.tools, [{ google_search: {} }]);
    const grokSearchCall = llmPayloads.grok.find(function (p) { return p.search_parameters; });
    assert.ok(grokSearchCall);
    assert.strictEqual(grokSearchCall.search_parameters.mode, 'auto');
    assert.strictEqual(grokSearchCall.search_parameters.return_citations, true);
    const gemBranch = json.branches.find(function (b) { return b.leg === 'gemini'; });
    const grokBranch = json.branches.find(function (b) { return b.leg === 'grok'; });
    assert.ok(gemBranch.groundingSources.some(function (s) { return s.uri === 'https://www.nhs.uk/gemini-cite'; }));
    assert.ok(grokBranch.groundingSources.some(function (s) { return s.url === 'https://www.gov.uk/grok-cite'; }));
    assert.strictEqual(json.webSearch, true);
  });

  it('retries Grok once without search_parameters after HTTP 400', async function () {
    llmPayloads.grok.length = 0;
    grokRejectSearchOnce = true;
    grokRejectSearchStatus = 400;
    grokSawSearch = 0;
    grokSawRetryWithoutSearch = 0;
    const res = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd066-grok-400',
        query: 'Grok fallback check for Oxford insulin.',
        mode: 'RESEARCH',
        legs: ['grok'],
        skipBrowserAugmentation: true
      })
    });
    assert.strictEqual(res.status, 200);
    const json = await res.json();
    assert.strictEqual(json.branches[0].ok, true);
    const grokSearchIdx = llmPayloads.grok.findIndex(function (p) { return p.search_parameters; });
    assert.ok(grokSearchIdx !== -1);
    assert.ok(llmPayloads.grok.length >= grokSearchIdx + 2);
    assert.strictEqual(llmPayloads.grok[grokSearchIdx + 1].search_parameters, undefined);
    assert.ok(grokSawRetryWithoutSearch >= 1);
  });

  it('retries Grok once without search_parameters after HTTP 422', async function () {
    llmPayloads.grok.length = 0;
    grokRejectSearchOnce = true;
    grokRejectSearchStatus = 422;
    grokSawSearch = 0;
    grokSawRetryWithoutSearch = 0;
    const res = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd066-grok-422',
        query: 'Grok 422 fallback check.',
        mode: 'FACT_CHECK',
        legs: ['grok'],
        skipBrowserAugmentation: true
      })
    });
    assert.strictEqual(res.status, 200);
    const json = await res.json();
    assert.strictEqual(json.branches[0].ok, true);
    const grokSearchIdx422 = llmPayloads.grok.findIndex(function (p) { return p.search_parameters; });
    assert.ok(grokSearchIdx422 !== -1);
    assert.ok(llmPayloads.grok.length >= grokSearchIdx422 + 2);
    assert.strictEqual(llmPayloads.grok[grokSearchIdx422 + 1].search_parameters, undefined);
  });

  it('runs Google browser research from leg returns on non-CHAT fanout and skips CHAT', async function () {
    llmPayloads.gemini.length = 0;
    llmPayloads.browser.length = 0;
    rpcDocs.length = 0;
    const researchRes = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd066-research-augment',
        query: 'Augment Oxford insulin clinic facts.',
        mode: 'RESEARCH',
        legs: ['gemini', 'grok', 'qwen']
      })
    });
    assert.strictEqual(researchRes.status, 200);
    const researchJson = await researchRes.json();
    assert.strictEqual(researchJson.researchAugmentation.ran, true);
    assert.ok(researchJson.researchAugmentation.googleUrl.indexOf('https://www.google.com/search?q=') === 0);
    assert.ok(researchJson.researchAugmentation.manufacturedPrompt.indexOf('Gemini return: Humalog 56-day Oxford repeat.') !== -1);
    assert.ok(researchJson.researchAugmentation.manufacturedPrompt.indexOf('Grok return: Tresiba needs named GP review.') !== -1);
    assert.ok(researchJson.researchAugmentation.manufacturedPrompt.indexOf('Qwen return: keep LibreLink mmol/L with the clinic letter.') !== -1);
    assert.strictEqual(researchJson.researchAugmentation.browserStatus, 'ok');
    assert.ok(String(researchJson.researchAugmentation.augmentedReply || '').length > 0);
    assert.ok(researchJson.researchAugmentation.sources.length >= 1);
    assert.ok(Array.isArray(researchJson.researchAugmentation.searchChips));
    assert.ok(researchJson.researchAugmentation.searchChips.length >= 8);
    assert.ok(llmPayloads.browser.length >= 8);
    assert.ok(String(llmPayloads.browser[0].body.start_url).indexOf('https://www.google.com/search?q=') === 0);
    assert.ok(String(llmPayloads.browser[0].body.goal).indexOf('Gemini return: Humalog 56-day Oxford repeat.') !== -1);
    assert.strictEqual(llmPayloads.browser[0].headers['x-api-key'], 'browser-k');
    const historyDoc = rpcDocs.find(function (d) { return d && d.facet === 'history'; });
    assert.ok(historyDoc);
    assert.strictEqual(historyDoc.researchAugmentation.ran, true);
    assert.ok(historyDoc.researchAugmentation.googleQuery);

    llmPayloads.browser.length = 0;
    llmPayloads.gemini.length = 0;
    llmPayloads.grok.length = 0;
    const chatRes = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd066-chat-skip',
        query: 'CHAT skip research.',
        mode: 'CHAT',
        legs: ['gemini', 'grok']
      })
    });
    assert.strictEqual(chatRes.status, 200);
    const chatJson = await chatRes.json();
    assert.strictEqual(chatJson.researchAugmentation.ran, false);
    assert.ok(String(chatJson.researchAugmentation.reason).indexOf('chat') !== -1);
    assert.strictEqual(llmPayloads.browser.length, 0);
    assert.strictEqual(chatJson.webSearch, false);
    const chatGem = llmPayloads.gemini.find(function (p) {
      const text = ((((p.contents || [])[0] || {}).parts || [])[0] || {}).text || '';
      return String(text).indexOf('CHAT skip research.') !== -1;
    });
    assert.ok(chatGem);
    assert.strictEqual(chatGem.tools, undefined);
    const chatGrok = llmPayloads.grok.find(function (p) {
      const user = ((p.messages || []).filter(function (m) { return m.role === 'user'; })[0] || {}).content || '';
      return String(user).indexOf('CHAT skip research.') !== -1;
    });
    assert.ok(chatGrok);
    assert.strictEqual(chatGrok.search_parameters, undefined);

    const chatSearchRes = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd066-chat-websearch',
        query: 'CHAT opt-in web search.',
        mode: 'CHAT',
        webSearch: true,
        legs: ['gemini']
      })
    });
    const chatSearchJson = await chatSearchRes.json();
    assert.strictEqual(chatSearchJson.webSearch, true);
    assert.strictEqual(chatSearchJson.researchAugmentation.ran, false);
  });

  it('omits Gemini google_search tools on JSON CR workflow calls', async function () {
    crJsonMode = true;
    crGeminiBodies.length = 0;
    try {
      await fetch(baseUrl + '/workflow/cr', {
        method: 'POST',
        headers: bearer,
        body: JSON.stringify({
          correlationId: 'd066-cr-json',
          cr: 'CR-D066: Keep JSON Gemini calls free of google_search tools',
          requirement: 'Stage 1 must stay application/json without web search tools.'
        })
      });
      assert.ok(crGeminiBodies.length >= 1);
      assert.strictEqual(crGeminiBodies[0].generationConfig.responseMimeType, 'application/json');
      assert.strictEqual(crGeminiBodies[0].tools, undefined);
    } finally {
      crJsonMode = false;
    }
  });
});

describe('D-066 /ARC01 D-051 research UI', function () {
  it('renders Web Search and research cards with zero tables or grids', function () {
    const html = buildConsoleHtml({ mountPrefix: '', manifestHref: '/ARC01/manifest.json' });
    const uiSrc = fs.readFileSync(path.join(__dirname, 'console_ui.js'), 'utf8');
    assert.ok(html.indexOf('Web Search') !== -1);
    assert.ok(html.indexOf('GOOGLE RESEARCH & AUGMENTATION') !== -1);
    assert.ok(html.indexOf('webSearch: state.webSearch === true') !== -1);
    assert.ok(html.indexOf('Google Browser Research and Augmentation') !== -1);
    assert.ok(html.indexOf('groundingSources') !== -1);
    assert.ok(html.indexOf('<table') === -1);
    assert.ok(html.indexOf('display:grid') === -1 && html.indexOf('display: grid') === -1);
    assert.ok(html.indexOf('display:inline-grid') === -1 && html.indexOf('display: inline-grid') === -1);
    assert.ok(uiSrc.indexOf('<table') === -1);
    assert.ok(uiSrc.indexOf('display:grid') === -1 && uiSrc.indexOf('display: grid') === -1);
    assert.ok(!/\|[-: ]+\|/.test(uiSrc));
    assert.ok(html.indexOf('min-height:var(--tap)') !== -1);
  });
});
