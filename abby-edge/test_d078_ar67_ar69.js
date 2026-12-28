'use strict';

const assert = require('assert');
const http = require('http');
const { describe, it, before, after } = require('node:test');
const { createEdgeApp } = require('./server.js');
const { buildConsoleHtml } = require('./console_ui.js');
const {
  BROWSER_GOAL_MAX,
  clipBrowserGoal,
  buildBrowserTaskPayload,
  extractHtmlText
} = require('./browser_open_web.js');
const {
  extractLatestSessionFacts,
  formatSessionHistoryBlock,
  formatLatestFactsBlock
} = require('./chat_session.js');
const { createWebResearchAugmenter } = require('./web_research_augmenter.js');

const TOKEN = 'edge-tok-d078-ar67-ar69';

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

describe('D-078 browser payload, cookie fallback, and HTML extraction', function () {
  it('clips browser goals to the live TaskRequest maxLength of 2000', function () {
    const longGoal = 'Verify opening hours. ' + 'x'.repeat(5000);
    const clipped = clipBrowserGoal(longGoal);
    assert.ok(clipped.length <= BROWSER_GOAL_MAX);
    const payload = buildBrowserTaskPayload('https://www.ashmolean.org/visit', longGoal);
    assert.strictEqual(payload.start_url, 'https://www.ashmolean.org/visit');
    assert.ok(payload.goal.length <= 2000);
    assert.ok(payload.goal.indexOf('cookie, consent, or privacy banner') !== -1);
  });

  it('extracts readable text from HTML without tables or scripts', function () {
    const text = extractHtmlText('<html><head><style>p{}</style><script>alert(1)</script></head><body><h1>Ashmolean Museum</h1><p>Open 10:00 to 17:00.</p></body></html>');
    assert.ok(text.indexOf('Ashmolean Museum') !== -1);
    assert.ok(text.indexOf('Open 10:00 to 17:00.') !== -1);
    assert.strictEqual(text.indexOf('alert(1)'), -1);
  });

  it('direct-URL augmentation never sends a goal longer than 2000 and falls back after HTTP 422', async function () {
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
          const body = JSON.parse(opts.body);
          browserCalls.push(body);
          if (String(body.goal || '').length > 2000) {
            return { ok: false, status: 422, json: async function () { return { detail: 'goal too long' }; } };
          }
          return { ok: false, status: 422, json: async function () { return { detail: 'forced 422' }; } };
        }
        throw new Error('unexpected_fetch_' + url);
      },
      openWebFetchImpl: async function () {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async function () {
            return Buffer.from('<html><body><p>Pitt Rivers Museum is open 10:00 to 17:00.</p></body></html>');
          }
        };
      },
      invokeQwenRaw: async function () { return { ok: false, error: 'qwen_offline' }; },
      invokeGrokCall: async function () { return { ok: true, text: 'Augmented from Pitt Rivers fallback excerpt.', groundingSources: [] }; },
      invokeGeminiCall: async function () { return { ok: false, error: 'gemini_unused' }; },
      isQwenCircuitOpen: function () { return true; }
    });
    const research = await augmenter.runBrowserResearchAugmentation({
      mode: 'RESEARCH',
      userPrompt: 'Pitt Rivers Museum opening hours ' + 'detail '.repeat(400),
      spellCorrectedQuery: 'Pitt Rivers Museum opening hours',
      craftedQueries: { google: ['Pitt Rivers Museum opening hours'], x: [], tiktok: [], facebook: [] },
      groundingSources: [{ url: 'https://www.prm.ox.ac.uk/visit', title: 'Pitt Rivers' }],
      legReturns: [{ leg: 'grok', ok: true, reply: 'Grok cites Pitt Rivers hours. ' + 'note '.repeat(300) }],
      opts: { webSearch: true }
    });
    assert.strictEqual(research.ran, true);
    assert.ok(browserCalls.length >= 1);
    browserCalls.forEach(function (body) {
      assert.ok(String(body.goal || '').length <= 2000);
      assert.strictEqual(body.start_url, 'https://www.prm.ox.ac.uk/visit');
    });
    assert.strictEqual(research.browserStatus, 'ok');
    assert.ok(String(research.browserFindings || '').indexOf('Pitt Rivers Museum is open') !== -1);
  });
});

