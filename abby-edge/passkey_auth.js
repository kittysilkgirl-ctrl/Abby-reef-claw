'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const CHALLENGE_MAP_MAX = 256;
const MAX_CREDENTIALS = 32;
const MAX_CBOR_BYTES = 16 * 1024;
const MAX_CLIENT_DATA_BYTES = 8 * 1024;
const MAX_AUTH_DATA_BYTES = 8 * 1024;
const FLAG_UP = 0x01;
const FLAG_AT = 0x40;
const COSE_ALG_ES256 = -7;
const COSE_ALG_RS256 = -257;
const USER_HANDLE = crypto.createHash('sha256').update('abby-reef-user-skye', 'utf8').digest();

function PasskeyError(code, httpStatus) {
  const err = new Error(code);
  err.code = code;
  err.httpStatus = httpStatus || 400;
  return err;
}

function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function b64urlDecode(raw) {
  const s = String(raw || '').replace(/-/g, '+').replace(/_/g, '/');
  if (!s || /[^A-Za-z0-9+/=]/.test(s)) throw PasskeyError('passkey_b64_invalid', 400);
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return Buffer.from(s + pad, 'base64');
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

function timingSafeEqualBuf(a, b) {
  const aa = Buffer.from(a);
  const bb = Buffer.from(b);
  if (aa.length !== bb.length) {
    crypto.timingSafeEqual(aa, aa);
    return false;
  }
  return crypto.timingSafeEqual(aa, bb);
}

function decodeCbor(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  if (!buf.length || buf.length > MAX_CBOR_BYTES) throw PasskeyError('cbor_invalid', 400);
  const state = { buf: buf, offset: 0 };

  function need(n) {
    if (state.offset + n > buf.length) throw PasskeyError('cbor_truncated', 400);
  }

  function readByte() {
    need(1);
    const v = buf[state.offset];
    state.offset += 1;
    return v;
  }

  function readUint(additional) {
    if (additional < 24) return additional;
    if (additional === 24) return readByte();
    if (additional === 25) {
      need(2);
      const v = buf.readUInt16BE(state.offset);
      state.offset += 2;
      return v;
    }
    if (additional === 26) {
      need(4);
      const v = buf.readUInt32BE(state.offset);
      state.offset += 4;
      return v;
    }
    if (additional === 27) {
      need(8);
      const hi = buf.readUInt32BE(state.offset);
      const lo = buf.readUInt32BE(state.offset + 4);
      state.offset += 8;
      if (hi > 0x1fffff) throw PasskeyError('cbor_int_overflow', 400);
      return hi * 0x100000000 + lo;
    }
    throw PasskeyError('cbor_indefinite_unsupported', 400);
  }

  function readItem(depth) {
    if (depth > 8) throw PasskeyError('cbor_too_deep', 400);
    const ib = readByte();
    const major = ib >> 5;
    const additional = ib & 31;
    if (additional === 31) throw PasskeyError('cbor_indefinite_unsupported', 400);

    if (major === 0) return readUint(additional);
    if (major === 1) return -1 - readUint(additional);
    if (major === 2 || major === 3) {
      const len = readUint(additional);
      if (len > MAX_CBOR_BYTES) throw PasskeyError('cbor_too_large', 400);
      need(len);
      const slice = buf.subarray(state.offset, state.offset + len);
      state.offset += len;
      return major === 2 ? Buffer.from(slice) : slice.toString('utf8');
    }
    if (major === 4) {
      const len = readUint(additional);
      if (len > 64) throw PasskeyError('cbor_too_large', 400);
      const arr = [];
      for (let i = 0; i < len; i += 1) arr.push(readItem(depth + 1));
      return arr;
    }
    if (major === 5) {
      const len = readUint(additional);
      if (len > 64) throw PasskeyError('cbor_too_large', 400);
      const map = new Map();
      for (let i = 0; i < len; i += 1) {
        const k = readItem(depth + 1);
        const v = readItem(depth + 1);
        map.set(typeof k === 'number' || typeof k === 'string' ? k : String(k), v);
      }
      return map;
    }
    if (major === 6) {
      readUint(additional);
      return readItem(depth + 1);
    }
    if (major === 7) {
      if (additional === 20) return false;
      if (additional === 21) return true;
      if (additional === 22) return null;
      if (additional === 23) return undefined;
      throw PasskeyError('cbor_unsupported', 400);
    }
    throw PasskeyError('cbor_invalid', 400);
  }

  const value = readItem(0);
  if (state.offset !== buf.length) throw PasskeyError('cbor_trailing', 400);
  return value;
}

function mapGet(map, key) {
  if (!map || typeof map.get !== 'function') return undefined;
  if (map.has(key)) return map.get(key);
  if (typeof key === 'number' && map.has(String(key))) return map.get(String(key));
  return undefined;
}

function coseToPublicKeyPem(coseBuf) {
  const decoded = decodeCbor(coseBuf);
  if (!(decoded instanceof Map)) throw PasskeyError('cose_invalid', 400);
  const kty = mapGet(decoded, 1);
  const alg = mapGet(decoded, 3);
  let jwk;
  let resolvedAlg;
  if (kty === 2 && (alg === COSE_ALG_ES256 || alg === undefined)) {
    const crv = mapGet(decoded, -1);
    const x = mapGet(decoded, -2);
    const y = mapGet(decoded, -3);
    if (crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y)) throw PasskeyError('cose_es256_invalid', 400);
    if (x.length !== 32 || y.length !== 32) throw PasskeyError('cose_es256_invalid', 400);
    jwk = { kty: 'EC', crv: 'P-256', x: b64urlEncode(x), y: b64urlEncode(y) };
    resolvedAlg = COSE_ALG_ES256;
  } else if (kty === 3 && (alg === COSE_ALG_RS256 || alg === undefined)) {
    const n = mapGet(decoded, -1);
    const e = mapGet(decoded, -2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 256 || e.length < 1 || e.length > 8) {
      throw PasskeyError('cose_rs256_invalid', 400);
    }
    jwk = { kty: 'RSA', n: b64urlEncode(n), e: b64urlEncode(e) };
    resolvedAlg = COSE_ALG_RS256;
  } else {
    throw PasskeyError('cose_alg_unsupported', 400);
  }
  if (alg !== undefined && alg !== resolvedAlg) throw PasskeyError('cose_alg_mismatch', 400);
  const keyObj = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  return {
    alg: resolvedAlg,
    publicKeyPem: keyObj.export({ type: 'spki', format: 'pem' })
  };
}

