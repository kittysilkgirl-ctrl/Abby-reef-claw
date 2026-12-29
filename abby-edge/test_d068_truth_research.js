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
  extractJsonObject,
  mergeShapedFactList,
  injectShapedFactsIntoPrompt,
  createPrequeryFacts
} = require('./prequery_facts.js');
const {
  deterministicPass1Queries,
  extractLeadsFromFindings,
  googleSearchUrl,
  spellingVariants,
  SITE_CHECKS
} = require('./web_research_augmenter.js');
const {
  DEFAULT_REEF_CHAT_SYSTEM_PROMPT,
  ZERO_HALLUCINATION_TRUTH_GATE,
  buildSharedSystemPrompt
} = require('./chat_perimeter.js');

const TOKEN = 'edge-tok-d068-truth-research';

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

describe('D-068 helper units', function () {
  it('builds a Qwen-first failover chain and merges a shaped fact list', function () {
    assert.deepStrictEqual(resolveProviderChain('qwen'), ['qwen', 'grok', 'gemini']);
    assert.deepStrictEqual(resolveProviderChain('grok'), ['grok', 'gemini', 'qwen']);
    const merged = mergeShapedFactList(
      ['Cat Magic Baits sells Blaze Pellets'],
      ['Cat Magic Baits sells Blaze Pellets', 'SK confirmed Cat Magic Baits']
    );
    assert.strictEqual(merged.length, 2);
    const injected = injectShapedFactsIntoPrompt('Who makes Blaze Pellets?', merged);
    assert.ok(injected.indexOf('VERIFIED FACTS (shapedFactList') !== -1);
    assert.ok(injected.indexOf('Who makes Blaze Pellets?') !== -1);
    const parsed = extractJsonObject('```json\n{"userFacts":["SK sells bait"],"entities":["Cat Magic"],"claimsToVerify":[],"searchHints":["Catmagic"]}\n```');
    assert.strictEqual(parsed.userFacts[0], 'SK sells bait');
  });

  it('plans Pass 1 spelling variants and site checks, then extracts Pass 2 leads', function () {
    const variants = spellingVariants('Cat Magic');
    assert.ok(variants.indexOf('Cat Magic') !== -1);
    assert.ok(variants.indexOf('CatMagic') !== -1);
    const queries = deterministicPass1Queries({
      userPrompt: 'Find Cat Magic Baits and Blaze Pellets.',
      legReturns: [{ leg: 'gemini', ok: true, reply: 'Gemini mentions Catmagic and Oxford tackle shops.' }],
      shapedFactList: ['SK confirmed Cat Magic Baits', 'Kitty Kat', 'Kat Martin']
    });
    assert.ok(queries.length >= 8);
    assert.ok(queries.length <= 16);
    SITE_CHECKS.forEach(function (site) {
      assert.ok(queries.some(function (q) { return q.indexOf(site) !== -1; }), 'missing ' + site);
    });
    assert.ok(queries.some(function (q) { return /CatMagic|Cat Magic/.test(q); }));
    assert.strictEqual(queries.some(function (q) { return /Kitty Kat|Kat Martin/.test(q); }), false);
    assert.ok(googleSearchUrl('Cat Magic').indexOf('https://www.google.com/search?q=') === 0);
    const leads = extractLeadsFromFindings('Found Blaze Pellets at Oxford Tackle and @catmagicbaits', queries);
    assert.ok(leads.length >= 1);
  });

  it('enforces the zero-hallucination truth gate in shared prompts', function () {
    assert.ok(DEFAULT_REEF_CHAT_SYSTEM_PROMPT.indexOf('ZERO-HALLUCINATION TRUTH GATE') !== -1);
    assert.ok(ZERO_HALLUCINATION_TRUTH_GATE.indexOf('Never invent facts') !== -1);
    assert.ok(ZERO_HALLUCINATION_TRUTH_GATE.indexOf('shapedFactList') !== -1);
    assert.ok(ZERO_HALLUCINATION_TRUTH_GATE.indexOf('unverified') !== -1);
    const built = buildSharedSystemPrompt({ mode: 'CHAT', rawBypass: false, cfg: {} });
    assert.ok(built.indexOf('I don\'t know') !== -1);
  });
});