describe('D-078 session fact tracking helpers', function () {
  it('keeps last-write-wins updates across a 10-turn chat', function () {
    const turns = [
      { role: 'user', text: 'Plan an Oxford tour for 5 people. Budget £45. Codeword Kingfisher. Start at Ashmolean.' },
      { role: 'assistant', text: 'Logged the tour.' },
      { role: 'user', text: 'Stop two is the Covered Market.' },
      { role: 'assistant', text: 'Noted stop two.' },
      { role: 'user', text: 'Dietary notes: no shellfish.' },
      { role: 'assistant', text: 'Dietary notes saved.' },
      { role: 'user', text: 'Please remember the codeword.' },
      { role: 'assistant', text: 'I will keep it.' },
      { role: 'user', text: 'Update group size to 8 people and budget £60. Rain backup Pitt Rivers.' },
      { role: 'assistant', text: 'Updated.' }
    ];
    const facts = extractLatestSessionFacts(turns);
    assert.strictEqual(facts.codeword, 'Kingfisher');
    assert.strictEqual(facts.group_size, '8');
    assert.strictEqual(facts.budget, '£60');
    assert.ok(String(facts.rain_backup || '').toLowerCase().indexOf('pitt rivers') !== -1);
    const history = formatSessionHistoryBlock(turns);
    assert.ok(history.indexOf('Kingfisher') !== -1);
    assert.ok(history.indexOf('8 people') !== -1);
    const block = formatLatestFactsBlock(facts);
    assert.ok(block.indexOf('group_size: 8') !== -1);
    assert.ok(block.indexOf('budget: £60') !== -1);
  });
});

describe('D-078 /ARC01 UI strings', function () {
  it('exposes New Chat, send lock, raw original prompt, and CR field sync without tables or grids', function () {
    const html = buildConsoleHtml('/ARC01');
    assert.ok(html.indexOf('New Chat') !== -1);
    assert.ok(html.indexOf('btnNewChat') !== -1);
    assert.ok(html.indexOf('sendInFlight') !== -1);
    assert.ok(html.indexOf('state.originalPrompt') !== -1);
    assert.ok(html.indexOf('sessionId: ensureChatSession()') !== -1);
    assert.ok(html.indexOf('A blank field is copied from the other before submit') !== -1);
    assert.ok(html.indexOf('<table') === -1);
    assert.ok(html.indexOf('display:grid') === -1 && html.indexOf('display: grid') === -1);
    assert.ok(html.indexOf('| ---') === -1);
  });
});