function parseAuthenticatorData(authData, expectAttested) {
  const buf = Buffer.isBuffer(authData) ? authData : Buffer.from(authData || []);
  if (buf.length < 37 || buf.length > MAX_AUTH_DATA_BYTES) throw PasskeyError('authdata_invalid', 400);
  const rpIdHash = buf.subarray(0, 32);
  const flags = buf[32];
  const signCount = buf.readUInt32BE(33);
  if ((flags & FLAG_UP) === 0) throw PasskeyError('user_presence_required', 400);
  const attested = (flags & FLAG_AT) !== 0;
  if (expectAttested && !attested) throw PasskeyError('attested_credential_missing', 400);
  const out = {
    rpIdHash: Buffer.from(rpIdHash),
    flags: flags,
    signCount: signCount,
    attested: attested,
    credentialId: null,
    publicKeyPem: '',
    alg: 0
  };
  if (!attested) return out;
  if (buf.length < 55) throw PasskeyError('attested_credential_truncated', 400);
  const credIdLen = buf.readUInt16BE(53);
  if (credIdLen < 16 || credIdLen > 1023) throw PasskeyError('credential_id_invalid', 400);
  const credStart = 55;
  const credEnd = credStart + credIdLen;
  if (buf.length <= credEnd) throw PasskeyError('attested_credential_truncated', 400);
  const credentialId = buf.subarray(credStart, credEnd);
  const coseKey = buf.subarray(credEnd);
  const cose = coseToPublicKeyPem(coseKey);
  out.credentialId = Buffer.from(credentialId);
  out.publicKeyPem = cose.publicKeyPem;
  out.alg = cose.alg;
  return out;
}

