'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_ROOT_FOLDER_NAME = 'Abby Reef — Assets';
const DEFAULT_MAX_ASSET_BYTES = 25 * 1024 * 1024; // 25 MiB
const FOLDER_MIME = 'application/vnd.google-apps.folder';

const FORBIDDEN_FILENAME_PATTERNS = [
  /^\.env(?:\..+)?$/i,
  /\.env$/i,
  /\.(?:token|key|pem|p12|pfx|jks|keystore|secret|secrets|kdbx)$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?$/i,
  /^credentials\.json$/i,
  /^client_secret.*\.json$/i,
  /^service[-_]?account.*\.json$/i
];

const BLOCKED_ARCHIVE_PATTERNS = [
  /\.(?:zip|tar|gz|tgz|bz2|tbz2|xz|txz|7z|rar|jar|war|apk)$/i
];

const SECRET_REGEX_RULES = [
  { rule: 'Google_AIza_Key', re: /AIza[0-9A-Za-z_-]{30,}/ },
  { rule: 'Google_OAuth_Access_Token', re: /\bya29\.[0-9A-Za-z_-]{20,}/ },
  { rule: 'Google_OAuth_Refresh_Token', re: /\b1\/\/0[0-9A-Za-z_-]{20,}/ },
  { rule: 'xAI_Key', re: /\bxai-[0-9A-Za-z_-]{20,}/ },
  { rule: 'Anthropic_Key', re: /\bsk-ant-[0-9A-Za-z_-]{20,}/ },
  { rule: 'OpenAI_Style_Key', re: /\bsk-(?!test-)[0-9A-Za-z_-]{24,}/ },
  { rule: 'AWS_Access_Key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { rule: 'Tailscale_Auth_Key', re: /\btskey-[0-9A-Za-z_-]{16,}/ },
  { rule: 'GitHub_PAT', re: /\b(?:gh[pousr]_[0-9A-Za-z]{24,}|github_pat_[0-9A-Za-z_]{30,})/ },
  { rule: 'JWT_Bearer_Token', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}/ },
  { rule: 'Private_Key_PEM', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED |)PRIVATE KEY-----/ }
];

const EXT_MIME_MAP = {
  '.py': 'text/x-python',
  '.js': 'application/javascript',
  '.ts': 'text/typescript',
  '.kt': 'text/x-kotlin',
  '.kts': 'text/x-kotlin',
  '.java': 'text/x-java-source',
  '.sh': 'text/x-shellscript',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.html': 'text/html',
  '.css': 'text/css',
  '.csv': 'text/csv',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4'
};

class DriveSinkError extends Error {
  constructor(httpStatus, errorCode, rule) {
    super(rule ? (errorCode + ':' + rule) : errorCode);
    this.name = 'DriveSinkError';
    this.httpStatus = httpStatus;
    this.errorCode = errorCode;
    this.rule = rule || null;
  }
}

function sha256HexBuffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function inferMimeType(fileName, explicitMime) {
  if (typeof explicitMime === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+_-]+$/i.test(explicitMime.trim())) {
    return explicitMime.trim().toLowerCase();
  }
  const ext = path.extname(String(fileName || '')).toLowerCase();
  return EXT_MIME_MAP[ext] || 'text/plain';
}

function validateAndNormalizeRelativePath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw new DriveSinkError(400, 'drive_path_invalid');
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 480 || trimmed.indexOf('\0') !== -1) {
    throw new DriveSinkError(400, 'drive_path_invalid');
  }
  if (
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.startsWith('~') ||
    trimmed.indexOf('\\') !== -1 ||
    trimmed.indexOf(':') !== -1
  ) {
    throw new DriveSinkError(400, 'drive_path_invalid');
  }

  const segments = trimmed.split('/');
  if (segments.length < 1 || segments.length > 6) {
    throw new DriveSinkError(400, 'drive_path_invalid');
  }

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg || seg === '.' || seg === '..') {
      throw new DriveSinkError(400, 'drive_path_invalid');
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._ -]{0,119}$/.test(seg) || seg.endsWith(' ') || seg.endsWith('.')) {
      throw new DriveSinkError(400, 'drive_path_invalid');
    }
  }

  const fileName = segments[segments.length - 1];
  for (let i = 0; i < FORBIDDEN_FILENAME_PATTERNS.length; i += 1) {
    if (FORBIDDEN_FILENAME_PATTERNS[i].test(fileName)) {
      throw new DriveSinkError(400, 'drive_path_invalid');
    }
  }
  for (let i = 0; i < BLOCKED_ARCHIVE_PATTERNS.length; i += 1) {
    if (BLOCKED_ARCHIVE_PATTERNS[i].test(fileName)) {
      throw new DriveSinkError(400, 'drive_archive_blocked');
    }
  }

  return {
    relativePath: segments.join('/'),
    folderSegments: segments.slice(0, -1),
    fileName: fileName
  };
}

