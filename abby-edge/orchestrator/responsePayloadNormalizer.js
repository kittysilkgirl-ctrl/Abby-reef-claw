'use strict';

const crypto = require('node:crypto');

const MEDIA_EXTENSIONS = Object.freeze([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'tif', 'tiff',
  'mp4', 'webm', 'mov', 'mkv', 'avi', 'm4v',
  'mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus',
  'pdf'
]);

const MEDIA_EXT_RE = new RegExp('\\.(' + MEDIA_EXTENSIONS.join('|') + ')$', 'i');
const DATA_URI_RE = /^data:([^;,]+)?(?:;[^,]*)?;base64,/i;
const MEDIA_MIME_RE = /^(image|video|audio)\//i;
const PDF_MIME = 'application/pdf';
const BASE64_BODY_RE = /^[A-Za-z0-9+/=\s]+$/;

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function isBinaryValue(value) {
  if (!value) return false;
  if (Buffer.isBuffer(value)) return true;
  if (value instanceof Uint8Array) return true;
  if (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) return true;
  return false;
}

function asBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) {
    return Buffer.from(value);
  }
  return null;
}

function sha256Hex(input) {
  const hash = crypto.createHash('sha256');
  const binary = asBuffer(input);
  if (binary) {
    hash.update(binary);
  } else if (typeof input === 'string') {
    hash.update(input, 'utf8');
  } else if (input == null) {
    hash.update('', 'utf8');
  } else {
    hash.update(JSON.stringify(input), 'utf8');
  }
  return hash.digest('hex');
}

function basenameOnly(name) {
  const raw = String(name || '').replace(/\\/g, '/').trim();
  if (!raw) return '';
  const parts = raw.split('/');
  return parts[parts.length - 1] || '';
}

function looksLikeFilename(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 255) return false;
  if (/\s/.test(trimmed)) return false;
  if (trimmed.indexOf('\n') !== -1) return false;
  return MEDIA_EXT_RE.test(trimmed);
}

function isDataUri(value) {
  return typeof value === 'string' && DATA_URI_RE.test(value.trim());
}

function mimeFromDataUri(value) {
  const match = String(value || '').trim().match(DATA_URI_RE);
  return match && match[1] ? String(match[1]).toLowerCase() : '';
}

function isMediaMime(mime) {
  const value = String(mime || '').toLowerCase().trim();
  if (!value) return false;
  if (MEDIA_MIME_RE.test(value)) return true;
  return value === PDF_MIME;
}

function extensionForMime(mime) {
  const value = String(mime || '').toLowerCase().trim();
  if (value === 'image/png') return 'png';
  if (value === 'image/jpeg' || value === 'image/jpg') return 'jpg';
  if (value === 'image/gif') return 'gif';
  if (value === 'image/webp') return 'webp';
  if (value === 'image/svg+xml') return 'svg';
  if (value === 'video/mp4') return 'mp4';
  if (value === 'video/webm') return 'webm';
  if (value === 'audio/mpeg' || value === 'audio/mp3') return 'mp3';
  if (value === 'audio/wav' || value === 'audio/wave') return 'wav';
  if (value === 'audio/ogg') return 'ogg';
  if (value === PDF_MIME) return 'pdf';
  if (value.indexOf('image/') === 0) return 'img';
  if (value.indexOf('video/') === 0) return 'vid';
  if (value.indexOf('audio/') === 0) return 'aud';
  return 'bin';
}