function parseAttestationObject(raw) {
  const decoded = decodeCbor(raw);
  if (!(decoded instanceof Map)) throw PasskeyError('attestation_invalid', 400);
  const fmt = mapGet(decoded, 'fmt');
  const authData = mapGet(decoded, 'authData');
  if (typeof fmt !== 'string' || !fmt) throw PasskeyError('attestation_fmt_invalid', 400);
  if (!Buffer.isBuffer(authData)) throw PasskeyError('attestation_authdata_missing', 400);
  return { fmt: fmt, authData: authData, attStmt: mapGet(decoded, 'attStmt') };
}

function parseClientDataJSON(raw, expectedType, expectedChallenge, expectedOrigin) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
  if (!buf.length || buf.length > MAX_CLIENT_DATA_BYTES) throw PasskeyError('client_data_invalid', 400);
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch (e) {
    throw PasskeyError('client_data_invalid', 400);
  }
  if (!parsed || parsed.type !== expectedType) throw PasskeyError('client_data_type_mismatch', 400);
  if (typeof parsed.challenge !== 'string' || parsed.challenge !== expectedChallenge) {
    throw PasskeyError('challenge_mismatch', 400);
  }
  if (typeof parsed.origin !== 'string' || parsed.origin !== expectedOrigin) {
    throw PasskeyError('origin_mismatch', 400);
  }
  return parsed;
}

function verifyRpIdHash(rpIdHash, rpId) {
  const expected = sha256(Buffer.from(String(rpId || ''), 'utf8'));
  if (!timingSafeEqualBuf(rpIdHash, expected)) throw PasskeyError('rpid_mismatch', 400);
}

function verifyAssertionSignature(publicKeyPem, alg, authenticatorData, clientDataJSON, signature) {
  const hashedClient = sha256(clientDataJSON);
  const signed = Buffer.concat([authenticatorData, hashedClient]);
  const key = crypto.createPublicKey(publicKeyPem);
  const sig = Buffer.isBuffer(signature) ? signature : Buffer.from(signature || []);
  if (!sig.length) throw PasskeyError('signature_invalid', 400);
  let ok = false;
  try {
    ok = crypto.verify('sha256', signed, key, sig);
  } catch (e) {
    ok = false;
  }
  if (!ok && alg === COSE_ALG_ES256 && sig.length === 64) {
    try {
      ok = crypto.verify('sha256', signed, { key: key, dsaEncoding: 'ieee-p1363' }, sig);
    } catch (e) {
      ok = false;
    }
  }
  if (!ok) throw PasskeyError('signature_invalid', 400);
}

function emptyStore() {
  return { version: 1, credentials: [] };
}

function loadStore(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed && parsed.credentials) ? parsed.credentials : [];
    return {
      version: 1,
      credentials: list.filter(function (c) {
        return c && typeof c.id === 'string' && typeof c.publicKeyPem === 'string';
      }).slice(0, MAX_CREDENTIALS)
    };
  } catch (e) {
    if (e && e.code === 'ENOENT') return emptyStore();
    throw PasskeyError('passkey_store_unreadable', 500);
  }
}

function saveStore(filePath, store) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = filePath + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  const payload = JSON.stringify({
    version: 1,
    credentials: (store.credentials || []).slice(0, MAX_CREDENTIALS)
  }, null, 2);
  fs.writeFileSync(tmp, payload, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch (e) {}
}

function publicCredentialView(cred) {
  return {
    id: cred.id,
    label: cred.label || 'Passkey',
    createdAt: cred.createdAt || '',
    lastUsedAt: cred.lastUsedAt || ''
  };
}