function normalizeSaveToDriveSpec(rawSpec) {
  if (rawSpec === undefined || rawSpec === null || rawSpec === false) {
    return null;
  }
  if (typeof rawSpec === 'string') {
    const checked = validateAndNormalizeRelativePath(rawSpec);
    return {
      relativePath: checked.relativePath,
      mimeType: inferMimeType(checked.fileName, ''),
      leg: ''
    };
  }
  if (typeof rawSpec === 'object' && !Array.isArray(rawSpec)) {
    const checked = validateAndNormalizeRelativePath(rawSpec.relativePath || rawSpec.path);
    const leg = typeof rawSpec.leg === 'string' ? rawSpec.leg.trim().toLowerCase() : '';
    return {
      relativePath: checked.relativePath,
      mimeType: inferMimeType(checked.fileName, rawSpec.mimeType),
      leg: leg
    };
  }
  throw new DriveSinkError(400, 'drive_path_invalid');
}

function decodePayloadToBuffer(input, maxBytes) {
  const cap = Number(maxBytes) > 0 ? Number(maxBytes) : DEFAULT_MAX_ASSET_BYTES;
  const hasText = typeof input.content === 'string';
  const hasB64 = typeof input.contentBase64 === 'string' && input.contentBase64.trim().length > 0;

  if (!hasText && !hasB64) {
    throw new DriveSinkError(400, 'drive_content_invalid');
  }

  let buf;
  if (hasText) {
    if (!input.content.length) {
      throw new DriveSinkError(400, 'drive_content_invalid');
    }
    buf = Buffer.from(input.content, 'utf8');
  } else {
    const cleanB64 = input.contentBase64.replace(/\s+/g, '');
    if (!cleanB64.length || cleanB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64)) {
      throw new DriveSinkError(400, 'drive_base64_invalid');
    }
    if (Math.floor((cleanB64.length * 3) / 4) > cap + 4) {
      throw new DriveSinkError(413, 'drive_asset_too_large');
    }
    buf = Buffer.from(cleanB64, 'base64');
    if (!buf.length) {
      throw new DriveSinkError(400, 'drive_content_invalid');
    }
  }

  if (buf.length > cap) {
    throw new DriveSinkError(413, 'drive_asset_too_large');
  }
  return buf;
}

function checkStringAgainstSecrets(surface, preparedSecrets) {
  if (!surface) return;
  for (let i = 0; i < preparedSecrets.length; i += 1) {
    const s = preparedSecrets[i];
    if (surface.indexOf(s.raw) !== -1 || surface.indexOf(s.b64) !== -1 || surface.indexOf(s.b64NoPad) !== -1) {
      throw new DriveSinkError(422, 'drive_secret_detected', 'Runtime_Env_Secret');
    }
  }
  for (let i = 0; i < SECRET_REGEX_RULES.length; i += 1) {
    if (SECRET_REGEX_RULES[i].re.test(surface)) {
      throw new DriveSinkError(422, 'drive_secret_detected', SECRET_REGEX_RULES[i].rule);
    }
  }
}

