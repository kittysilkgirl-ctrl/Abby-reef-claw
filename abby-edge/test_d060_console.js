'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');
const { createEdgeApp, localShapeFallback } = require('./server.js');
const {
  shouldBypassShaper,
  defaultShaperEnabled,
  buildConsoleHtml,
  buildManifest
} = require('./console_ui.js');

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
    try { srv.close(function () { resolve(); }); } catch (e) { resolve(); }
  });
}

function parseSetCookie(header) {
  const raw = Array.isArray(header) ? header.join(';') : String(header || '');
  return raw;
}

function cookieValue(setCookie) {
  const m = String(setCookie || '').match(/abby_session=([^;]*)/);
  return m ? m[1] : '';
}

async function runTests() {
  const rpcCalls = [];
  const geminiCalls = [];
  let geminiMode = 'shape';
  const historyDocs = [];

  const mockUpstream = http.createServer(function (req, res) {
    const chunks = [];
    req.on('data', function (c) { chunks.push(c); });
    req.on('end', function () {
      const raw = Buffer.concat(chunks).toString('utf8');
      const parsedUrl = new URL(req.url, 'http://127.0.0.1');

      if (parsedUrl.pathname === '/openclaw/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: 'Abby console query reply.' } }]
        }));
        return;
      }

      if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
        const body = raw ? JSON.parse(raw) : {};
        geminiCalls.push(body);
        const prompt = (((body.contents || [])[0] || {}).parts || [])[0];
        const text = prompt && prompt.text ? String(prompt.text) : '';
        if (geminiMode === 'fail') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'gemini_down' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (text.indexOf('Rewrite the user request') !== -1) {
          res.end(JSON.stringify({
            candidates: [{
              finishReason: 'STOP',
              content: {
                parts: [{
                  text: 'TL;DR:\nShip the console.\nScope: mobile routing.\n\nFACTS:\n- The request asked for a console.\n\nDIRECTIVES:\n- Implement the requested console work.'
                }]
              }
            }]
          }));
          return;
        }
        res.end(JSON.stringify({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"plan":"ok"}' }] } }]
        }));
        return;
      }

      if (parsedUrl.pathname === '/grok/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: 'Grok fan-out reply.' } }]
        }));
        return;
      }

      if (parsedUrl.pathname === '/xai/v1/images/generations') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: [{ url: 'https://imgen.x.ai/renders/abby-d060-test.jpg', mime_type: 'image/jpeg' }]
        }));
        return;
      }

      if (parsedUrl.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }

      if (parsedUrl.pathname === '/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: 'Qwen fan-out reply.' } }]
        }));
        return;
      }

      if (parsedUrl.pathname === '/rpc') {
        const body = raw ? JSON.parse(raw) : {};
        rpcCalls.push(body);
        const vars = (body.params && body.params[1]) || {};
        if (vars.doc && vars.doc.facet === 'history') {
          historyDocs.push(vars.doc);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 1,
            result: [
              { status: 'OK', result: null },
              { status: 'OK', result: [{ id: 'adhesive_token:hist_d060_' + historyDocs.length }] }
            ]
          }));
          return;
        }
        const sql = (body.params && body.params[0]) || '';
        const stmtCount = sql.split(';').map(function (st) { return st.trim(); }).filter(Boolean).length;
        const results = [];
        for (let i = 0; i < Math.max(1, stmtCount); i += 1) {
          results.push({ status: 'OK', result: [{ id: 'adhesive_token:item_' + i }] });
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
  const TOKEN = 'edge-tok-d060-test';

  const app = createEdgeApp({
    port: 0,
    clientToken: TOKEN,
    gatewayUrl: 'http://127.0.0.1:' + upPort + '/openclaw/v1/chat/completions',
    gatewayToken: 'oc-gw-tok',
    geminiBaseUrl: 'http://127.0.0.1:' + upPort + '/models',
    geminiKey: 'gem-secret',
    grokUrl: 'http://127.0.0.1:' + upPort + '/grok/chat/completions',
    grokImageUrl: 'http://127.0.0.1:' + upPort + '/xai/v1/images/generations',
    xaiKey: 'xai-secret',
    vllmBaseUrl: 'http://127.0.0.1:' + upPort + '/v1',
    vllmHealthUrl: 'http://127.0.0.1:' + upPort + '/health',
    vllmKey: 'vllm-secret',
    surrealRpcUrl: 'http://127.0.0.1:' + upPort + '/rpc',
    surrealPass: 'surreal-pass',
    quietLogs: true,
    driveStorageAdapter: {
      mode: 'custom',
      isConfigured: function () { return true; },
      getPinnedRootFolderId: function () { return 'root-d060'; },
      async uploadBytes() {
        return { fileId: 'file-d060', rootFolderId: 'root-d060', viewUrl: 'https://drive.google.com/file/d/file-d060/view' };
      },
      async deleteFile() { return true; }
    },
    driveRootFolderId: 'root-d060'
  });

  const edgePort = await listenEphemeral(app.server);
  const baseUrl = 'http://127.0.0.1:' + edgePort;
  const loopOrigin = 'http://127.0.0.1:' + edgePort;

  try {
    const htmlRes = await fetch(baseUrl + '/ARC01');
    assert.strictEqual(htmlRes.status, 200, 'GET /ARC01 must return 200');
    assert.ok(String(htmlRes.headers.get('content-security-policy') || '').indexOf("default-src 'self'") !== -1);
    assert.strictEqual(htmlRes.headers.get('x-frame-options'), 'DENY');
    assert.strictEqual(htmlRes.headers.get('referrer-policy'), 'no-referrer');
    assert.strictEqual(htmlRes.headers.get('cache-control'), 'no-store');
    const html = await htmlRes.text();
    assert.ok(html.indexOf('Abby Reef Console') !== -1);
    assert.ok(html.indexOf(TOKEN) === -1, 'Console HTML must never embed the edge token');
    assert.ok(html.indexOf('<table') === -1, 'D-051 forbids HTML tables');
    assert.ok(html.indexOf('display:grid') === -1 && html.indexOf('display: grid') === -1, 'D-051 forbids CSS grid matrix tables');
    assert.ok(html.indexOf('history.replaceState(null, "", window.location.pathname)') !== -1);
    assert.ok(html.indexOf('#pair=') !== -1);
    assert.ok(html.indexOf('Send Wrapped') !== -1);
    assert.ok(html.indexOf('Send Raw') !== -1);
    assert.ok(html.indexOf('New Chat') !== -1);
    assert.ok(html.indexOf('STUDIO') !== -1);
    assert.ok(html.indexOf('Studio / Render') !== -1);
    assert.ok(/authoris|Unlock|colour|artefact/i.test(html) || html.indexOf('Unlock this phone') !== -1);

    const htmlLower = await fetch(baseUrl + '/arc01');
    assert.strictEqual(htmlLower.status, 200, 'GET /arc01 must be accepted case-insensitively');
    const htmlPrefixed = await fetch(baseUrl + '/abby-edge/ARC01');
    assert.strictEqual(htmlPrefixed.status, 200);
    const htmlPrefixedLower = await fetch(baseUrl + '/abby-edge/arc01');
    assert.strictEqual(htmlPrefixedLower.status, 200);

    const man = await fetch(baseUrl + '/ARC01/manifest.json');
    assert.strictEqual(man.status, 200);
    const manJson = await man.json();
    assert.strictEqual(manJson.start_url, '/ARC01');
    assert.strictEqual(manJson.display, 'standalone');
    assert.strictEqual(manJson.theme_color, '#0B0E14');
    const manPref = await (await fetch(baseUrl + '/abby-edge/arc01/manifest.json')).json();
    assert.strictEqual(manPref.start_url, '/abby-edge/ARC01');

    assert.strictEqual((await fetch(baseUrl + '/console')).status, 404);
    assert.strictEqual((await fetch(baseUrl + '/abby-edge/console')).status, 404);
    assert.strictEqual((await fetch(baseUrl + '/Console')).status, 404);

    const badMint = await fetch(baseUrl + '/v1/console/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'wrong-token' })
    });
    assert.strictEqual(badMint.status, 401);

    const mint = await fetch(baseUrl + '/v1/console/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN })
    });
    assert.strictEqual(mint.status, 200);
    const setCookie = parseSetCookie(mint.headers.get('set-cookie'));
    assert.ok(setCookie.indexOf('abby_session=') === 0);
    assert.ok(setCookie.indexOf('HttpOnly') !== -1);
    assert.ok(setCookie.indexOf('SameSite=Lax') !== -1);
    assert.ok(setCookie.indexOf('Path=/') !== -1);
    assert.ok(setCookie.indexOf('Max-Age=2592000') !== -1);
    assert.ok(setCookie.indexOf('Secure') === -1, 'Loopback HTTP tests may omit Secure');
    const sessionCookie = 'abby_session=' + cookieValue(setCookie);
    assert.ok(cookieValue(setCookie).indexOf('.') !== -1);

    const mintPrefixed = await fetch(baseUrl + '/abby-edge/v1/console/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN })
    });
    assert.strictEqual(mintPrefixed.status, 200);

    const healthCookie = await fetch(baseUrl + '/health', { headers: { Cookie: sessionCookie } });
    assert.strictEqual(healthCookie.status, 200);
    const healthJson = await healthCookie.json();
    assert.ok(['d060', 'd061', 'd064', 'd065', 'd066', 'd067', 'd068', 'd069', 'd070', 'd071', 'd072', 'd073', 'd074', 'd075'].includes(healthJson.version));

    const healthBearer = await fetch(baseUrl + '/health', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(healthBearer.status, 200);

    const sseAbort = new AbortController();
    const sseRes = await fetch(baseUrl + '/v1/events', {
      headers: { Cookie: sessionCookie },
      signal: sseAbort.signal
    });
    assert.strictEqual(sseRes.status, 200);
    sseAbort.abort();
    try { await sseRes.arrayBuffer(); } catch (e) {}

    const csrfMissing = await fetch(baseUrl + '/query', {
      method: 'POST',
      headers: {
        Cookie: sessionCookie,
        'Content-Type': 'application/json',
        Origin: loopOrigin
      },
      body: JSON.stringify({ correlationId: 'd060-csrf-miss', query: 'hello' })
    });
    assert.strictEqual(csrfMissing.status, 403);

    const csrfBadOrigin = await fetch(baseUrl + '/query', {
      method: 'POST',
      headers: {
        Cookie: sessionCookie,
        'Content-Type': 'application/json',
        'X-Abby-Csrf': '1',
        Origin: 'https://evil.example'
      },
      body: JSON.stringify({ correlationId: 'd060-csrf-origin', query: 'hello' })
    });
    assert.strictEqual(csrfBadOrigin.status, 403);

    const cookieQuery = await fetch(baseUrl + '/query', {
      method: 'POST',
      headers: {
        Cookie: sessionCookie,
        'Content-Type': 'application/json',
        'X-Abby-Csrf': '1',
        Origin: loopOrigin
      },
      body: JSON.stringify({ correlationId: 'd060-cookie-query', query: 'hello from cookie' })
    });
    assert.strictEqual(cookieQuery.status, 200);
    const cookieQueryJson = await cookieQuery.json();
    assert.strictEqual(cookieQueryJson.reply, 'Abby console query reply.');

    const bearerQuery = await fetch(baseUrl + '/query', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'd060-bearer-query', query: 'hello from bearer' })
    });
    assert.strictEqual(bearerQuery.status, 200);

    const bearerFanout = await fetch(baseUrl + '/fanout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd060-bearer-fanout',
        query: 'fan out please',
        legs: ['qwen', 'gemini', 'grok']
      })
    });
    assert.strictEqual(bearerFanout.status, 200);

    const bearerImg = await fetch(baseUrl + '/v1/images/grok', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'd060-bearer-img', prompt: 'soft cyan dusk over a quiet harbour' })
    });
    assert.strictEqual(bearerImg.status, 410);
    const bearerImgJson = await bearerImg.json();
    assert.strictEqual(bearerImgJson.error, 'grok_media_deprecated');

    const bearerDrive = await fetch(baseUrl + '/v1/assets/drive', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd060-bearer-drive',
        relativePath: 'console/note.txt',
        mimeType: 'text/plain',
        content: 'console drive note',
        sourceRoute: 'mobile_web_console'
      })
    });
    assert.strictEqual(bearerDrive.status, 200);

    const bearerCr = await fetch(baseUrl + '/v1/workflows/cr', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        correlationId: 'd060-bearer-cr',
        cr: 'CR-D060: keep Bearer auth on the CR workflow',
        requirement: 'Return a workflow receipt without requiring a console cookie.'
      })
    });
    assert.notStrictEqual(bearerCr.status, 401);
    assert.notStrictEqual(bearerCr.status, 403);
    assert.notStrictEqual(bearerCr.status, 404);

    const rpcBeforeShape = rpcCalls.length;
    const shapeRes = await fetch(baseUrl + '/v1/shape', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ correlationId: 'd060-shape-1', rawInput: 'Please draft the console routing notes.' })
    });
    assert.strictEqual(shapeRes.status, 200);
    const shapeJson = await shapeRes.json();
    assert.ok(String(shapeJson.shaped).indexOf('TL;DR:') !== -1);
    assert.ok(String(shapeJson.shaped).indexOf('FACTS:') !== -1);
    assert.ok(String(shapeJson.shaped).indexOf('DIRECTIVES:') !== -1);
    assert.strictEqual(shapeJson.reefWritten, false);
    assert.strictEqual(rpcCalls.length, rpcBeforeShape, 'POST /v1/shape must perform zero SurrealDB writes');

    geminiMode = 'fail';
    const shapeFallback = await fetch(baseUrl + '/abby-edge/v1/shape', {
      method: 'POST',
      headers: {
        Cookie: sessionCookie,
        'Content-Type': 'application/json',
        'X-Abby-Csrf': '1',
        Origin: loopOrigin
      },
      body: JSON.stringify({ rawInput: 'Fallback shaping request.' })
    });
    assert.strictEqual(shapeFallback.status, 200);
    const fallbackJson = await shapeFallback.json();
    assert.strictEqual(fallbackJson.fallbackUsed, true);
    assert.ok(fallbackJson.shaped.indexOf('TL;DR:') !== -1);
    geminiMode = 'shape';

    const cookieShapeNoCsrf = await fetch(baseUrl + '/v1/shape', {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'Content-Type': 'application/json', Origin: loopOrigin },
      body: JSON.stringify({ rawInput: 'no csrf' })
    });
    assert.strictEqual(cookieShapeNoCsrf.status, 403);

    const logout = await fetch(baseUrl + '/v1/console/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: '{}'
    });
    assert.strictEqual(logout.status, 200);
    const logoutCookie = parseSetCookie(logout.headers.get('set-cookie'));
    assert.ok(logoutCookie.indexOf('Max-Age=0') !== -1);

    const rateApp = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      quietLogs: true
    });
    const ratePort = await listenEphemeral(rateApp.server);
    const rateUrl = 'http://127.0.0.1:' + ratePort;
    try {
      for (let i = 0; i < 5; i += 1) {
        const fail = await fetch(rateUrl + '/v1/console/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: 'bad-' + i })
        });
        assert.strictEqual(fail.status, 401);
      }
      const limited = await fetch(rateUrl + '/v1/console/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'bad-again' })
      });
      assert.strictEqual(limited.status, 429);
    } finally {
      await closeServer(rateApp.server);
    }

    const httpsMintApp = createEdgeApp({ port: 0, clientToken: TOKEN, quietLogs: true });
    const httpsPort = await listenEphemeral(httpsMintApp.server);
    try {
      const httpsMint = await fetch('http://127.0.0.1:' + httpsPort + '/v1/console/session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-Proto': 'https',
          Host: 'claw.codebabe.dev'
        },
        body: JSON.stringify({ token: TOKEN })
      });
      const httpsCookie = parseSetCookie(httpsMint.headers.get('set-cookie'));
      assert.ok(httpsCookie.indexOf('Secure') !== -1, 'HTTPS forwarded sessions must set Secure');
    } finally {
      await closeServer(httpsMintApp.server);
    }

    assert.strictEqual(shouldBypassShaper('STUDIO', 'studio'), true);
    assert.strictEqual(shouldBypassShaper('CHAT', 'query'), false);
    assert.strictEqual(defaultShaperEnabled('CHAT', 'query'), false);
    assert.strictEqual(defaultShaperEnabled('DEV', 'fanout'), true);
    assert.strictEqual(defaultShaperEnabled('STUDIO', 'studio'), false);

    const uiSrc = fs.readFileSync(path.join(__dirname, 'console_ui.js'), 'utf8');
    assert.ok(uiSrc.indexOf('state.mode === "STUDIO"') !== -1);
    assert.ok(uiSrc.indexOf('state.route === "studio"') !== -1);
    assert.ok(uiSrc.indexOf('return state.mode !== "CHAT"') !== -1);
    assert.ok(uiSrc.indexOf('<table') === -1);
    assert.ok(uiSrc.indexOf('display:grid') === -1 && uiSrc.indexOf('display: grid') === -1);

    const fallback = localShapeFallback('Keep the original request intact.');
    assert.ok(fallback.indexOf('TL;DR:') !== -1);
    assert.ok(fallback.indexOf('FACTS:') !== -1);
    assert.ok(fallback.indexOf('DIRECTIVES:') !== -1);

    const built = buildConsoleHtml({ mountPrefix: '/abby-edge', manifestHref: '/ARC01/manifest.json' });
    assert.ok(built.indexOf('var MOUNT = "/abby-edge"') !== -1);
    assert.strictEqual(buildManifest('/ARC01').start_url, '/ARC01');

    const pairScript = path.join(__dirname, '..', 'scripts', 'pair_mobile_console.sh');
    const bashN = spawnSync('bash', ['-n', pairScript], { encoding: 'utf8' });
    assert.strictEqual(bashN.status, 0, 'bash -n scripts/pair_mobile_console.sh must pass');
    const pairText = fs.readFileSync(pairScript, 'utf8');
    assert.ok(pairText.indexOf('/ARC01') !== -1);
    assert.ok(pairText.indexOf('https://claw.codebabe.dev') !== -1);
    assert.ok(pairText.indexOf('qrencode -t ANSIUTF8') !== -1);
    assert.ok(pairText.indexOf('/console#pair=') === -1);

    const unauthEvents = await fetch(baseUrl + '/v1/events');
    assert.strictEqual(unauthEvents.status, 401);

    console.log('PASS: All D-060 console scenarios passed (/ARC01 pairing, cookie session, CSRF, rate limit, /v1/shape, Bearer regression, D-051, and /console 404).');
  } finally {
    await closeServer(app.server);
    await closeServer(mockUpstream);
  }
}

runTests().catch(function (err) {
  console.error('FAIL: D-060 test suite failed:', err);
  process.exit(1);
});
