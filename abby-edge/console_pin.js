'use strict';

const crypto = require('crypto');

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SALT_BYTES = 16;
const PIN_MIN_LEN = 6;
const PIN_MAX_LEN = 64;
const MAX_SCRYPT_N = 1 << 20;
const MAX_SCRYPT_R = 32;
const MAX_SCRYPT_P = 16;

function pinError(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

function normalizePin(pin) {
  if (typeof pin !== 'string') return '';
  return pin.trim();
}

function isValidPin(pin) {
  const normalized = normalizePin(pin);
  return normalized.length >= PIN_MIN_LEN && normalized.length <= PIN_MAX_LEN;
}

function hashConsolePin(pin) {
  if (!isValidPin(pin)) throw pinError('invalid_pin');
  const normalized = normalizePin(pin);
  const salt = crypto.randomBytes(SALT_BYTES);
  const hash = crypto.scryptSync(normalized, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P
  });
  return [
    'scrypt',
    String(SCRYPT_N),
    String(SCRYPT_R),
    String(SCRYPT_P),
    salt.toString('hex'),
    hash.toString('hex')
  ].join('$');
}

function parsePositiveInt(raw) {
  if (!/^[1-9][0-9]{0,8}$/.test(String(raw || ''))) return 0;
  return Number(raw);
}

function parseEncodedHash(encodedHash) {
  if (typeof encodedHash !== 'string' || !encodedHash) return null;
  const parts = encodedHash.split('$');
  if (parts.length !== 6) return null;
  if (parts[0] !== 'scrypt') return null;
  const N = parsePositiveInt(parts[1]);
  const r = parsePositiveInt(parts[2]);
  const p = parsePositiveInt(parts[3]);
  const saltHex = String(parts[4] || '');
  const hashHex = String(parts[5] || '');
  if (!N || (N & (N - 1)) !== 0 || N > MAX_SCRYPT_N) return null;
  if (!r || r > MAX_SCRYPT_R) return null;
  if (!p || p > MAX_SCRYPT_P) return null;
  if (!/^[0-9a-f]+$/i.test(saltHex) || (saltHex.length % 2) !== 0) return null;
  if (!/^[0-9a-f]+$/i.test(hashHex) || (hashHex.length % 2) !== 0) return null;
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  if (salt.length !== SALT_BYTES) return null;
  if (expected.length !== SCRYPT_KEYLEN) return null;
  return { N: N, r: r, p: p, salt: salt, expected: expected };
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

function verifyConsolePin(pin, encodedHash) {
  if (typeof pin !== 'string' || !pin) return false;
  if (typeof encodedHash !== 'string' || !encodedHash) return false;
  const parsed = parseEncodedHash(encodedHash);
  if (!parsed) return false;
  const normalized = normalizePin(pin);
  if (!normalized) return false;
  try {
    const actual = crypto.scryptSync(normalized, parsed.salt, parsed.expected.length, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p
    });
    return timingSafeEqualBuf(actual, parsed.expected);
  } catch (e) {
    return false;
  }
}

function createPinRateLimiter(opts) {
  const o = opts || {};
  const maxAttempts = o.maxAttempts != null ? Number(o.maxAttempts) : 5;
  const windowMs = o.windowMs != null ? Number(o.windowMs) : (15 * 60 * 1000);
  const nowFn = typeof o.nowFn === 'function' ? o.nowFn : Date.now;
  const byIp = new Map();

  function keyFor(ip) {
    return String(ip || 'unknown');
  }

  function currentRecord(ip) {
    const key = keyFor(ip);
    const rec = byIp.get(key);
    if (!rec) return { key: key, rec: null, now: nowFn() };
    const now = nowFn();
    if ((now - rec.windowStart) >= windowMs) {
      byIp.delete(key);
      return { key: key, rec: null, now: now };
    }
    return { key: key, rec: rec, now: now };
  }

  function snapshot(ip) {
    const state = currentRecord(ip);
    const count = state.rec ? state.rec.count : 0;
    const remaining = Math.max(0, maxAttempts - count);
    const limited = count >= maxAttempts;
    let retryAfterSec = 0;
    if (limited && state.rec) {
      retryAfterSec = Math.max(1, Math.ceil((state.rec.windowStart + windowMs - state.now) / 1000));
    }
    return {
      limited: limited,
      retryAfterSec: retryAfterSec,
      remaining: remaining
    };
  }

  return {
    check: function (ip) {
      return snapshot(ip);
    },
    recordFailure: function (ip) {
      const state = currentRecord(ip);
      const rec = state.rec || { count: 0, windowStart: state.now };
      rec.count += 1;
      byIp.set(state.key, rec);
      return snapshot(ip);
    },
    clear: function (ip) {
      byIp.delete(keyFor(ip));
    }
  };
}

module.exports = {
  hashConsolePin: hashConsolePin,
  verifyConsolePin: verifyConsolePin,
  createPinRateLimiter: createPinRateLimiter
};