function scanOutboundForSecrets(relativePath, buffer, runtimeSecrets) {
  const preparedSecrets = (Array.isArray(runtimeSecrets) ? runtimeSecrets : [])
    .map(function (v) { return typeof v === 'string' ? v.trim() : ''; })
    .filter(function (v) { return v.length >= 8; })
    .map(function (raw) {
      const b64 = Buffer.from(raw, 'utf8').toString('base64');
      return { raw: raw, b64: b64, b64NoPad: b64.replace(/=+$/, '') };
    });

  checkStringAgainstSecrets(relativePath, preparedSecrets);

  const utf8Surface = buffer.toString('utf8');
  checkStringAgainstSecrets(utf8Surface, preparedSecrets);

  const latin1Surface = buffer.toString('latin1');
  if (latin1Surface !== utf8Surface) {
    checkStringAgainstSecrets(latin1Surface, preparedSecrets);
  }

  // Decode up to 64 candidate base64 spans embedded inside text/JSON/code to block base64-wrapped exfiltration
  const b64SpanRe = /[A-Za-z0-9+/]{32,}={0,2}/g;
  let match;
  let inspected = 0;
  while ((match = b64SpanRe.exec(latin1Surface)) !== null && inspected < 64) {
    inspected += 1;
    const token = match[0];
    const padded = token.length % 4 === 0 ? token : (token + '='.repeat(4 - (token.length % 4)));
    try {
      const decoded = Buffer.from(padded, 'base64');
      if (decoded.length >= 12) {
        checkStringAgainstSecrets(decoded.toString('utf8'), preparedSecrets);
        checkStringAgainstSecrets(decoded.toString('latin1'), preparedSecrets);
      }
    } catch (e) {
      if (e instanceof DriveSinkError) throw e;
    }
  }
}