describe('D-078 live edge integration', function () {
  let mockUpstream;
  let app;
  let baseUrl;
  const browserPayloads = [];
  const openclawPayloads = [];
  const historyDocs = [];
  let qwenHealthStatus = 200;
  let grokCodingCalls = 0;
  let geminiJsonQueue = [];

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
          res.writeHead(qwenHealthStatus, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: qwenHealthStatus === 200 ? 'ok' : 'down' }));
          return;
        }
        if (parsedUrl.pathname === '/rpc') {
          const vars = (body.params && body.params[1]) || {};
          if (vars.doc && vars.doc.facet === 'history') historyDocs.push(vars.doc);
          const sql = String((body.params && body.params[0]) || '');
          let rows = [];
          if (sql.indexOf('sessionId') !== -1 && vars.sessionId) {
            rows = historyDocs.filter(function (doc) { return doc.sessionId === vars.sessionId; });
          } else if (sql.indexOf('facet = $facet') !== -1 || sql.indexOf('8812') !== -1) {
            rows = historyDocs.slice();
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 1,
            result: [
              { status: 'OK', result: null },
              { status: 'OK', result: rows.length ? rows : [{ id: 'adhesive_token:hist_d078_' + historyDocs.length }] }
            ]
          }));
          return;
        }
        if (parsedUrl.pathname === '/openclaw') {
          openclawPayloads.push(body);
          const last = ((body.messages || []).filter(function (m) { return m.role === 'user'; }).slice(-1)[0] || {}).content || '';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { content: 'Abby recalled: ' + String(last).slice(0, 1800) } }]
          }));
          return;
        }
        if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
          const prompt = ((((body.contents || [])[0] || {}).parts || [])[0] || {}).text || '';
          const mime = body.generationConfig && body.generationConfig.responseMimeType;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (String(prompt).indexOf('Extract confirmed subject facts') !== -1) {
            res.end(JSON.stringify({
              candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"facts":[]}' }] } }]
            }));
            return;
          }
          if (mime === 'application/json') {
            const next = geminiJsonQueue.shift() || {
              prepassDecision: 'READY',
              functionalReviewNotes: ['Keep it small.'],
              augmentedRequirement: 'Return the integer 7 from answer().',
              acceptanceCriteria: ['AC-1: answer() returns 7.'],
              blockingIssues: [],
              verdict: 'PASS',
              summary: 'Looks good.',
              metCriteria: ['AC-1'],
              unmetCriteria: [],
              defects: [],
              remediationGuidance: []
            };
            res.end(JSON.stringify({
              candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(next) }] } }]
            }));
            return;
          }
          if (String(prompt).indexOf('Extract a strict JSON object') !== -1) {
            res.end(JSON.stringify({
              candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"userFacts":[],"entities":[],"claimsToVerify":[],"searchHints":[]}' }] } }]
            }));
            return;
          }
          res.end(JSON.stringify({
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Gemini fallback unused.' }] } }]
          }));
          return;
        }
        if (parsedUrl.pathname === '/v1/chat/completions') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: '{"userFacts":[],"entities":[],"claimsToVerify":[],"searchHints":[]}' } }] }));
          return;
        }
        if (parsedUrl.pathname.indexOf('/grok/') !== -1) {
          grokCodingCalls += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { content: 'function answer() { return 7; }' } }],
            output_text: 'function answer() { return 7; }'
          }));
          return;
        }
        if (parsedUrl.pathname === '/browser/run') {
          browserPayloads.push(body);
          if (String(body.goal || '').length > 2000 || String(body.start_url || '').length > 500) {
            res.writeHead(422, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ detail: [{ loc: ['body', 'goal'], msg: 'ensure this value has at most 2000 characters' }] }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            final_response: "Blocked by safety policy: {'decision': 'require_confirmation', 'reason': 'cookie consent banner'}"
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
      gatewayUrl: 'http://127.0.0.1:' + upPort + '/openclaw',
      gatewayToken: 'gw-k',
      vllmBaseUrl: 'http://127.0.0.1:' + upPort + '/v1',
      vllmKey: 'vllm-k',
      geminiBaseUrl: 'http://127.0.0.1:' + upPort + '/models',
      geminiKey: 'gem-k',
      grokUrl: 'http://127.0.0.1:' + upPort + '/grok/chat/completions',
      grokResponsesUrl: 'http://127.0.0.1:' + upPort + '/grok/responses',
      xaiKey: 'xai-k',
      browserUrl: 'http://127.0.0.1:' + upPort + '/browser/run',
      browserToken: 'browser-k',
      surrealRpcUrl: 'http://127.0.0.1:' + upPort + '/rpc',
      surrealPass: 'surreal-p',
      qwenConnectTimeoutMs: 400,
      queryPlanTimeoutMs: 400,
      quietLogs: true,
      openWebFetchImpl: async function () {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async function () {
            return Buffer.from('<html><body><h1>Ashmolean Museum</h1><p>Open Tuesday to Sunday 10:00-17:00. Free entry.</p></body></html>');
          }
        };
      }
    });
    const edgePort = await listenEphemeral(app.server);
    baseUrl = 'http://127.0.0.1:' + edgePort;
  });

  after(async function () {
    if (app && app.server) await closeServer(app.server);
    if (mockUpstream) await closeServer(mockUpstream);
  });

  it('falls back to HTTP fetch when the browser hits a cookie-banner safety block', async function () {
    browserPayloads.length = 0;
    const res = await fetch(baseUrl + '/fanout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd078-cookie-fallback',
        query: 'Ashmolean Museum opening hours',
        mode: 'RESEARCH',
        webSearch: false,
        legs: ['browser'],
        branches: { browser: { start_url: 'https://www.ashmolean.org/visit' } }
      })
    });
    assert.strictEqual(res.status, 200);
    const json = await res.json();
    const browser = json.branches.find(function (b) { return b.leg === 'browser'; });
    assert.strictEqual(browser.ok, true);
    assert.strictEqual(browser.fetchFallbackUsed, true);
    assert.ok(String(browser.reply).indexOf('Ashmolean Museum') !== -1);
    assert.ok(browserPayloads.length >= 1);
    assert.ok(String(browserPayloads[0].goal).length <= 2000);
  });

  it('tracks 10 chat turns and injects updated facts into OpenClaw', async function () {
    openclawPayloads.length = 0;
    const sessionId = 'chat-d078-ten-turns';
    const prompts = [
      'Plan an Oxford tour for 5 people. Budget £45. Codeword Kingfisher. Start at Ashmolean.',
      'Stop two is the Covered Market.',
      'Dietary notes: no shellfish.',
      'Keep the same start point.',
      'What is the codeword and tour plan?',
      'Please confirm dietary notes.',
      'Repeat stop two.',
      'Update group size to 8 people and budget £60. Rain backup Pitt Rivers.',
      'Give the full itinerary with stop two, dietary notes, and rain backup.',
      'Recall the codeword, stop two, start point, group size, and budget.'
    ];
    for (let i = 0; i < prompts.length; i += 1) {
      const res = await fetch(baseUrl + '/v1/query', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correlationId: 'd078-turn-' + String(i + 1),
          query: prompts[i],
          sessionId: sessionId,
          allowGeminiFallback: true,
          skipPreQuery: true
        })
      });
      assert.strictEqual(res.status, 200);
      const json = await res.json();
      assert.strictEqual(json.sessionId, sessionId);
    }
    assert.strictEqual(openclawPayloads.length, 10);
    const last = openclawPayloads[9];
    const lastUser = ((last.messages || []).filter(function (m) { return m.role === 'user'; }).slice(-1)[0] || {}).content || '';
    assert.ok(String(lastUser).indexOf('SESSION_HISTORY') !== -1);
    assert.ok(String(lastUser).indexOf('Kingfisher') !== -1);
    assert.ok(String(lastUser).indexOf('Covered Market') !== -1);
    assert.ok(String(lastUser).indexOf('no shellfish') !== -1);
    assert.ok(String(lastUser).indexOf('LATEST_SESSION_FACTS') !== -1);
    assert.ok(String(lastUser).indexOf('group_size: 8') !== -1);
    assert.ok(String(lastUser).indexOf('budget: £60') !== -1);
    assert.ok(String(lastUser).indexOf('Pitt Rivers') !== -1);
    assert.ok((last.messages || []).length >= 10);
    const turn5 = openclawPayloads[4];
    const turn5User = ((turn5.messages || []).filter(function (m) { return m.role === 'user'; }).slice(-1)[0] || {}).content || '';
    assert.ok(String(turn5User).indexOf('Kingfisher') !== -1);
  });

  it('falls back to Grok coding when Qwen is offline and records codingFallbackUsed', async function () {
    qwenHealthStatus = 503;
    grokCodingCalls = 0;
    geminiJsonQueue = [
      {
        prepassDecision: 'READY',
        deliverableMode: 'SINGLE_FILE_CODE',
        functionalReviewNotes: ['Return 7.'],
        augmentedRequirement: 'Export answer() returning 7.',
        acceptanceCriteria: ['AC-1: answer() returns 7.'],
        implementationTraps: ['TRAP-1: Do not return a string.'],
        blockingIssues: []
      },
      {
        verdict: 'PASS',
        summary: 'Fallback code returns 7.',
        metCriteria: ['AC-1'],
        unmetCriteria: [],
        defects: [],
        remediationGuidance: []
      }
    ];
    const res = await fetch(baseUrl + '/v1/workflows/cr', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd078-qwen-offline',
        cr: 'CR-D078: return 7',
        requirement: 'Write answer() that returns 7.'
      })
    });
    qwenHealthStatus = 200;
    assert.strictEqual(res.status, 200);
    const json = await res.json();
    assert.strictEqual(json.codingFallbackUsed, true);
    assert.strictEqual(json.codingFallbackProvider, 'grok');
    assert.ok(String(json.codingFallbackModel || '').indexOf('grok') !== -1);
    assert.ok(String(json.codeArtifact || '').indexOf('return 7') !== -1);
    assert.ok(grokCodingCalls >= 1);
    assert.strictEqual(json.workflowStatus, 'PASSED');
  });

  it('accepts a CR workflow when only one of Change request or Requirement is filled', async function () {
    geminiJsonQueue = [
      {
        prepassDecision: 'READY',
        deliverableMode: 'SINGLE_FILE_CODE',
        functionalReviewNotes: ['Return 7.'],
        augmentedRequirement: 'Export answer() returning 7.',
        acceptanceCriteria: ['AC-1: answer() returns 7.'],
        implementationTraps: [],
        blockingIssues: []
      },
      {
        verdict: 'PASS',
        summary: 'Code returns 7.',
        metCriteria: ['AC-1'],
        unmetCriteria: [],
        defects: [],
        remediationGuidance: []
      }
    ];
    const res = await fetch(baseUrl + '/v1/workflows/cr', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd078-cr-sync',
        cr: 'Write answer() that returns 7.',
        requirement: ''
      })
    });
    assert.notStrictEqual(res.status, 400);
    const json = await res.json();
    assert.notStrictEqual(json.error, 'cr_invalid');
    assert.notStrictEqual(json.error, 'requirement_invalid');
  });
});