function createPasskeyAuth(opts) {
  const o = opts || {};
  const filePath = o.filePath || '/etc/abby-reef/passkeys.json';
  const nowFn = o.nowFn || Date.now;
  const challenges = new Map();
  let store = loadStore(filePath);

  function pruneChallenges() {
    const now = nowFn();
    challenges.forEach(function (rec, key) {
      if (!rec || (now - rec.createdAt) > CHALLENGE_TTL_MS) challenges.delete(key);
    });
    while (challenges.size > CHALLENGE_MAP_MAX) {
      const first = challenges.keys().next();
      if (first.done) break;
      challenges.delete(first.value);
    }
  }

  function issueChallenge(purpose, rpId, origin) {
    pruneChallenges();
    if (challenges.size >= CHALLENGE_MAP_MAX) {
      const first = challenges.keys().next();
      if (!first.done) challenges.delete(first.value);
    }
    const challenge = b64urlEncode(crypto.randomBytes(32));
    challenges.set(challenge, {
      purpose: purpose,
      rpId: rpId,
      origin: origin,
      createdAt: nowFn()
    });
    return challenge;
  }

  function consumeChallenge(challenge, purpose, rpId, origin) {
    pruneChallenges();
    const key = String(challenge || '');
    const rec = challenges.get(key);
    if (!rec) throw PasskeyError('challenge_unknown', 400);
    challenges.delete(key);
    if ((nowFn() - rec.createdAt) > CHALLENGE_TTL_MS) throw PasskeyError('challenge_expired', 400);
    if (rec.purpose !== purpose) throw PasskeyError('challenge_purpose_mismatch', 400);
    if (rec.rpId !== rpId) throw PasskeyError('rpid_mismatch', 400);
    if (rec.origin !== origin) throw PasskeyError('origin_mismatch', 400);
    return rec;
  }

  function persist() {
    saveStore(filePath, store);
  }

  function findById(id) {
    const want = String(id || '');
    for (let i = 0; i < store.credentials.length; i += 1) {
      if (store.credentials[i].id === want) return store.credentials[i];
    }
    return null;
  }

  function reload() {
    store = loadStore(filePath);
    return store;
  }

  return {
    filePath: filePath,
    userHandleB64: b64urlEncode(USER_HANDLE),
    reload: reload,
    listPublic: function () {
      reload();
      return store.credentials.map(publicCredentialView);
    },
    count: function () {
      reload();
      return store.credentials.length;
    },
    status: function (authenticated, rpId) {
      reload();
      const out = {
        enabled: true,
        hasPasskeys: store.credentials.length > 0,
        count: store.credentials.length,
        rpId: rpId
      };
      if (authenticated) out.passkeys = store.credentials.map(publicCredentialView);
      return out;
    },
    createRegisterOptions: function (rpId, origin) {
      reload();
      const challenge = issueChallenge('register', rpId, origin);
      return {
        challenge: challenge,
        rp: { id: rpId, name: 'Abby Reef' },
        user: {
          id: b64urlEncode(USER_HANDLE),
          name: 'skye',
          displayName: 'Skye (Abby Reef)'
        },
        pubKeyCredParams: [
          { type: 'public-key', alg: COSE_ALG_ES256 },
          { type: 'public-key', alg: COSE_ALG_RS256 }
        ],
        timeout: 60000,
        attestation: 'none',
        excludeCredentials: store.credentials.map(function (c) {
          return {
            type: 'public-key',
            id: c.id,
            transports: Array.isArray(c.transports) ? c.transports : undefined
          };
        }),
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          residentKey: 'required',
          requireResidentKey: true,
          userVerification: 'preferred'
        }
      };
    },
    verifyRegister: function (body, rpId, origin) {
      const parsed = body || {};
      const response = parsed.response || {};
      const clientDataJSON = b64urlDecode(response.clientDataJSON);
      const attestationObject = b64urlDecode(response.attestationObject);
      const clientPreview = (function () {
        try { return JSON.parse(clientDataJSON.toString('utf8')); } catch (e) { return {}; }
      })();
      consumeChallenge(clientPreview.challenge, 'register', rpId, origin);
      parseClientDataJSON(clientDataJSON, 'webauthn.create', clientPreview.challenge, origin);
      const attestation = parseAttestationObject(attestationObject);
      const auth = parseAuthenticatorData(attestation.authData, true);
      verifyRpIdHash(auth.rpIdHash, rpId);
      const credId = b64urlEncode(auth.credentialId);
      if (parsed.id && String(parsed.id) !== credId && String(parsed.rawId || '') !== credId) {
        throw PasskeyError('credential_id_mismatch', 400);
      }
      reload();
      if (findById(credId)) throw PasskeyError('credential_exists', 409);
      if (store.credentials.length >= MAX_CREDENTIALS) throw PasskeyError('passkey_limit_reached', 400);
      const nowIso = new Date(nowFn()).toISOString();
      const label = String(parsed.label || 'Pixel fingerprint').trim().slice(0, 80) || 'Pixel fingerprint';
      const transports = Array.isArray(response.transports)
        ? response.transports.map(function (t) { return String(t); }).slice(0, 8)
        : (Array.isArray(parsed.transports) ? parsed.transports.map(function (t) { return String(t); }).slice(0, 8) : []);
      const rec = {
        id: credId,
        publicKeyPem: auth.publicKeyPem,
        alg: auth.alg,
        signCount: auth.signCount,
        label: label,
        createdAt: nowIso,
        lastUsedAt: nowIso,
        transports: transports
      };
      store.credentials.push(rec);
      persist();
      return { ok: true, id: rec.id, label: rec.label, count: store.credentials.length };
    },
    createLoginOptions: function (rpId, origin) {
      reload();
      const challenge = issueChallenge('login', rpId, origin);
      return {
        challenge: challenge,
        timeout: 60000,
        rpId: rpId,
        userVerification: 'preferred',
        allowCredentials: store.credentials.map(function (c) {
          return {
            type: 'public-key',
            id: c.id,
            transports: Array.isArray(c.transports) && c.transports.length ? c.transports : ['internal']
          };
        })
      };
    },
    verifyLogin: function (body, rpId, origin) {
      const parsed = body || {};
      const response = parsed.response || {};
      const clientDataJSON = b64urlDecode(response.clientDataJSON);
      const authenticatorData = b64urlDecode(response.authenticatorData);
      const signature = b64urlDecode(response.signature);
      const clientPreview = (function () {
        try { return JSON.parse(clientDataJSON.toString('utf8')); } catch (e) { return {}; }
      })();
      consumeChallenge(clientPreview.challenge, 'login', rpId, origin);
      parseClientDataJSON(clientDataJSON, 'webauthn.get', clientPreview.challenge, origin);
      const auth = parseAuthenticatorData(authenticatorData, false);
      verifyRpIdHash(auth.rpIdHash, rpId);
      const credId = String(parsed.id || parsed.rawId || '');
      reload();
      const cred = findById(credId);
      if (!cred) throw PasskeyError('credential_unknown', 401);
      verifyAssertionSignature(cred.publicKeyPem, cred.alg, authenticatorData, clientDataJSON, signature);
      const stored = Number(cred.signCount || 0);
      if (stored > 0 && auth.signCount <= stored) throw PasskeyError('sign_count_rollback', 401);
      cred.signCount = auth.signCount;
      cred.lastUsedAt = new Date(nowFn()).toISOString();
      persist();
      return { ok: true, id: cred.id, sessionDays: 30, sliding: true };
    },
    deleteCredential: function (id) {
      reload();
      const want = String(id || '');
      const before = store.credentials.length;
      store.credentials = store.credentials.filter(function (c) { return c.id !== want; });
      if (store.credentials.length === before) throw PasskeyError('credential_unknown', 404);
      persist();
      return { ok: true, id: want, count: store.credentials.length };
    }
  };
}

module.exports = {
  createPasskeyAuth: createPasskeyAuth,
  decodeCbor: decodeCbor,
  parseAuthenticatorData: parseAuthenticatorData,
  parseAttestationObject: parseAttestationObject,
  coseToPublicKeyPem: coseToPublicKeyPem,
  b64urlEncode: b64urlEncode,
  b64urlDecode: b64urlDecode,
  PasskeyError: PasskeyError,
  CHALLENGE_TTL_MS: CHALLENGE_TTL_MS,
  COSE_ALG_ES256: COSE_ALG_ES256,
  COSE_ALG_RS256: COSE_ALG_RS256
};
