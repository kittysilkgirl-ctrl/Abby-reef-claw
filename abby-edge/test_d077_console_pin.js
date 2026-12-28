'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { describe, it, before, after } = require('node:test');
const { createEdgeApp } = require('./server.js');
const { buildConsoleHtml } = require('./console_ui.js');
const {
  hashConsolePin,
  verifyConsolePin,
  createPinRateLimiter
} = require('./console_pin.js');

const TOKEN = 'edge-tok-d077-console-pin';
const PIN = '246810';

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

async function jsonFetch(url, opts) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : {}; } catch (e) { json = { raw: text }; }
  return { res: res, json: json, setCookie: res.headers.get('set-cookie') };
}

describe('D-077 hashConsolePin and verifyConsolePin', function () {
  it('hashes a valid PIN and verifies the matching value', function () {
    const encoded = hashConsolePin('  ' + PIN + '  ');
    assert.ok(/^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$/.test(encoded), encoded);
    assert.strictEqual(verifyConsolePin(PIN, encoded), true);
    assert.strictEqual(verifyConsolePin('  ' + PIN + '  ', encoded), true);
    assert.strictEqual(verifyConsolePin('000000', encoded), false);
  });

  it('rejects short, empty, and non-string PINs when hashing', function () {
    assert.throws(function () { hashConsolePin('12345'); }, /invalid_pin/);
    assert.throws(function () { hashConsolePin(''); }, /invalid_pin/);
    assert.throws(function () { hashConsolePin('   '); }, /invalid_pin/);
    assert.throws(function () { hashConsolePin(null); }, /invalid_pin/);
    assert.throws(function () { hashConsolePin(246810); }, /invalid_pin/);
    assert.throws(function () { hashConsolePin('x'.repeat(65)); }, /invalid_pin/);
  });

  it('fails closed on malformed hashes and empty or non-string verify input', function () {
    const encoded = hashConsolePin(PIN);
    assert.strictEqual(verifyConsolePin('', encoded), false);
    assert.strictEqual(verifyConsolePin(null, encoded), false);
    assert.strictEqual(verifyConsolePin(PIN, ''), false);
    assert.strictEqual(verifyConsolePin(PIN, null), false);
    assert.strictEqual(verifyConsolePin(PIN, 'not-a-hash'), false);
    assert.strictEqual(verifyConsolePin(PIN, 'scrypt$16384$8$1$zz$aa'), false);
    assert.strictEqual(verifyConsolePin(PIN, 'bcrypt$16384$8$1$00$00'), false);
    assert.strictEqual(verifyConsolePin(PIN, encoded.slice(0, -2)), false);
    assert.strictEqual(verifyConsolePin(PIN, encoded.replace(/[0-9a-f]$/i, 'g')), false);
    assert.strictEqual(verifyConsolePin(PIN, encoded + '$extra'), false);
  });
});

describe('D-077 PIN rate limiter', function () {
  it('limits after maxAttempts and reports retryAfterSec', function () {
    let now = 1000;
    const limiter = createPinRateLimiter({
      maxAttempts: 5,
      windowMs: 900000,
      nowFn: function () { return now; }
    });
    assert.deepStrictEqual(limiter.check('1.1.1.1'), { limited: false, retryAfterSec: 0, remaining: 5 });
    for (let i = 0; i < 5; i += 1) limiter.recordFailure('1.1.1.1');
    const limited = limiter.check('1.1.1.1');
    assert.strictEqual(limited.limited, true);
    assert.strictEqual(limited.remaining, 0);
    assert.ok(limited.retryAfterSec >= 1);
    limiter.clear('1.1.1.1');
    assert.strictEqual(limiter.check('1.1.1.1').limited, false);
    for (let i = 0; i < 5; i += 1) limiter.recordFailure('1.1.1.1');
    now += 900000;
    assert.strictEqual(limiter.check('1.1.1.1').limited, false);
  });
});