function firstString() {
  for (let i = 0; i < arguments.length; i += 1) {
    const value = arguments[i];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function readMime(payload) {
  if (!isPlainObject(payload)) return '';
  return firstString(
    payload.mime,
    payload.mimeType,
    payload.mime_type,
    payload.contentType,
    payload.content_type,
    payload.mediaType,
    payload.media_type
  );
}

function extractFilename(payload) {
  if (typeof payload === 'string' && looksLikeFilename(payload)) {
    return basenameOnly(payload);
  }
  if (!isPlainObject(payload)) return '';
  const nestedMedia = isPlainObject(payload.media) ? payload.media : {};
  const nestedFile = isPlainObject(payload.file) ? payload.file : {};
  const nestedArtifact = isPlainObject(payload.artifact) ? payload.artifact : {};
  return basenameOnly(firstString(
    payload.filename,
    payload.fileName,
    payload.file_name,
    payload.artifactName,
    payload.artifact_name,
    payload.returnedFilename,
    payload.returned_filename,
    nestedMedia.filename,
    nestedMedia.fileName,
    nestedFile.filename,
    nestedFile.fileName,
    nestedArtifact.filename,
    nestedArtifact.fileName,
    typeof payload.artifact === 'string' ? payload.artifact : '',
    typeof payload.name === 'string' && looksLikeFilename(payload.name) ? payload.name : ''
  ));
}

function readBinaryField(payload) {
  if (!isPlainObject(payload)) return null;
  const candidates = [
    payload.buffer,
    payload.binary,
    payload.bytes,
    payload.data,
    payload.content,
    payload.body
  ];
  for (let i = 0; i < candidates.length; i += 1) {
    if (isBinaryValue(candidates[i])) return asBuffer(candidates[i]);
  }
  return null;
}

function readBase64Field(payload) {
  if (!isPlainObject(payload)) return '';
  return firstString(
    payload.b64_json,
    payload.base64,
    payload.contentBase64,
    payload.content_base64,
    payload.dataUri,
    payload.data_uri,
    payload.image_base64,
    payload.imageBase64
  );
}

function looksLikeBase64Dump(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length < 64) return false;
  if (isDataUri(trimmed)) return true;
  if (trimmed.indexOf(' ') !== -1 && trimmed.indexOf('\n') === -1) return false;
  const compact = trimmed.replace(/\s+/g, '');
  if (compact.length < 64) return false;
  if (compact.length % 4 !== 0) return false;
  return BASE64_BODY_RE.test(compact);
}

function decodeDataUri(value) {
  const trimmed = String(value || '').trim();
  const comma = trimmed.indexOf(',');
  if (comma === -1) return Buffer.from(trimmed, 'utf8');
  const body = trimmed.slice(comma + 1);
  try {
    return Buffer.from(body, 'base64');
  } catch (err) {
    return Buffer.from(trimmed, 'utf8');
  }
}

function originalBytesForHash(payload) {
  if (isBinaryValue(payload)) return asBuffer(payload);
  if (typeof payload === 'string') {
    if (isDataUri(payload)) return decodeDataUri(payload);
    return Buffer.from(payload, 'utf8');
  }
  if (!isPlainObject(payload)) {
    return Buffer.from(payload == null ? '' : String(payload), 'utf8');
  }
  const binary = readBinaryField(payload);
  if (binary) return binary;
  const b64 = readBase64Field(payload);
  if (b64) {
    if (isDataUri(b64)) return decodeDataUri(b64);
    try {
      return Buffer.from(b64.replace(/\s+/g, ''), 'base64');
    } catch (err) {
      return Buffer.from(b64, 'utf8');
    }
  }
  const text = firstString(payload.text, payload.reply, payload.response, payload.full_response);
  if (text && isDataUri(text)) return decodeDataUri(text);
  if (text) return Buffer.from(text, 'utf8');
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

function isMediaPayload(payload) {
  if (payload == null) return false;
  if (isBinaryValue(payload)) return true;
  if (typeof payload === 'string') {
    return isDataUri(payload);
  }
  if (!isPlainObject(payload)) return false;

  const mime = readMime(payload);
  if (isMediaMime(mime)) return true;
  if (readBinaryField(payload)) return true;

  const b64 = readBase64Field(payload);
  if (b64 && (isDataUri(b64) || looksLikeBase64Dump(b64))) return true;

  const text = firstString(payload.text, payload.reply, payload.response);
  if (text && isDataUri(text)) return true;

  const kind = firstString(payload.kind, payload.type, payload.artifactKind, payload.artifact_kind).toLowerCase();
  if (kind === 'file' || kind === 'media' || kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'pdf' || kind === 'artifact') {
    return true;
  }

  const filename = extractFilename(payload);
  if (filename && MEDIA_EXT_RE.test(filename)) {
    if (!text || looksLikeFilename(text) || isDataUri(text) || looksLikeBase64Dump(text)) {
      return true;
    }
  }
  return false;
}

function fallbackFilename(payload) {
  const mime = typeof payload === 'string' ? mimeFromDataUri(payload) : readMime(payload);
  const ext = extensionForMime(mime || (typeof payload === 'string' ? mimeFromDataUri(payload) : ''));
  return 'artifact.' + ext;
}

function resolveArtifactFilename(payload) {
  const named = extractFilename(payload);
  if (named) return named;
  if (typeof payload === 'string' && looksLikeFilename(payload)) return basenameOnly(payload);
  return fallbackFilename(payload);
}

function extractText(payload) {
  if (typeof payload === 'string') return payload;
  if (payload == null) return '';
  if (typeof payload === 'number' || typeof payload === 'boolean') return String(payload);
  if (!isPlainObject(payload)) return String(payload);
  if (typeof payload.text === 'string') return payload.text;
  if (typeof payload.reply === 'string') return payload.reply;
  if (typeof payload.response === 'string') return payload.response;
  if (typeof payload.full_response === 'string') return payload.full_response;
  if (typeof payload.fullResponse === 'string') return payload.fullResponse;
  return '';
}

function normalisePayload(payload) {
  if (isMediaPayload(payload)) {
    const filename = resolveArtifactFilename(payload);
    const original = originalBytesForHash(payload);
    return {
      kind: 'artifact',
      stored: filename,
      filename: filename,
      text: null,
      sha256: sha256Hex(original),
      storedSha256: sha256Hex(filename)
    };
  }

  const text = extractText(payload);
  return {
    kind: 'text',
    stored: text,
    filename: null,
    text: text,
    sha256: sha256Hex(text),
    storedSha256: sha256Hex(text)
  };
}

function payloadFromBranch(branch) {
  if (branch == null) return '';
  if (typeof branch === 'string' || isBinaryValue(branch)) return branch;
  if (!isPlainObject(branch)) return String(branch);
  if (branch.payload != null) return branch.payload;
  if (typeof branch.responseText === 'string') return branch.responseText;
  if (typeof branch.text === 'string') return branch.text;
  if (typeof branch.reply === 'string') return branch.reply;
  if (typeof branch.response === 'string') return branch.response;
  if (typeof branch.full_response === 'string') return branch.full_response;
  return branch;
}

function normaliseBranch(branch) {
  const payload = payloadFromBranch(branch);
  const normalised = normalisePayload(payload);
  return {
    kind: normalised.kind,
    stored: normalised.stored,
    filename: normalised.filename,
    text: normalised.text,
    sha256: normalised.sha256,
    storedSha256: normalised.storedSha256
  };
}

function composeFullResponse(normalisedBranches) {
  const items = Array.isArray(normalisedBranches) ? normalisedBranches : [];
  const stored = [];
  items.forEach(function (item) {
    if (!item) return;
    if (typeof item.stored === 'string' && item.stored.length) {
      stored.push(item.stored);
    }
  });
  if (!stored.length) return '';
  if (stored.length === 1) return stored[0];
  return stored.join('\n');
}

function createResponsePayloadNormalizer(options) {
  const opts = options || {};
  return {
    sha256Hex: sha256Hex,
    isMediaPayload: isMediaPayload,
    extractFilename: extractFilename,
    normalisePayload: normalisePayload,
    normalizePayload: normalisePayload,
    normaliseBranch: normaliseBranch,
    normalizeBranch: normaliseBranch,
    composeFullResponse: composeFullResponse,
    options: opts
  };
}

module.exports = {
  MEDIA_EXTENSIONS: MEDIA_EXTENSIONS,
  sha256Hex: sha256Hex,
  isMediaPayload: isMediaPayload,
  extractFilename: extractFilename,
  normalisePayload: normalisePayload,
  normalizePayload: normalisePayload,
  normaliseBranch: normaliseBranch,
  normalizeBranch: normaliseBranch,
  composeFullResponse: composeFullResponse,
  createResponsePayloadNormalizer: createResponsePayloadNormalizer
};
