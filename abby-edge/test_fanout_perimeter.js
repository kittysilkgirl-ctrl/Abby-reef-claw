'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const {
  createEdgeApp,
  buildConfig,
  extractSubjectFacts,
  normalizeReefDomainTerms,
  resolveBrowserTargetUrl
} = require('./server.js');
const {
  DEFAULT_REEF_CHAT_SYSTEM_PROMPT,
  loadChatSystemPrompt,
  resolveLegSystemPrompt
} = require('./chat_perimeter.js');
const { buildConsoleHtml } = require('./console_ui.js');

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

function cookieValue(setCookie) {
  const raw = Array.isArray(setCookie) ? setCookie.join(';') : String(setCookie || '');
  const m = raw.match(/abby_session=([^;]*)/);
  return m ? m[1] : '';
}

async function runTests() {
  const rpcCalls = [];
  const llmPayloads = { qwen: [], gemini: [], grok: [], browser: [], openclaw: [] };
  let openclawUp = true;
  let failAllLegs = false;
  let failGemini = false;
  let browserSafetyBlock = false;

  const mockUpstream = http.createServer(function (req, res) {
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
        rpcCalls.push({ headers: req.headers, body: body });
        const sql = (body.params && body.params[0]) || '';
        const vars = (body.params && body.params[1]) || {};
        if (sql.indexOf('UPDATE adhesive_token SET quarantined') !== -1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 1,
            result: [
              { status: 'OK', result: null },
              {
                status: 'OK',
                result: [
                  { id: 'adhesive_token:cache_q_001', facet: 'cache', historyId: vars.historyId },
                  { id: 'adhesive_token:fact_q_001', facet: 'subject_fact', historyId: vars.historyId }
                ]
              }
            ]
          }));
          return;
        }
        if (vars.doc && vars.doc.facet === 'history') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 1,
            result: [
              { status: 'OK', result: null },
              { status: 'OK', result: [{ id: 'adhesive_token:hist_perm_001' }] }
            ]
          }));
          return;
        }
        const stmtCount = sql.split(';').map(function (s) { return s.trim(); }).filter(Boolean).length;
        const results = [];
        for (let i = 0; i < stmtCount; i += 1) {
          results.push({ status: 'OK', result: [{ id: 'adhesive_token:item_' + i }] });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 1, result: results }));
        return;
      }

      if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
        llmPayloads.gemini.push(body);
        if (failAllLegs || failGemini) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'gemini_down' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Gemini perimeter reply about insulin.' }] } }]
        }));
        return;
      }

      if (parsedUrl.pathname === '/grok/chat/completions') {
        llmPayloads.grok.push(body);
        if (failAllLegs) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'grok_down' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: 'Grok perimeter reply about insulin.' } }]
        }));
        return;
      }

      if (parsedUrl.pathname === '/v1/chat/completions') {
        llmPayloads.qwen.push(body);
        if (failAllLegs) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'qwen_down' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: 'Qwen perimeter reply about insulin.' } }]
        }));
        return;
      }

      if (parsedUrl.pathname === '/browser/run') {
        llmPayloads.browser.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (browserSafetyBlock) {
          res.end(JSON.stringify({
            final_response: "Blocked by safety policy: {'decision': 'require_confirmation', 'reason': 'needs SK confirm'}"
          }));
          return;
        }
        res.end(JSON.stringify({ final_response: 'Browser fetched the page.' }));
        return;
      }

      if (parsedUrl.pathname === '/openclaw/v1/chat/completions') {
        llmPayloads.openclaw.push(body);
        if (!openclawUp) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'openclaw_down' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: 'Abby OpenClaw reply.' } }]
        }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  const upPort = await listenEphemeral(mockUpstream);
  const TOKEN = 'test-edge-secret-d064';

  const app = createEdgeApp({
    port: 0,
    clientToken: TOKEN,
    gatewayUrl: 'http://127.0.0.1:' + upPort + '/openclaw/v1/chat/completions',
    gatewayToken: 'gw-k',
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
    quietLogs: true,
    openWebFetchImpl: async function () {
      return { ok: false, status: 502, text: async function () { return ''; }, arrayBuffer: async function () { return new ArrayBuffer(0); } };
    }
  });
  const edgePort = await listenEphemeral(app.server);
  const baseUrl = 'http://127.0.0.1:' + edgePort;
  const loopOrigin = 'http://127.0.0.1:' + edgePort;
  const bearer = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };

  try {
    assert.strictEqual(buildConfig({}).defaultMaxTokens, 4096, 'legacy buildConfig({}) keeps 4096 fallback');
    assert.ok(String(buildConfig({}).chatSystemPrompt || '').indexOf('trauma-informed') !== -1 ||
      String(buildConfig({}).chatSystemPrompt || '').indexOf('TRAUMA-INFORMED') !== -1);

    const loaded = loadChatSystemPrompt({ ABBY_CHAT_SYSTEM_PROMPT_FILE: '/tmp/does-not-exist-d064.txt' }, fs);
    assert.strictEqual(loaded, DEFAULT_REEF_CHAT_SYSTEM_PROMPT);
    assert.strictEqual(resolveLegSystemPrompt({ cfg: { chatSystemPrompt: 'x'.repeat(40) }, mode: 'CHAT', rawBypass: true }), null);
    assert.strictEqual(
      resolveLegSystemPrompt({ cfg: {}, mode: 'DEV', rawBypass: false }).indexOf('Principal Systems Architect') !== -1,
      true
    );

    const html = buildConsoleHtml({ mountPrefix: '/abby-edge', manifestHref: '/ARC01/manifest.json' });
    assert.ok(html.indexOf('<table') === -1, 'D-051 forbids HTML tables');
    assert.ok(html.indexOf('display:grid') === -1 && html.indexOf('display: grid') === -1, 'D-051 forbids CSS grids');
    assert.ok(html.indexOf('https://example.com') === -1, 'ARC01 must not default the browser leg to example.com');
    assert.ok(html.indexOf('value="8192"') !== -1, 'cloud token pill defaults to 8192');
    assert.ok(html.indexOf('rawBypass: rawBypass') !== -1);
    assert.ok(html.indexOf('qwen.circuit.updated') !== -1);
    assert.ok(html.indexOf('state.legs = ["qwen", "gemini", "grok"]') !== -1);
    assert.ok(html.indexOf('Text 3 (Qwen + Gem + Grok)') !== -1);
    assert.ok(html.indexOf('All 4 (+ Browser)') !== -1);
    assert.ok(html.indexOf('Browser Target URL (https://...)') !== -1);
    assert.ok(html.indexOf('Enable Gem + Grok') !== -1);
    assert.ok(html.indexOf('healthyTextLegBlocked') !== -1);
    assert.ok(html.indexOf('[2048, 4096, 8192]') !== -1);
    assert.ok(html.indexOf('Close Preview') !== -1);
    assert.ok(html.indexOf('id="sendRow"') !== -1);
    assert.ok(html.indexOf('setPreviewOpen') !== -1);
    assert.ok(html.indexOf('normalizeMobileTypos') !== -1);
    assert.ok(html.indexOf('mibile') !== -1);

    const health = await (await fetch(baseUrl + '/health', { headers: { Authorization: 'Bearer ' + TOKEN } })).json();
    assert.strictEqual(health.version, 'd075');
    assert.ok(health.qwenCircuit);
    assert.strictEqual(health.limits.cloudDefaultMaxTokens, 4096);

    // Scenario 1: CHAT injects Reef contract; rawBypass omits it
    llmPayloads.gemini.length = 0;
    llmPayloads.grok.length = 0;
    llmPayloads.qwen.length = 0;
    const fanChat = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd064-chat-inject',
        query: 'How did the insulin timing go last night?',
        mode: 'CHAT',
        rawBypass: false,
        legs: ['qwen', 'gemini', 'grok']
      })
    });
    assert.strictEqual(fanChat.status, 200);
    const fanChatBody = await fanChat.json();
    assert.ok(fanChatBody.qwenCircuit);
    const gemChat = llmPayloads.gemini.find(function (p) {
      const text = ((((p.contents || [])[0] || {}).parts || [])[0] || {}).text || '';
      return String(text).indexOf('How did the insulin timing go last night?') !== -1 &&
        String(text).indexOf('Extract a strict JSON object') === -1;
    });
    assert.ok(gemChat && gemChat.systemInstruction.parts[0].text.indexOf('Abby Reef') !== -1);
    const grokChat = llmPayloads.grok.find(function (p) {
      return p.messages && p.messages[0] && p.messages[0].role === 'system' && String(p.messages[0].content).indexOf('TRAUMA-INFORMED') !== -1;
    });
    assert.ok(grokChat);
    const qwenChat = llmPayloads.qwen.find(function (p) {
      const user = ((p.messages || []).filter(function (m) { return m.role === 'user'; })[0] || {}).content || '';
      return String(user).indexOf('How did the insulin timing go last night?') !== -1;
    });
    assert.ok(qwenChat);
    assert.strictEqual(qwenChat.messages[0].role, 'system');

    llmPayloads.gemini.length = 0;
    llmPayloads.grok.length = 0;
    llmPayloads.qwen.length = 0;
    const fanRaw = await fetch(baseUrl + '/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd064-raw-bypass',
        query: 'Send this raw without the chat contract.',
        mode: 'CHAT',
        rawBypass: true,
        legs: ['qwen', 'gemini', 'grok']
      })
    });
    assert.strictEqual(fanRaw.status, 200);
    const gemRaw = llmPayloads.gemini.find(function (p) {
      const text = ((((p.contents || [])[0] || {}).parts || [])[0] || {}).text || '';
      return String(text).indexOf('Send this raw without the chat contract.') !== -1 &&
        String(text).indexOf('Extract a strict JSON object') === -1;
    });
    assert.ok(gemRaw);
    assert.strictEqual(gemRaw.systemInstruction, undefined);
    const grokRaw = llmPayloads.grok.find(function (p) {
      const user = ((p.messages || []).filter(function (m) { return m.role === 'user'; })[0] || {}).content || '';
      return String(user).indexOf('Send this raw without the chat contract.') !== -1 &&
        String(user).indexOf('Extract a strict JSON object') === -1;
    });
    assert.ok(grokRaw);
    assert.strictEqual(grokRaw.messages[0].role, 'user');
    const qwenRaw = llmPayloads.qwen.find(function (p) {
      const user = ((p.messages || []).filter(function (m) { return m.role === 'user'; })[0] || {}).content || '';
      return String(user).indexOf('Send this raw without the chat contract.') !== -1 &&
        String(user).indexOf('Extract a strict JSON object') === -1;
    });
    assert.ok(qwenRaw);
    assert.strictEqual(qwenRaw.messages[0].role, 'user');

    const mint = await fetch(baseUrl + '/v1/console/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN })
    });
    assert.strictEqual(mint.status, 200);
    const sessionCookie = 'abby_session=' + cookieValue(mint.headers.get('set-cookie'));

    openclawUp = false;
    llmPayloads.gemini.length = 0;
    const cookieFallback = await fetch(baseUrl + '/v1/query', {
      method: 'POST',
      headers: {
        Cookie: sessionCookie,
        'Content-Type': 'application/json',
        'X-Abby-Csrf': '1',
        Origin: loopOrigin
      },
      body: JSON.stringify({
        correlationId: 'd064-cookie-fallback',
        query: 'Are you still there after OpenClaw blipped?',
        mode: 'CHAT',
        rawBypass: false
      })
    });
    assert.strictEqual(cookieFallback.status, 200);
    const cookieFallbackJson = await cookieFallback.json();
    assert.strictEqual(cookieFallbackJson.fallbackUsed, true);
    const gemFallbackCall = llmPayloads.gemini.find(function (p) {
      const text = p && p.systemInstruction && p.systemInstruction.parts && p.systemInstruction.parts[0]
        ? String(p.systemInstruction.parts[0].text || '')
        : '';
      return text.indexOf('Oxford') !== -1;
    });
    assert.ok(gemFallbackCall, 'Gemini fallback must carry the chat system prompt');

    const bearerDown = await fetch(baseUrl + '/query', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({ correlationId: 'd064-bearer-fallback', query: 'Abbey falls back when OpenClaw is down' })
    });
    assert.strictEqual(bearerDown.status, 200);
    const bearerDownJson = await bearerDown.json();
    assert.strictEqual(bearerDownJson.fallbackUsed, true);

    const bearerStrict = await fetch(baseUrl + '/query', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({ correlationId: 'd064-bearer-strict', query: 'Abbey stays OpenClaw only', allowGeminiFallback: false })
    });
    assert.strictEqual(bearerStrict.status, 502);
    openclawUp = true;

    const gemReviewSrc = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
    assert.ok(gemReviewSrc.indexOf('You are Gem, the adversarial OKF v0.1 Architect') !== -1);
    const crSrc = fs.readFileSync(path.join(__dirname, 'cr_workflow.js'), 'utf8');
    assert.ok(crSrc.indexOf('You are Stage 1 (Functional Reviewer') !== -1);

    // Scenario 2: browser skip without URL
    llmPayloads.browser.length = 0;
    const tSkip = Date.now();
    const fanSkip = await fetch(baseUrl + '/v1/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd064-browser-skip',
        query: 'No URL in this chat turn at all.',
        legs: ['browser', 'gemini']
      })
    });
    const fanSkipBody = await fanSkip.json();
    const browserSkip = fanSkipBody.branches.find(function (b) { return b.leg === 'browser'; });
    assert.strictEqual(browserSkip.ok, false);
    assert.strictEqual(browserSkip.status, 'skipped');
    assert.strictEqual(browserSkip.timeoutMs, 0);
    assert.strictEqual(browserSkip.error, 'browser_skipped_no_target_url');
    assert.ok(browserSkip.durationMs <= 5, 'browser skip must return in <= 5ms');
    assert.ok((Date.now() - tSkip) < 2000);
    assert.strictEqual(llmPayloads.browser.length, 0, 'skip must make zero browser HTTP calls');

    // Scenario 3: cache hygiene, typo normalisation, quarantine
    assert.strictEqual(normalizeReefDomainTerms('indulin and ladt night').indexOf('insulin') !== -1, true);
    const facts = extractSubjectFacts('I accidentally took indulin ladt night', 'Insulin timing needs a check.');
    const subjects = facts.map(function (f) { return String(f.subject).toLowerCase(); });
    assert.ok(subjects.indexOf('insulin') !== -1, 'indulin must normalise to insulin from the query');
    assert.ok(subjects.indexOf('last') === -1, 'ladt becomes last and is filtered as a stopword');
    assert.ok(subjects.indexOf('ladt') === -1);
    const llmFacts = extractSubjectFacts(
      'look at making your own llm from scratch in a mibile phone is it realidtic',
      'A local mobile LLM can be realistic with a small quantised model.'
    );
    const llmSubjects = llmFacts.map(function (f) { return String(f.subject); });
    assert.ok(llmSubjects.indexOf('LLM') !== -1, 'llm must be recognised as LLM');
    assert.ok(llmSubjects.map(function (s) { return s.toLowerCase(); }).indexOf('mobile') !== -1, 'mibile must normalise to mobile');
    assert.strictEqual(normalizeReefDomainTerms('thd mibile realidtic').indexOf('the mobile realistic') !== -1, true);

    rpcCalls.length = 0;
    failGemini = true;
    const fanMix = await fetch(baseUrl + '/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd064-cache-hygiene',
        query: 'Please inspect the indulin dose from ladt night.',
        legs: ['gemini', 'grok']
      })
    });
    failGemini = false;
    assert.strictEqual(fanMix.status, 200);
    const commitRpcs = rpcCalls.filter(function (c) {
      const sql = String((c.body && c.body.params && c.body.params[0]) || '');
      return sql.indexOf('CREATE adhesive_token CONTENT') !== -1;
    });
    const histMix = commitRpcs[0].body.params[1].doc;
    const cacheMix = commitRpcs[1].body.params[1].doc0;
    assert.strictEqual(histMix.facet, 'history');
    assert.strictEqual(histMix.portRole, 8812);
    assert.ok(Array.isArray(histMix.branches) && histMix.branches.length === 2);
    assert.strictEqual(cacheMix.facet, 'cache');
    assert.strictEqual(cacheMix.portRole, 8811);
    assert.ok(cacheMix.replyPreview.indexOf('[grok]') !== -1);
    assert.ok(cacheMix.replyPreview.indexOf('gemini_http_') === -1);
    assert.ok(cacheMix.replyPreview.indexOf('[gemini:error') === -1);
    const factDoc = commitRpcs[1].body.params[1].doc1;
    if (factDoc) {
      assert.notStrictEqual(String(factDoc.subject).toLowerCase(), 'indulin');
    }

    const csrfMissing = await fetch(baseUrl + '/v1/reef/quarantine', {
      method: 'POST',
      headers: {
        Cookie: sessionCookie,
        'Content-Type': 'application/json',
        Origin: loopOrigin
      },
      body: JSON.stringify({ historyId: 'adhesive_token:hist_perm_001', reason: 'poisoned cache' })
    });
    assert.strictEqual(csrfMissing.status, 403);

    const quarSseAbort = new AbortController();
    const quarSse = await fetch(baseUrl + '/v1/events', {
      headers: { Authorization: 'Bearer ' + TOKEN },
      signal: quarSseAbort.signal
    });
    assert.strictEqual(quarSse.status, 200);
    const quarReader = quarSse.body.getReader();
    const quarDecoder = new TextDecoder();
    let quarSseBuf = '';
    const quarSseWait = (async function () {
      while (quarSseBuf.indexOf('reef.turn.quarantined') === -1) {
        const chunk = await quarReader.read();
        if (chunk.done) break;
        quarSseBuf += quarDecoder.decode(chunk.value, { stream: true });
      }
      return quarSseBuf;
    })();

    rpcCalls.length = 0;
    const quar = await fetch(baseUrl + '/v1/reef/quarantine', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        historyId: 'adhesive_token:hist_perm_001',
        correlationId: 'd064-cache-hygiene',
        reason: 'poisoned 8811 cache from failed fanout tags'
      })
    });
    assert.strictEqual(quar.status, 200);
    const quarJson = await quar.json();
    assert.strictEqual(quarJson.ok, true);
    assert.strictEqual(quarJson.historyPreserved, true);
    assert.strictEqual(quarJson.historyId, 'adhesive_token:hist_perm_001');
    assert.strictEqual(quarJson.correlationId, 'd064-cache-hygiene');
    assert.ok(quarJson.quarantinedCount >= 1);
    const quarSseText = await Promise.race([
      quarSseWait,
      new Promise(function (resolve) { setTimeout(function () { resolve(quarSseBuf); }, 1500); })
    ]);
    assert.ok(String(quarSseText).indexOf('reef.turn.quarantined') !== -1, 'SSE must broadcast reef.turn.quarantined');
    quarSseAbort.abort();
    const quarSql = rpcCalls[0].body.params[0];
    assert.ok(quarSql.indexOf('UPDATE adhesive_token SET quarantined = true') !== -1);
    assert.ok(quarSql.indexOf('8812') === -1);
    assert.ok(quarSql.indexOf('portRole = 8811') !== -1);
    assert.deepStrictEqual(rpcCalls[0].body.params[1].facets, ['cache', 'subject_fact']);

    // Scenario 4: EAI_AGAIN fast-trip + SSE
    const sseAbort = new AbortController();
    const sseRes = await fetch(baseUrl + '/v1/events', {
      headers: { Authorization: 'Bearer ' + TOKEN },
      signal: sseAbort.signal
    });
    assert.strictEqual(sseRes.status, 200);
    const sseReader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const sseWait = (async function () {
      while (sseBuf.indexOf('qwen.circuit.updated') === -1) {
        const chunk = await sseReader.read();
        if (chunk.done) break;
        sseBuf += decoder.decode(chunk.value, { stream: true });
      }
      return sseBuf;
    })();

    const origFetch = global.fetch;
    global.fetch = async function (url, init) {
      if (String(url).indexOf('/health') !== -1 && String(url).indexOf('127.0.0.1:' + upPort) !== -1) {
        const err = new TypeError('fetch failed');
        err.cause = { code: 'EAI_AGAIN' };
        throw err;
      }
      return origFetch(url, init);
    };
    let fanDns;
    try {
      fanDns = await origFetch(baseUrl + '/fanout', {
        method: 'POST',
        headers: bearer,
        body: JSON.stringify({
          correlationId: 'd064-eai-again',
          query: 'Probe Qwen DNS failure',
          legs: ['qwen', 'gemini']
        })
      });
    } finally {
      global.fetch = origFetch;
    }
    const fanDnsBody = await fanDns.json();
    const qwenDns = fanDnsBody.branches.find(function (b) { return b.leg === 'qwen'; });
    assert.ok(
      qwenDns.error === 'qwen_health_EAI_AGAIN' ||
      qwenDns.error === 'qwen_dns_unresolved_EAI_AGAIN' ||
      String(qwenDns.error || '').indexOf('qwen_circuit_open') === 0,
      'Qwen DNS failure must fail fast or hit the circuit opened by prequery'
    );
    assert.strictEqual(fanDnsBody.qwenCircuit.open, true);
    assert.ok(
      fanDnsBody.qwenCircuit.lastError === 'qwen_health_EAI_AGAIN' ||
      fanDnsBody.qwenCircuit.lastError === 'qwen_dns_unresolved_EAI_AGAIN'
    );
    const healthDns = await (await origFetch(baseUrl + '/health', { headers: { Authorization: 'Bearer ' + TOKEN } })).json();
    assert.strictEqual(healthDns.qwenCircuit.open, true);
    const sseText = await Promise.race([
      sseWait,
      new Promise(function (resolve) { setTimeout(function () { resolve(sseBuf); }, 1500); })
    ]);
    assert.ok(String(sseText).indexOf('qwen.circuit.updated') !== -1, 'SSE must broadcast qwen.circuit.updated');
    sseAbort.abort();

    const queryHealth = await fetch(baseUrl + '/query', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({ correlationId: 'd064-query-circuit', query: 'circuit snapshot on query' })
    });
    const queryHealthJson = await queryHealth.json();
    assert.ok(queryHealthJson.qwenCircuit);

    // Scenario 6: SSRF reject + all-failed cache guard
    assert.deepStrictEqual(resolveBrowserTargetUrl({ start_url: 'http://example.com' }, ''), {
      action: 'reject',
      error: 'browser_invalid_start_url'
    });
    assert.deepStrictEqual(resolveBrowserTargetUrl({ start_url: 'https://127.0.0.1/secret' }, ''), {
      action: 'reject',
      error: 'browser_invalid_start_url'
    });
    llmPayloads.browser.length = 0;
    const fanSsrf = await fetch(baseUrl + '/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd064-ssrf',
        query: 'Fetch a private target',
        legs: ['browser', 'gemini'],
        branches: { browser: { start_url: 'https://169.254.169.254/latest/meta-data' } }
      })
    });
    const fanSsrfBody = await fanSsrf.json();
    const browserSsrf = fanSsrfBody.branches.find(function (b) { return b.leg === 'browser'; });
    assert.strictEqual(browserSsrf.error, 'browser_invalid_start_url');
    assert.strictEqual(browserSsrf.status, 'rejected');
    assert.strictEqual(llmPayloads.browser.length, 0);

    browserSafetyBlock = true;
    llmPayloads.browser.length = 0;
    rpcCalls.length = 0;
    const fanSafety = await fetch(baseUrl + '/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd064-safety-blocked',
        query: 'Open the public docs page',
        legs: ['browser', 'gemini'],
        branches: { browser: { start_url: 'https://en.wikipedia.org/wiki/Insulin' } }
      })
    });
    const fanSafetyBody = await fanSafety.json();
    const browserSafety = fanSafetyBody.branches.find(function (b) { return b.leg === 'browser'; });
    assert.strictEqual(browserSafety.ok, false);
    assert.strictEqual(browserSafety.status, 'safety_blocked');
    assert.strictEqual(browserSafety.error, 'browser_safety_confirmation_required');
    assert.strictEqual(fanSafety.status, 200);
    const safetyCommits = rpcCalls.filter(function (c) {
      const sql = String((c.body && c.body.params && c.body.params[0]) || '');
      return sql.indexOf('CREATE adhesive_token CONTENT') !== -1;
    });
    const safetyCache = safetyCommits[1] && safetyCommits[1].body.params[1].doc0;
    assert.ok(safetyCache && safetyCache.replyPreview.indexOf('Blocked by safety policy') === -1);
    assert.ok(safetyCache.replyPreview.indexOf('[gemini]') !== -1);

    rpcCalls.length = 0;
    const fanSafetyOnly = await fetch(baseUrl + '/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd064-safety-only',
        query: 'Open the public docs page alone',
        legs: ['browser'],
        branches: { browser: { start_url: 'https://en.wikipedia.org/wiki/Insulin' } }
      })
    });
    browserSafetyBlock = false;
    assert.strictEqual(fanSafetyOnly.status, 502);
    const fanSafetyOnlyBody = await fanSafetyOnly.json();
    assert.strictEqual(fanSafetyOnlyBody.branches[0].status, 'safety_blocked');
    assert.strictEqual(fanSafetyOnlyBody.reef.cacheCommitted, false);
    const blockedCommits = rpcCalls.filter(function (c) {
      const sql = String((c.body && c.body.params && c.body.params[0]) || '');
      return sql.indexOf('CREATE adhesive_token CONTENT') !== -1;
    });
    assert.strictEqual(blockedCommits.length, 1, 'all-blocked fanout writes history only');
    assert.strictEqual(blockedCommits[0].body.params[1].doc.degraded, true);

    failAllLegs = true;
    rpcCalls.length = 0;
    const fanDead = await fetch(baseUrl + '/fanout', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'd064-all-failed',
        query: 'Every leg fails this turn.',
        legs: ['gemini', 'grok']
      })
    });
    failAllLegs = false;
    assert.strictEqual(fanDead.status, 502);
    const fanDeadBody = await fanDead.json();
    assert.strictEqual(fanDeadBody.reef.historyCommitted, true);
    assert.strictEqual(fanDeadBody.reef.cacheCommitted, false);
    assert.strictEqual(fanDeadBody.reef.subjectCount, 0);
    const deadCommits = rpcCalls.filter(function (c) {
      const sql = String((c.body && c.body.params && c.body.params[0]) || '');
      return sql.indexOf('CREATE adhesive_token CONTENT') !== -1;
    });
    assert.strictEqual(deadCommits.length, 1, 'all-failed fanout writes history only');
    assert.strictEqual(deadCommits[0].body.params[1].doc.facet, 'history');
    assert.strictEqual(deadCommits[0].body.params[1].doc.degraded, true);

    console.log('PASS: All D-064 fan-out perimeter, browser guard, Reef hygiene, Qwen circuit, and /ARC01 scenarios passed.');
  } finally {
    await closeServer(app.server);
    await closeServer(mockUpstream);
  }
}

runTests().catch(function (err) {
  console.error('FAIL: D-064 fan-out perimeter suite failed:', err);
  process.exit(1);
});