describe('D-068 /v1/fanout prequery, research, Gemini options, and facts seed', function () {
  const llmPayloads = { qwen: [], gemini: [], grok: [], browser: [], interactions: [], antigravity: [] };
  const rpcSql = [];
  const rpcDocs = [];
  let qwenMode = 'json';
  let grokMode = 'json';
  let geminiMode = 'json';
  let interactionsStatus = 200;
  let mockUpstream;
  let app;
  let liveAgApp;
  let baseUrl;
  let liveAgUrl;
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
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok' }));
          return;
        }

        if (parsedUrl.pathname === '/rpc') {
          const sql = String((body.params && body.params[0]) || '');
          const vars = (body.params && body.params[1]) || {};
          rpcSql.push(sql);
          Object.keys(vars).forEach(function (k) {
            if (vars[k] && typeof vars[k] === 'object') rpcDocs.push(vars[k]);
          });
          if (vars.facet === 'subject_fact' || sql.indexOf('subject_fact') !== -1 || sql.indexOf('SELECT subject, facts') !== -1) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              id: 1,
              result: [
                { status: 'OK', result: null },
                {
                  status: 'OK',
                  result: [{
                    facet: 'subject_fact',
                    subject: 'Cat Magic Baits',
                    facts: ['Cat Magic Baits sells Blaze Pellets'],
                    quarantined: false
                  }]
                }
              ]
            }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 1,
            result: [
              { status: 'OK', result: null },
              { status: 'OK', result: [{ id: 'adhesive_token:hist_d068_001' }] }
            ]
          }));
          return;
        }

        if (parsedUrl.pathname.indexOf('/interactions') !== -1) {
          llmPayloads.interactions.push({ headers: req.headers, body: body });
          if (interactionsStatus !== 200) {
            res.writeHead(interactionsStatus, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'interactions_unavailable' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            output_text: 'Interactions reply: Cat Magic Baits is verified.',
            steps: [{ type: 'model_output', content: [{ text: 'Interactions reply: Cat Magic Baits is verified.' }] }]
          }));
          return;
        }

        if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
          llmPayloads.gemini.push(body);
          const prompt = ((((body.contents || [])[0] || {}).parts || [])[0] || {}).text || '';
          if (geminiMode === 'fail') {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'gemini_down' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (String(prompt).indexOf('Extract a strict JSON object') !== -1 && geminiMode === 'json') {
            res.end(JSON.stringify({
              candidates: [{
                finishReason: 'STOP',
                content: { parts: [{ text: JSON.stringify({
                  userFacts: ['SK confirmed Cat Magic Baits'],
                  entities: ['Cat Magic Baits', 'Blaze Pellets'],
                  claimsToVerify: ['Blaze Pellets are made in Oxford'],
                  searchHints: ['Catmagic']
                }) }] }
              }]
            }));
            return;
          }
          if (String(prompt).indexOf('Manufacture 8 to 16 targeted research queries') !== -1) {
            res.end(JSON.stringify({
              candidates: [{
                finishReason: 'STOP',
                content: { parts: [{ text: JSON.stringify({
                  queries: [
                    'Cat Magic Baits',
                    'Catmagic Blaze Pellets',
                    'Cat Magic OR Catmagic',
                    'site:facebook.com Cat Magic',
                    'site:reddit.com Cat Magic',
                    'site:tiktok.com Cat Magic',
                    'site:youtube.com Cat Magic',
                    'site:ebay.co.uk Blaze Pellets'
                  ]
                }) }] }
              }]
            }));
            return;
          }
          res.end(JSON.stringify({
            candidates: [{
              finishReason: 'STOP',
              content: { parts: [{ text: 'Gemini return: Cat Magic Baits. UNVERIFIED: Blaze Pellets are made in Oxford' }] },
              groundingMetadata: {
                groundingChunks: [{ web: { title: 'Cat Magic', uri: 'https://example.test/cat-magic' } }],
                webSearchQueries: ['Cat Magic Baits']
              }
            }]
          }));
          return;
        }

        if (parsedUrl.pathname === '/grok/chat/completions' || parsedUrl.pathname === '/grok/responses') {
          llmPayloads.grok.push(body);
          const user = ((body.messages || []).filter(function (m) { return m.role === 'user'; })[0] || {}).content
            || (Array.isArray(body.input) ? (((body.input.filter(function (m) { return m.role === 'user'; })[0] || {}).content) || '') : '');
          if (grokMode === 'fail') {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'grok_down' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (String(user).indexOf('Extract a strict JSON object') !== -1 && grokMode === 'json') {
            res.end(JSON.stringify({
              choices: [{ message: { content: JSON.stringify({
                userFacts: ['SK confirmed Cat Magic Baits'],
                entities: ['Cat Magic Baits'],
                claimsToVerify: ['Blaze Pellets origin'],
                searchHints: ['Catmagic']
              }) } }]
            }));
            return;
          }
          if (parsedUrl.pathname === '/grok/responses') {
            res.end(JSON.stringify({
              output_text: 'Grok return: Catmagic is the compact spelling.',
              citations: ['https://example.test/grok-catmagic'],
              server_side_tool_usage: { web_search_calls: 1, x_search_calls: 0 }
            }));
            return;
          }
          res.end(JSON.stringify({
            choices: [{ message: { content: 'Grok return: Catmagic is the compact spelling.' } }],
            citations: ['https://example.test/grok-catmagic']
          }));
          return;
        }

        if (parsedUrl.pathname === '/v1/chat/completions') {
          llmPayloads.qwen.push(body);
          const user = ((body.messages || []).filter(function (m) { return m.role === 'user'; })[0] || {}).content || '';
          if (qwenMode === 'offline') {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'qwen_offline' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (String(user).indexOf('Extract a strict JSON object') !== -1 && qwenMode === 'json') {
            res.end(JSON.stringify({
              choices: [{ message: { content: JSON.stringify({
                userFacts: ['SK confirmed Cat Magic Baits'],
                entities: ['Cat Magic Baits', 'Blaze Pellets'],
                claimsToVerify: ['Blaze Pellets are made in Oxford'],
                searchHints: ['Catmagic', 'site:reddit.com Cat Magic']
              }) } }]
            }));
            return;
          }
          if (String(user).indexOf('Manufacture 8 to 16 targeted research queries') !== -1 && qwenMode === 'json') {
            res.end(JSON.stringify({
              choices: [{ message: { content: JSON.stringify({
                queries: [
                  'Cat Magic Baits',
                  'Catmagic',
                  'Cat Magic OR Catmagic',
                  'site:facebook.com Cat Magic',
                  'site:reddit.com Cat Magic',
                  'site:tiktok.com Cat Magic',
                  'site:youtube.com Cat Magic',
                  'site:ebay.co.uk Blaze Pellets',
                  'site:company-information.service.gov.uk Cat Magic'
                ]
              }) } }]
            }));
            return;
          }
          res.end(JSON.stringify({
            choices: [{ message: { content: 'Qwen return: Cat Magic Baits sells Blaze Pellets. UNVERIFIED: Blaze Pellets are made in Oxford' } }]
          }));
          return;
        }

        if (parsedUrl.pathname === '/browser/run') {
          llmPayloads.browser.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            final_response: 'Browser found Blaze Pellets at Oxford Tackle and @catmagicbaits https://example.test/browser-catmagic'
          }));
          return;
        }

        if (parsedUrl.pathname === '/ag/bridge') {
          llmPayloads.antigravity.push({ headers: req.headers, body: body });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, accepted: true }));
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
      geminiInteractionsUrl: 'http://127.0.0.1:' + upPort + '/interactions',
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
    edgePort = await listenEphemeral(app.server);
    baseUrl = 'http://127.0.0.1:' + edgePort;

    liveAgApp = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      vllmBaseUrl: 'http://127.0.0.1:' + upPort + '/v1',
      vllmKey: 'vllm-k',
      geminiBaseUrl: 'http://127.0.0.1:' + upPort + '/models',
      geminiInteractionsUrl: 'http://127.0.0.1:' + upPort + '/interactions',
      geminiKey: 'gem-k',
      grokUrl: 'http://127.0.0.1:' + upPort + '/grok/chat/completions',
      xaiKey: 'xai-k',
      browserUrl: 'http://127.0.0.1:' + upPort + '/browser/run',
      browserToken: 'browser-k',
      surrealRpcUrl: 'http://127.0.0.1:' + upPort + '/rpc',
      surrealPass: 'surreal-p',
      antigravityUrl: 'http://127.0.0.1:' + upPort + '/ag/bridge',
      antigravityToken: 'ag-secret-token',
      qwenConnectTimeoutMs: 400,
      quietLogs: true
    });
    const livePort = await listenEphemeral(liveAgApp.server);
    liveAgUrl = 'http://127.0.0.1:' + livePort;
  });

  after(async function () {
    if (app && app.server) await closeServer(app.server);
    if (liveAgApp && liveAgApp.server) await closeServer(liveAgApp.server);
    if (mockUpstream) await closeServer(mockUpstream);
  });

  it('runs Qwen-first prequery, injects shapedFactList, and failovers to Grok then Gemini', async function () {
    qwenMode = 'json';
    grokMode = 'json';
    geminiMode = 'json';
    llmPayloads.qwen.length = 0;
    const qwenRes = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd068-prequery-qwen',
        query: 'I confirm Cat Magic Baits sells Blaze Pellets. Are they made in Oxford?',
        mode: 'CHAT',
        legs: ['gemini', 'qwen']
      })
    });
    assert.strictEqual(qwenRes.status, 200);
    const qwenJson = await qwenRes.json();
    assert.strictEqual(qwenJson.preQuery.ran, true);
    assert.strictEqual(qwenJson.preQuery.provider, 'qwen');
    assert.ok(qwenJson.preQuery.shapedFactList.some(function (f) { return /Cat Magic Baits/.test(f); }));
    assert.ok(qwenJson.preQuery.extractedFacts.indexOf('SK confirmed Cat Magic Baits') !== -1);
    const gemLeg = llmPayloads.gemini.find(function (p) {
      const text = ((((p.contents || [])[0] || {}).parts || [])[0] || {}).text || '';
      return text.indexOf('VERIFIED FACTS (shapedFactList') !== -1;
    });
    assert.ok(gemLeg, 'shapedFactList must be injected into the Gemini leg prompt');
    const seeded = rpcDocs.find(function (d) { return d && d.source === 'prequery_user_fact'; });
    assert.ok(seeded);
    assert.strictEqual(seeded.facet, 'subject_fact');

    qwenMode = 'offline';
    grokMode = 'json';
    const grokRes = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd068-prequery-grok',
        query: 'I confirm Cat Magic Baits sells Blaze Pellets.',
        mode: 'CHAT',
        legs: ['grok'],
        skipBrowserAugmentation: true
      })
    });
    const grokJson = await grokRes.json();
    assert.strictEqual(grokJson.preQuery.provider, 'grok');

    qwenMode = 'offline';
    grokMode = 'fail';
    geminiMode = 'json';
    const gemRes = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd068-prequery-gemini',
        query: 'I confirm Cat Magic Baits sells Blaze Pellets.',
        mode: 'CHAT',
        legs: ['gemini'],
        skipBrowserAugmentation: true
      })
    });
    const gemJson = await gemRes.json();
    assert.strictEqual(gemJson.preQuery.provider, 'gemini');
    qwenMode = 'json';
    grokMode = 'json';
    geminiMode = 'json';
  });

  it('visits direct open-web grounding URLs instead of google.com/search and keeps searchChips', async function () {
    qwenMode = 'json';
    llmPayloads.browser.length = 0;
    const res = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd068-research-fanout',
        query: 'Research Cat Magic Baits and Blaze Pellets.',
        mode: 'RESEARCH',
        legs: ['gemini', 'grok', 'qwen']
      })
    });
    assert.strictEqual(res.status, 200);
    const json = await res.json();
    assert.strictEqual(json.researchAugmentation.ran, true);
    assert.ok(Array.isArray(json.researchAugmentation.searchChips));
    assert.ok(json.researchAugmentation.searchChips.length >= 1);
    assert.ok(json.researchAugmentation.searchChips.every(function (c) {
      return c && c.query && String(c.url).indexOf('https://www.google.com/search') === -1 && (c.pass === 1 || c.pass === 2);
    }));
    assert.ok(['qwen', 'grok', 'gemini', 'deterministic'].indexOf(json.researchAugmentation.plannerProvider) !== -1);
    assert.ok(Array.isArray(json.researchAugmentation.unverifiedClaims));
    assert.ok(json.researchAugmentation.augmentedReply.indexOf('<table') === -1);
    assert.ok(llmPayloads.browser.length >= 1);
    assert.ok(llmPayloads.browser.every(function (body) {
      return String(body.start_url || '').indexOf('google.com/search') === -1;
    }));
    const plannedHay = JSON.stringify(json.researchAugmentation).toLowerCase();
    assert.strictEqual(plannedHay.indexOf('kitty kat'), -1);
    assert.strictEqual(plannedHay.indexOf('kat martin'), -1);
  });

  it('enforces truth-gate prompt text and protects /v1/facts/seed with auth and CSRF', async function () {
    llmPayloads.gemini.length = 0;
    const fan = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd068-truth-gate',
        query: 'What bait does SK sell?',
        mode: 'CHAT',
        legs: ['gemini']
      })
    });
    assert.strictEqual(fan.status, 200);
    const gemCall = llmPayloads.gemini.find(function (p) {
      return p.systemInstruction && p.systemInstruction.parts && p.systemInstruction.parts[0];
    });
    assert.ok(gemCall);
    assert.ok(gemCall.systemInstruction.parts[0].text.indexOf('ZERO-HALLUCINATION TRUTH GATE') !== -1);

    const unauth = await fetch(baseUrl + '/v1/facts/seed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ facts: ['Cat Magic Baits sells Blaze Pellets'] })
    });
    assert.strictEqual(unauth.status, 401);

    const mint = await fetch(baseUrl + '/v1/console/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN })
    });
    assert.strictEqual(mint.status, 200);
    const cookie = 'abby_session=' + parseSetCookie(mint.headers.get('set-cookie'));
    const csrfMissing = await fetch(baseUrl + '/v1/facts/seed', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:' + edgePort
      },
      body: JSON.stringify({ facts: ['Cat Magic Baits sells Blaze Pellets'] })
    });
    assert.strictEqual(csrfMissing.status, 403);
    const csrfJson = await csrfMissing.json();
    assert.strictEqual(csrfJson.error, 'csrf_rejected');

    rpcDocs.length = 0;
    const seeded = await fetch(baseUrl + '/v1/facts/seed', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd068-seed-1',
        facts: ['Cat Magic Baits sells Blaze Pellets', 'SK confirmed Cat Magic Baits']
      })
    });
    assert.strictEqual(seeded.status, 200);
    const seedJson = await seeded.json();
    assert.strictEqual(seedJson.ok, true);
    assert.strictEqual(seedJson.seededCount, 2);
    assert.strictEqual(seedJson.reef.committed, true);
    const hist = rpcDocs.find(function (d) { return d && d.facet === 'history' && d.route === 'facts_seed'; });
    assert.ok(hist);
    assert.strictEqual(hist.portRole, 8812);
    const factDoc = rpcDocs.find(function (d) { return d && d.source === 'facts_seed'; });
    assert.ok(factDoc);
    assert.strictEqual(factDoc.facet, 'subject_fact');
  });

  it('supports Gemini interactions mode with generateContent fallback and Antigravity live or handoff modes', async function () {
    llmPayloads.interactions.length = 0;
    interactionsStatus = 200;
    const inter = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd068-interactions',
        query: 'Use the Decisions API for Cat Magic.',
        mode: 'CHAT',
        legs: ['gemini'],
        geminiApiMode: 'interactions',
        skipPreQuery: true
      })
    });
    assert.strictEqual(inter.status, 200);
    const interJson = await inter.json();
    const gemBranch = interJson.branches.find(function (b) { return b.leg === 'gemini'; });
    assert.strictEqual(gemBranch.ok, true);
    assert.strictEqual(gemBranch.geminiApiMode, 'interactions');
    assert.ok(String(gemBranch.reply).indexOf('Interactions reply') !== -1);
    assert.ok(llmPayloads.interactions.length >= 1);
    assert.strictEqual(llmPayloads.interactions[0].body.model !== undefined, true);
    assert.ok(llmPayloads.interactions[0].headers['x-goog-api-key']);
    assert.ok(JSON.stringify(interJson).indexOf('gem-k') === -1);

    interactionsStatus = 404;
    llmPayloads.gemini.length = 0;
    const fallback = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd068-interactions-fallback',
        query: 'Fallback from Decisions API.',
        mode: 'CHAT',
        legs: ['gemini'],
        geminiApiMode: 'interactions',
        skipPreQuery: true
      })
    });
    const fallbackJson = await fallback.json();
    const fbBranch = fallbackJson.branches.find(function (b) { return b.leg === 'gemini'; });
    assert.strictEqual(fbBranch.ok, true);
    assert.strictEqual(fbBranch.geminiApiMode, 'generateContent');
    assert.ok(String(fbBranch.fallbackNote).indexOf('generateContent') !== -1);
    interactionsStatus = 200;

    const handoff = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd068-ag-handoff',
        query: 'Prepare an Antigravity engineering handoff.',
        mode: 'CHAT',
        legs: ['gemini'],
        geminiUseAntigravity: true,
        skipPreQuery: true
      })
    });
    const handoffJson = await handoff.json();
    assert.strictEqual(handoffJson.antigravity.mode, 'handoff_ready');
    assert.strictEqual(handoffJson.antigravity.configured, false);
    assert.ok(String(handoffJson.antigravity.spec || '').length > 0);

    llmPayloads.antigravity.length = 0;
    const live = await fetch(liveAgUrl + '/v1/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd068-ag-live',
        query: 'Forward this engineering spec to Antigravity.',
        mode: 'CHAT',
        legs: ['gemini'],
        geminiUseAntigravity: true,
        skipPreQuery: true
      })
    });
    const liveJson = await live.json();
    assert.strictEqual(liveJson.antigravity.mode, 'live');
    assert.strictEqual(liveJson.antigravity.status, 'ok');
    assert.ok(llmPayloads.antigravity.length >= 1);
    assert.strictEqual(llmPayloads.antigravity[0].headers.authorization, 'Bearer ag-secret-token');
    assert.ok(JSON.stringify(liveJson).indexOf('ag-secret-token') === -1);
  });
});

