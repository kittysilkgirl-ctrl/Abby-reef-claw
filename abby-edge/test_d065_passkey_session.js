'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const { createEdgeApp } = require('./server.js');
const { buildConsoleHtml } = require('./console_ui.js');
const { b64urlEncode } = require('./passkey_auth.js');

const TOKEN = 'edge-tok-d065-passkey';

function encodeCbor(value) {
  const chunks = [];
  function push(buf) { chunks.push(Buffer.from(buf)); }
  function encodeHead(major, n) {
    if (n < 24) {
      push(Buffer.from([(major << 5) | n]));
      return;
    }
    if (n < 256) {
      push(Buffer.from([(major << 5) | 24, n]));
      return;
    }
    if (n < 65536) {
      const b = Buffer.alloc(3);
      b[0] = (major << 5) | 25;
      b.writeUInt16BE(n, 1);
      push(b);
      return;
    }
    const b = Buffer.alloc(5);
    b[0] = (major << 5) | 26;
    b.writeUInt32BE(n >>> 0, 1);
    push(b);
  }
  function enc(v) {
    if (typeof v === 'number') {
      if (!Number.isInteger(v)) throw new Error('cbor_test_int_only');
      if (v >= 0) encodeHead(0, v);
      else encodeHead(1, -1 - v);
      return;
    }
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
      const buf = Buffer.from(v);
      encodeHead(2, buf.length);
      push(buf);
      return;
    }
    if (typeof v === 'string') {
      const buf = Buffer.from(v, 'utf8');
      encodeHead(3, buf.length);
      push(buf);
      return;
    }
    if (Array.isArray(v)) {
      encodeHead(4, v.length);
      v.forEach(enc);
      return;
    }
    if (v instanceof Map) {
      encodeHead(5, v.size);
      v.forEach(function (val, key) {
        enc(key);
        enc(val);
      });
      return;
    }
    if (v && typeof v === 'object') {
      const keys = Object.keys(v);
      encodeHead(5, keys.length);
      keys.forEach(function (k) {
        enc(k);
        enc(v[k]);
      });
      return;
    }
    throw new Error('cbor_test_unsupported');
  }
  enc(value);
  return Buffer.concat(chunks);
}

function coseFromKey(publicKey, alg) {
  const jwk = publicKey.export({ format: 'jwk' });
  const map = new Map();
  if (alg === -7) {
    map.set(1, 2);
    map.set(3, -7);
    map.set(-1, 1);
    map.set(-2, Buffer.from(jwk.x, 'base64url'));
    map.set(-3, Buffer.from(jwk.y, 'base64url'));
  } else {
    map.set(1, 3);
    map.set(3, -257);
    map.set(-1, Buffer.from(jwk.n, 'base64url'));
    map.set(-2, Buffer.from(jwk.e, 'base64url'));
  }
  return encodeCbor(map);
}

function buildAuthData(rpId, flags, signCount, attested) {
  const head = Buffer.alloc(37);
  crypto.createHash('sha256').update(String(rpId), 'utf8').digest().copy(head, 0);
  head[32] = flags;
  head.writeUInt32BE(signCount >>> 0, 33);
  if (!attested) return head;
  const aaguid = Buffer.alloc(16, 7);
  const credId = attested.credentialId;
  const len = Buffer.alloc(2);
  len.writeUInt16BE(credId.length, 0);
  return Buffer.concat([head, aaguid, len, credId, attested.cose]);
}

function clientData(type, challenge, origin) {
  return Buffer.from(JSON.stringify({
    type: type,
    challenge: challenge,
    origin: origin,
    crossOrigin: false
  }), 'utf8');
}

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