describe('D-077 console PIN HTTP integration', function () {
  let pinHash;
  let unconfigured;
  let configured;
  let rateApp;
  let unconfiguredUrl;
  let configuredUrl;
  let rateUrl;

  before(async function () {
    pinHash = hashConsolePin(PIN);
    unconfigured = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      quietLogs: true,
      consolePinHash: ''
    });
    configured = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      quietLogs: true,
      consolePinHash: pinHash
    });
    rateApp = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      quietLogs: true,
      consolePinHash: pinHash,
      pinFailMax: 5,
      pinFailWindowMs: 900000
    });
    unconfiguredUrl = 'http://127.0.0.1:' + (await listenEphemeral(unconfigured.server));
    configuredUrl = 'http://127.0.0.1:' + (await listenEphemeral(configured.server));
    rateUrl = 'http://127.0.0.1:' + (await listenEphemeral(rateApp.server));
  });

  after(async function () {
    if (unconfigured && unconfigured.server) await closeServer(unconfigured.server);
    if (configured && configured.server) await closeServer(configured.server);
    if (rateApp && rateApp.server) await closeServer(rateApp.server);
  });

  it('exposes safe auth-methods booleans with and without consolePinHash', async function () {
    const off = await jsonFetch(unconfiguredUrl + '/v1/console/auth-methods');
    assert.strictEqual(off.res.status, 200);
    assert.strictEqual(off.json.pinEnabled, false);
    assert.strictEqual(off.json.edgeTokenEnabled, true);
    assert.strictEqual(typeof off.json.passkeyEnabled, 'boolean');
    assert.strictEqual(JSON.stringify(off.json).indexOf('scrypt$'), -1);
    assert.strictEqual(JSON.stringify(off.json).indexOf(TOKEN), -1);

    const on = await jsonFetch(configuredUrl + '/abby-edge/v1/console/auth-methods');
    assert.strictEqual(on.res.status, 200);
    assert.strictEqual(on.json.pinEnabled, true);
    assert.strictEqual(on.json.edgeTokenEnabled, true);
    assert.strictEqual(JSON.stringify(on.json).indexOf(pinHash), -1);
  });

  it('returns 404 when PIN unlock is not configured', async function () {
    const missing = await jsonFetch(unconfiguredUrl + '/v1/console/pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: PIN })
    });
    assert.strictEqual(missing.res.status, 404);
    assert.strictEqual(missing.json.error, 'pin_not_configured');
  });

  it('rejects a wrong PIN with 401 and accepts a valid PIN with the session cookie', async function () {
    const bad = await jsonFetch(configuredUrl + '/v1/console/pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '000000' })
    });
    assert.strictEqual(bad.res.status, 401);
    assert.strictEqual(bad.json.error, 'invalid_pin');
    assert.ok(!bad.setCookie);

    const good = await jsonFetch(configuredUrl + '/v1/console/pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: PIN })
    });
    assert.strictEqual(good.res.status, 200);
    assert.strictEqual(good.json.ok, true);
    assert.strictEqual(good.json.mode, 'pin');
    const setCookie = String(good.setCookie || '');
    assert.ok(setCookie.indexOf('abby_session=') === 0);
    assert.ok(setCookie.indexOf('HttpOnly') !== -1);
    const health = await fetch(configuredUrl + '/health', {
      headers: { Cookie: 'abby_session=' + cookieValue(setCookie) }
    });
    assert.strictEqual(health.status, 200);
  });

  it('keeps Edge-token session minting working alongside PIN unlock', async function () {
    const mint = await jsonFetch(configuredUrl + '/v1/console/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN })
    });
    assert.strictEqual(mint.res.status, 200);
    assert.ok(String(mint.setCookie || '').indexOf('abby_session=') === 0);
  });

  it('returns 429 with Retry-After after 5 failures, even if the 6th PIN is correct', async function () {
    for (let i = 0; i < 5; i += 1) {
      const fail = await jsonFetch(rateUrl + '/v1/console/pin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '111111' })
      });
      assert.strictEqual(fail.res.status, 401, 'attempt ' + (i + 1));
    }
    const sixth = await jsonFetch(rateUrl + '/v1/console/pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: PIN })
    });
    assert.strictEqual(sixth.res.status, 429);
    assert.strictEqual(sixth.json.error, 'pin_rate_limited');
    assert.ok(Number(sixth.json.retryAfterSec) >= 1);
    assert.ok(Number(sixth.res.headers.get('retry-after')) >= 1);
    assert.ok(!sixth.setCookie);
  });
});

describe('D-077 /ARC01 PIN unlock UI', function () {
  it('includes the PIN form and remains D-051 compliant', function () {
    const html = buildConsoleHtml({ mountPrefix: '/abby-edge', manifestHref: '/abby-edge/ARC01/manifest.json' });
    const uiSrc = fs.readFileSync(path.join(__dirname, 'console_ui.js'), 'utf8');
    assert.ok(html.indexOf('Unlock this phone') !== -1);
    assert.ok(html.indexOf('Unlock with PIN') !== -1);
    assert.ok(html.indexOf('id="pinField"') !== -1);
    assert.ok(html.indexOf('type="password"') !== -1);
    assert.ok(html.indexOf('inputmode="numeric"') !== -1);
    assert.ok(html.indexOf('autocomplete="one-time-code"') !== -1);
    assert.ok(html.indexOf('Enter 6–8 digit PIN') !== -1);
    assert.ok(html.indexOf('/v1/console/pin') !== -1);
    assert.ok(html.indexOf('Sign in with Fingerprint / Passkey') !== -1);
    assert.ok(html.indexOf('Use Edge token instead') !== -1);
    assert.ok(html.indexOf('Edge token') !== -1);
    assert.ok(html.indexOf('<table') === -1, 'D-051 forbids HTML tables');
    assert.ok(html.indexOf('display:grid') === -1 && html.indexOf('display: grid') === -1);
    assert.ok(html.indexOf('display:inline-grid') === -1 && html.indexOf('display: inline-grid') === -1);
    assert.ok(uiSrc.indexOf('<table') === -1);
    assert.ok(uiSrc.indexOf('display:grid') === -1 && uiSrc.indexOf('display: grid') === -1);
    assert.ok(!/\|[-: ]+\|/.test(uiSrc), 'D-051 forbids Markdown pipe tables');
  });

  it('hashes a PIN from --pin-env without putting the PIN on argv', function () {
    const script = path.join(__dirname, '..', 'scripts', 'hash_console_pin.js');
    const ran = spawnSync(process.execPath, [script, '--pin-env', 'ABBY_TEST_CONSOLE_PIN'], {
      encoding: 'utf8',
      env: Object.assign({}, process.env, { ABBY_TEST_CONSOLE_PIN: PIN })
    });
    assert.strictEqual(ran.status, 0, ran.stderr);
    assert.ok(ran.stdout.indexOf('ABBY_CONSOLE_PIN_HASH=scrypt$16384$8$1$') === 0);
    const encoded = ran.stdout.trim().slice('ABBY_CONSOLE_PIN_HASH='.length);
    assert.strictEqual(verifyConsolePin(PIN, encoded), true);
    assert.strictEqual(ran.stdout.indexOf(PIN), -1);
  });
});