describe('D-068 /ARC01 D-051 truth and research UI', function () {
  it('renders fact pills, search chips, Decisions API and Antigravity toggles with zero tables or grids', function () {
    const html = buildConsoleHtml({ mountPrefix: '', manifestHref: '/ARC01/manifest.json' });
    const uiSrc = fs.readFileSync(path.join(__dirname, 'console_ui.js'), 'utf8');
    assert.ok(html.indexOf('Shaped Fact List') !== -1);
    assert.ok(html.indexOf('searchChips') !== -1);
    assert.ok(html.indexOf('Gemini Decisions API') !== -1);
    assert.ok(html.indexOf('Use Antigravity (AG)') !== -1);
    assert.ok(html.indexOf('geminiApiMode') !== -1);
    assert.ok(html.indexOf('geminiUseAntigravity') !== -1);
    assert.ok(html.indexOf('GOOGLE RESEARCH & AUGMENTATION') !== -1);
    assert.ok(html.indexOf('<table') === -1);
    assert.ok(html.indexOf('display:grid') === -1 && html.indexOf('display: grid') === -1);
    assert.ok(html.indexOf('display:inline-grid') === -1 && html.indexOf('display: inline-grid') === -1);
    assert.ok(uiSrc.indexOf('<table') === -1);
    assert.ok(uiSrc.indexOf('display:grid') === -1 && uiSrc.indexOf('display: grid') === -1);
    assert.ok(!/\|[-: ]+\|/.test(uiSrc));
    assert.ok(html.indexOf('min-height:var(--tap)') !== -1);
    assert.ok(html.indexOf('flex-wrap:wrap') !== -1);
  });
});