function escapeDriveQueryLiteral(str) {
  return String(str || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function buildCanonicalDriveUri(fileId, rootFolderName, relativePath) {
  const logicalPath = rootFolderName + '/' + relativePath;
  const encodedPath = logicalPath.split('/').map(encodeURIComponent).join('/');
  return 'gdrive://file/' + encodeURIComponent(fileId) + '?path=' + encodedPath;
}

/**
 * Pure Google Drive v3 REST Storage Adapter strictly bound to OAuth2 drive.file scope.
 * Zero rclone / child_process fallback.
 */
function createOAuthDriveFileRestAdapter(opts) {
  const o = opts || {};
  const fetchFn = o.fetchFn || fetch;
  const nowFn = o.nowFn || Date.now;
  const rootFolderName = o.rootFolderName || DEFAULT_ROOT_FOLDER_NAME;
  const tokenUrl = o.tokenUrl || 'https://oauth2.googleapis.com/token';
  const driveApiBaseUrl = (o.driveApiBaseUrl || 'https://www.googleapis.com/drive/v3').replace(/\/+$/, '');
  const driveUploadBaseUrl = (o.driveUploadBaseUrl || 'https://www.googleapis.com/upload/drive/v3').replace(/\/+$/, '');
  const timeoutMs = Number(o.timeoutMs) || 30000;
  const rootFolderIdCacheFile = o.rootFolderIdCacheFile || '';

  let pinnedRootFolderId = (typeof o.rootFolderId === 'string' && /^[A-Za-z0-9_-]{6,128}$/.test(o.rootFolderId.trim()))
    ? o.rootFolderId.trim()
    : '';
  let rootBootstrapPromise = null;
  let cachedAccess = { token: '', expiresAt: 0 };
  const subfolderCache = new Map();
  const inflightFolderLocks = new Map();

  function isConfigured() {
    return Boolean(o.clientId && o.clientSecret && o.refreshToken);
  }

  async function getAccessToken() {
    if (!isConfigured()) {
      throw new DriveSinkError(503, 'drive_unconfigured');
    }
    const now = nowFn();
    if (cachedAccess.token && now + 60000 < cachedAccess.expiresAt) {
      return cachedAccess.token;
    }

    const form = new URLSearchParams({
      client_id: o.clientId,
      client_secret: o.clientSecret,
      refresh_token: o.refreshToken,
      grant_type: 'refresh_token'
    });

    let r;
    try {
      r = await fetchFn(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
        body: form.toString(),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (e) {
      throw new DriveSinkError(502, 'drive_oauth_unreachable');
    }
    if (!r.ok) {
      throw new DriveSinkError(502, 'drive_oauth_http_' + r.status);
    }
    const data = await r.json();
    if (typeof data.scope === 'string' && data.scope.trim()) {
      const scopes = data.scope.trim().split(/\s+/);
      const hasFullDrive = scopes.some(function (s) {
        return s === 'https://www.googleapis.com/auth/drive' || s === 'https://www.googleapis.com/auth/drive.readonly';
      });
      if (hasFullDrive) {
        // Refuse overly broad full-Drive token to preserve API-enforced drive.file containment!
        throw new DriveSinkError(403, 'drive_scope_too_broad_must_be_drive_file');
      }
    }
    const tok = String(data.access_token || '').trim();
    if (!tok) {
      throw new DriveSinkError(502, 'drive_oauth_empty_token');
    }
    const ttlMs = Math.max(120, Number(data.expires_in) || 3600) * 1000;
    cachedAccess = { token: tok, expiresAt: now + ttlMs };
    return tok;
  }

  async function verifyFolderAlive(accessToken, folderId) {
    const u = driveApiBaseUrl + '/files/' + encodeURIComponent(folderId) + '?fields=id,name,mimeType,trashed';
    const r = await fetchFn(u, {
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + accessToken, 'Accept': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!r.ok) return false;
    const d = await r.json();
    return Boolean(d && d.id && d.mimeType === FOLDER_MIME && d.trashed !== true);
  }

  async function findOrCreateFolderSingle(accessToken, parentId, folderName) {
    const q = [
      "mimeType = '" + FOLDER_MIME + "'",
      'trashed = false',
      "'" + escapeDriveQueryLiteral(parentId) + "' in parents",
      "name = '" + escapeDriveQueryLiteral(folderName) + "'"
    ].join(' and ');
    const listUrl = driveApiBaseUrl + '/files?pageSize=2&fields=files(id,name)&q=' + encodeURIComponent(q);
    const lr = await fetchFn(listUrl, {
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + accessToken, 'Accept': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!lr.ok) {
      throw new DriveSinkError(502, 'drive_folder_query_http_' + lr.status);
    }
    const ld = await lr.json();
    if (ld && Array.isArray(ld.files) && ld.files.length > 0 && ld.files[0].id) {
      return String(ld.files[0].id);
    }

    const cr = await fetchFn(driveApiBaseUrl + '/files?fields=id,name', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + accessToken,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify({
        name: folderName,
        mimeType: FOLDER_MIME,
        parents: [parentId]
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!cr.ok) {
      throw new DriveSinkError(502, 'drive_folder_create_http_' + cr.status);
    }
    const cd = await cr.json();
    if (!cd || !cd.id) {
      throw new DriveSinkError(502, 'drive_folder_create_missing_id');
    }
    return String(cd.id);
  }

  function persistRootFolderIdToDisk(folderId) {
    if (!rootFolderIdCacheFile) return;
    try {
      fs.mkdirSync(path.dirname(rootFolderIdCacheFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(rootFolderIdCacheFile, folderId + '\n', { encoding: 'utf8', mode: 0o600 });
    } catch (e) {
      // Non-fatal if running in read-only test dir
    }
  }

  async function ensureRootFolderId(accessToken) {
    if (pinnedRootFolderId) {
      return pinnedRootFolderId;
    }
    if (!rootBootstrapPromise) {
      rootBootstrapPromise = (async function () {
        if (rootFolderIdCacheFile && fs.existsSync(rootFolderIdCacheFile)) {
          try {
            const diskId = fs.readFileSync(rootFolderIdCacheFile, 'utf8').trim();
            if (/^[A-Za-z0-9_-]{6,128}$/.test(diskId) && (await verifyFolderAlive(accessToken, diskId))) {
              pinnedRootFolderId = diskId;
              return diskId;
            }
          } catch (e) {}
        }
        const createdOrFound = await findOrCreateFolderSingle(accessToken, 'root', rootFolderName);
        pinnedRootFolderId = createdOrFound;
        persistRootFolderIdToDisk(createdOrFound);
        return createdOrFound;
      })();
    }
    try {
      return await rootBootstrapPromise;
    } finally {
      rootBootstrapPromise = null;
    }
  }

  async function ensureSubfolderLocked(accessToken, parentId, seg) {
    const lockKey = parentId + '/' + seg;
    if (subfolderCache.has(lockKey)) {
      return subfolderCache.get(lockKey);
    }
    if (inflightFolderLocks.has(lockKey)) {
      return await inflightFolderLocks.get(lockKey);
    }
    const p = (async function () {
      const id = await findOrCreateFolderSingle(accessToken, parentId, seg);
      subfolderCache.set(lockKey, id);
      return id;
    })();
    inflightFolderLocks.set(lockKey, p);
    try {
      return await p;
    } finally {
      inflightFolderLocks.delete(lockKey);
    }
  }

  async function uploadBytes(req) {
    const accessToken = await getAccessToken();
    const rootId = await ensureRootFolderId(accessToken);
    let currentParentId = rootId;
    for (let i = 0; i < req.folderSegments.length; i += 1) {
      currentParentId = await ensureSubfolderLocked(accessToken, currentParentId, req.folderSegments[i]);
    }

    const boundary = 'abby_reef_mp_' + crypto.randomBytes(16).toString('hex');
    const metaJson = JSON.stringify({
      name: req.fileName,
      parents: [currentParentId],
      description: 'Abby Reef [' + req.sourceRoute + '] cid=' + req.correlationId + ' sha256=' + req.sha256
    });

    const preamble = Buffer.from(
      '--' + boundary + '\r\n' +
      'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
      metaJson + '\r\n' +
      '--' + boundary + '\r\n' +
      'Content-Type: ' + req.mimeType + '\r\n\r\n',
      'utf8'
    );
    const epilogue = Buffer.from('\r\n--' + boundary + '--\r\n', 'utf8');
    const multipartBody = Buffer.concat([preamble, req.bytes, epilogue]);

    const upUrl = driveUploadBaseUrl + '/files?uploadType=multipart&fields=id,name,mimeType,size,webViewLink';
    const ur = await fetchFn(upUrl, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + accessToken,
        'Content-Type': 'multipart/related; boundary=' + boundary,
        'Content-Length': String(multipartBody.length),
        'Accept': 'application/json'
      },
      body: multipartBody,
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!ur.ok) {
      throw new DriveSinkError(502, 'drive_upload_http_' + ur.status);
    }
    const ud = await ur.json();
    const fileId = String((ud && ud.id) || '').trim();
    if (!fileId) {
      throw new DriveSinkError(502, 'drive_upload_missing_id');
    }
    return {
      fileId: fileId,
      rootFolderId: rootId,
      parentFolderId: currentParentId,
      viewUrl: String((ud && ud.webViewLink) || ('https://drive.google.com/file/d/' + encodeURIComponent(fileId) + '/view'))
    };
  }

  async function deleteFile(fileId) {
    if (!fileId || !isConfigured()) return false;
    try {
      const accessToken = await getAccessToken();
      const delUrl = driveApiBaseUrl + '/files/' + encodeURIComponent(fileId);
      const r = await fetchFn(delUrl, {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer ' + accessToken },
        signal: AbortSignal.timeout(timeoutMs)
      });
      return r.ok || r.status === 404;
    } catch (e) {
      return false;
    }
  }

  return {
    mode: 'oauth2_drive_file_rest',
    isConfigured: isConfigured,
    getPinnedRootFolderId: function () { return pinnedRootFolderId; },
    uploadBytes: uploadBytes,
    deleteFile: deleteFile
  };
}

/**
 * High-level IoC Drive Asset Sink service.
 */
function createDriveAssetSink(opts) {
  const o = opts || {};
  const rootFolderName = o.rootFolderName || DEFAULT_ROOT_FOLDER_NAME;
  const maxAssetBytes = Number(o.maxAssetBytes) > 0 ? Number(o.maxAssetBytes) : DEFAULT_MAX_ASSET_BYTES;
  const getRuntimeSecrets = typeof o.getRuntimeSecrets === 'function'
    ? o.getRuntimeSecrets
    : function () { return Array.isArray(o.runtimeSecrets) ? o.runtimeSecrets : []; };
  const findExistingAsset = typeof o.findExistingAsset === 'function' ? o.findExistingAsset : null;

  const adapter = o.storageAdapter || createOAuthDriveFileRestAdapter({
    fetchFn: o.fetchFn,
    nowFn: o.nowFn,
    rootFolderName: rootFolderName,
    rootFolderId: o.rootFolderId,
    rootFolderIdCacheFile: o.rootFolderIdCacheFile,
    clientId: o.clientId,
    clientSecret: o.clientSecret,
    refreshToken: o.refreshToken,
    tokenUrl: o.tokenUrl,
    driveApiBaseUrl: o.driveApiBaseUrl,
    driveUploadBaseUrl: o.driveUploadBaseUrl,
    timeoutMs: o.timeoutMs
  });

  const recentUploads = new Map();

  async function saveAsset(req) {
    const pathInfo = validateAndNormalizeRelativePath(req.relativePath);
    const bytes = decodePayloadToBuffer(req, maxAssetBytes);
    const mimeType = inferMimeType(pathInfo.fileName, req.mimeType);
    const sourceRoute = String(req.sourceRoute || 'openclaw_direct').slice(0, 64);
    const correlationId = String(req.correlationId || '');

    scanOutboundForSecrets(pathInfo.relativePath, bytes, getRuntimeSecrets());

    const sha256 = sha256HexBuffer(bytes);
    const assetKey = pathInfo.relativePath + ':' + sha256;

    // 1. In-memory & SurrealDB idempotency deduplication on (relativePath, sha256)
    if (recentUploads.has(assetKey)) {
      const cached = recentUploads.get(assetKey);
      return Object.assign({}, cached, { deduplicated: true, correlationId: correlationId, sourceRoute: sourceRoute });
    }
    if (findExistingAsset) {
      let existing = null;
      try {
        existing = await findExistingAsset({
          assetKey: assetKey,
          relativePath: pathInfo.relativePath,
          sha256: sha256
        });
      } catch (e) {
        existing = null;
      }
      if (existing && existing.fileId && existing.driveUri) {
        const dedupRec = {
          ok: true,
          deduplicated: true,
          assetKey: assetKey,
          fileId: existing.fileId,
          rootFolderName: rootFolderName,
          relativePath: pathInfo.relativePath,
          mimeType: existing.mimeType || mimeType,
          sizeBytes: bytes.length,
          sha256: sha256,
          driveUri: existing.driveUri,
          viewUrl: existing.viewUrl || ('https://drive.google.com/file/d/' + encodeURIComponent(existing.fileId) + '/view'),
          sourceRoute: sourceRoute,
          correlationId: correlationId
        };
        recentUploads.set(assetKey, dedupRec);
        return dedupRec;
      }
    }

    // 2. Upload via OAuth2 drive.file REST adapter
    const uploaded = await adapter.uploadBytes({
      relativePath: pathInfo.relativePath,
      folderSegments: pathInfo.folderSegments,
      fileName: pathInfo.fileName,
      mimeType: mimeType,
      bytes: bytes,
      sha256: sha256,
      correlationId: correlationId,
      sourceRoute: sourceRoute
    });

    const driveUri = buildCanonicalDriveUri(uploaded.fileId, rootFolderName, pathInfo.relativePath);
    const saved = {
      ok: true,
      deduplicated: false,
      assetKey: assetKey,
      fileId: uploaded.fileId,
      rootFolderId: uploaded.rootFolderId || '',
      rootFolderName: rootFolderName,
      relativePath: pathInfo.relativePath,
      mimeType: mimeType,
      sizeBytes: bytes.length,
      sha256: sha256,
      driveUri: driveUri,
      viewUrl: uploaded.viewUrl,
      sourceRoute: sourceRoute,
      correlationId: correlationId
    };
    recentUploads.set(assetKey, saved);
    if (recentUploads.size > 512) {
      const oldestKey = recentUploads.keys().next().value;
      recentUploads.delete(oldestKey);
    }
    return saved;
  }

  async function rollbackUnindexedAsset(savedRecord) {
    if (!savedRecord || savedRecord.deduplicated || !savedRecord.fileId) {
      return false;
    }
    recentUploads.delete(savedRecord.assetKey);
    if (typeof adapter.deleteFile === 'function') {
      return await adapter.deleteFile(savedRecord.fileId);
    }
    return false;
  }

  return {
    rootFolderName: rootFolderName,
    maxAssetBytes: maxAssetBytes,
    adapterMode: adapter.mode || 'custom',
    isConfigured: function () {
      return typeof adapter.isConfigured === 'function' ? adapter.isConfigured() : true;
    },
    getPinnedRootFolderId: function () {
      return typeof adapter.getPinnedRootFolderId === 'function' ? adapter.getPinnedRootFolderId() : '';
    },
    saveAsset: saveAsset,
    rollbackUnindexedAsset: rollbackUnindexedAsset
  };
}

module.exports = {
  DriveSinkError: DriveSinkError,
  validateAndNormalizeRelativePath: validateAndNormalizeRelativePath,
  normalizeSaveToDriveSpec: normalizeSaveToDriveSpec,
  decodePayloadToBuffer: decodePayloadToBuffer,
  scanOutboundForSecrets: scanOutboundForSecrets,
  buildCanonicalDriveUri: buildCanonicalDriveUri,
  createOAuthDriveFileRestAdapter: createOAuthDriveFileRestAdapter,
  createDriveAssetSink: createDriveAssetSink
};