describe('D-065 sliding sessions and WebAuthn passkeys', function () {
  let tmpDir;
  let passkeysFile;
  let app;
  let port;
  let baseUrl;
  let origin;
  let rpId;
  let nowMs;
  const bearer = {
    Authorization: 'Bearer ' + TOKEN,
    'Content-Type': 'application/json'
  };

  before(async function () {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abby-d065-'));
    passkeysFile = path.join(tmpDir, 'passkeys.json');
    nowMs = Date.now();
    app = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      quietLogs: true,
      passkeysFile: passkeysFile,
      nowFn: function () { return nowMs; }
    });
    port = await listenEphemeral(app.server);
    baseUrl = 'http://127.0.0.1:' + port;
    origin = 'http://127.0.0.1:' + port;
    rpId = '127.0.0.1';
  });

  after(async function () {
    if (app && app.server) await closeServer(app.server);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
  });

  async function mintSession() {
    const minted = await jsonFetch(baseUrl + '/v1/console/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN })
    });
    assert.strictEqual(minted.res.status, 200);
    return minted;
  }

  async function registerKey(alg, signCount, label) {
    const pair = alg === -7
      ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
      : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const optionsRes = await jsonFetch(baseUrl + '/v1/auth/passkey/register/options', {
      method: 'POST',
      headers: bearer,
      body: '{}'
    });
    assert.strictEqual(optionsRes.res.status, 200, JSON.stringify(optionsRes.json));
    assert.strictEqual(optionsRes.json.rp.id, rpId);
    assert.strictEqual(optionsRes.json.user.name, 'skye');
    assert.strictEqual(optionsRes.json.user.displayName, 'Skye (Abby Reef)');
    assert.strictEqual(optionsRes.json.authenticatorSelection.residentKey, 'required');
    assert.strictEqual(optionsRes.json.authenticatorSelection.requireResidentKey, true);
    assert.strictEqual(optionsRes.json.authenticatorSelection.userVerification, 'preferred');
    const credentialId = crypto.randomBytes(32);
    const cose = coseFromKey(pair.publicKey, alg);
    const authData = buildAuthData(rpId, 0x41, signCount, { credentialId: credentialId, cose: cose });
    const attestationObject = encodeCbor({
      fmt: 'none',
      attStmt: {},
      authData: authData
    });
    const cd = clientData('webauthn.create', optionsRes.json.challenge, origin);
    const verify = await jsonFetch(baseUrl + '/v1/auth/passkey/register/verify', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        id: b64urlEncode(credentialId),
        rawId: b64urlEncode(credentialId),
        type: 'public-key',
        label: label,
        response: {
          clientDataJSON: b64urlEncode(cd),
          attestationObject: b64urlEncode(attestationObject),
          transports: ['internal']
        }
      })
    });
    return { pair: pair, credentialId: credentialId, verify: verify, challenge: optionsRes.json.challenge };
  }

  async function loginWith(pair, credentialId, signCount, mutate) {
    const optionsRes = await jsonFetch(baseUrl + '/v1/auth/passkey/login/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.strictEqual(optionsRes.res.status, 200, JSON.stringify(optionsRes.json));
    assert.ok(Array.isArray(optionsRes.json.allowCredentials));
    assert.ok(optionsRes.json.allowCredentials.length >= 1);
    assert.strictEqual(optionsRes.json.userVerification, 'preferred');
    const authData = buildAuthData(mutate && mutate.rpId ? mutate.rpId : rpId, 0x01, signCount, null);
    const cd = clientData(
      'webauthn.get',
      mutate && mutate.challenge ? mutate.challenge : optionsRes.json.challenge,
      mutate && mutate.origin ? mutate.origin : origin
    );
    const signed = Buffer.concat([authData, crypto.createHash('sha256').update(cd).digest()]);
    let signature = crypto.sign('sha256', signed, pair.privateKey);
    if (mutate && mutate.tamperSignature) {
      signature = Buffer.from(signature);
      signature[0] = signature[0] ^ 0xff;
    }
    const body = {
      id: b64urlEncode(credentialId),
      rawId: b64urlEncode(credentialId),
      type: 'public-key',
      response: {
        clientDataJSON: b64urlEncode(cd),
        authenticatorData: b64urlEncode(authData),
        signature: b64urlEncode(signature)
      }
    };
    const verify = await jsonFetch(baseUrl + '/v1/auth/passkey/login/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return { options: optionsRes.json, body: body, verify: verify };
  }

  it('mints a 30-day Lax sliding cookie and keeps Bearer pairing intact', async function () {
    const minted = await mintSession();
    const setCookie = String(minted.setCookie || '');
    assert.ok(setCookie.indexOf('abby_session=') === 0);
    assert.ok(setCookie.indexOf('Max-Age=2592000') !== -1);
    assert.ok(setCookie.indexOf('Path=/') !== -1);
    assert.ok(setCookie.indexOf('HttpOnly') !== -1);
    assert.ok(setCookie.indexOf('SameSite=Lax') !== -1);
    assert.ok(setCookie.indexOf('Secure') === -1);
    const health = await jsonFetch(baseUrl + '/health', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(health.res.status, 200);
    assert.strictEqual(health.json.version, 'd070');
    const prefixed = await jsonFetch(baseUrl + '/abby-edge/v1/console/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN })
    });
    assert.strictEqual(prefixed.res.status, 200);
  });

  it('slides abby_session on /ARC01, passkey status, and after one day of remaining validity', async function () {
    const minted = await mintSession();
    const cookie = 'abby_session=' + cookieValue(minted.setCookie);
    const arc = await fetch(baseUrl + '/ARC01', { headers: { Cookie: cookie } });
    assert.strictEqual(arc.status, 200);
    const arcCookie = String(arc.headers.get('set-cookie') || '');
    assert.ok(arcCookie.indexOf('abby_session=') === 0, 'GET /ARC01 must refresh a live session cookie');
    assert.ok(arcCookie.indexOf('Max-Age=2592000') !== -1);

    const status = await fetch(baseUrl + '/v1/auth/passkey/status', { headers: { Cookie: cookie } });
    assert.strictEqual(status.status, 200);
    const statusCookie = String(status.headers.get('set-cookie') || '');
    assert.ok(statusCookie.indexOf('Max-Age=2592000') !== -1);

    const freshHealth = await fetch(baseUrl + '/health', { headers: { Cookie: cookie } });
    assert.strictEqual(freshHealth.status, 200);
    assert.strictEqual(freshHealth.headers.get('set-cookie'), null, 'fresh cookies need not slide on every health poll');

    nowMs += 2 * 24 * 3600 * 1000;
    const aged = await fetch(baseUrl + '/health', { headers: { Cookie: cookie } });
    assert.strictEqual(aged.status, 200);
    const agedCookie = String(aged.headers.get('set-cookie') || '');
    assert.ok(agedCookie.indexOf('abby_session=') === 0, 'sessions older than one day must slide');
    nowMs -= 2 * 24 * 3600 * 1000;
  });

  it('registers and logs in with real ES256 and RS256 WebAuthn ceremonies', async function () {
    const status0 = await jsonFetch(baseUrl + '/v1/auth/passkey/status');
    assert.strictEqual(status0.res.status, 200);
    assert.strictEqual(status0.json.enabled, true);
    assert.strictEqual(status0.json.hasPasskeys, false);
    assert.strictEqual(status0.json.rpId, rpId);
    assert.strictEqual(status0.json.passkeys, undefined);

    const es = await registerKey(-7, 1, 'Pixel ES256');
    assert.strictEqual(es.verify.res.status, 200, JSON.stringify(es.verify.json));
    assert.strictEqual(es.verify.json.ok, true);
    assert.strictEqual(es.verify.json.label, 'Pixel ES256');

    const rs = await registerKey(-257, 1, 'Pixel RS256');
    assert.strictEqual(rs.verify.res.status, 200, JSON.stringify(rs.verify.json));
    assert.strictEqual(rs.verify.json.count, 2);

    const authedStatus = await jsonFetch(baseUrl + '/v1/auth/passkey/status', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(authedStatus.json.hasPasskeys, true);
    assert.strictEqual(authedStatus.json.count, 2);
    assert.strictEqual(authedStatus.json.passkeys.length, 2);
    assert.ok(JSON.stringify(authedStatus.json).indexOf('BEGIN PUBLIC KEY') === -1);

    const esLogin = await loginWith(es.pair, es.credentialId, 2);
    assert.strictEqual(esLogin.verify.res.status, 200, JSON.stringify(esLogin.verify.json));
    assert.deepStrictEqual(esLogin.verify.json, { ok: true, sessionDays: 30, sliding: true });
    const esCookie = String(esLogin.verify.setCookie || '');
    assert.ok(esCookie.indexOf('Max-Age=2592000') !== -1);
    assert.ok(esCookie.indexOf('SameSite=Lax') !== -1);
    const healthCookie = await jsonFetch(baseUrl + '/health', {
      headers: { Cookie: 'abby_session=' + cookieValue(esCookie) }
    });
    assert.strictEqual(healthCookie.res.status, 200);

    const rsLogin = await loginWith(rs.pair, rs.credentialId, 2);
    assert.strictEqual(rsLogin.verify.res.status, 200, JSON.stringify(rsLogin.verify.json));

    const stored = JSON.parse(fs.readFileSync(passkeysFile, 'utf8'));
    assert.strictEqual(stored.credentials.length, 2);
    const mode = fs.statSync(passkeysFile).mode & 0o777;
    assert.strictEqual(mode, 0o600);

    es._saved = true;
    rs._saved = true;
    global.__d065_es = es;
    global.__d065_rs = rs;
  });

  it('rejects tampered signatures, replay, wrong challenge, wrong origin, and wrong rpId', async function () {
    const es = global.__d065_es;
    assert.ok(es && es.pair);

    const tampered = await loginWith(es.pair, es.credentialId, 3, { tamperSignature: true });
    assert.strictEqual(tampered.verify.res.status, 400);
    assert.strictEqual(tampered.verify.json.error, 'signature_invalid');

    const good = await loginWith(es.pair, es.credentialId, 3);
    assert.strictEqual(good.verify.res.status, 200, JSON.stringify(good.verify.json));
    const replay = await jsonFetch(baseUrl + '/v1/auth/passkey/login/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(good.body)
    });
    assert.ok(replay.res.status === 400 || replay.res.status === 401);
    assert.ok(replay.json.error === 'challenge_unknown' || replay.json.error === 'challenge_mismatch');

    const wrongChallenge = await loginWith(es.pair, es.credentialId, 4, { challenge: b64urlEncode(crypto.randomBytes(32)) });
    assert.strictEqual(wrongChallenge.verify.res.status, 400);

    const wrongOrigin = await loginWith(es.pair, es.credentialId, 4, { origin: 'https://evil.example' });
    assert.strictEqual(wrongOrigin.verify.res.status, 400);
    assert.strictEqual(wrongOrigin.verify.json.error, 'origin_mismatch');

    const wrongRp = await loginWith(es.pair, es.credentialId, 4, { rpId: 'evil.example' });
    assert.strictEqual(wrongRp.verify.res.status, 400);
    assert.strictEqual(wrongRp.verify.json.error, 'rpid_mismatch');
  });

  it('accepts Android signCount 0 synced passkeys and rejects signCount rollback', async function () {
    const synced = await registerKey(-7, 0, 'Google Password Manager');
    assert.strictEqual(synced.verify.res.status, 200, JSON.stringify(synced.verify.json));
    const first = await loginWith(synced.pair, synced.credentialId, 0);
    assert.strictEqual(first.verify.res.status, 200, JSON.stringify(first.verify.json));
    const second = await loginWith(synced.pair, synced.credentialId, 0);
    assert.strictEqual(second.verify.res.status, 200, JSON.stringify(second.verify.json));

    const counted = await registerKey(-7, 5, 'Hardware counter');
    assert.strictEqual(counted.verify.res.status, 200, JSON.stringify(counted.verify.json));
    const advanced = await loginWith(counted.pair, counted.credentialId, 6);
    assert.strictEqual(advanced.verify.res.status, 200, JSON.stringify(advanced.verify.json));
    const rolled = await loginWith(counted.pair, counted.credentialId, 6);
    assert.strictEqual(rolled.verify.res.status, 401);
    assert.strictEqual(rolled.verify.json.error, 'sign_count_rollback');
  });

  it('deletes a registered passkey and keeps token pairing available', async function () {
    const listed = await jsonFetch(baseUrl + '/v1/auth/passkey/status', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.ok(listed.json.count >= 1);
    const target = listed.json.passkeys[0];
    const removed = await jsonFetch(baseUrl + '/v1/auth/passkey/' + encodeURIComponent(target.id), {
      method: 'DELETE',
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(removed.res.status, 200, JSON.stringify(removed.json));
    assert.strictEqual(removed.json.ok, true);
    const after = await jsonFetch(baseUrl + '/v1/auth/passkey/status', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(after.json.count, listed.json.count - 1);
    const minted = await mintSession();
    assert.strictEqual(minted.res.status, 200);
  });

  it('serves D-051 compliant /ARC01 passkey controls and keeps #pair bootstrap', async function () {
    const htmlRes = await fetch(baseUrl + '/ARC01');
    assert.strictEqual(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.indexOf('Sign in with Fingerprint / Passkey') !== -1);
    assert.ok(html.indexOf('id="btnPasskeyLogin"') !== -1);
    assert.ok(html.indexOf('id="btnPasskey"') !== -1);
    assert.ok(html.indexOf('Register this device\'s fingerprint / passkey') !== -1);
    assert.ok(html.indexOf('/v1/auth/passkey/status') !== -1);
    assert.ok(html.indexOf('/v1/auth/passkey/login/options') !== -1);
    assert.ok(html.indexOf('#pair=') !== -1);
    assert.ok(html.indexOf('Edge token') !== -1);
    assert.ok(html.indexOf('<table') === -1, 'D-051 forbids HTML tables');
    assert.ok(html.indexOf('display:grid') === -1 && html.indexOf('display: grid') === -1);
    assert.ok(html.indexOf('display:inline-grid') === -1 && html.indexOf('display: inline-grid') === -1);
    assert.ok(html.indexOf('<hr') === -1);
    const uiSrc = fs.readFileSync(path.join(__dirname, 'console_ui.js'), 'utf8');
    assert.ok(uiSrc.indexOf('<table') === -1);
    assert.ok(uiSrc.indexOf('display:grid') === -1 && uiSrc.indexOf('display: grid') === -1);
    assert.ok(!/\|[-: ]+\|/.test(uiSrc), 'D-051 forbids Markdown pipe tables');
    const built = buildConsoleHtml({ mountPrefix: '/abby-edge' });
    assert.ok(built.indexOf('btnPasskeyLogin') !== -1);
    const unauthRegister = await jsonFetch(baseUrl + '/v1/auth/passkey/register/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.strictEqual(unauthRegister.res.status, 401);
  });
});