describe('D-068 prequery module IoC failover without the edge', function () {
  it('fails over from Qwen to Grok when Qwen returns invalid JSON', async function () {
    const calls = [];
    const mod = createPrequeryFacts({
      cfg: { prequeryProvider: 'qwen', prequeryTimeoutMs: 1000, qwenModel: 'qwen-test', prequeryGrokModel: 'grok-3-mini', prequeryModel: 'gemini-2.5-flash-lite' },
      invokeQwenRaw: async function () {
        calls.push('qwen');
        return { ok: true, reply: 'not json', model: 'qwen-test' };
      },
      invokeGrokCall: async function () {
        calls.push('grok');
        return {
          ok: true,
          text: JSON.stringify({
            userFacts: ['SK confirmed Cat Magic Baits'],
            entities: ['Cat Magic'],
            claimsToVerify: [],
            searchHints: []
          }),
          model: 'grok-3-mini'
        };
      },
      invokeGeminiCall: async function () {
        calls.push('gemini');
        return { ok: false, error: 'should_not_run' };
      },
      surrealQuery: async function () { return []; }
    });
    const result = await mod.runPreQuery({ userPrompt: 'Cat Magic', correlationId: 'ioc-1' });
    assert.strictEqual(result.provider, 'grok');
    assert.deepStrictEqual(calls, ['qwen', 'grok']);
    assert.ok(result.shapedFactList.indexOf('SK confirmed Cat Magic Baits') !== -1);
  });
});
