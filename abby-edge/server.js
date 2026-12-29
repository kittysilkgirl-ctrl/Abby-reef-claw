'use strict';
const http = require('http');
const crypto = require('crypto');
const { normalizeCrText, executeCrWorkflow } = require('./cr_workflow.js');
const {
  DriveSinkError,
  normalizeSaveToDriveSpec,
  createDriveAssetSink
} = require('./drive_asset_sink.js');
const {
  GrokImageError,
  createGrokImageService,
  sanitiseFilenamePrefix: sanitiseImageFilenamePrefix
} = require('./grok_image.js');
const {
  GrokVideoError,
  createGrokVideoService,
  isValidRequestId
} = require('./grok_video.js');
const {
  consoleSecurityHeaders,
  buildManifest,
  buildConsoleHtml
} = require('./console_ui.js');
const {
  JiraBridgeError,
  validateJiraBaseUrl,
  parseAllowedProjects,
  parseIssueKey,
  canonicalIssueKey,
  createJiraBridge,
  textToAdfDoc
} = require('./jira_bridge.js');
const {
  createPasskeyAuth
} = require('./passkey_auth.js');
const {
  verifyConsolePin,
  createPinRateLimiter
} = require('./console_pin.js');
const {
  DEFAULT_REEF_CHAT_SYSTEM_PROMPT,
  loadChatSystemPrompt,
  resolveLegSystemPrompt,
  buildSharedSystemPrompt,
  ZERO_HALLUCINATION_TRUTH_GATE
} = require('./chat_perimeter.js');
const {
  createPrequeryFacts,
  injectShapedFactsIntoPrompt,
  compactPreQuery
} = require('./prequery_facts.js');
const {
  resolveFanoutWebSearch,
  shouldAttachGeminiGoogleSearch,
  extractGeminiGrounding,
  extractGrokCitations,
  extractGrokResponsesPayload,
  compactResearchProvenance,
  createWebResearchAugmenter
} = require('./web_research_augmenter.js');
const {
  createQueryPlanner,
  compactQueryPlan,
  injectEvidenceIntoPrompt,
  pickFetchableSearchUrls,
  dedupeChannelSources,
  tagSource,
  resolveGroundingSources,
  isGoogleSearchOrSorryUrl,
  isFetchableOpenUrl
} = require('./query_planner.js');
const {
  createRuntimeAwareness,
  injectRuntimeContext,
  formatRuntimeStateBlock,
  formatTodayLedgerBlock
} = require('./runtime_awareness.js');
const {
  createReefSlicer,
  typedSubjectFactDoc,
  quarantineTurn,
  REEF_D084_INDEX_STATEMENTS
} = require('./reef_slicer.js');
const {
  createReefHydrator
} = require('./reef_hydrator.js');
const {
  createPromptBuilder
} = require('./prompt_builder.js');
const {
  createPromptAssist
} = require('./prompt_assist.js');
const {
  createComfyRender
} = require('./comfy_render.js');
const {
  createGpuLifecycle
} = require('./gpu_lifecycle.js');
const {
  createNetworkStatus
} = require('./network_status.js');
const {
  buildBrowserTaskPayload,
  browserStartUrlFits,
  fetchOpenWebPageText,
  isCookieConsentSafetyBlock
} = require('./browser_open_web.js');
const {
  normalizeSessionId,
  createChatSessionStore,
  formatLatestFactsBlock,
  formatSessionHistoryBlock,
  buildOpenClawMessages
} = require('./chat_session.js');
const {
  createHemmingwayWriter
} = require('./hemmingway_writer.js');
const {
  createWriterRoutes
} = require('./writer_routes.js');
const {
  createQueryAuditLog
} = require('./storage/queryAuditLog.js');
const {
  createAuditLogRoutes
} = require('./routes/auditLogRoutes.js');
const {
  isRawIntakeV2Enabled,
  loadLatestTokenIsland,
  createRawIntakePipeline
} = require('./orchestrator/rawIntakePipeline.js');
const {
  createQwenProvisioner
} = require('./qwen_provisioner.js');
const {
  createQwenLifecycle
} = require('./qwen_lifecycle.js');

const STOP_WORDS = new Set([
  'about', 'after', 'again', 'against', 'also', 'because', 'been', 'before', 'being', 'between', 'both',
  'concise', 'confirm', 'could', 'direct', 'directly', 'does', 'doing', 'during', 'each', 'from', 'further',
  'have', 'having', 'here', 'into', 'just', 'more', 'most', 'once', 'only', 'other', 'over', 'page', 'please',
  'read', 'reply', 'return', 'same', 'sentence', 'should', 'some', 'such', 'than', 'that', 'their', 'them',
  'then', 'there', 'these', 'they', 'this', 'those', 'through', 'under', 'until', 'very', 'what', 'when',
  'where', 'which', 'while', 'with', 'without', 'would', 'your',
  'last', 'night', 'today', 'tonight', 'yesterday', 'morning', 'evening', 'thoughts', 'thought', 'think',
  'shocked', 'accidentally', 'accidental', 'cared', 'care', 'lived', 'live', 'living', 'much', 'many',
  'really', 'feel', 'felt', 'feeling', 'went', 'wrong', 'things', 'thing', 'inspect', 'help', 'while',
  'the', 'and', 'for', 'from', 'your', 'own', 'look', 'making', 'scratch', 'phone'
]);

const QWEN_FAST_TRIP_CODES = ['EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH'];

const REEF_CANONICAL_ANCHORS = [
  'insulin', 'Humalog', 'Tresiba', 'gliclazide', 'GlucoRx', 'LibreLink', 'fibromyalgia',
  'POTS', 'Section', 'housing', 'Kitty', 'Maya', 'SurrealDB', 'OpenClaw', 'Jira',
  'LLM', 'mobile'
];

const REEF_NOT_QUARANTINED = '(quarantined IS NONE OR quarantined = false)';

const REEF_INDEX_STATEMENTS_V3 = [
  'DEFINE INDEX IF NOT EXISTS idx_facet_seq ON TABLE adhesive_token FIELDS facet, sequence;',
  'DEFINE INDEX IF NOT EXISTS idx_corr ON TABLE adhesive_token FIELDS correlationId;',
  'DEFINE INDEX IF NOT EXISTS idx_history_link ON TABLE adhesive_token FIELDS historyId;',
  'DEFINE INDEX IF NOT EXISTS idx_query_sha ON TABLE adhesive_token FIELDS querySha256;',
  'DEFINE INDEX IF NOT EXISTS idx_subject ON TABLE adhesive_token FIELDS subject;',
  'DEFINE INDEX IF NOT EXISTS idx_asset_keys ON TABLE adhesive_token FIELDS assetKeys;',
  'DEFINE ANALYZER IF NOT EXISTS reef_analyzer TOKENIZERS blank, class, camel, punct FILTERS lowercase, snowball(english);',
  'DEFINE INDEX IF NOT EXISTS idx_reef_ft ON TABLE adhesive_token FIELDS searchText FULLTEXT ANALYZER reef_analyzer BM25;'
].concat(REEF_D084_INDEX_STATEMENTS);

const REEF_FT_FALLBACK_V2 =
  'DEFINE INDEX IF NOT EXISTS idx_reef_ft ON TABLE adhesive_token FIELDS searchText SEARCH ANALYZER reef_analyzer BM25;';

const LLM_TIMEOUT_SCALE_THRESHOLD_TOKENS = 1536;
const MODEL_ID_RE = /^[a-zA-Z0-9._:/-]{1,120}$/;
const MODEL_PRESETS = {
  gemini: ['gemini-3.8-flash', 'gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash'],
  grok: ['grok-4.3', 'grok-4', 'grok-3', 'grok-3-mini'],
  qwen: ['qwen4-35b-a3b', 'Qwen3.8-27B'],
  grokImage: ['grok-imagine-image', 'grok-2-image-1212'],
  grokVideo: ['grok-imagine-video', 'grok-imagine-video-1.5']
};

function isValidModelId(raw) {
  return typeof raw === 'string' && MODEL_ID_RE.test(raw);
}

function readOptionalModelId(raw) {
  if (raw === undefined || raw === null) return '';
  const s = String(raw).trim();
  if (!s) return '';
  if (!isValidModelId(s)) {
    const err = new Error('invalid_model_id');
    err.code = 'invalid_model_id';
    throw err;
  }
  return s;
}

function resolveLegModelId(leg, spec, modelsMap, cfg) {
  const specModel = (spec && typeof spec === 'object') ? readOptionalModelId(spec.model) : '';
  if (specModel) return specModel;
  const mapped = modelsMap && typeof modelsMap === 'object' ? readOptionalModelId(modelsMap[leg]) : '';
  if (mapped) return mapped;
  if (leg === 'gemini') return cfg.geminiModel;
  if (leg === 'grok') return cfg.grokModel;
  if (leg === 'qwen') return cfg.qwenModel;
  return '';
}

function collectFanoutModelOverrides(parsed) {
  const models = {};
  if (parsed && parsed.models !== undefined && parsed.models !== null) {
    if (typeof parsed.models !== 'object' || Array.isArray(parsed.models)) {
      const err = new Error('invalid_model_id');
      err.code = 'invalid_model_id';
      throw err;
    }
    ['gemini', 'grok', 'qwen'].forEach(function (leg) {
      const checked = readOptionalModelId(parsed.models[leg]);
      if (checked) models[leg] = checked;
    });
  }
  const branches = parsed && parsed.branches;
  if (branches && typeof branches === 'object' && !Array.isArray(branches)) {
    Object.keys(branches).forEach(function (leg) {
      const spec = branches[leg];
      if (spec && typeof spec === 'object' && spec.model !== undefined) {
        readOptionalModelId(spec.model);
      }
    });
  }
  return models;
}

function buildHealthModels(cfg) {
  return {
    defaults: {
      gemini: cfg.geminiModel,
      grok: cfg.grokModel,
      qwen: cfg.qwenModel,
      grokImage: cfg.grokImageModel,
      grokVideo: cfg.grokVideoModel
    },
    presets: {
      gemini: MODEL_PRESETS.gemini.slice(),
      grok: MODEL_PRESETS.grok.slice(),
      qwen: MODEL_PRESETS.qwen.slice(),
      grokImage: MODEL_PRESETS.grokImage.slice(),
      grokVideo: MODEL_PRESETS.grokVideo.slice()
    }
  };
}

function sha256Hex(v) {
  return crypto.createHash('sha256').update(String(v || ''), 'utf8').digest('hex');
}

function timingSafeEqualStr(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) {
    crypto.timingSafeEqual(ab, ab);
    return false;
  }
  return crypto.timingSafeEqual(ab, bb);
}

function hmacSha256Hex(key, msg) {
  return crypto.createHmac('sha256', String(key || '')).update(String(msg || ''), 'utf8').digest('hex');
}

function isLoopbackAddress(addr) {
  const a = String(addr || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function parseCookieHeader(header) {
  const out = {};
  String(header || '').split(';').forEach(function (part) {
    const idx = part.indexOf('=');
    if (idx <= 0) return;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  });
  return out;
}

function normalisePath(pathname) {
  const raw = String(pathname || '/');
  if (raw.length > 1 && raw.charAt(raw.length - 1) === '/') return raw.slice(0, -1);
  return raw || '/';
}

function isArc01HtmlPath(cleanPath) {
  return normalisePath(cleanPath).toLowerCase() === '/arc01';
}

function isArc01ManifestPath(cleanPath) {
  return normalisePath(cleanPath).toLowerCase() === '/arc01/manifest.json';
}

function isLegacyConsolePath(cleanPath) {
  const p = normalisePath(cleanPath).toLowerCase();
  return p === '/console' || p.indexOf('/console/') === 0;
}

function consoleMountPrefix(originalPathname) {
  return /^\/abby-edge(\/|$)/i.test(String(originalPathname || '')) ? '/abby-edge' : '';
}

function localShapeFallback(rawInput) {
  const text = normalizeReefDomainTerms(String(rawInput || '').trim().replace(/\s+/g, ' '));
  const first = text.slice(0, 180) || 'Carry out the requested work.';
  return [
    'TL;DR:',
    first,
    'Scope: preserve the normalised request without adding unstated work.',
    '',
    'FACTS:',
    '- The request was cleaned of mobile typos and kept as one structured prompt.',
    '',
    'DIRECTIVES:',
    '- Carry out the normalised request exactly as stated.'
  ].join('\n');
}

function shapedOutputLooksCanonical(text) {
  const s = String(text || '');
  return s.indexOf('TL;DR:') !== -1 && s.indexOf('FACTS:') !== -1 && s.indexOf('DIRECTIVES:') !== -1;
}

function originIsAllowed(originHeader) {
  const origin = String(originHeader || '').trim();
  if (!origin) return false;
  if (origin === 'https://claw.codebabe.dev') return true;
  try {
    const u = new URL(origin);
    const host = String(u.hostname || '').toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch (e) {
    return false;
  }
}

function clampInt(raw, fallback, minVal, maxVal) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.trunc(n);
  if (rounded < minVal) return minVal;
  if (rounded > maxVal) return maxVal;
  return rounded;
}

function computeLlmTimeoutMs(maxTokens, baseTimeoutMs, maxTimeoutMs, ceilingTokens) {
  const base = Math.max(50, Number(baseTimeoutMs) || 30000);
  const cap = Math.max(base, Number(maxTimeoutMs) || 60000);
  if (maxTokens === null || maxTokens === undefined) {
    return cap;
  }
  const ceilTok = Math.max(LLM_TIMEOUT_SCALE_THRESHOLD_TOKENS + 1, Number(ceilingTokens) || 8192);
  if (!Number.isFinite(maxTokens) || maxTokens <= LLM_TIMEOUT_SCALE_THRESHOLD_TOKENS) {
    return base;
  }
  const ratio = Math.min(
    1,
    (maxTokens - LLM_TIMEOUT_SCALE_THRESHOLD_TOKENS) / (ceilTok - LLM_TIMEOUT_SCALE_THRESHOLD_TOKENS)
  );
  return Math.min(cap, base + Math.ceil(ratio * (cap - base)));
}

function sanitizeMediaPointers(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 16).map(function (m) {
    if (!m || typeof m !== 'object') return null;
    const driveUri = typeof m.driveUri === 'string' ? m.driveUri.slice(0, 512) : '';
    const hash = (typeof m.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(m.sha256))
      ? m.sha256.toLowerCase()
      : (m.rawBase64 ? sha256Hex(m.rawBase64) : '');
    if (!hash && !driveUri) return null;
    const out = {
      sha256: hash,
      driveUri: driveUri,
      mimeType: String(m.mimeType || 'application/octet-stream').slice(0, 120)
    };
    if (typeof m.fileId === 'string' && m.fileId) out.fileId = m.fileId.slice(0, 128);
    if (typeof m.relativePath === 'string' && m.relativePath) out.relativePath = m.relativePath.slice(0, 480);
    if (typeof m.sourceRoute === 'string' && m.sourceRoute) out.sourceRoute = m.sourceRoute.slice(0, 64);
    return out;
  }).filter(Boolean);
}

function extractGeminiTextParts(d) {
  const parts = d && d.candidates && d.candidates[0] && d.candidates[0].content && d.candidates[0].content.parts;
  if (!Array.isArray(parts)) return '';
  const nonThought = parts.filter(function (p) { return p && !p.thought && typeof p.text === 'string'; });
  const chosen = nonThought.length ? nonThought : parts;
  return chosen.map(function (p) { return (p && p.text) || ''; }).join('').trim();
}

function extractInteractionsText(d) {
  const src = d || {};
  if (typeof src.output_text === 'string' && src.output_text.trim()) return src.output_text.trim();
  if (typeof src.outputText === 'string' && src.outputText.trim()) return src.outputText.trim();
  const chunks = [];
  function takeText(node) {
    if (!node) return;
    if (typeof node === 'string') {
      if (node.trim()) chunks.push(node.trim());
      return;
    }
    if (typeof node.text === 'string' && node.text.trim()) chunks.push(node.text.trim());
    if (typeof node.output_text === 'string' && node.output_text.trim()) chunks.push(node.output_text.trim());
    if (Array.isArray(node.content)) node.content.forEach(takeText);
    if (Array.isArray(node.parts)) node.parts.forEach(takeText);
  }
  if (Array.isArray(src.outputs)) src.outputs.forEach(takeText);
  if (Array.isArray(src.steps)) {
    src.steps.forEach(function (step) {
      const kind = String((step && (step.type || step.kind)) || '');
      if (kind && kind !== 'model_output' && kind !== 'text' && kind !== 'decision') return;
      takeText(step);
    });
  }
  if (chunks.length) return chunks.join('\n').trim();
  return extractGeminiTextParts(src);
}

function extractInteractionsGrounding(d) {
  const src = d || {};
  const sources = [];
  const seen = {};
  function add(title, url) {
    const uri = String(url || '').trim();
    if (!uri) return;
    const key = uri.toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    sources.push({ title: String(title || uri), uri: uri, url: uri });
  }
  function channelOf(url) {
    try {
      const host = String(new URL(url).hostname || '').toLowerCase();
      if (host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com')) return 'x';
      if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) return 'tiktok';
      if (host === 'facebook.com' || host.endsWith('.facebook.com')) return 'facebook';
      return 'google';
    } catch (e) {
      return 'google';
    }
  }
  function addRich(title, url, snippet) {
    const uri = String(url || '').trim();
    if (!uri) return;
    const key = uri.toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    sources.push({
      channel: channelOf(uri),
      title: String(title || uri),
      uri: uri,
      url: uri,
      snippet: String(snippet || '').trim()
    });
  }
  function walk(node) {
    if (!node) return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (typeof node !== 'object') return;
    if (node.url || node.uri || node.link) addRich(node.title || node.name, node.url || node.uri || node.link, node.snippet || node.text);
    if (node.url_citation) walk(node.url_citation);
    if (Array.isArray(node.annotations)) node.annotations.forEach(walk);
    if (Array.isArray(node.content)) node.content.forEach(walk);
    if (Array.isArray(node.results)) node.results.forEach(walk);
  }
  (Array.isArray(src.steps) ? src.steps : []).forEach(function (step) {
    if (!step) return;
    const kind = String(step.type || step.kind || '');
    const results = step.results || step.google_search_result || step.googleSearchResult || step.google_search_call;
    (Array.isArray(results) ? results : []).forEach(function (item) {
      addRich(item && (item.title || item.name), item && (item.url || item.uri || item.link), item && (item.snippet || item.text));
    });
    if (kind.indexOf('google_search') !== -1 || kind.indexOf('url_citation') !== -1) walk(step);
    walk(step.annotations);
    walk(step.content);
  });
  walk(src.outputs);
  walk(src.annotations);
  return { groundingSources: sources, webSearchQueries: [] };
}

function resolveGeminiApiMode(parsed, cfg) {
  const raw = parsed && parsed.geminiApiMode !== undefined ? String(parsed.geminiApiMode).trim() : '';
  if (!raw) return (cfg && cfg.geminiApiMode) || 'generateContent';
  if (raw === 'interactions' || raw === 'generateContent') return raw;
  const err = new Error('invalid_gemini_api_mode');
  err.code = 'invalid_gemini_api_mode';
  throw err;
}

function stripTrailingMarkdownFence(text) {
  return String(text || '').replace(/\s*```+\s*$/g, '').trim();
}

function extractAntigravitySpec(text) {
  const raw = String(text || '');
  const marked = raw.match(/ANTIGRAVITY HANDOFF SPEC[:\s]*([\s\S]+)/i);
  if (marked && marked[1].trim()) return stripTrailingMarkdownFence(marked[1]).slice(0, 6000);
  return stripTrailingMarkdownFence(raw).slice(0, 6000);
}

function normalizeReefDomainTerms(text) {
  let out = String(text || '');
  const replacements = [
    [/\b(?:indulin|insuline|insuln|insullin)\b/gi, 'insulin'],
    [/\b(?:humalogue|humlog|humalig)\b/gi, 'Humalog'],
    [/\b(?:tresibe|tracide|tracea|tresba)\b/gi, 'Tresiba'],
    [/\b(?:glycide|glicazide)\b/gi, 'gliclazide'],
    [/\b(?:gluccorx|glucorx)\b/gi, 'GlucoRx'],
    [/\blibrilink\b/gi, 'LibreLink'],
    [/\b(?:fibromyalgya|fibromialgia)\b/gi, 'fibromyalgia'],
    [/\bladt\b/gi, 'last'],
    [/\bwgen\b/gi, 'when'],
    [/\baccidently\b/gi, 'accidentally'],
    [/\bdidnt\b/gi, 'did not'],
    [/\bdont\b/gi, 'do not'],
    [/\bimdpect\b/gi, 'inspect'],
    [/\bwebt\b/gi, 'went'],
    [/\bmibile\b/gi, 'mobile'],
    [/\brealidtic\b/gi, 'realistic'],
    [/\bthd\b/gi, 'the'],
    [/\byour going\b/gi, "you're going"],
    [/\byour a\b/gi, "you're a"],
    [/\bwhat request\b/gi, 'what requests'],
    [/\bwhats\b/gi, "what's"],
    [/\bcant\b/gi, 'cannot'],
    [/\bwont\b/gi, 'will not']
  ];
  replacements.forEach(function (pair) {
    out = out.replace(pair[0], pair[1]);
  });
  return out;
}

function extractSubjectFacts(queryText, branchListOrReply, explicitSubjects) {
  const cleanQuery = normalizeReefDomainTerms(queryText);
  const okReplyText = Array.isArray(branchListOrReply)
    ? branchListOrReply.filter(function (b) { return b && b.ok && typeof b.reply === 'string'; }).map(function (b) { return b.reply; }).join('\n')
    : String(branchListOrReply || '');
  const combined = [cleanQuery, okReplyText].filter(Boolean).join('\n');
  const sentences = combined.split(/[\n.!?]+/).map(function (s) { return s.trim(); }).filter(function (s) { return s.length > 8; });
  const subjects = [];
  const seen = new Set();

  function addSubj(raw) {
    const clean = String(raw || '').trim().replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9._/-]+$/g, '');
    const key = clean.toLowerCase();
    if (clean.length < 3 || STOP_WORDS.has(key) || seen.has(key)) return;
    seen.add(key);
    subjects.push(clean);
  }

  if (Array.isArray(explicitSubjects)) explicitSubjects.forEach(addSubj);

  REEF_CANONICAL_ANCHORS.forEach(function (anchor) {
    const re = new RegExp('\\b' + anchor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i');
    if (re.test(cleanQuery)) addSubj(anchor);
  });
  (cleanQuery.match(/\bGW-\d+\b/gi) || []).forEach(addSubj);
  (cleanQuery.match(/\bD-\d+\b/gi) || []).forEach(addSubj);
  (cleanQuery.match(/\b[A-Z][A-Za-z0-9._/-]{2,}(?:\s+[A-Z][A-Za-z0-9._/-]{2,}){0,2}\b/g) || []).forEach(addSubj);
  if (subjects.length < 6) {
    (cleanQuery.toLowerCase().match(/[a-z][a-z0-9_-]{3,}/g) || [])
      .filter(function (w) { return !STOP_WORDS.has(w); })
      .forEach(addSubj);
  }
  if (!subjects.length) subjects.push('general_turn');

  return subjects.slice(0, 6).map(function (subj) {
    const sLow = subj.toLowerCase();
    const rel = sentences.filter(function (line) { return line.toLowerCase().indexOf(sLow) !== -1; }).slice(0, 4);
    const scope = rel.length ? rel.join(' ') : combined.slice(0, 600);
    const counts = {};
    (scope.toLowerCase().match(/[a-z][a-z0-9_-]{3,}/g) || []).forEach(function (w) {
      if (!STOP_WORDS.has(w) && w !== sLow) counts[w] = (counts[w] || 0) + 1;
    });
    const keywords = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; }).slice(0, 8);
    const facts = (rel.length ? rel : sentences.slice(0, 2)).map(function (f) { return f.slice(0, 280); });
    return { subject: subj, keywords: keywords, facts: facts };
  });
}

function hostnameIsBlocked(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host === '::1' || host === '0.0.0.0') return true;
  if (host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === '127.0.0.1' || host.indexOf('127.') === 0) return true;
  if (host.indexOf('10.') === 0) return true;
  if (host.indexOf('192.168.') === 0) return true;
  if (host.indexOf('169.254.') === 0) return true;
  const m172 = host.match(/^172\.(\d+)\./);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function isBrowserSafetyBlocked(text) {
  const s = String(text || '');
  if (s.indexOf("Blocked by safety policy: {'decision': 'require_confirmation'") !== -1) return true;
  return s.indexOf('Blocked by safety policy') !== -1 && s.indexOf('require_confirmation') !== -1;
}

function resolveBrowserTargetUrl(spec, prompt) {
  const rawExplicit = (spec && typeof spec.start_url === 'string') ? spec.start_url.trim() : '';
  let candidate = rawExplicit;
  if (!candidate) {
    const urlMatch = String(prompt || '').match(/https:\/\/[^\s<>"')]+/i);
    candidate = urlMatch ? urlMatch[0] : '';
  }
  if (!candidate) return { action: 'skip', error: 'browser_skipped_no_target_url' };
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:') return { action: 'reject', error: 'browser_invalid_start_url' };
    if (parsed.username || parsed.password) return { action: 'reject', error: 'browser_invalid_start_url' };
    if (hostnameIsBlocked(parsed.hostname)) return { action: 'reject', error: 'browser_invalid_start_url' };
    return { action: 'use', url: parsed.toString() };
  } catch (e) {
    return { action: 'reject', error: 'browser_invalid_start_url' };
  }
}

function snapshotQwenCircuit(qwenCircuit, now) {
  const ts = now === undefined ? Date.now() : now;
  const open = ts < qwenCircuit.openUntil;
  return {
    open: open,
    state: open ? 'open' : (qwenCircuit.failures > 0 ? 'degraded' : 'closed'),
    failures: qwenCircuit.failures,
    lastError: qwenCircuit.lastError || null,
    retryAfterMs: open ? Math.max(0, qwenCircuit.openUntil - ts) : 0
  };
}

async function probeQwenHealth(healthUrl, modelsFallbackUrl, apiKey, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  const headers = { 'Accept': 'application/json, text/plain, */*' };
  if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;

  function failFromErr(e) {
    const isTo = Boolean(e && (e.name === 'TimeoutError' || e.name === 'AbortError'));
    const code = (e && e.cause && e.cause.code) || (e && e.code) || (isTo ? 'TIMEOUT' : 'UNREACHABLE');
    if (isTo) {
      return { ok: false, code: 'TIMEOUT', error: 'qwen_health_timeout_' + timeoutMs + 'ms' };
    }
    if (String(code) === 'ENOTFOUND' || String(code) === 'EAI_AGAIN') {
      return { ok: false, code: String(code), error: 'qwen_dns_unresolved_' + String(code) };
    }
    return { ok: false, code: String(code), error: 'qwen_health_' + String(code) };
  }

  async function fetchProbe(targetUrl) {
    let r;
    try {
      r = await fetch(targetUrl, { method: 'GET', headers: headers, signal: signal });
    } catch (e) {
      return failFromErr(e);
    }
    try {
      await r.text();
    } catch (e) {}
    return { ok: true, status: r.status };
  }

  let probed = await fetchProbe(healthUrl);
  if (!probed.ok) return probed;
  let status = probed.status;
  if (status === 404 && modelsFallbackUrl && modelsFallbackUrl !== healthUrl) {
    probed = await fetchProbe(modelsFallbackUrl);
    if (!probed.ok) return probed;
    status = probed.status;
  }
  if (status < 200 || status >= 300) {
    return { ok: false, code: 'HTTP_' + status, error: 'qwen_health_http_' + status };
  }
  return { ok: true, code: 'OK', error: null };
}

function rewriteUrlHost(rawUrl, ip) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    parsed.hostname = String(ip || '').trim();
    return parsed.toString();
  } catch (e) {
    return rawUrl;
  }
}

function buildConfig(env, overrides) {
  const e = env || process.env;
  const o = overrides || {};
  const surrealBind = o.surrealBind || e.SURREAL_BIND || '127.0.0.1:8000';
  const vllmBase = (o.vllmBaseUrl || e.VLLM_BASE_URL || 'http://colab-qwen-g4:8000/v1').replace(/\/+$/, '');
  const vllmParsed = new URL(vllmBase);
  const baseLlmTimeout = o.llmTimeoutMs || Number(e.ABBY_LLM_TIMEOUT_MS || 30000);
  const maxLlmTimeout = o.llmMaxTimeoutMs || Number(e.ABBY_LLM_MAX_TIMEOUT_MS || Math.max(baseLlmTimeout, 60000));
  return {
    host: o.host || '127.0.0.1',
    port: o.port !== undefined ? o.port : Number(e.ABBY_EDGE_PORT || 8790),
    gatewayUrl: o.gatewayUrl || e.OPENCLAW_GATEWAY_URL || 'http://127.0.0.1:18789/v1/chat/completions',
    vllmUrl: vllmBase + '/chat/completions',
    vllmHealthUrl: o.vllmHealthUrl || e.ABBY_QWEN_HEALTH_URL || (vllmParsed.origin + '/health'),
    vllmModelsUrl: vllmBase + '/models',
    vllmBaseUrl: vllmBase,
    qwenTailscaleIp: o.qwenTailscaleIp !== undefined ? o.qwenTailscaleIp : (e.ABBY_QWEN_TAILSCALE_IP || ''),
    qwenBackend: (function () {
      const raw = String(o.qwenBackend || e.QWEN_BACKEND || 'colab').trim().toLowerCase();
      return raw === 'gcp_spot' ? 'gcp_spot' : 'colab';
    })(),
    qwenAutoWake: o.qwenAutoWake !== undefined
      ? Boolean(o.qwenAutoWake)
      : !/^(0|false|no|off)$/i.test(String(e.QWEN_AUTOWAKE === undefined ? '1' : e.QWEN_AUTOWAKE)),
    tailscaleAuthKeyQwen: o.tailscaleAuthKeyQwen !== undefined ? o.tailscaleAuthKeyQwen : (e.TAILSCALE_AUTHKEY_QWEN || ''),
    qwenIdleTimeoutMs: o.qwenIdleTimeoutMs || Number(e.QWEN_IDLE_TIMEOUT_MS || 1800000),
    colabCliBin: o.colabCliBin || e.COLAB_CLI_BIN || 'colab',
    colabCliHome: o.colabCliHome !== undefined ? o.colabCliHome : (e.COLAB_CLI_HOME || '/var/lib/abby-edge/colab-home'),
    colabSessionName: o.colabSessionName || e.COLAB_SESSION_NAME || 'colab-qwen-g4',
    colabGpu: o.colabGpu || e.COLAB_GPU || 'G4',
    colabNewArgs: o.colabNewArgs !== undefined ? o.colabNewArgs : (e.COLAB_NEW_ARGS || ''),
    colabAuth: o.colabAuth || e.COLAB_AUTH || 'oauth2',
    qwenModelName: o.qwenModelName || e.QWEN_MODEL_NAME || e.ABBY_QWEN_MODEL || 'qwen4-35b-a3b',
    qwenHfModel: o.qwenHfModel || e.QWEN_HF_MODEL || '',
    qwenVllmPort: o.qwenVllmPort || Number(e.QWEN_VLLM_PORT || 8000),
    qwenTailscaleHostname: o.qwenTailscaleHostname || e.QWEN_TAILSCALE_HOSTNAME || 'colab-qwen-g4',
    qwenVllmExtraArgs: o.qwenVllmExtraArgs !== undefined ? o.qwenVllmExtraArgs : (e.QWEN_VLLM_EXTRA_ARGS || '--enable-prefix-caching'),
    qwenBootstrapScript: o.qwenBootstrapScript || e.QWEN_BOOTSTRAP_SCRIPT || '',
    qwenWakeTimeoutMs: o.qwenWakeTimeoutMs || Number(e.QWEN_WAKE_TIMEOUT_MS || 900000),
    qwenColabGpuFallbacks: o.qwenColabGpuFallbacks !== undefined ? o.qwenColabGpuFallbacks : (e.QWEN_COLAB_GPU_FALLBACKS || ''),
    qwenWakeFailCooldownMs: o.qwenWakeFailCooldownMs || Number(e.QWEN_WAKE_FAIL_COOLDOWN_MS || 300000),
    qwenBootstrapTimeoutMs: o.qwenBootstrapTimeoutMs || Number(e.QWEN_BOOTSTRAP_TIMEOUT_MS || 900000),
    qwenHealthPath: o.qwenHealthPath || e.QWEN_HEALTH_PATH || '/health',
    qwenInitialMode: o.qwenInitialMode || e.QWEN_INITIAL_MODE || 'qwen',
    qwenModeDaemonPort: o.qwenModeDaemonPort || Number(e.QWEN_MODE_DAEMON_PORT || 8792),
    qwenModeDaemonToken: o.qwenModeDaemonToken !== undefined
      ? o.qwenModeDaemonToken
      : (e.QWEN_MODE_DAEMON_TOKEN || e.GPU_MODE_DAEMON_TOKEN || ''),
    gpuModeDaemonToken: o.gpuModeDaemonToken !== undefined
      ? o.gpuModeDaemonToken
      : (e.GPU_MODE_DAEMON_TOKEN || e.QWEN_MODE_DAEMON_TOKEN || ''),
    qwenModeSwitchTimeoutMs: o.qwenModeSwitchTimeoutMs || Number(e.QWEN_MODE_SWITCH_TIMEOUT_MS || 900000),
    qwenModeDaemonScript: o.qwenModeDaemonScript || e.QWEN_MODE_DAEMON_SCRIPT || '',
    qwenG4Layout: (function () {
      const raw = String(o.qwenG4Layout !== undefined ? o.qwenG4Layout : (e.QWEN_G4_LAYOUT || 'coresident')).trim().toLowerCase();
      return raw === 'exclusive' ? 'exclusive' : 'coresident';
    })(),
    qwenAutoRewake: o.qwenAutoRewake !== undefined
      ? Boolean(o.qwenAutoRewake)
      : !/^(0|false|no|off)$/i.test(String(e.QWEN_AUTO_REWAKE === undefined ? 'true' : e.QWEN_AUTO_REWAKE)),
    qwenWatchdogIntervalMs: o.qwenWatchdogIntervalMs || Number(e.QWEN_WATCHDOG_INTERVAL_MS || 60000),
    qwenRewakeBackoffMs: o.qwenRewakeBackoffMs !== undefined ? o.qwenRewakeBackoffMs : (e.QWEN_REWAKE_BACKOFF_MS || ''),
    qwenStateDir: o.qwenStateDir !== undefined ? o.qwenStateDir : (e.ABBY_EDGE_STATE_DIR || '/var/lib/abby-edge'),
    qwenQuantization: o.qwenQuantization || e.QWEN_QUANTIZATION || 'fp8',
    hemmingwayQuantization: o.hemmingwayQuantization || e.HEMMINGWAY_QUANTIZATION || 'fp8',
    qwenMaxModelLen: o.qwenMaxModelLen || Number(e.QWEN_MAX_MODEL_LEN || 32768),
    hemmingwayMaxModelLen: o.hemmingwayMaxModelLen || Number(e.HEMMINGWAY_MAX_MODEL_LEN || 32768),
    qwenGpuMemFraction: o.qwenGpuMemFraction || Number(e.QWEN_GPU_MEM_FRACTION || 0.46),
    hemmingwayGpuMemFraction: o.hemmingwayGpuMemFraction || Number(e.HEMMINGWAY_GPU_MEM_FRACTION || 0.46),
    hemmingwayVllmPort: o.hemmingwayVllmPort || Number(e.HEMMINGWAY_VLLM_PORT || 8001),
    hemmingwayGcsUri: o.hemmingwayGcsUri !== undefined ? o.hemmingwayGcsUri : (e.HEMMINGWAY_GCS_URI || ''),
    qwenGcsUri: o.qwenGcsUri !== undefined ? o.qwenGcsUri : (e.QWEN_GCS_URI || ''),
    hemmingwayPrepullOnWake: o.hemmingwayPrepullOnWake !== undefined
      ? Boolean(o.hemmingwayPrepullOnWake)
      : !/^(0|false|no|off)$/i.test(String(e.HEMMINGWAY_PREPULL_ON_WAKE === undefined ? 'true' : e.HEMMINGWAY_PREPULL_ON_WAKE)),
    qwenExecFileFn: o.qwenExecFileFn || null,
    qwenFetch: o.qwenFetch || null,
    gcpSpotBackend: o.gcpSpotBackend || null,
    geminiBaseUrl: o.geminiBaseUrl || 'https://generativelanguage.googleapis.com/v1beta/models',
    geminiApiMode: (function () {
      const raw = String(o.geminiApiMode || e.ABBY_GEMINI_API_MODE || 'generateContent').trim();
      return raw === 'interactions' ? 'interactions' : 'generateContent';
    })(),
    geminiInteractionsUrl: o.geminiInteractionsUrl || e.ABBY_GEMINI_INTERACTIONS_URL || 'https://generativelanguage.googleapis.com/v1beta/interactions',
    antigravityUrl: o.antigravityUrl !== undefined ? o.antigravityUrl : (e.ABBY_ANTIGRAVITY_URL || ''),
    antigravityToken: o.antigravityToken !== undefined ? o.antigravityToken : (e.ABBY_ANTIGRAVITY_TOKEN || ''),
    antigravityTimeoutMs: o.antigravityTimeoutMs || Number(e.ABBY_ANTIGRAVITY_TIMEOUT_MS || 15000),
    prequeryProvider: o.prequeryProvider || e.ABBY_PREQUERY_PROVIDER || 'qwen',
    prequeryModel: o.prequeryModel || e.ABBY_PREQUERY_MODEL || 'gemini-2.5-flash-lite',
    prequeryGrokModel: o.prequeryGrokModel || e.ABBY_PREQUERY_GROK_MODEL || 'grok-3-mini',
    prequeryTimeoutMs: o.prequeryTimeoutMs || Number(e.ABBY_PREQUERY_TIMEOUT_MS || 5000),
    slicerTimeoutMs: o.slicerTimeoutMs || Number(e.ABBY_SLICER_TIMEOUT_MS || 4000),
    slicerActiveFactLimit: o.slicerActiveFactLimit || Number(e.ABBY_SLICER_ACTIVE_FACT_LIMIT || 500),
    slicerGeminiModel: o.slicerGeminiModel || e.ABBY_SLICER_GEMINI_MODEL || e.ABBY_PREQUERY_MODEL || 'gemini-2.5-flash-lite',
    slicerGrokModel: o.slicerGrokModel || e.ABBY_SLICER_GROK_MODEL || e.ABBY_PREQUERY_GROK_MODEL || 'grok-3-mini',
    hydratorTokenBudget: o.hydratorTokenBudget || Number(e.ABBY_HYDRATOR_TOKEN_BUDGET || 1200),
    promptBuilderGrokModel: o.promptBuilderGrokModel || e.ABBY_PROMPT_BUILDER_GROK_MODEL || 'grok-3-mini',
    promptBuilderGeminiModel: o.promptBuilderGeminiModel || e.ABBY_PROMPT_BUILDER_GEMINI_MODEL || 'gemini-2.5-flash-lite',
    promptBuilderGeminiFallbackModel: o.promptBuilderGeminiFallbackModel || e.ABBY_PROMPT_BUILDER_GEMINI_FALLBACK_MODEL || 'gemini-2.5-flash',
    promptBuilderTimeoutMs: o.promptBuilderTimeoutMs || Number(e.ABBY_PROMPT_BUILDER_TIMEOUT_MS || 30000),
    promptBuilderWebhookTimeoutMs: o.promptBuilderWebhookTimeoutMs || Number(e.ABBY_GROKBOT_WEBHOOK_TIMEOUT_MS || 8000),
    grokBotWebhookUrl: o.grokBotWebhookUrl !== undefined ? o.grokBotWebhookUrl : (e.ABBY_GROKBOT_WEBHOOK_URL || ''),
    grokBotWebhookToken: o.grokBotWebhookToken !== undefined ? o.grokBotWebhookToken : (e.ABBY_GROKBOT_WEBHOOK_TOKEN || ''),
    grokBotFetch: o.grokBotFetch || null,
    grokUrl: o.grokUrl || 'https://api.x.ai/v1/chat/completions',
    grokResponsesUrl: o.grokResponsesUrl || e.ABBY_GROK_RESPONSES_URL || (function () {
      const chatUrl = o.grokUrl || 'https://api.x.ai/v1/chat/completions';
      if (String(chatUrl).indexOf('/chat/completions') !== -1) {
        return String(chatUrl).replace('/chat/completions', '/responses');
      }
      return String(chatUrl).replace(/\/+$/, '') + '/responses';
    })(),
    queryPlanTimeoutMs: o.queryPlanTimeoutMs || Number(e.ABBY_QUERY_PLAN_TIMEOUT_MS || 2500),
    shapeMaxTokens: o.shapeMaxTokens || Number(e.ABBY_SHAPE_MAX_TOKENS || 4096),
    grokImageUrl: o.grokImageUrl || e.ABBY_GROK_IMAGE_URL || 'https://api.x.ai/v1/images/generations',
    qwenModel: o.qwenModel || e.ABBY_QWEN_MODEL || 'qwen4-35b-a3b',
    geminiModel: o.geminiModel || e.ABBY_GEMINI_MODEL || 'gemini-3.8-flash',
    grokModel: o.grokModel || e.ABBY_GROK_MODEL || 'grok-4.3',
    grokSearchMode: o.grokSearchMode || e.ABBY_GROK_SEARCH_MODE || 'auto',
    grokImageModel: o.grokImageModel || e.ABBY_GROK_IMAGE_MODEL || 'grok-imagine-image',
    grokImageTimeoutMs: o.grokImageTimeoutMs || Number(e.ABBY_GROK_IMAGE_TIMEOUT_MS || 60000),
    grokVideoModel: o.grokVideoModel || e.ABBY_GROK_VIDEO_MODEL || 'grok-imagine-video',
    grokVideoUrl: o.grokVideoUrl || e.ABBY_GROK_VIDEO_URL || 'https://api.x.ai/v1/videos/generations',
    grokVideoStatusUrl: o.grokVideoStatusUrl || e.ABBY_GROK_VIDEO_STATUS_URL || 'https://api.x.ai/v1/videos',
    grokVideoConfigFile: o.grokVideoConfigFile !== undefined
      ? o.grokVideoConfigFile
      : (e.ABBY_GROK_VIDEO_CONFIG_FILE || '/var/lib/abby-reef/grok-video-config.json'),
    grokVideoTimeoutMs: o.grokVideoTimeoutMs || Number(e.ABBY_GROK_VIDEO_TIMEOUT_MS || 60000),
    comfyRenderUrl: o.comfyRenderUrl !== undefined ? o.comfyRenderUrl : (e.COMFY_RENDER_URL || ''),
    hemmingwayVllmUrl: o.hemmingwayVllmUrl !== undefined
      ? o.hemmingwayVllmUrl
      : (e.HEMMINGWAY_VLLM_URL || 'http://colab-qwen-g4:8001/v1/chat/completions'),
    hemmingwayHealthUrl: o.hemmingwayHealthUrl !== undefined
      ? o.hemmingwayHealthUrl
      : (e.HEMMINGWAY_HEALTH_URL || (function () {
        try {
          const chatUrl = o.hemmingwayVllmUrl !== undefined
            ? o.hemmingwayVllmUrl
            : (e.HEMMINGWAY_VLLM_URL || 'http://colab-qwen-g4:8001/v1/chat/completions');
          if (!chatUrl) return '';
          return new URL(chatUrl).origin + '/health';
        } catch (err) {
          return '';
        }
      })()),
    hemmingwayApiKey: o.hemmingwayApiKey !== undefined
      ? o.hemmingwayApiKey
      : (e.HEMMINGWAY_VLLM_API_KEY || ''),
    gpuModeDaemonUrl: o.gpuModeDaemonUrl !== undefined
      ? o.gpuModeDaemonUrl
      : (e.HEMMINGWAY_GPU_MODE_URL || ''),
    gemmaVllmUrl: o.gemmaVllmUrl !== undefined ? o.gemmaVllmUrl : (e.GEMMA_VLLM_URL || ''),
    gemmaApiKey: o.gemmaApiKey !== undefined ? o.gemmaApiKey : (e.GEMMA_VLLM_API_KEY || ''),
    hemmingwayTimeoutMs: o.hemmingwayTimeoutMs || Number(e.HEMMINGWAY_TIMEOUT_MS || 180000),
    hemmingwayMaxTokens: o.hemmingwayMaxTokens || Number(e.HEMMINGWAY_MAX_TOKENS || 32768),
    gpuFetch: o.gpuFetch || null,
    promptAssistTimeoutMs: o.promptAssistTimeoutMs || Number(e.ABBY_PROMPT_ASSIST_TIMEOUT_MS || 30000),
    gcpProject: o.gcpProject || e.ABBY_GCP_PROJECT || 'heroic-grove-515423-t1',
    gcpZone: o.gcpZone || e.ABBY_GCP_ZONE || 'europe-west1-b',
    gcpVmName: o.gcpVmName || e.ABBY_GCP_VM_NAME || 'comfy-render-1',
    gcpMetadataTokenUrl: o.gcpMetadataTokenUrl || e.ABBY_GCP_METADATA_TOKEN_URL || 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
    gcpComputeBase: o.gcpComputeBase || e.ABBY_GCP_COMPUTE_BASE || 'https://compute.googleapis.com/compute/v1',
    gpuIdleCooldownMs: o.gpuIdleCooldownMs || Number(e.ABBY_GPU_IDLE_COOLDOWN_MS || 900000),
    gpuWakeTimeoutMs: o.gpuWakeTimeoutMs || Number(e.ABBY_GPU_WAKE_TIMEOUT_MS || 180000),
    gpuWakePollMs: o.gpuWakePollMs || Number(e.ABBY_GPU_WAKE_POLL_MS || 2000),
    gpuIdlePollMs: o.gpuIdlePollMs || Number(e.ABBY_GPU_IDLE_POLL_MS || 15000),
    gcpTimeoutMs: o.gcpTimeoutMs || Number(e.ABBY_GCP_TIMEOUT_MS || 4000),
    comfyFallbackZones: o.comfyFallbackZones !== undefined
      ? o.comfyFallbackZones
      : (e.COMFY_FALLBACK_ZONES || 'europe-west1-d,europe-west1-c,europe-west1-b,europe-west2-b,europe-west2-c,europe-north1-a,europe-north1-b,europe-north1-c,europe-west8-b,europe-west8-c,europe-west10-b'),
    comfyAllowOndemandFallback: o.comfyAllowOndemandFallback !== undefined
      ? o.comfyAllowOndemandFallback
      : (e.COMFY_ALLOW_ONDEMAND_FALLBACK === undefined || e.COMFY_ALLOW_ONDEMAND_FALLBACK === ''
        ? true
        : !/^(false|0|no|off)$/i.test(String(e.COMFY_ALLOW_ONDEMAND_FALLBACK).trim())),
    comfyGoldenSnapshotPrefix: o.comfyGoldenSnapshotPrefix || e.COMFY_GOLDEN_SNAPSHOT_PREFIX || 'comfy-render-golden-snap',
    comfyNetwork: o.comfyNetwork || e.COMFY_NETWORK || 'global/networks/default',
    comfySubnetName: o.comfySubnetName !== undefined ? o.comfySubnetName : (e.COMFY_SUBNET_NAME || ''),
    gpuRuntimeStateFile: o.gpuRuntimeStateFile !== undefined
      ? o.gpuRuntimeStateFile
      : (e.ABBY_GPU_RUNTIME_STATE_FILE || ''),
    gcpFetch: o.gcpFetch || null,
    networkStatusCacheMs: o.networkStatusCacheMs || Number(e.ABBY_NETWORK_STATUS_CACHE_MS || 20000),
    surrealCachePort: o.surrealCachePort || Number(e.ABBY_SURREAL_CACHE_PORT || 8811),
    surrealHistoryPort: o.surrealHistoryPort || Number(e.ABBY_SURREAL_HISTORY_PORT || 8812),
    surrealHealthUrl: o.surrealHealthUrl || e.ABBY_SURREAL_HEALTH_URL || 'http://127.0.0.1:8000/health',
    caddyHealthUrl: o.caddyHealthUrl || e.ABBY_CADDY_HEALTH_URL || 'http://127.0.0.1:2019/config/',
    tailscaleStatusFn: o.tailscaleStatusFn || null,
    networkExecFileFn: o.networkExecFileFn || null,
    networkPingFn: o.networkPingFn || null,
    networkTcpProbeFn: o.networkTcpProbeFn || null,
    maxRenderBody: o.maxRenderBody || (16 * 1024 * 1024),
    surrealRpcUrl: o.surrealRpcUrl || ('http://' + surrealBind + '/rpc'),
    surrealNs: o.surrealNs || 'abby_reef',
    surrealDb: o.surrealDb || 'reef',
    sessionKey: 'agent:main:abbyreef',
    maxQuery: 8000,
    maxBody: 65536,
    maxWorkflowBody: o.maxWorkflowBody || 131072,
    maxAssetHttpBody: o.maxAssetHttpBody || (36 * 1024 * 1024),
    maxAssetBytes: o.maxAssetBytes || Number(e.ABBY_DRIVE_MAX_BYTES || (25 * 1024 * 1024)),
    maxCrChars: o.maxCrChars || 48000,
    maxRequirementChars: o.maxRequirementChars || 24000,
    workflowGeminiReviewMaxTokens: o.workflowGeminiReviewMaxTokens || Number(e.ABBY_WF_GEMINI_MAX_TOKENS || 8192),
    workflowStage1TimeoutMs: o.workflowStage1TimeoutMs || Number(e.ABBY_WF_STAGE1_MS || 60000),
    workflowStage2TimeoutMs: o.workflowStage2TimeoutMs || Number(e.ABBY_WF_STAGE2_MS || 180000),
    workflowStage3TimeoutMs: o.workflowStage3TimeoutMs || Number(e.ABBY_WF_STAGE3_MS || 60000),
    maxInflight: o.maxInflight || Number(e.ABBY_MAX_INFLIGHT || 8),
    maxSseClients: o.maxSseClients || Number(e.ABBY_MAX_SSE || 4),
    sseHeartbeatMs: o.sseHeartbeatMs || Number(e.ABBY_SSE_HEARTBEAT_MS || 20000),
    sseTcpKeepAliveMs: o.sseTcpKeepAliveMs || Number(e.ABBY_SSE_KEEPALIVE_MS || 15000),
    llmTimeoutMs: baseLlmTimeout,
    llmMaxTimeoutMs: Math.max(baseLlmTimeout, maxLlmTimeout),
    browserTimeoutMs: o.browserTimeoutMs || Number(e.ABBY_BROWSER_TIMEOUT_MS || 25000),
    fanoutTotalTimeoutMs: o.fanoutTotalTimeoutMs || Number(e.ABBY_FANOUT_TOTAL_TIMEOUT_MS || 480000),
    openWebFetchImpl: o.openWebFetchImpl || null,
    gatewayTimeoutMs: o.gatewayTimeoutMs || Number(e.OPENCLAW_GATEWAY_TIMEOUT_MS || 45000),
    surrealTimeoutMs: o.surrealTimeoutMs || 5000,
    driveTimeoutMs: o.driveTimeoutMs || Number(e.ABBY_DRIVE_TIMEOUT_MS || 30000),
    shapeTimeoutMs: o.shapeTimeoutMs || Number(e.ABBY_SHAPE_TIMEOUT_MS || 6000),
    sessionTtlSec: o.sessionTtlSec || 2592000,
    sessionSlideAfterSec: o.sessionSlideAfterSec || 86400,
    sessionFailMax: o.sessionFailMax || 5,
    sessionFailWindowMs: o.sessionFailWindowMs || 60000,
    consolePinHash: String(o.consolePinHash !== undefined ? o.consolePinHash : (e.ABBY_CONSOLE_PIN_HASH || '')).trim(),
    pinFailMax: o.pinFailMax || 5,
    pinFailWindowMs: o.pinFailWindowMs || 900000,
    passkeysFile: o.passkeysFile !== undefined ? o.passkeysFile : (e.ABBY_PASSKEYS_FILE || '/etc/abby-reef/passkeys.json'),
    webauthnRpId: o.webauthnRpId || e.ABBY_WEBAUTHN_RP_ID || 'claw.codebabe.dev',
    webauthnOrigin: o.webauthnOrigin || e.ABBY_WEBAUTHN_ORIGIN || 'https://claw.codebabe.dev',
    qwenConnectTimeoutMs: o.qwenConnectTimeoutMs || Number(e.ABBY_QWEN_CONNECT_MS || 2500),
    qwenReadyProbeTimeoutMs: o.qwenReadyProbeTimeoutMs || Number(e.ABBY_QWEN_READY_PROBE_MS || 1500),
    qwenReadyCacheMs: o.qwenReadyCacheMs || Number(e.ABBY_QWEN_READY_CACHE_MS || 30000),
    qwenCbThreshold: o.qwenCbThreshold || Number(e.ABBY_QWEN_CB_THRESHOLD || 2),
    qwenCbCooldownMs: o.qwenCbCooldownMs || Number(e.ABBY_QWEN_CB_COOLDOWN_MS || 60000),
    defaultMaxTokens: clampInt(o.defaultMaxTokens || e.ABBY_DEFAULT_MAX_TOKENS, 4096, 64, 8192),
    maxTokensCeiling: clampInt(o.maxTokensCeiling || e.ABBY_MAX_TOKENS_CEILING, 8192, 256, 32768),
    chatSystemPrompt: o.chatSystemPrompt !== undefined ? o.chatSystemPrompt : loadChatSystemPrompt(e),
    grokCharCap: 600000,
    clientToken: o.clientToken !== undefined ? o.clientToken : (e.ABBY_EDGE_TOKEN || ''),
    gatewayToken: o.gatewayToken !== undefined ? o.gatewayToken : (e.OPENCLAW_GATEWAY_TOKEN || ''),
    vllmKey: o.vllmKey !== undefined ? o.vllmKey : (e.VLLM_API_KEY || ''),
    geminiKey: o.geminiKey !== undefined ? o.geminiKey : (e.GEMINI_API_KEY || ''),
    xaiKey: o.xaiKey !== undefined ? o.xaiKey : (e.XAI_API_KEY || ''),
    browserUrl: o.browserUrl !== undefined ? o.browserUrl : (e.BROWSER_AGENT_URL || ''),
    browserToken: o.browserToken !== undefined ? o.browserToken : (e.AGENT_ACCESS_TOKEN || ''),
    surrealUser: o.surrealUser !== undefined ? o.surrealUser : (e.SURREAL_USER || 'root'),
    surrealPass: o.surrealPass !== undefined ? o.surrealPass : (e.SURREAL_PASS || ''),
    driveRootFolderName: o.driveRootFolderName || e.ABBY_DRIVE_ROOT_FOLDER || 'Abby Reef — Assets',
    driveRootFolderId: o.driveRootFolderId !== undefined ? o.driveRootFolderId : (e.ABBY_DRIVE_ROOT_FOLDER_ID || ''),
    driveRootFolderIdCacheFile: o.driveRootFolderIdCacheFile !== undefined
      ? o.driveRootFolderIdCacheFile
      : (e.ABBY_DRIVE_ROOT_ID_FILE || '/etc/abby-reef/drive-root-folder.id'),
    driveClientId: o.driveClientId !== undefined ? o.driveClientId : (e.ABBY_DRIVE_CLIENT_ID || ''),
    driveClientSecret: o.driveClientSecret !== undefined ? o.driveClientSecret : (e.ABBY_DRIVE_CLIENT_SECRET || ''),
    driveRefreshToken: o.driveRefreshToken !== undefined ? o.driveRefreshToken : (e.ABBY_DRIVE_REFRESH_TOKEN || ''),
    driveTokenUrl: o.driveTokenUrl || e.ABBY_DRIVE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
    driveApiBaseUrl: o.driveApiBaseUrl || e.ABBY_DRIVE_API_BASE_URL || 'https://www.googleapis.com/drive/v3',
    driveUploadBaseUrl: o.driveUploadBaseUrl || e.ABBY_DRIVE_UPLOAD_BASE_URL || 'https://www.googleapis.com/upload/drive/v3',
    driveStorageAdapter: o.driveStorageAdapter || null,
    jiraBaseUrl: (function () {
      const raw = o.jiraBaseUrl !== undefined ? o.jiraBaseUrl : (e.JIRA_BASE_URL || '');
      const checked = validateJiraBaseUrl(raw);
      return checked.ok ? checked.url : '';
    })(),
    jiraBaseUrlError: (function () {
      const raw = o.jiraBaseUrl !== undefined ? o.jiraBaseUrl : (e.JIRA_BASE_URL || '');
      const checked = validateJiraBaseUrl(raw);
      return checked.ok ? '' : (checked.error || 'jira_base_url_invalid');
    })(),
    jiraEmail: o.jiraEmail !== undefined ? o.jiraEmail : (e.JIRA_EMAIL || ''),
    jiraApiToken: o.jiraApiToken !== undefined ? o.jiraApiToken : (e.JIRA_API_TOKEN || ''),
    jiraAllowedProjects: parseAllowedProjects(
      o.jiraAllowedProjects !== undefined ? o.jiraAllowedProjects : (e.JIRA_ALLOWED_PROJECTS || 'AR')
    ),
    jiraTimeoutMs: o.jiraTimeoutMs || Number(e.ABBY_JIRA_TIMEOUT_MS || 15000),
    jiraFetch: o.jiraFetch || null,
    nowFn: o.nowFn || Date.now,
    quietLogs: Boolean(o.quietLogs),
    reefRawIntakeV2Enabled: o.reefRawIntakeV2Enabled !== undefined
      ? Boolean(o.reefRawIntakeV2Enabled)
      : isRawIntakeV2Enabled(e.REEF_RAW_INTAKE_V2_ENABLED),
    queryAuditLogPath: o.queryAuditLogPath !== undefined
      ? o.queryAuditLogPath
      : (e.ABBY_QUERY_AUDIT_DB || '/var/lib/abby-reef/query-audit.sqlite')
  };
}

const GROK_HTTP_ERROR_SNIPPET_MAX = 200;
const GROK_HTTP_SECRET_PATTERNS = [
  /AIza[0-9A-Za-z_-]{20,}/g,
  /xai-[0-9A-Za-z_-]{16,}/g,
  /\bsk-(?!test-)[0-9A-Za-z_-]{20,}/g,
  /ya29\.[0-9A-Za-z._-]{20,}/g,
  /\bgh[pousr]_[0-9A-Za-z]{20,}/g,
  /Bearer\s+[A-Za-z0-9._\-]+/gi
];

function buildGrokSearchTools() {
  return [
    { type: 'x_search' },
    { type: 'web_search' }
  ];
}

function sanitizeGrokHttpErrorSnippet(raw) {
  let out = String(raw || '').replace(/[\u0000-\u001F\u007F]/g, ' ');
  GROK_HTTP_SECRET_PATTERNS.forEach(function (re) {
    out = out.replace(re, '[redacted]');
  });
  out = out.replace(/\s+/g, ' ').trim();
  if (out.length > GROK_HTTP_ERROR_SNIPPET_MAX) out = out.slice(0, GROK_HTTP_ERROR_SNIPPET_MAX);
  return out;
}

async function grokHttpError(response) {
  let snippet = '';
  try {
    snippet = sanitizeGrokHttpErrorSnippet(await response.text());
  } catch (e) {
    snippet = '';
  }
  return new Error(snippet ? ('grok_http_' + response.status + ':' + snippet) : ('grok_http_' + response.status));
}

function buildGeminiLiveSearchGroundingInstruction(queryPlan, fallbackQuery) {
  const plan = queryPlan || {};
  const crafted = plan.craftedQueries || {};
  const googleQueries = Array.isArray(crafted.google) ? crafted.google.filter(Boolean) : [];
  const tiktokQueries = Array.isArray(crafted.tiktok) ? crafted.tiktok.filter(Boolean) : [];
  const facebookQueries = Array.isArray(crafted.facebook) ? crafted.facebook.filter(Boolean) : [];
  const lines = [
    'LIVE GOOGLE SEARCH GROUNDING: Run live Google Search now to verify current facts. Do not answer from parametric memory alone. Ground this response with real web sources and cite the URLs you used.',
    'spellCorrectedQuery: ' + String(plan.spellCorrectedQuery || fallbackQuery || ''),
    'craftedQueries.google: ' + googleQueries.join(' | ')
  ];
  if (tiktokQueries.length) lines.push('craftedQueries.tiktok: ' + tiktokQueries.join(' | '));
  if (facebookQueries.length) lines.push('craftedQueries.facebook: ' + facebookQueries.join(' | '));
  return lines.join('\n');
}

function researchUserPromptFromPlan(queryPlan, query) {
  return (queryPlan && queryPlan.spellCorrectedQuery) ? queryPlan.spellCorrectedQuery : query;
}

function createEdgeApp(overrides) {
  const cfg = buildConfig(process.env, overrides);
  let inFlight = 0;
  let sseInFlight = 0;
  let eventSeq = 0;
  const sseClients = new Set();
  const qwenCircuit = { failures: 0, openUntil: 0, lastError: '' };
  let qwenLifecycle = null;

  function applyQwenTailscaleTarget(ip) {
    const host = String(ip || '').trim() || String(cfg.qwenTailscaleHostname || 'colab-qwen-g4');
    const port = Number(cfg.qwenVllmPort) > 0 ? Number(cfg.qwenVllmPort) : 8000;
    const hemmingwayPort = Number(cfg.hemmingwayVllmPort) > 0 ? Number(cfg.hemmingwayVllmPort) : 8001;
    const modePort = Number(cfg.qwenModeDaemonPort) > 0 ? Number(cfg.qwenModeDaemonPort) : 8792;
    cfg.qwenTailscaleIp = String(ip || '').trim();
    cfg.vllmBaseUrl = 'http://' + host + ':' + port + '/v1';
    cfg.vllmUrl = cfg.vllmBaseUrl + '/chat/completions';
    cfg.vllmHealthUrl = 'http://' + host + ':' + port + '/health';
    cfg.vllmModelsUrl = cfg.vllmBaseUrl + '/models';
    cfg.qwenModeDaemonUrl = 'http://' + host + ':' + modePort;
    function managedHost(raw) {
      try {
        const parsed = new URL(String(raw || ''));
        const name = String(parsed.hostname || '').toLowerCase();
        return !name || name === 'colab-qwen-g4' || name.indexOf('comfy-render-1') === 0;
      } catch (e) {
        return true;
      }
    }
    if (managedHost(cfg.hemmingwayVllmUrl)) {
      cfg.hemmingwayVllmUrl = 'http://' + host + ':' + hemmingwayPort + '/v1/chat/completions';
    }
    if (managedHost(cfg.hemmingwayHealthUrl)) {
      cfg.hemmingwayHealthUrl = 'http://' + host + ':' + hemmingwayPort + '/health';
    }
  }

  function resetQwenCircuit() {
    const prev = qwenCircuitFingerprint();
    qwenCircuit.failures = 0;
    qwenCircuit.openUntil = 0;
    qwenCircuit.lastError = '';
    broadcastQwenCircuitIfChanged(prev);
  }
  const chatSessions = createChatSessionStore();

  function logLine(status, correlationId, startedAt, extra) {
    if (cfg.quietLogs) return;
    console.log(JSON.stringify(Object.assign({
      ts: new Date(cfg.nowFn()).toISOString(),
      correlationId: correlationId || '',
      status: status,
      durationMs: cfg.nowFn() - startedAt
    }, extra || {})));
  }

  function sendJson(res, status, obj, correlationId, startedAt, extra) {
    const body = JSON.stringify(obj);
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store'
    };
    if (correlationId) headers['X-Correlation-Id'] = correlationId;
    res.writeHead(status, headers);
    res.end(body);
    logLine(status, correlationId, startedAt, extra);
  }

  const sessionFailByIp = new Map();
  const pinRateLimiter = createPinRateLimiter({
    maxAttempts: cfg.pinFailMax,
    windowMs: cfg.pinFailWindowMs,
    nowFn: cfg.nowFn
  });

  function bearerAuthorised(req) {
    if (!cfg.clientToken) return false;
    const h = req.headers.authorization || '';
    if (h.indexOf('Bearer ') !== 0) return false;
    return timingSafeEqualStr(h.slice(7), cfg.clientToken);
  }

  function mintConsoleSessionValue() {
    const ts = Math.floor(cfg.nowFn() / 1000);
    const mac = hmacSha256Hex(cfg.clientToken, 'abby-console-v1|' + ts);
    return String(ts) + '.' + mac;
  }

  function verifyConsoleSessionValue(raw) {
    if (!cfg.clientToken) return false;
    const s = String(raw || '');
    const dot = s.indexOf('.');
    if (dot <= 0) return false;
    const tsStr = s.slice(0, dot);
    const mac = s.slice(dot + 1);
    if (!/^\d{1,12}$/.test(tsStr) || !/^[a-f0-9]{64}$/i.test(mac)) return false;
    const ts = Number(tsStr);
    const nowSec = Math.floor(cfg.nowFn() / 1000);
    if (ts > nowSec + 60) return false;
    if ((nowSec - ts) > cfg.sessionTtlSec) return false;
    const expected = hmacSha256Hex(cfg.clientToken, 'abby-console-v1|' + tsStr);
    return timingSafeEqualStr(mac.toLowerCase(), expected);
  }

  function cookieAuthorised(req) {
    const cookies = parseCookieHeader(req.headers.cookie);
    return verifyConsoleSessionValue(cookies.abby_session);
  }

  function requestIsHttps(req) {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (proto === 'https') return true;
    const host = String(req.headers.host || '').toLowerCase();
    return host.indexOf('claw.codebabe.dev') !== -1;
  }

  function shouldSetSecureCookie(req) {
    if (requestIsHttps(req)) return true;
    const remote = req.socket && req.socket.remoteAddress;
    return !isLoopbackAddress(remote);
  }

  function buildSessionCookie(req, value, maxAge) {
    const parts = [
      'abby_session=' + value,
      'HttpOnly',
      'SameSite=Lax',
      'Path=/',
      'Max-Age=' + String(maxAge)
    ];
    if (shouldSetSecureCookie(req)) parts.splice(2, 0, 'Secure');
    return parts.join('; ');
  }

  function clientIp(req) {
    const sock = (req.socket && req.socket.remoteAddress) || '';
    if (isLoopbackAddress(sock)) {
      const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (xff) return xff;
    }
    return sock || 'unknown';
  }

  function sessionRateLimited(ip) {
    const rec = sessionFailByIp.get(ip);
    if (!rec) return false;
    if ((cfg.nowFn() - rec.windowStart) >= cfg.sessionFailWindowMs) {
      sessionFailByIp.delete(ip);
      return false;
    }
    return rec.count >= cfg.sessionFailMax;
  }

  function recordSessionFailure(ip) {
    const now = cfg.nowFn();
    let rec = sessionFailByIp.get(ip);
    if (!rec || (now - rec.windowStart) >= cfg.sessionFailWindowMs) {
      rec = { count: 0, windowStart: now };
    }
    rec.count += 1;
    sessionFailByIp.set(ip, rec);
    return rec.count;
  }

  function clearSessionFailures(ip) {
    sessionFailByIp.delete(ip);
  }

  function authoriseRequest(req, mutating) {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.length) {
      if (bearerAuthorised(req)) return { ok: true, mode: 'bearer' };
      return { ok: false, status: 401, error: 'unauthorized' };
    }
    if (!cookieAuthorised(req)) return { ok: false, status: 401, error: 'unauthorized' };
    if (mutating) {
      const csrf = String(req.headers['x-abby-csrf'] || '');
      if (csrf !== '1' || !originIsAllowed(req.headers.origin)) {
        return { ok: false, status: 403, error: 'csrf_rejected' };
      }
    }
    return { ok: true, mode: 'cookie' };
  }

  function authorised(req) {
    return authoriseRequest(req, false).ok;
  }

  const passkeyAuth = createPasskeyAuth({
    filePath: cfg.passkeysFile,
    nowFn: cfg.nowFn
  });

  function requestHostName(req) {
    const host = String(req.headers.host || '').split(',')[0].trim().toLowerCase();
    if (!host) return '';
    if (host.charAt(0) === '[') {
      const end = host.indexOf(']');
      return end === -1 ? host : host.slice(1, end);
    }
    return host.split(':')[0];
  }

  function isLocalWebAuthnHost(host) {
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  }

  function resolveWebAuthnRpId(req) {
    const host = requestHostName(req);
    if (isLocalWebAuthnHost(host)) return host;
    return cfg.webauthnRpId;
  }

  function resolveWebAuthnOrigin(req) {
    const hostHeader = String(req.headers.host || '').trim();
    const host = requestHostName(req);
    if (isLocalWebAuthnHost(host) && hostHeader) {
      const proto = requestIsHttps(req) ? 'https' : 'http';
      return proto + '://' + hostHeader;
    }
    return cfg.webauthnOrigin;
  }

  function sessionTimestamp(raw) {
    const s = String(raw || '');
    const dot = s.indexOf('.');
    if (dot <= 0) return 0;
    const ts = Number(s.slice(0, dot));
    return Number.isFinite(ts) ? ts : 0;
  }

  function shouldSlideSession(req, cleanPath) {
    if (cleanPath === '/v1/console/logout' || cleanPath === '/v1/auth/passkey/login/verify') return false;
    const cookies = parseCookieHeader(req.headers.cookie);
    if (!verifyConsoleSessionValue(cookies.abby_session)) return false;
    if (isArc01HtmlPath(cleanPath) || cleanPath === '/v1/auth/passkey/status' || cleanPath === '/fanout' || cleanPath === '/v1/fanout') {
      return true;
    }
    const ts = sessionTimestamp(cookies.abby_session);
    const nowSec = Math.floor(cfg.nowFn() / 1000);
    const remaining = cfg.sessionTtlSec - (nowSec - ts);
    return remaining < (cfg.sessionTtlSec - cfg.sessionSlideAfterSec);
  }

  function installSlidingSessionCookie(req, res, cleanPath) {
    if (!shouldSlideSession(req, cleanPath)) return;
    const cookie = buildSessionCookie(req, mintConsoleSessionValue(), cfg.sessionTtlSec);
    const originalWriteHead = res.writeHead;
    res.writeHead = function () {
      const args = Array.prototype.slice.call(arguments);
      let headers = null;
      let headerIdx = -1;
      if (args.length >= 2 && args[1] && typeof args[1] === 'object' && !Array.isArray(args[1])) {
        headers = Object.assign({}, args[1]);
        headerIdx = 1;
      } else if (args.length >= 3 && args[2] && typeof args[2] === 'object') {
        headers = Object.assign({}, args[2]);
        headerIdx = 2;
      } else {
        headers = {};
        args.push(headers);
        headerIdx = args.length - 1;
      }
      if (!headers['Set-Cookie'] && !headers['set-cookie']) headers['Set-Cookie'] = cookie;
      args[headerIdx] = headers;
      return originalWriteHead.apply(res, args);
    };
  }

  function sendPasskeyError(res, err, startedAt, route) {
    const status = (err && err.httpStatus) || 400;
    const code = (err && (err.code || err.message)) || 'passkey_error';
    sendJson(res, status, { ok: false, error: code }, '', startedAt, { route: route, error: code });
  }

  function readJsonBody(req, bodyLimit) {
    return new Promise(function (resolve) {
      const chunks = [];
      let tooLarge = false;
      let received = 0;
      req.on('data', function (chunk) {
        received += chunk.length;
        if (received > bodyLimit) {
          tooLarge = true;
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', function () {
        if (tooLarge) {
          resolve({ ok: false, status: 413, error: 'body_too_large', maxBytes: bodyLimit });
          return;
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          resolve({ ok: true, parsed: parsed });
        } catch (e) {
          resolve({ ok: false, status: 400, error: 'invalid_json' });
        }
      });
      req.on('error', function () {
        resolve({ ok: false, status: 400, error: 'invalid_json' });
      });
    });
  }

  function sendConsoleHtml(req, res, originalPathname, startedAt) {
    const prefix = consoleMountPrefix(originalPathname);
    const html = buildConsoleHtml({
      // APIs stay under /abby-edge so the public /ARC01 page does not collide with OpenClaw on claw.codebabe.dev.
      mountPrefix: '/abby-edge',
      manifestHref: (prefix || '') + '/ARC01/manifest.json'
    });
    const headers = consoleSecurityHeaders({
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(html)
    });
    res.writeHead(200, headers);
    res.end(html);
    logLine(200, '', startedAt, { route: 'arc01_console' });
  }

  function sendConsoleManifest(req, res, originalPathname, startedAt) {
    const prefix = consoleMountPrefix(originalPathname);
    const body = JSON.stringify(buildManifest((prefix || '') + '/ARC01'));
    const headers = consoleSecurityHeaders({
      'Content-Type': 'application/manifest+json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body)
    });
    res.writeHead(200, headers);
    res.end(body);
    logLine(200, '', startedAt, { route: 'arc01_manifest' });
  }

  async function shapeRawInput(rawInput, correlationId) {
    const cleanedInput = normalizeReefDomainTerms(rawInput);
    const prompt = [
      'Rewrite the user request into this exact British English format.',
      'Do not add commentary, markdown fences, or extra headings.',
      'Omit the CONSTRAINTS section when there are no hard boundaries.',
      '',
      'TL;DR:',
      '<Line 1: Primary goal / what needs to happen>',
      '<Line 2: Scope, target artifact, or desired output>',
      '',
      'FACTS:',
      '- <Atomic, self-contained fact statement>',
      '',
      'DIRECTIVES:',
      '- <Imperative action verb + exact target>',
      '',
      'CONSTRAINTS:',
      '- <Hard boundary or exclusion>',
      '',
      'User request:',
      String(cleanedInput || '')
    ].join('\n');
    const gem = await invokeGeminiCall({
      prompt: prompt,
      maxTokens: cfg.shapeMaxTokens || 4096,
      temperature: 0.1,
      timeoutMs: Math.max(cfg.shapeTimeoutMs, 12000),
      correlationId: correlationId
    });
    const finishReason = String((gem && gem.finishReason) || '');
    const truncated = finishReason === 'MAX_TOKENS';
    if (gem && gem.ok && !truncated && finishReason === 'STOP' && shapedOutputLooksCanonical(gem.text)) {
      return {
        shaped: normalizeReefDomainTerms(gem.text.trim()),
        source: 'gemini',
        fallbackUsed: false,
        finishReason: finishReason,
        truncated: false
      };
    }
    return {
      shaped: localShapeFallback(cleanedInput),
      source: 'local_fallback',
      fallbackUsed: true,
      finishReason: finishReason || (gem && gem.error) || '',
      truncated: truncated
    };
  }

  function resolveCloudMaxTokens(spec, topMaxTokens) {
    const candidate = (spec && typeof spec === 'object' && (spec.maxTokens || spec.max_tokens))
      ? (spec.maxTokens || spec.max_tokens)
      : topMaxTokens;
    return clampInt(candidate, cfg.defaultMaxTokens, 64, cfg.maxTokensCeiling);
  }

  function resolveLocalQwenMaxTokens(spec, explicitTopMaxTokens) {
    const specLim = (spec && typeof spec === 'object' && (spec.maxTokens !== undefined || spec.max_tokens !== undefined))
      ? (spec.maxTokens !== undefined ? spec.maxTokens : spec.max_tokens)
      : explicitTopMaxTokens;
    if (specLim === undefined || specLim === null || specLim === '' || Number(specLim) <= 0) {
      return null;
    }
    return clampInt(specLim, cfg.maxTokensCeiling, 64, 65536);
  }

  function emitSseEvent(eventName, payload) {
    eventSeq += 1;
    const cursor = 'evt-' + cfg.nowFn() + '-' + eventSeq;
    const frame = 'id: ' + cursor + '\nevent: ' + eventName + '\ndata: ' + JSON.stringify(payload) + '\n\n';
    Array.from(sseClients).forEach(function (entry) {
      if (!entry.writeBroadcast(frame)) {
        entry.cleanup('broadcast_write_throw');
      }
    });
    return cursor;
  }

  async function surrealQuery(sqlText, vars) {
    if (!cfg.surrealPass) throw new Error('surreal_unconfigured');
    const auth = Buffer.from(cfg.surrealUser + ':' + cfg.surrealPass).toString('base64');
    const scopedSql = 'USE NS ' + cfg.surrealNs + ' DB ' + cfg.surrealDb + ';\n' + sqlText;
    const rpcBody = JSON.stringify({
      id: 1,
      method: 'query',
      params: [scopedSql, vars || {}]
    });
    const r = await fetch(cfg.surrealRpcUrl, {
      method: 'POST',
      headers: {
        'Authorization': 'Basic ' + auth,
        'Surreal-NS': cfg.surrealNs,
        'Surreal-DB': cfg.surrealDb,
        'Accept': 'application/json',
        'Content-Type': 'application/json'
      },
      body: rpcBody,
      signal: AbortSignal.timeout(cfg.surrealTimeoutMs)
    });
    if (!r.ok) throw new Error('surreal_http_' + r.status);
    const rpcData = await r.json();
    if (rpcData && rpcData.error) {
      throw new Error('surreal_rpc:' + String(rpcData.error.message || rpcData.error.code || 'err').slice(0, 120));
    }
    const statements = Array.isArray(rpcData)
      ? rpcData
      : (rpcData && Array.isArray(rpcData.result) ? rpcData.result : []);
    const bad = statements.find(function (s) { return s && s.status && s.status !== 'OK'; });
    if (bad) {
      throw new Error('surreal_err:' + String(bad.result || bad.detail || 'err').slice(0, 120));
    }
    return statements;
  }

  async function ensureReefIndexes() {
    if (!cfg.surrealPass) return { indexed: false, reason: 'surreal_unconfigured' };
    await surrealQuery(
      'UPDATE adhesive_token SET ' +
      'historyId = historyId ?? $emptyStr, ' +
      'querySha256 = querySha256 ?? $emptyStr, ' +
      'subject = subject ?? $emptyStr, ' +
      'keywords = keywords ?? $emptyArr, ' +
      'assetKeys = assetKeys ?? $emptyArr, ' +
      'searchText = searchText ?? $emptyStr ' +
      'WHERE historyId IS NONE OR querySha256 IS NONE OR subject IS NONE OR keywords IS NONE OR assetKeys IS NONE OR searchText IS NONE;',
      { emptyStr: '', emptyArr: [] }
    );
    for (let i = 0; i < REEF_INDEX_STATEMENTS_V3.length; i += 1) {
      const stmt = REEF_INDEX_STATEMENTS_V3[i];
      try {
        await surrealQuery(stmt, {});
      } catch (err) {
        if (stmt.indexOf('FULLTEXT ANALYZER') !== -1) {
          await surrealQuery(REEF_FT_FALLBACK_V2, {});
        } else {
          throw err;
        }
      }
    }
    return { indexed: true };
  }

  async function findExistingAssetInReef(lookup) {
    if (!cfg.surrealPass || !lookup || !lookup.assetKey) return null;
    const stmts = await surrealQuery(
      'SELECT mediaPointers FROM adhesive_token WHERE facet = $facet AND assetKeys CONTAINS $assetKey AND ' + REEF_NOT_QUARANTINED + ' LIMIT 1;',
      { facet: 'history', assetKey: lookup.assetKey }
    );
    const last = stmts.length ? stmts[stmts.length - 1].result : null;
    const row = Array.isArray(last) ? last[0] : last;
    const ptrs = row && Array.isArray(row.mediaPointers) ? row.mediaPointers : [];
    const hit = ptrs.find(function (m) {
      return m && m.relativePath === lookup.relativePath && m.sha256 === lookup.sha256 && m.fileId && m.driveUri;
    });
    return hit || null;
  }

  const driveSink = createDriveAssetSink({
    nowFn: cfg.nowFn,
    rootFolderName: cfg.driveRootFolderName,
    rootFolderId: cfg.driveRootFolderId,
    rootFolderIdCacheFile: cfg.driveRootFolderIdCacheFile,
    clientId: cfg.driveClientId,
    clientSecret: cfg.driveClientSecret,
    refreshToken: cfg.driveRefreshToken,
    tokenUrl: cfg.driveTokenUrl,
    driveApiBaseUrl: cfg.driveApiBaseUrl,
    driveUploadBaseUrl: cfg.driveUploadBaseUrl,
    maxAssetBytes: cfg.maxAssetBytes,
    timeoutMs: cfg.driveTimeoutMs,
    storageAdapter: cfg.driveStorageAdapter,
    findExistingAsset: findExistingAssetInReef,
    getRuntimeSecrets: function () {
      return [
        cfg.clientToken,
        cfg.gatewayToken,
        cfg.vllmKey,
        cfg.geminiKey,
        cfg.xaiKey,
        cfg.browserToken,
        cfg.surrealPass,
        cfg.driveClientSecret,
        cfg.driveRefreshToken,
        cfg.jiraApiToken,
        cfg.consolePinHash,
        cfg.hemmingwayApiKey,
        cfg.gemmaApiKey,
        cfg.tailscaleAuthKeyQwen
      ];
    }
  });

  const jiraBridge = (overrides && overrides.jiraBridge) || createJiraBridge({
    baseUrl: cfg.jiraBaseUrl,
    email: cfg.jiraEmail,
    apiToken: cfg.jiraApiToken,
    allowedProjects: cfg.jiraAllowedProjects,
    timeoutMs: cfg.jiraTimeoutMs,
    nowFn: cfg.nowFn,
    fetchFn: cfg.jiraFetch || fetch
  });

  const grokImageService = (overrides && overrides.grokImageService) || createGrokImageService({
    nowFn: cfg.nowFn,
    endpointUrl: cfg.grokImageUrl,
    defaultModel: cfg.grokImageModel,
    timeoutMs: cfg.grokImageTimeoutMs,
    getApiKey: function () { return cfg.xaiKey; }
  });

  const grokVideoService = (overrides && overrides.grokVideoService) || createGrokVideoService({
    nowFn: cfg.nowFn,
    generateUrl: cfg.grokVideoUrl,
    statusUrl: cfg.grokVideoStatusUrl,
    defaultModel: cfg.grokVideoModel,
    timeoutMs: cfg.grokVideoTimeoutMs,
    configFile: cfg.grokVideoConfigFile,
    getApiKey: function () { return cfg.xaiKey; }
  });

  async function commitD028Reef(correlationId, routeName, queryText, branchList, stitchedReply, mediaPointers, explicitSubjects, persistOpts) {
    const persist = persistOpts || {};
    const qHash = sha256Hex(queryText);
    const okBranches = (Array.isArray(branchList) ? branchList : []).filter(function (r) {
      return r && r.ok && r.status !== 'safety_blocked' && typeof r.reply === 'string' && r.reply.trim();
    });
    const cleanCacheReply = persist.cacheReply !== undefined
      ? String(persist.cacheReply || '')
      : (persist.fanoutHygiene
        ? okBranches.map(function (r) { return '[' + r.leg + '] ' + r.reply.trim(); }).join('\n')
        : String(stitchedReply || ''));
    const skipCache = Boolean(persist.fanoutHygiene && okBranches.length === 0);
    const clusters = [];
    const committedIso = new Date(cfg.nowFn()).toISOString();
    const subjectNames = Array.isArray(explicitSubjects) ? explicitSubjects.slice(0, 6) : [];
    const assetKeys = (Array.isArray(mediaPointers) ? mediaPointers : [])
      .filter(function (m) { return m && m.relativePath && m.sha256; })
      .map(function (m) { return m.relativePath + ':' + m.sha256; });

    // D-028 Invariant: sequence=1 (history, portRole 8812) commits independently to disk FIRST.
    const historyDoc = {
      facet: 'history',
      portRole: 8812,
      sequence: 1,
      correlationId: correlationId,
      historyId: '',
      route: routeName,
      sessionId: persist.sessionId || '',
      querySha256: qHash,
      query: queryText.slice(0, 2000),
      replyPreview: String(stitchedReply || '').slice(0, 1200),
      subject: subjectNames[0] || 'general_turn',
      subjects: subjectNames,
      keywords: [],
      assetKeys: assetKeys,
      searchText: queryText.slice(0, 2000),
      mediaPointers: mediaPointers,
      branches: branchList.map(function (b) {
        return {
          leg: b.leg,
          ok: b.ok,
          status: b.status,
          durationMs: b.durationMs,
          timeoutMs: b.timeoutMs,
          outputSha256: sha256Hex(b.reply || b.error || ''),
          preview: String(b.reply || b.error || '').slice(0, 400),
          model: b.model || ''
        };
      }),
      committedAt: committedIso
    };
    if (persist.historyDegraded) historyDoc.degraded = true;
    if (persist.researchAugmentation) {
      historyDoc.researchAugmentation = compactResearchProvenance(persist.researchAugmentation);
    }
    if (persist.preQuery) {
      historyDoc.preQuery = compactPreQuery(persist.preQuery);
    }

    let histStatements;
    try {
      histStatements = await surrealQuery('CREATE adhesive_token CONTENT $doc;', { doc: historyDoc });
    } catch (histErr) {
      histErr.historyCommitted = false;
      throw histErr;
    }
    const lastRes = histStatements.length ? histStatements[histStatements.length - 1].result : null;
    const histRec = Array.isArray(lastRes) ? lastRes[0] : lastRes;
    const historyId = (histRec && histRec.id) ? String(histRec.id) : '';

    if (skipCache) {
      emitSseEvent('reef.turn.committed', {
        correlationId: correlationId,
        route: routeName,
        historyId: historyId,
        subjectCount: 0,
        cacheCommitted: false,
        committedAt: committedIso
      });
      return {
        committed: true,
        historyCommitted: true,
        historyId: historyId,
        subjectCount: 0,
        cacheCommitted: false
      };
    }

    // Sequence=2 (cache, portRole 8811) + Sequence=3+ (subject_fact) bound via $doc0..$docN
    const cacheDoc = {
      facet: 'cache',
      portRole: 8811,
      sequence: 2,
      correlationId: correlationId,
      historyId: historyId,
      querySha256: qHash,
      replySha256: sha256Hex(cleanCacheReply),
      replyPreview: String(cleanCacheReply || '').slice(0, persist.fanoutHygiene ? 4000 : 2000),
      subject: subjectNames[0] || 'general_turn',
      keywords: [],
      assetKeys: assetKeys,
      searchText: '',
      okLegs: branchList.filter(function (b) { return b.ok; }).map(function (b) { return b.leg; }),
      mediaPointers: mediaPointers,
      committedAt: committedIso
    };
    if (persist.researchAugmentation) {
      cacheDoc.researchAugmentation = compactResearchProvenance(persist.researchAugmentation);
    }
    if (persist.preQuery) {
      cacheDoc.preQuery = compactPreQuery(persist.preQuery);
    }

    const batchVars = { doc0: cacheDoc };
    let batchSql = 'CREATE adhesive_token CONTENT $doc0;\n';
    clusters.forEach(function (c, idx) {
      const varName = 'doc' + (idx + 1);
      batchVars[varName] = {
        facet: 'subject_fact',
        sequence: 3 + idx,
        correlationId: correlationId,
        historyId: historyId,
        querySha256: qHash,
        subject: c.subject,
        keywords: c.keywords,
        assetKeys: assetKeys,
        facts: c.facts,
        searchText: [c.subject].concat(c.keywords, c.facts).join(' ').slice(0, 2000),
        mediaPointers: mediaPointers,
        committedAt: committedIso
      };
      batchSql += 'CREATE adhesive_token CONTENT $' + varName + ';\n';
    });
    const userFacts = Array.isArray(persist.userFacts) ? persist.userFacts : [];
    userFacts.forEach(function (fact, idx) {
      const clean = String(fact || '').trim().slice(0, 280);
      if (!clean) return;
      if (quarantineTurn({ query: clean, reply: clean }).skip) return;
      const varName = 'docUserFact' + idx;
      batchVars[varName] = typedSubjectFactDoc({
        subject: persist.factSource === 'facts_seed' ? 'user stated fact' : 'user stated fact',
        subjectKey: 'user_stated_fact',
        facts: [clean],
        canonicalKeywords: clean.toLowerCase().split(/\s+/).slice(0, 8),
        gravity: persist.factSource === 'facts_seed' ? 'PINNED' : 'DURABLE'
      }, {
        sequence: 3 + clusters.length + idx,
        correlationId: correlationId,
        historyId: historyId,
        sessionId: persist.sessionId || '',
        querySha256: qHash,
        assetKeys: assetKeys,
        mediaPointers: mediaPointers,
        committedAt: committedIso,
        source: persist.factSource || 'prequery_user_fact'
      });
      batchSql += 'CREATE adhesive_token CONTENT $' + varName + ';\n';
    });

    try {
      await surrealQuery(batchSql, batchVars);
    } catch (downstreamErr) {
      downstreamErr.historyCommitted = true;
      downstreamErr.historyId = historyId;
      throw downstreamErr;
    }

    emitSseEvent('reef.turn.committed', {
      correlationId: correlationId,
      route: routeName,
      historyId: historyId,
      subjectCount: userFacts.length,
      committedAt: committedIso
    });
    if (routeName === 'query' || routeName === 'fanout') {
      reefSlicer.scheduleSliceAfterTurn({
        query: queryText,
        reply: cleanCacheReply || stitchedReply,
        sessionId: persist.sessionId || '',
        historyId: historyId,
        correlationId: correlationId,
        querySha256: qHash,
        assetKeys: assetKeys,
        mediaPointers: mediaPointers,
        committedAt: committedIso
      });
    }
    return {
      committed: true,
      historyCommitted: true,
      historyId: historyId,
      subjectCount: userFacts.length,
      cacheCommitted: true
    };
  }

  function qwenCircuitFingerprint() {
    const now = cfg.nowFn();
    return [
      now < qwenCircuit.openUntil ? '1' : '0',
      String(qwenCircuit.failures),
      String(qwenCircuit.lastError || '')
    ].join('|');
  }

  function broadcastQwenCircuitIfChanged(prevFingerprint) {
    if (qwenCircuitFingerprint() === prevFingerprint) return;
    emitSseEvent('qwen.circuit.updated', Object.assign(
      snapshotQwenCircuit(qwenCircuit, cfg.nowFn()),
      { probeUrl: cfg.vllmHealthUrl }
    ));
  }

  async function invokeQwenRaw(prompt, maxTokens, timeoutMs, correlationId, temperature, topP, extraOpts) {
    const extra = extraOpts || {};
    const usedModel = extra.model || cfg.qwenModel;
    const t0 = cfg.nowFn();
    if (qwenLifecycle && typeof qwenLifecycle.prepareForQwenInference === 'function') {
      const prep = qwenLifecycle.prepareForQwenInference();
      if (prep && prep.ready === false) {
        return {
          leg: 'qwen',
          ok: false,
          status: 'unreachable',
          timeoutMs: timeoutMs,
          durationMs: cfg.nowFn() - t0,
          error: String(prep.reason || 'qwen_mode_unavailable'),
          model: usedModel,
          activeMode: prep.activeMode || 'switching'
        };
      }
    }
    if (!cfg.vllmKey) {
      return { leg: 'qwen', ok: false, status: 'error', timeoutMs: timeoutMs, durationMs: 0, error: 'vllm_key_missing', model: usedModel };
    }
    const now = cfg.nowFn();
    if (now < qwenCircuit.openUntil) {
      const retrySec = Math.max(1, Math.ceil((qwenCircuit.openUntil - now) / 1000));
      if (extra.allowWake === true && qwenLifecycle) qwenLifecycle.triggerBackgroundWake();
      return {
        leg: 'qwen',
        ok: false,
        status: 'circuit_open',
        timeoutMs: timeoutMs,
        durationMs: cfg.nowFn() - t0,
        error: 'qwen_circuit_open_retry_' + retrySec + 's',
        model: usedModel
      };
    }
    let healthUrl = cfg.vllmHealthUrl;
    let modelsUrl = cfg.vllmModelsUrl;
    let chatUrl = cfg.vllmUrl;
    let probe = await probeQwenHealth(healthUrl, modelsUrl, cfg.vllmKey, cfg.qwenConnectTimeoutMs);
    if (!probe.ok && cfg.qwenTailscaleIp && (probe.code === 'ENOTFOUND' || probe.code === 'EAI_AGAIN' || String(probe.error || '').indexOf('qwen_dns_unresolved') !== -1)) {
      healthUrl = rewriteUrlHost(cfg.vllmHealthUrl, cfg.qwenTailscaleIp);
      modelsUrl = rewriteUrlHost(cfg.vllmModelsUrl, cfg.qwenTailscaleIp);
      chatUrl = rewriteUrlHost(cfg.vllmUrl, cfg.qwenTailscaleIp);
      probe = await probeQwenHealth(healthUrl, modelsUrl, cfg.vllmKey, cfg.qwenConnectTimeoutMs);
    }
    if (!probe.ok) {
      if (extra.allowWake === true || extra.recordCircuit === true) {
        const prev = qwenCircuitFingerprint();
        qwenCircuit.failures += 1;
        qwenCircuit.lastError = String(probe.error || 'qwen_health_UNREACHABLE');
        if (QWEN_FAST_TRIP_CODES.indexOf(String(probe.code || '')) !== -1 || qwenCircuit.failures >= cfg.qwenCbThreshold) {
          qwenCircuit.openUntil = cfg.nowFn() + cfg.qwenCbCooldownMs;
        }
        broadcastQwenCircuitIfChanged(prev);
      }
      if (qwenLifecycle) {
        qwenLifecycle.markUnhealthy(qwenCircuit.lastError);
        if (extra.allowWake === true) qwenLifecycle.triggerBackgroundWake();
      }
      return {
        leg: 'qwen',
        ok: false,
        status: 'unreachable',
        timeoutMs: cfg.qwenConnectTimeoutMs,
        durationMs: cfg.nowFn() - t0,
        error: qwenCircuit.lastError,
        model: usedModel
      };
    }
    const prevHealthy = qwenCircuitFingerprint();
    qwenCircuit.failures = 0;
    qwenCircuit.openUntil = 0;
    qwenCircuit.lastError = '';
    broadcastQwenCircuitIfChanged(prevHealthy);
    if (qwenLifecycle) qwenLifecycle.noteActivity();

    try {
      const sys = extra.systemInstruction && String(extra.systemInstruction).trim();
      const payload = {
        model: usedModel,
        stream: false,
        messages: sys
          ? [{ role: 'system', content: sys }, { role: 'user', content: prompt }]
          : [{ role: 'user', content: prompt }]
      };
      if (typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0) {
        payload.max_tokens = Math.trunc(maxTokens);
      }
      if (typeof temperature === 'number') payload.temperature = temperature;
      if (typeof topP === 'number') payload.top_p = topP;

      const r = await fetch(chatUrl, {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + cfg.vllmKey,
          'Content-Type': 'application/json',
          'X-Correlation-Id': correlationId
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!r.ok) throw new Error('qwen_http_' + r.status);
      const d = await r.json();
      const choice = d && d.choices && d.choices[0];
      const finishReason = String((choice && choice.finish_reason) || '');
      const m = choice && choice.message;
      const raw = String((m && (m.content || m.reasoning_content)) || '');
      const text = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim() || raw.trim();
      if (!text) throw new Error('qwen_empty');
      return {
        leg: 'qwen',
        ok: true,
        status: 'ok',
        finishReason: finishReason,
        timeoutMs: timeoutMs,
        durationMs: cfg.nowFn() - t0,
        rawText: raw,
        reply: text,
        model: usedModel
      };
    } catch (e) {
      const isTo = Boolean(e && (e.name === 'TimeoutError' || e.name === 'AbortError'));
      return {
        leg: 'qwen',
        ok: false,
        status: isTo ? 'timeout' : 'error',
        timeoutMs: timeoutMs,
        durationMs: cfg.nowFn() - t0,
        error: isTo ? ('branch_timeout_' + timeoutMs + 'ms') : String((e && e.message) || 'branch_error'),
        model: usedModel
      };
    }
  }

  async function invokeGeminiGenerateContent(opts, usedModel, timeoutMs, t0) {
    const u = cfg.geminiBaseUrl + '/' + encodeURIComponent(usedModel) + ':generateContent?key=' + encodeURIComponent(cfg.geminiKey);
    const genCfg = { maxOutputTokens: opts.maxTokens };
    if (opts.responseMimeType) genCfg.responseMimeType = opts.responseMimeType;
    if (typeof opts.temperature === 'number') genCfg.temperature = opts.temperature;
    const geminiBody = {
      contents: [{ parts: [{ text: opts.prompt }] }],
      generationConfig: genCfg
    };
    if (opts.systemInstruction && String(opts.systemInstruction).trim()) {
      geminiBody.systemInstruction = { parts: [{ text: String(opts.systemInstruction).trim() }] };
    }
    if (shouldAttachGeminiGoogleSearch(opts)) {
      geminiBody.tools = [{ google_search: {} }];
    }
    const r = await fetch(u, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Correlation-Id': opts.correlationId },
      body: JSON.stringify(geminiBody),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!r.ok) throw new Error('gemini_http_' + r.status);
    const d = await r.json();
    const cand = d && d.candidates && d.candidates[0];
    const finishReason = String((cand && cand.finishReason) || '');
    const text = extractGeminiTextParts(d);
    if (!text) throw new Error(finishReason === 'MAX_TOKENS' ? 'gemini_truncated_empty' : 'gemini_empty');
    const grounding = extractGeminiGrounding(d);
    return {
      ok: true,
      status: 'ok',
      finishReason: finishReason,
      durationMs: cfg.nowFn() - t0,
      timeoutMs: timeoutMs,
      text: text,
      groundingSources: grounding.groundingSources,
      webSearchQueries: grounding.webSearchQueries,
      model: usedModel,
      geminiApiMode: 'generateContent'
    };
  }

  async function invokeGeminiInteractions(opts, usedModel, timeoutMs, t0) {
    const body = {
      model: usedModel,
      input: opts.prompt,
      store: false
    };
    if (opts.systemInstruction && String(opts.systemInstruction).trim()) {
      body.system_instruction = String(opts.systemInstruction).trim();
    }
    if (shouldAttachGeminiGoogleSearch(opts)) {
      body.tools = [{ type: 'google_search' }];
    }
    const r = await fetch(cfg.geminiInteractionsUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': cfg.geminiKey,
        'X-Correlation-Id': opts.correlationId || ''
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (r.status === 404 || r.status === 400 || r.status === 403) {
      const err = new Error('gemini_interactions_http_' + r.status);
      err.httpStatus = r.status;
      err.fallbackEligible = true;
      throw err;
    }
    if (!r.ok) throw new Error('gemini_interactions_http_' + r.status);
    const d = await r.json();
    const text = extractInteractionsText(d);
    if (!text) throw new Error('gemini_interactions_empty');
    const grounding = extractInteractionsGrounding(d);
    return {
      ok: true,
      status: 'ok',
      finishReason: String(d.status || 'STOP'),
      durationMs: cfg.nowFn() - t0,
      timeoutMs: timeoutMs,
      text: text,
      groundingSources: grounding.groundingSources,
      webSearchQueries: grounding.webSearchQueries,
      model: usedModel,
      geminiApiMode: 'interactions'
    };
  }

  async function invokeGeminiCall(opts) {
    const t0 = cfg.nowFn();
    const timeoutMs = opts.timeoutMs;
    const usedModel = (opts && opts.model) ? String(opts.model) : cfg.geminiModel;
    const requestedMode = (opts && opts.geminiApiMode) ? String(opts.geminiApiMode) : 'generateContent';
    try {
      if (!cfg.geminiKey) throw new Error('gemini_key_missing');
      if (requestedMode === 'interactions') {
        try {
          return await invokeGeminiInteractions(opts, usedModel, timeoutMs, t0);
        } catch (interErr) {
          if (!interErr || interErr.fallbackEligible !== true) throw interErr;
          const fallback = await invokeGeminiGenerateContent(opts, usedModel, timeoutMs, t0);
          fallback.fallbackNote = 'Gemini Interactions API returned HTTP ' + interErr.httpStatus +
            ' for this account or model; fell back to generateContent.';
          fallback.geminiApiMode = 'generateContent';
          fallback.requestedGeminiApiMode = 'interactions';
          return fallback;
        }
      }
      return await invokeGeminiGenerateContent(opts, usedModel, timeoutMs, t0);
    } catch (e) {
      const isTo = Boolean(e && (e.name === 'TimeoutError' || e.name === 'AbortError'));
      return {
        ok: false,
        status: isTo ? 'timeout' : 'error',
        durationMs: cfg.nowFn() - t0,
        timeoutMs: timeoutMs,
        error: isTo ? ('branch_timeout_' + timeoutMs + 'ms') : String((e && e.message) || 'gemini_error'),
        model: usedModel,
        geminiApiMode: requestedMode
      };
    }
  }

  function grokSearchUserPrompt(prompt, plan) {
    const p = plan || {};
    const crafted = p.craftedQueries || {};
    return [
      String(prompt || ''),
      '',
      'LIVE SEARCH REQUIRED: You MUST invoke live web_search and/or x_search to verify current facts and cite real URLs. Do not answer from model weights alone.',
      'spellCorrectedQuery: ' + String(p.spellCorrectedQuery || ''),
      'google queries: ' + ((crafted.google || []).join(' | ')),
      'x queries: ' + ((crafted.x || []).join(' | ')),
      'tiktok queries: ' + ((crafted.tiktok || []).join(' | ')),
      'facebook queries: ' + ((crafted.facebook || []).join(' | '))
    ].join('\n');
  }

  function grokHttpErrorMentionsToolChoice(err) {
    return /tool_choice/i.test(String((err && err.message) || err || ''));
  }

  async function invokeGrokCall(opts) {
    const o = opts || {};
    const t0 = cfg.nowFn();
    const timeoutMs = o.timeoutMs || cfg.llmTimeoutMs;
    const usedModel = o.model || cfg.grokModel;
    try {
      if (!cfg.xaiKey) throw new Error('xai_key_missing');
      const prompt = String(o.prompt || '');
      if (prompt.length > cfg.grokCharCap) throw new Error('grok_200k_cap_exceeded');
      const sys = o.systemInstruction && String(o.systemInstruction).trim();
      if (o.webSearch === true) {
        const userPrompt = grokSearchUserPrompt(prompt, o.queryPlan);
        const responsesPayload = {
          model: usedModel,
          input: sys
            ? [{ role: 'system', content: sys }, { role: 'user', content: userPrompt }]
            : [{ role: 'user', content: userPrompt }],
          tools: buildGrokSearchTools(),
          tool_choice: 'required'
        };
        async function postGrokResponses(payload) {
          return fetch(cfg.grokResponsesUrl, {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + cfg.xaiKey, 'Content-Type': 'application/json', 'X-Correlation-Id': o.correlationId || '' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(timeoutMs)
          });
        }
        let r = await postGrokResponses(responsesPayload);
        if (!r.ok) {
          const firstErr = await grokHttpError(r);
          if (r.status === 400 && grokHttpErrorMentionsToolChoice(firstErr)) {
            const retryPayload = {
              model: responsesPayload.model,
              input: responsesPayload.input,
              tools: responsesPayload.tools
            };
            r = await postGrokResponses(retryPayload);
            if (!r.ok) throw await grokHttpError(r);
          } else {
            throw firstErr;
          }
        }
        const d = await r.json();
        const parsed = extractGrokResponsesPayload(d);
        if (!parsed.text) throw new Error('grok_empty');
        return {
          ok: true,
          status: 'ok',
          durationMs: cfg.nowFn() - t0,
          timeoutMs: timeoutMs,
          text: parsed.text,
          reply: parsed.text,
          groundingSources: parsed.groundingSources,
          serverSideToolUsage: parsed.serverSideToolUsage,
          model: usedModel,
          grokApi: 'responses'
        };
      }
      const grokMessages = sys
        ? [{ role: 'system', content: sys }, { role: 'user', content: prompt }]
        : [{ role: 'user', content: prompt }];
      const grokPayload = {
        model: usedModel,
        stream: false,
        max_tokens: o.maxTokens || cfg.defaultMaxTokens,
        messages: grokMessages
      };
      const r = await fetch(cfg.grokUrl, {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + cfg.xaiKey, 'Content-Type': 'application/json', 'X-Correlation-Id': o.correlationId || '' },
        body: JSON.stringify(grokPayload),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!r.ok) throw await grokHttpError(r);
      const d = await r.json();
      const text = String((d && d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content) || '').trim();
      if (!text) throw new Error('grok_empty');
      return {
        ok: true,
        status: 'ok',
        durationMs: cfg.nowFn() - t0,
        timeoutMs: timeoutMs,
        text: text,
        reply: text,
        groundingSources: extractGrokCitations(d),
        model: usedModel,
        grokApi: 'chat_completions'
      };
    } catch (e) {
      const isTo = Boolean(e && (e.name === 'TimeoutError' || e.name === 'AbortError'));
      return {
        ok: false,
        status: isTo ? 'timeout' : 'error',
        durationMs: cfg.nowFn() - t0,
        timeoutMs: timeoutMs,
        error: isTo ? ('branch_timeout_' + timeoutMs + 'ms') : String((e && e.message) || 'grok_error'),
        model: usedModel
      };
    }
  }

  async function invokeAntigravityBridge(spec, correlationId) {
    if (!cfg.antigravityUrl) {
      return { mode: 'handoff_ready', configured: false, spec: spec };
    }
    try {
      const headers = {
        'Content-Type': 'application/json',
        'X-Correlation-Id': correlationId || ''
      };
      if (cfg.antigravityToken) headers.Authorization = 'Bearer ' + cfg.antigravityToken;
      const r = await fetch(cfg.antigravityUrl, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify({ spec: spec, correlationId: correlationId || '' }),
        signal: AbortSignal.timeout(cfg.antigravityTimeoutMs)
      });
      let payload = null;
      try { payload = await r.json(); } catch (e) { payload = { ok: r.ok }; }
      return {
        mode: 'live',
        configured: true,
        status: r.ok ? 'ok' : ('http_' + r.status),
        response: payload
      };
    } catch (e) {
      return {
        mode: 'live',
        configured: true,
        status: 'error',
        response: { error: String((e && e.message) || 'antigravity_error').slice(0, 180) }
      };
    }
  }

  async function runSingleLeg(leg, spec, correlationId, explicitTopMaxTokens, callOpts) {
    const t0 = cfg.nowFn();
    const prompt = typeof spec === 'string' ? spec : String((spec && (spec.prompt || spec.query || spec.goal)) || '');
    const branchOpts = Object.assign({}, callOpts || {}, (spec && typeof spec === 'object') ? spec : {});
    const sysPrompt = branchOpts.rawBypass === true
      ? resolveLegSystemPrompt({
        cfg: cfg,
        mode: branchOpts.mode,
        rawBypass: true,
        explicitSystemPrompt: branchOpts.systemInstruction
      })
      : buildSharedSystemPrompt({
        cfg: cfg,
        mode: branchOpts.mode,
        rawBypass: branchOpts.rawBypass,
        explicitSystemPrompt: branchOpts.systemInstruction
      });
    let promptWithFacts = injectShapedFactsIntoPrompt(prompt, branchOpts.shapedFactList);
    if (branchOpts.reefHydration) {
      promptWithFacts = String(branchOpts.reefHydration) + '\n\n' + promptWithFacts;
    }
    if (branchOpts.webSearch === true && branchOpts.queryPlan) {
      promptWithFacts = [
        promptWithFacts,
        '',
        'spellCorrectedQuery: ' + String(branchOpts.queryPlan.spellCorrectedQuery || ''),
        'craftedQueries.google: ' + ((branchOpts.queryPlan.craftedQueries && branchOpts.queryPlan.craftedQueries.google) || []).join(' | '),
        'craftedQueries.x: ' + ((branchOpts.queryPlan.craftedQueries && branchOpts.queryPlan.craftedQueries.x) || []).join(' | '),
        'craftedQueries.tiktok: ' + ((branchOpts.queryPlan.craftedQueries && branchOpts.queryPlan.craftedQueries.tiktok) || []).join(' | '),
        'craftedQueries.facebook: ' + ((branchOpts.queryPlan.craftedQueries && branchOpts.queryPlan.craftedQueries.facebook) || []).join(' | ')
      ].join('\n');
    }
    if (leg === 'qwen') {
      promptWithFacts = injectEvidenceIntoPrompt(promptWithFacts, branchOpts.groundingSources || []);
    }
    const qwenTokens = resolveLocalQwenMaxTokens(spec, explicitTopMaxTokens);
    const cloudTokens = resolveCloudMaxTokens(spec, explicitTopMaxTokens);
    const timeoutMs = leg === 'browser'
      ? cfg.browserTimeoutMs
      : computeLlmTimeoutMs(
          leg === 'qwen' ? qwenTokens : cloudTokens,
          cfg.llmTimeoutMs,
          cfg.llmMaxTimeoutMs,
          cfg.maxTokensCeiling
        );
    const usedModel = resolveLegModelId(leg, spec, branchOpts.models, cfg);
    try {
      if (leg === 'qwen') {
        const qRes = await invokeQwenRaw(promptWithFacts, qwenTokens, timeoutMs, correlationId, 0.6, 0.95, {
          systemInstruction: sysPrompt,
          model: usedModel,
          allowWake: true
        });
        qRes.model = usedModel;
        if (!qRes.ok) return qRes;
        return { leg: 'qwen', ok: true, status: 'ok', timeoutMs: timeoutMs, durationMs: qRes.durationMs, reply: qRes.reply, model: usedModel };
      }
      if (leg === 'gemini') {
        let geminiPrompt = promptWithFacts;
        if (branchOpts.geminiUseAntigravity === true && !cfg.antigravityUrl) {
          geminiPrompt += '\n\nEmit a clean ready-to-run Antigravity handoff spec block that starts with ANTIGRAVITY HANDOFF SPEC. Include goal, constraints, files, and verification. Obey D-051.';
        }
        if (branchOpts.webSearch === true) {
          geminiPrompt += '\n\n' + buildGeminiLiveSearchGroundingInstruction(branchOpts.queryPlan, prompt);
        }
        const gRes = await invokeGeminiCall({
          prompt: geminiPrompt,
          maxTokens: cloudTokens,
          timeoutMs: timeoutMs,
          correlationId: correlationId,
          systemInstruction: sysPrompt,
          webSearch: branchOpts.webSearch === true,
          model: usedModel,
          geminiApiMode: branchOpts.geminiApiMode || 'generateContent',
          queryPlan: branchOpts.queryPlan || null
        });
        if (!gRes.ok) {
          return {
            leg: 'gemini',
            ok: false,
            status: gRes.status,
            timeoutMs: timeoutMs,
            durationMs: gRes.durationMs,
            error: gRes.error,
            model: usedModel,
            geminiApiMode: gRes.geminiApiMode || branchOpts.geminiApiMode || 'generateContent'
          };
        }
        const geminiBranch = {
          leg: 'gemini',
          ok: true,
          status: 'ok',
          timeoutMs: timeoutMs,
          durationMs: gRes.durationMs,
          reply: gRes.text,
          groundingSources: (gRes.groundingSources || []).map(tagSource),
          webSearchQueries: gRes.webSearchQueries || [],
          model: usedModel,
          geminiApiMode: gRes.geminiApiMode || 'generateContent'
        };
        if (gRes.fallbackNote) geminiBranch.fallbackNote = gRes.fallbackNote;
        if (branchOpts.geminiUseAntigravity === true) {
          const spec = extractAntigravitySpec(gRes.text);
          geminiBranch.antigravity = await invokeAntigravityBridge(spec, correlationId);
        }
        return geminiBranch;
      }
      if (leg === 'grok') {
        if (!cfg.xaiKey) throw new Error('xai_key_missing');
        if (prompt.length > cfg.grokCharCap) throw new Error('grok_200k_cap_exceeded');
        const gRes = await invokeGrokCall({
          prompt: promptWithFacts,
          maxTokens: cloudTokens,
          timeoutMs: timeoutMs,
          correlationId: correlationId,
          systemInstruction: sysPrompt,
          model: usedModel,
          webSearch: branchOpts.webSearch === true,
          queryPlan: branchOpts.queryPlan || null
        });
        if (!gRes.ok) {
          return {
            leg: 'grok',
            ok: false,
            status: gRes.status,
            timeoutMs: timeoutMs,
            durationMs: gRes.durationMs,
            error: gRes.error,
            model: usedModel
          };
        }
        return {
          leg: leg,
          ok: true,
          status: 'ok',
          timeoutMs: timeoutMs,
          durationMs: gRes.durationMs,
          reply: gRes.text,
          groundingSources: (gRes.groundingSources || []).map(tagSource),
          serverSideToolUsage: gRes.serverSideToolUsage || null,
          grokApi: gRes.grokApi || '',
          model: usedModel
        };
      }
      if (leg === 'browser') {
        let target = resolveBrowserTargetUrl(spec && typeof spec === 'object' ? spec : {}, prompt);
        const autoUrls = (Array.isArray(branchOpts.autoBrowserUrls) ? branchOpts.autoBrowserUrls : [])
          .filter(function (url) { return url && !isGoogleSearchOrSorryUrl(url) && isFetchableOpenUrl(url); });
        if (target.action === 'skip' && branchOpts.webSearch === true && autoUrls[0]) {
          target = { action: 'use', url: autoUrls[0] };
        }
        if (target.action === 'skip') {
          return {
            leg: 'browser',
            ok: false,
            status: 'skipped',
            timeoutMs: 0,
            durationMs: Date.now() - t0,
            error: 'browser_skipped_no_target_url',
            model: 'browser'
          };
        }
        if (target.action === 'reject') {
          return {
            leg: 'browser',
            ok: false,
            status: 'rejected',
            timeoutMs: 0,
            durationMs: Date.now() - t0,
            error: 'browser_invalid_start_url',
            model: 'browser'
          };
        }
        if (!cfg.browserUrl || !cfg.browserToken) throw new Error('browser_unconfigured');
        const explicit = Boolean(spec && typeof spec === 'object' && typeof spec.start_url === 'string' && spec.start_url.trim());
        const candidates = explicit ? [target.url] : (autoUrls.length ? autoUrls.slice(0, 3) : [target.url]);
        const goal = (spec && typeof spec === 'object' && spec.goal) ? String(spec.goal) : prompt;
        const openWebFetch = cfg.openWebFetchImpl || fetch;
        let lastError = 'browser_error';
        let lastSafetyText = '';
        for (let i = 0; i < candidates.length; i += 1) {
          const startUrl = candidates[i];
          if (!explicit && (isGoogleSearchOrSorryUrl(startUrl) || !isFetchableOpenUrl(startUrl))) continue;
          async function fallbackOpenWeb(reason) {
            const fetched = await fetchOpenWebPageText(startUrl, openWebFetch, Math.min(timeoutMs, 8000));
            if (fetched && fetched.ok && fetched.text) {
              return {
                leg: 'browser',
                ok: true,
                status: 'ok',
                timeoutMs: timeoutMs,
                durationMs: cfg.nowFn() - t0,
                reply: fetched.text,
                model: 'browser',
                startUrl: startUrl,
                fetchFallbackUsed: true,
                fetchFallbackReason: reason,
                groundingSources: [tagSource({ url: startUrl, title: startUrl })]
              };
            }
            return null;
          }
          if (!browserStartUrlFits(startUrl)) {
            const fitted = await fallbackOpenWeb('start_url_exceeds_browser_max_500');
            if (fitted) return fitted;
            lastError = 'browser_start_url_too_long';
            continue;
          }
          try {
            const payload = buildBrowserTaskPayload(startUrl, goal);
            const r = await fetch(cfg.browserUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-API-Key': cfg.browserToken, 'X-Correlation-Id': correlationId },
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(timeoutMs)
            });
            if (!r.ok) {
              lastError = 'browser_http_' + r.status;
              if (r.status === 422 || r.status === 400) {
                const fitted = await fallbackOpenWeb(lastError);
                if (fitted) return fitted;
              }
              continue;
            }
            const d = await r.json();
            const out = (d && (d.final_response || d.result || d.answer || d.output)) || d;
            const text = typeof out === 'string' ? out.trim() : JSON.stringify(out);
            const rawDump = typeof d === 'string' ? d : JSON.stringify(d || {});
            if (isBrowserSafetyBlocked(text) || isBrowserSafetyBlocked(rawDump) || isCookieConsentSafetyBlock(text) || isCookieConsentSafetyBlock(rawDump)) {
              lastSafetyText = text;
              const fitted = await fallbackOpenWeb('browser_safety_confirmation_required');
              if (fitted) return fitted;
              return {
                leg: 'browser',
                ok: false,
                status: 'safety_blocked',
                timeoutMs: timeoutMs,
                durationMs: cfg.nowFn() - t0,
                error: 'browser_safety_confirmation_required',
                reply: text,
                model: 'browser'
              };
            }
            return {
              leg: leg,
              ok: true,
              status: 'ok',
              timeoutMs: timeoutMs,
              durationMs: cfg.nowFn() - t0,
              reply: text,
              model: 'browser',
              startUrl: startUrl,
              groundingSources: candidates.map(function (url) { return tagSource({ url: url, title: url }); })
            };
          } catch (browserErr) {
            const isTo = Boolean(browserErr && (browserErr.name === 'TimeoutError' || browserErr.name === 'AbortError'));
            lastError = isTo ? ('branch_timeout_' + timeoutMs + 'ms') : String((browserErr && browserErr.message) || 'browser_error');
            const fitted = await fallbackOpenWeb(lastError);
            if (fitted) return fitted;
          }
        }
        if (lastSafetyText) {
          return {
            leg: 'browser',
            ok: false,
            status: 'safety_blocked',
            timeoutMs: timeoutMs,
            durationMs: cfg.nowFn() - t0,
            error: 'browser_safety_confirmation_required',
            reply: lastSafetyText,
            model: 'browser'
          };
        }
        throw new Error(lastError);
      }
      throw new Error('unknown_leg_' + leg);
    } catch (e) {
      const isTo = Boolean(e && (e.name === 'TimeoutError' || e.name === 'AbortError'));
      return {
        leg: leg,
        ok: false,
        status: isTo ? 'timeout' : 'error',
        timeoutMs: timeoutMs,
        durationMs: cfg.nowFn() - t0,
        error: isTo ? ('branch_timeout_' + timeoutMs + 'ms') : String((e && e.message) || 'branch_error'),
        model: usedModel || (leg === 'browser' ? 'browser' : '')
      };
    }
  }

  let qwenReadyCache = { at: 0, ok: false };
  async function qwenAlreadyReachable() {
    const now = cfg.nowFn();
    if (now < qwenCircuit.openUntil) return false;
    if (qwenReadyCache.at && (now - qwenReadyCache.at) < cfg.qwenReadyCacheMs) {
      return qwenReadyCache.ok === true;
    }
    const probeMs = cfg.qwenReadyProbeTimeoutMs;
    let healthUrl = cfg.vllmHealthUrl;
    let modelsUrl = cfg.vllmModelsUrl;
    let probe = await probeQwenHealth(healthUrl, modelsUrl, cfg.vllmKey, probeMs);
    if (!probe.ok && cfg.qwenTailscaleIp && (probe.code === 'ENOTFOUND' || probe.code === 'EAI_AGAIN' || String(probe.error || '').indexOf('qwen_dns_unresolved') !== -1)) {
      healthUrl = rewriteUrlHost(cfg.vllmHealthUrl, cfg.qwenTailscaleIp);
      modelsUrl = rewriteUrlHost(cfg.vllmModelsUrl, cfg.qwenTailscaleIp);
      probe = await probeQwenHealth(healthUrl, modelsUrl, cfg.vllmKey, probeMs);
    }
    qwenReadyCache = { at: cfg.nowFn(), ok: Boolean(probe && probe.ok) };
    return qwenReadyCache.ok;
  }

  async function runQueryCloudFallback(query, correlationId, opts) {
    const o = opts || {};
    const branchOpts = {
      mode: o.mode || 'CHAT',
      rawBypass: Boolean(o.rawBypass),
      webSearch: o.webSearch === true,
      shapedFactList: o.shapedFactList || [],
      queryPlan: o.queryPlan || null
    };
    const spec = { prompt: query, mode: o.mode || 'CHAT', rawBypass: Boolean(o.rawBypass), maxTokens: o.maxTokens };
    const gem = await runSingleLeg('gemini', spec, correlationId, o.maxTokens, branchOpts);
    if (gem && gem.ok) {
      return {
        reply: gem.reply,
        leg: 'gemini-fallback',
        fallbackUsed: true,
        fallbackProvider: 'gemini',
        durationMs: gem.durationMs
      };
    }
    const grok = await runSingleLeg('grok', spec, correlationId, o.maxTokens, branchOpts);
    if (grok && grok.ok) {
      return {
        reply: grok.reply,
        leg: 'grok-fallback',
        fallbackUsed: true,
        fallbackProvider: 'grok',
        durationMs: grok.durationMs
      };
    }
    return null;
  }

  async function callOpenClawDirect(query, correlationId, sessionOpts) {
    const t0 = cfg.nowFn();
    const so = sessionOpts || {};
    const sessionId = normalizeSessionId(so.sessionId);
    const sessionKey = sessionId ? (cfg.sessionKey + ':' + sessionId) : cfg.sessionKey;
    const messages = Array.isArray(so.messages) && so.messages.length
      ? so.messages
      : [{ role: 'user', content: query }];
    const r = await fetch(cfg.gatewayUrl, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + cfg.gatewayToken,
        'Content-Type': 'application/json',
        'x-openclaw-session-key': sessionKey,
        'X-Correlation-Id': correlationId
      },
      body: JSON.stringify({ model: 'openclaw', stream: false, messages: messages }),
      signal: AbortSignal.timeout(cfg.gatewayTimeoutMs)
    });
    if (!r.ok) throw new Error('openclaw_http_' + r.status);
    const d = await r.json();
    const reply = d && d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
    if (typeof reply !== 'string' || !reply.trim()) throw new Error('openclaw_no_reply');
    return { reply: reply.trim(), leg: 'openclaw', fallbackUsed: false, durationMs: cfg.nowFn() - t0 };
  }

  async function callOpenClawWithFallback(query, correlationId, opts) {
    const o = opts || {};
    const allowFallback = o.allowGeminiFallback !== false;
    const qwenUp = await qwenAlreadyReachable();
    if (!qwenUp && allowFallback) {
      const skipped = await runQueryCloudFallback(query, correlationId, o);
      if (skipped) return skipped;
      const err = new Error('openclaw_unavailable');
      throw err;
    }
    try {
      return await callOpenClawDirect(query, correlationId, o);
    } catch (e) {
      if (!allowFallback) throw e;
      const fallback = await runQueryCloudFallback(query, correlationId, o);
      if (!fallback) throw e;
      return fallback;
    }
  }

  let reefSlicerRef = null;
  function loadActiveSubjectFactsBound(scope) {
    if (reefSlicerRef && typeof reefSlicerRef.loadActiveSubjectFacts === 'function') {
      return reefSlicerRef.loadActiveSubjectFacts(scope);
    }
    return Promise.resolve([]);
  }

  const webResearch = createWebResearchAugmenter({
    cfg: cfg,
    nowFn: cfg.nowFn,
    emitSseEvent: emitSseEvent,
    invokeGeminiCall: invokeGeminiCall,
    invokeQwenRaw: invokeQwenRaw,
    invokeGrokCall: invokeGrokCall,
    isQwenCircuitOpen: function () { return cfg.nowFn() < qwenCircuit.openUntil; },
    openWebFetchImpl: cfg.openWebFetchImpl || fetch
  });

  const prequeryFacts = createPrequeryFacts({
    cfg: cfg,
    nowFn: cfg.nowFn,
    emitSseEvent: emitSseEvent,
    invokeQwenRaw: invokeQwenRaw,
    invokeGrokCall: invokeGrokCall,
    invokeGeminiCall: invokeGeminiCall,
    surrealQuery: surrealQuery,
    isQwenCircuitOpen: function () { return cfg.nowFn() < qwenCircuit.openUntil; },
    isQwenReady: qwenAlreadyReachable,
    loadActiveSubjectFacts: loadActiveSubjectFactsBound,
    logFn: function (entry) {
      if (cfg.quietLogs) return;
      console.log(JSON.stringify(Object.assign({ ts: new Date(cfg.nowFn()).toISOString() }, entry || {})));
    }
  });

  const queryPlanner = createQueryPlanner({
    cfg: cfg,
    nowFn: cfg.nowFn,
    invokeGeminiCall: invokeGeminiCall,
    invokeGrokCall: invokeGrokCall,
    invokeQwenRaw: invokeQwenRaw,
    isQwenCircuitOpen: function () { return cfg.nowFn() < qwenCircuit.openUntil; },
    isQwenReady: qwenAlreadyReachable
  });

  const promptBuilder = createPromptBuilder({
    cfg: cfg,
    nowFn: cfg.nowFn,
    invokeQwenRaw: invokeQwenRaw,
    invokeGrokCall: invokeGrokCall,
    invokeGeminiCall: invokeGeminiCall,
    isQwenCircuitOpen: function () { return cfg.nowFn() < qwenCircuit.openUntil; },
    fetchFn: cfg.grokBotFetch || fetch
  });

  const promptAssist = createPromptAssist({
    cfg: cfg,
    invokeQwenRaw: invokeQwenRaw,
    isQwenCircuitOpen: function () { return cfg.nowFn() < qwenCircuit.openUntil; }
  });

  let comfyRenderRef = null;
  const gpuLifecycle = (overrides && overrides.gpuLifecycle) || createGpuLifecycle({
    cfg: cfg,
    fetchFn: cfg.gcpFetch || fetch,
    comfyFetch: cfg.comfyFetch || fetch,
    gpuFetch: cfg.gpuFetch || cfg.comfyFetch || fetch,
    nowFn: cfg.nowFn,
    emitSseEvent: emitSseEvent,
    dispatchParked: async function (job) {
      if (!comfyRenderRef) throw new Error('comfy_render_unready');
      return comfyRenderRef.runCommand(job.action, job.payload || {}, job.correlationId, { skipWake: true });
    }
  });

  const comfyRender = (overrides && overrides.comfyRender) || createComfyRender({
    cfg: cfg,
    fetchFn: cfg.comfyFetch || fetch,
    gpuLifecycle: gpuLifecycle
  });
  comfyRenderRef = comfyRender;

  const reefSlicer = (overrides && overrides.reefSlicer) || createReefSlicer({
    cfg: cfg,
    nowFn: cfg.nowFn,
    surrealQuery: surrealQuery,
    invokeGeminiCall: invokeGeminiCall,
    invokeGrokCall: invokeGrokCall,
    emitSseEvent: emitSseEvent,
    logFn: function (entry) {
      if (cfg.quietLogs) return;
      console.log(JSON.stringify(Object.assign({ ts: new Date(cfg.nowFn()).toISOString() }, entry || {})));
    }
  });
  reefSlicerRef = reefSlicer;

  const reefHydrator = (overrides && overrides.reefHydrator) || createReefHydrator({
    cfg: cfg,
    surrealQuery: surrealQuery,
    logFn: function (entry) {
      if (cfg.quietLogs) return;
      console.log(JSON.stringify(Object.assign({ ts: new Date(cfg.nowFn()).toISOString() }, entry || {})));
    }
  });

  const runtimeAwareness = createRuntimeAwareness({
    cfg: cfg,
    nowFn: cfg.nowFn,
    surrealQuery: surrealQuery,
    getComfyStatus: function () { return comfyRender.getStatus(); },
    getDriveConfigured: function () { return driveSink.isConfigured(); },
    loadActiveSubjectFacts: loadActiveSubjectFactsBound,
    logFn: function (entry) {
      if (cfg.quietLogs) return;
      console.log(JSON.stringify(Object.assign({ ts: new Date(cfg.nowFn()).toISOString() }, entry || {})));
    }
  });

  const networkStatus = (overrides && overrides.networkStatus) || createNetworkStatus({
    cfg: cfg,
    nowFn: cfg.nowFn,
    fetchFn: cfg.comfyFetch || fetch,
    gpuLifecycle: gpuLifecycle,
    getQwenSnapshot: function () { return qwenLifecycle ? qwenLifecycle.snapshot() : null; },
    tailscaleStatusFn: cfg.tailscaleStatusFn,
    execFileFn: cfg.networkExecFileFn,
    pingFn: cfg.networkPingFn,
    tcpProbeFn: cfg.networkTcpProbeFn
  });

  const qwenProvisioner = (overrides && overrides.qwenProvisioner) || createQwenProvisioner({
    cfg: cfg,
    execFileFn: cfg.qwenExecFileFn,
    gcpSpotBackend: cfg.gcpSpotBackend,
    logFn: function (entry) {
      if (cfg.quietLogs) return;
      console.log(JSON.stringify(Object.assign({ ts: new Date(cfg.nowFn()).toISOString() }, entry || {})));
    }
  });

  qwenLifecycle = (overrides && overrides.qwenLifecycle) || createQwenLifecycle({
    cfg: Object.assign({}, cfg, {
      qwenStateDir: (cfg.quietLogs && !(overrides && overrides.qwenStateDir)) ? '' : cfg.qwenStateDir
    }),
    provisioner: qwenProvisioner,
    nowFn: cfg.nowFn,
    fetchFn: cfg.qwenFetch || fetch,
    tailscaleStatusFn: cfg.tailscaleStatusFn,
    emitSseEvent: emitSseEvent,
    onAdoptIp: applyQwenTailscaleTarget,
    resetCircuit: resetQwenCircuit,
    getCircuitSnapshot: function () { return snapshotQwenCircuit(qwenCircuit, cfg.nowFn()); },
    logFn: function (entry) {
      if (cfg.quietLogs) return;
      console.log(JSON.stringify(Object.assign({ ts: new Date(cfg.nowFn()).toISOString() }, entry || {})));
    }
  });

  const hemmingwayWriter = (overrides && overrides.hemmingwayWriter) || createHemmingwayWriter({
    cfg: cfg,
    fetchFn: cfg.gpuFetch || cfg.comfyFetch || fetch,
    nowFn: cfg.nowFn,
    qwenLifecycle: qwenLifecycle
  });

  const writerRoutes = createWriterRoutes({
    cfg: cfg,
    writer: hemmingwayWriter,
    qwenLifecycle: qwenLifecycle,
    gpuLifecycle: gpuLifecycle,
    driveSink: driveSink,
    authoriseRequest: authoriseRequest,
    sendJson: sendJson,
    readJsonBody: readJsonBody,
    commitD028Reef: commitD028Reef,
    emitSseEvent: emitSseEvent,
    nowFn: cfg.nowFn,
    invokeGeminiCall: invokeGeminiCall
  });

  let queryAuditLog = (overrides && overrides.queryAuditLog) || null;
  let rawIntakePipeline = (overrides && overrides.rawIntakePipeline) || null;

  function getQueryAuditLog() {
    if (queryAuditLog) return queryAuditLog;
    try {
      queryAuditLog = createQueryAuditLog({
        dbPath: cfg.queryAuditLogPath,
        nowFn: cfg.nowFn
      });
    } catch (err) {
      queryAuditLog = null;
    }
    return queryAuditLog;
  }

  function getRawIntakePipeline() {
    if (rawIntakePipeline) return rawIntakePipeline;
    const auditLog = getQueryAuditLog();
    if (!auditLog) return null;
    rawIntakePipeline = createRawIntakePipeline({
      enabled: cfg.reefRawIntakeV2Enabled === true,
      auditLog: auditLog,
      surrealQuery: surrealQuery,
      nowFn: cfg.nowFn,
      llmExecutor: (overrides && overrides.rawIntakeLlmExecutor) || async function (request) {
        const prompt = request && (request.text || request.query || request.prompt) || '';
        const gw = await callOpenClawWithFallback(String(prompt), request.server_id || request.serverId, {
          mode: 'CHAT',
          rawBypass: true,
          allowGeminiFallback: true
        });
        return {
          text: gw && gw.reply ? gw.reply : '',
          server_id: request.server_id,
          client_id: request.client_id
        };
      },
      browserExecutor: (overrides && overrides.rawIntakeBrowserExecutor) || async function (request) {
        const prompt = request && (request.text || request.query || request.prompt) || '';
        const branch = await runSingleLeg('browser', String(prompt), request.server_id || request.serverId, null, {
          mode: 'CHAT',
          rawBypass: true
        });
        return {
          text: branch && branch.reply ? branch.reply : '',
          server_id: request.server_id,
          client_id: request.client_id,
          ok: Boolean(branch && branch.ok)
        };
      }
    });
    return rawIntakePipeline;
  }

  const auditLogRoutes = createAuditLogRoutes({
    getAuditLog: getQueryAuditLog,
    loadTokenIsland: (overrides && overrides.loadTokenIsland) || function (serverId) {
      return loadLatestTokenIsland(surrealQuery, serverId);
    },
    authoriseRequest: authoriseRequest,
    sendJson: sendJson
  });

  function sendUnknownOutcome(res, err, correlationId, startedAt, routeName) {
    sendJson(res, (err && err.status) || 502, {
      ok: false,
      error: 'unknown_outcome',
      outcome: 'unknown',
      retryable: true,
      detail: String((err && (err.detail || err.message)) || 'upstream_5xx')
    }, correlationId, startedAt, { route: routeName, error: 'unknown_outcome' });
  }

  function sendGrokMediaGone(res, correlationId, startedAt, routeName) {
    sendJson(res, 410, {
      ok: false,
      error: 'grok_media_deprecated',
      message: 'Grok image and video generation is deprecated. Use /abby-edge/api/render/* on the self-hosted Wan 2.2 studio.',
      successor: '/abby-edge/api/render/command'
    }, correlationId || '', startedAt, { route: routeName || 'grok_media_deprecated' });
  }

  function matchQwenPath(cleanPath) {
    if (cleanPath === '/api/qwen/wake') return { kind: 'wake' };
    if (cleanPath === '/api/qwen/sleep') return { kind: 'sleep' };
    if (cleanPath === '/api/qwen/status') return { kind: 'status' };
    return null;
  }

  function matchRenderPath(cleanPath) {
    if (cleanPath === '/api/render/status') return { kind: 'status' };
    if (cleanPath === '/api/render/prompt-assist') return { kind: 'assist' };
    if (cleanPath === '/api/render/command') return { kind: 'command' };
    if (cleanPath === '/api/render/media') return { kind: 'media' };
    if (cleanPath === '/api/render/wake') return { kind: 'wake' };
    if (cleanPath === '/api/render/sleep') return { kind: 'sleep' };
    const job = String(cleanPath || '').match(/^\/api\/render\/jobs\/([^/]+)$/);
    if (job) return { kind: 'job', promptId: decodeURIComponent(job[1] || '') };
    return null;
  }

  function handleSseEvents(req, res, url, startedAt) {
    if (sseInFlight >= cfg.maxSseClients) {
      sendJson(res, 429, { error: 'too_many_sse_streams', maxSseClients: cfg.maxSseClients }, '', startedAt);
      return;
    }
    if (req.socket) {
      if (typeof req.socket.setKeepAlive === 'function') {
        req.socket.setKeepAlive(true, cfg.sseTcpKeepAliveMs);
      }
      if (typeof req.socket.setNoDelay === 'function') {
        req.socket.setNoDelay(true);
      }
    }

    const resumeCursor = String(req.headers['last-event-id'] || url.searchParams.get('cursor') || '').slice(0, 128);
    sseInFlight += 1;
    let closed = false;
    let hb = null;

    function isDeadSocket() {
      return Boolean(closed || res.destroyed || res.writableEnded || (req.socket && req.socket.destroyed));
    }

    function writeHeartbeatOrInit(frame) {
      if (isDeadSocket()) return false;
      try {
        return Boolean(res.write(frame));
      } catch (e) {
        return false;
      }
    }

    function writeBroadcast(frame) {
      if (isDeadSocket()) return false;
      try {
        res.write(frame);
        return true;
      } catch (e) {
        return false;
      }
    }

    function cleanup(reason) {
      if (closed) return;
      closed = true;
      if (hb !== null) {
        clearInterval(hb);
        hb = null;
      }
      sseClients.delete(clientEntry);
      sseInFlight = Math.max(0, sseInFlight - 1);
      try {
        if (!res.destroyed) res.destroy();
      } catch (e) {}
      try {
        if (req.socket && !req.socket.destroyed) req.socket.destroy();
      } catch (e) {}
      logLine(200, resumeCursor, startedAt, {
        route: 'v1_events_close',
        reason: reason || 'disconnect',
        sseInFlight: sseInFlight
      });
    }

    const clientEntry = { res: res, writeBroadcast: writeBroadcast, cleanup: cleanup };
    sseClients.add(clientEntry);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    const initEvent = JSON.stringify({
      status: 'connected',
      resumeCursor: resumeCursor,
      sseInFlight: sseInFlight,
      ts: new Date(cfg.nowFn()).toISOString()
    });
    if (!writeHeartbeatOrInit('event: connected\ndata: ' + initEvent + '\n\n')) {
      cleanup('initial_write_failed');
      return;
    }
    logLine(200, resumeCursor, startedAt, { route: 'v1_events_open', sseInFlight: sseInFlight });

    hb = setInterval(function () {
      if (!writeHeartbeatOrInit(': heartbeat ' + cfg.nowFn() + '\n\n')) {
        cleanup('heartbeat_write_failed');
      }
    }, cfg.sseHeartbeatMs);
    if (hb && typeof hb.unref === 'function') hb.unref();

    req.on('aborted', function () { cleanup('req_aborted'); });
    req.on('close', function () { cleanup('req_close'); });
    res.on('close', function () { cleanup('res_close'); });
    res.on('error', function () { cleanup('res_error'); });
    if (req.socket) {
      req.socket.on('error', function () { cleanup('socket_error'); });
      req.socket.on('timeout', function () { cleanup('socket_timeout'); });
    }
  }

  function handleHealth(res, startedAt) {
    const now = cfg.nowFn();
    const gpuSnap = gpuLifecycle && gpuLifecycle.snapshot ? gpuLifecycle.snapshot() : {};
    const qwenSnap = qwenLifecycle && qwenLifecycle.snapshot ? qwenLifecycle.snapshot() : {};
    sendJson(res, 200, {
      status: 'ok',
      version: 'd075',
      gpuMode: qwenSnap.activeMode || gpuSnap.gpuMode || 'unknown',
      activeMode: qwenSnap.activeMode || 'stopped',
      hemmingwayConfigured: Boolean(hemmingwayWriter && typeof hemmingwayWriter.isConfigured === 'function'
        ? hemmingwayWriter.isConfigured()
        : cfg.hemmingwayVllmUrl),
      hemmingwayHealthy: Boolean(qwenSnap.activeMode === 'hemmingway' && qwenSnap.healthy),
      activeZone: gpuSnap.activeZone || cfg.gcpZone || 'europe-west1-b',
      activeInstanceName: gpuSnap.activeInstanceName || cfg.gcpVmName || 'comfy-render-1',
      activeIp: gpuSnap.activeIp || '',
      billingTier: gpuSnap.billingTier || 'SPOT',
      workflows: ['cr'],
      models: buildHealthModels(cfg),
      promptBuilder: promptBuilder.healthSnapshot(),
      jira: {
        configured: Boolean(jiraBridge.isConfigured()),
        allowedProjects: cfg.jiraAllowedProjects.slice()
      },
      grokImage: {
        deprecated: true,
        configured: false,
        successor: '/abby-edge/api/render/command'
      },
      grokVideo: {
        deprecated: true,
        configured: false,
        successor: '/abby-edge/api/render/command'
      },
      comfyRender: {
        configured: Boolean(cfg.comfyRenderUrl),
        successor: '/abby-edge/api/render/status',
        lifecycle: '/abby-edge/api/render/wake'
      },
      networkStatus: {
        successor: '/abby-edge/api/network/status'
      },
      driveAssetSink: {
        adapterMode: driveSink.adapterMode,
        configured: driveSink.isConfigured(),
        rootFolderName: driveSink.rootFolderName,
        pinnedRootFolderIdSet: Boolean(driveSink.getPinnedRootFolderId()),
        maxAssetBytes: driveSink.maxAssetBytes
      },
      pools: {
        inFlight: inFlight,
        maxInflight: cfg.maxInflight,
        sseInFlight: sseInFlight,
        maxSseClients: cfg.maxSseClients
      },
      limits: {
        qwenLocalMaxTokens: 'unconstrained_vllm_context',
        cloudDefaultMaxTokens: cfg.defaultMaxTokens,
        cloudMaxTokensCeiling: cfg.maxTokensCeiling,
        workflowGeminiReviewMaxTokens: cfg.workflowGeminiReviewMaxTokens,
        workflowStage2TimeoutMs: cfg.workflowStage2TimeoutMs,
        maxWorkflowBody: cfg.maxWorkflowBody
      },
      qwenCircuit: Object.assign(snapshotQwenCircuit(qwenCircuit, now), {
        probeUrl: cfg.vllmHealthUrl
      }),
      qwen: qwenSnap
    }, '', startedAt, { route: 'health' });
  }

  function sendDriveSinkError(res, err, correlationId, startedAt, routeName) {
    if (err instanceof DriveSinkError) {
      const payload = { ok: false, error: err.errorCode };
      if (err.rule) payload.rule = err.rule;
      sendJson(res, err.httpStatus, payload, correlationId, startedAt, {
        route: routeName,
        error: err.errorCode,
        rule: err.rule
      });
      return;
    }
    sendJson(res, 502, { ok: false, error: 'drive_sink_internal_error' }, correlationId, startedAt, {
      route: routeName,
      error: 'drive_sink_internal_error'
    });
  }

  function sendGrokImageError(res, err, correlationId, startedAt) {
    if (err instanceof GrokImageError) {
      const payload = { ok: false, error: err.errorCode };
      if (err.detail) payload.detail = err.detail;
      sendJson(res, err.httpStatus, payload, correlationId, startedAt, { route: 'images_grok', error: err.errorCode });
      return;
    }
    sendJson(res, 502, { ok: false, error: 'gkimage_internal_error' }, correlationId, startedAt, { route: 'images_grok', error: 'gkimage_internal_error' });
  }

  function sendGrokVideoError(res, err, correlationId, startedAt, routeName) {
    if (err instanceof GrokVideoError || (err && err.name === 'GrokVideoError')) {
      const payload = { ok: false, error: err.errorCode || 'gkvideo_error' };
      if (err.detail) payload.detail = err.detail;
      sendJson(res, err.httpStatus || 502, payload, correlationId, startedAt, {
        route: routeName,
        error: err.errorCode || 'gkvideo_error'
      });
      return;
    }
    sendJson(res, 502, { ok: false, error: 'gkvideo_internal_error' }, correlationId, startedAt, {
      route: routeName,
      error: 'gkvideo_internal_error'
    });
  }

  async function maybeSaveGrokImageToDrive(parsed, rendered, correlationId) {
    const wantsSave = parsed.saveToDrive === true || (parsed.saveToDrive && typeof parsed.saveToDrive === 'object');
    if (!wantsSave) return null;
    const prefix = sanitiseImageFilenamePrefix(
      parsed.filenamePrefix || rendered.filenamePrefix || 'v1-grok-image',
      'v1-grok-image'
    );
    let relativePath = '';
    if (parsed.saveToDrive && typeof parsed.saveToDrive === 'object') {
      relativePath = String(parsed.saveToDrive.relativePath || parsed.saveToDrive.path || '').trim();
    }
    if (!relativePath) {
      relativePath = 'media/' + prefix + '-' + String(cfg.nowFn()) + '.jpg';
    }
    let contentBase64 = rendered.b64_json || '';
    if (!contentBase64 && rendered.url) {
      const imgResp = await fetch(rendered.url, { signal: AbortSignal.timeout(cfg.grokImageTimeoutMs) });
      if (!imgResp.ok) {
        return { ok: false, error: 'gkimage_drive_fetch_failed' };
      }
      const buf = Buffer.from(await imgResp.arrayBuffer());
      contentBase64 = buf.toString('base64');
    }
    if (!contentBase64) return { ok: false, error: 'gkimage_drive_content_missing' };
    try {
      return await driveSink.saveAsset({
        correlationId: correlationId,
        relativePath: relativePath,
        mimeType: rendered.mimeType || 'image/jpeg',
        contentBase64: contentBase64,
        sourceRoute: 'images_grok'
      });
    } catch (dErr) {
      return {
        ok: false,
        error: (dErr && dErr.errorCode) || 'drive_upload_failed',
        rule: (dErr && dErr.rule) || null
      };
    }
  }

  function sendJiraError(res, err, correlationId, startedAt, routeName) {
    if (err instanceof JiraBridgeError || (err && err.name === 'JiraBridgeError')) {
      const payload = { ok: false, error: err.errorCode || 'jira_error' };
      sendJson(res, err.httpStatus || 502, payload, correlationId, startedAt, {
        route: routeName,
        error: err.errorCode || 'jira_error'
      });
      return;
    }
    sendJson(res, 502, { ok: false, error: 'jira_internal_error' }, correlationId, startedAt, {
      route: routeName,
      error: 'jira_internal_error'
    });
  }

  function parseGemVerdictJson(rawText) {
    let candidate = String(rawText || '').trim();
    if (candidate.indexOf('```') === 0) {
      candidate = candidate.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    }
    const parsed = JSON.parse(candidate);
    const verdict = String(parsed.verdict || '').toUpperCase();
    if (verdict !== 'PASS' && verdict !== 'NEEDS_WORK' && verdict !== 'BLOCKED') {
      throw new Error('gem_verdict_invalid');
    }
    const recommended = String(parsed.recommendedStatus || '');
    const allowedStatus = ['In Progress', 'In Review', 'Done'];
    return {
      verdict: verdict,
      tldr: String(parsed.tldr || '').trim().slice(0, 600),
      findings: Array.isArray(parsed.findings) ? parsed.findings.map(function (x) { return String(x).trim(); }).filter(Boolean).slice(0, 16) : [],
      missingCriteria: Array.isArray(parsed.missingCriteria) ? parsed.missingCriteria.map(function (x) { return String(x).trim(); }).filter(Boolean).slice(0, 16) : [],
      recommendedStatus: allowedStatus.indexOf(recommended) !== -1 ? recommended : 'In Review'
    };
  }

  function formatGemAuditComment(issueKey, correlationId, verdict) {
    const lines = [
      '[Gem • Abby Reef Architect Review | Verdict: ' + verdict.verdict + ' | Corr: ' + correlationId + ']',
      '',
      'TL;DR',
      verdict.tldr || 'Gem returned a verdict without a summary.',
      '',
      'FINDINGS'
    ];
    (verdict.findings.length ? verdict.findings : ['No concrete findings were returned.']).forEach(function (item) {
      lines.push('- ' + item);
    });
    lines.push('');
    lines.push('MISSING CRITERIA');
    (verdict.missingCriteria.length ? verdict.missingCriteria : ['None recorded.']).forEach(function (item) {
      lines.push('- ' + item);
    });
    lines.push('');
    lines.push('Recommended status: ' + verdict.recommendedStatus);
    lines.push('Ticket: ' + issueKey);
    return lines.join('\n');
  }

  function buildGemReviewPrompt(issue, extras) {
    const comments = (issue.comments || []).slice(-5).map(function (c, idx) {
      return String(idx + 1) + '. ' + (c.author || 'unknown') + ': ' + String(c.body || '').slice(0, 800);
    }).join('\n');
    return [
      'You are Gem, the adversarial OKF v0.1 Architect reviewing a live Abby Reef Jira ticket.',
      'Return STRICT JSON only. Never use tables, grids, ASCII art, or markdown table syntax.',
      'JSON schema:',
      '{"verdict":"PASS"|"NEEDS_WORK"|"BLOCKED","tldr":"2-line plain verdict summary","findings":["concrete bolt or verification point"],"missingCriteria":["unmet requirement or empty array"],"recommendedStatus":"In Progress"|"In Review"|"Done"}',
      '',
      'Ticket: ' + issue.key,
      'Status: ' + (issue.status || ''),
      'Summary: ' + (issue.summary || ''),
      'Description:',
      String(issue.description || '').slice(0, 6000),
      '',
      'Last comments:',
      comments || '(none)',
      '',
      'Supplementary context:',
      String((extras && extras.supplementaryContext) || '').slice(0, 4000),
      '',
      'Code or diff snippet:',
      String((extras && extras.codeOrDiffSnippet) || '').slice(0, 8000)
    ].join('\n');
  }

  async function commitJiraProvenance(correlationId, routeName, queryText, replyText, issueKey) {
    const branchWrap = [{
      leg: 'jira',
      ok: true,
      status: 'ok',
      timeoutMs: cfg.jiraTimeoutMs,
      durationMs: 0,
      reply: replyText
    }];
    return commitD028Reef(correlationId, routeName, queryText, branchWrap, replyText, [], [issueKey]);
  }

  function matchJiraPath(cleanPath) {
    const p = String(cleanPath || '');
    if (p === '/v1/jira/issues') return { kind: 'collection' };
    const m = p.match(/^\/v1\/jira\/issues\/([^/]+)(?:\/(comment|transition|gem-review))?$/);
    if (!m) return null;
    return { kind: m[2] || 'item', issueKey: decodeURIComponent(m[1]) };
  }

  async function postCrJiraReceipt(jiraIssueKey, wfResult, correlationId) {
    const parsed = canonicalIssueKey(jiraIssueKey);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    if (cfg.jiraAllowedProjects.indexOf(parsed.projectKey) === -1) {
      return { ok: false, error: 'jira_project_forbidden' };
    }
    if (!jiraBridge.isConfigured()) return { ok: false, error: 'jira_unconfigured' };
    const driveUri = wfResult && wfResult.driveAsset && wfResult.driveAsset.driveUri
      ? String(wfResult.driveAsset.driveUri)
      : '';
    const historyId = wfResult && wfResult.reef && wfResult.reef.historyId
      ? String(wfResult.reef.historyId)
      : '';
    const receipt = [
      '[CR Gate Receipt | ' + parsed.issueKey + ']',
      'workflowStatus: ' + String((wfResult && wfResult.workflowStatus) || 'STEP_FAILED'),
      'correlationId: ' + correlationId,
      'historyId: ' + (historyId || '(none)'),
      driveUri ? ('driveUri: ' + driveUri) : 'driveUri: (none)'
    ].join('\n');
    const posted = await jiraBridge.addComment(parsed.issueKey, receipt);
    emitSseEvent('jira.issue.commented', {
      correlationId: correlationId,
      issueKey: parsed.issueKey,
      commentId: posted.commentId,
      source: 'workflow_cr_receipt'
    });
    return { ok: true, issueKey: parsed.issueKey, commentId: posted.commentId };
  }

  const server = http.createServer(function (req, res) {
    const startedAt = cfg.nowFn();
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const originalPath = url.pathname;
    const cleanPath = originalPath.replace(/^\/abby-edge(?=\/)/i, '');
    installSlidingSessionCookie(req, res, cleanPath);

    if (req.method === 'GET' && isLegacyConsolePath(cleanPath)) {
      sendJson(res, 404, { error: 'not_found' }, '', startedAt);
      return;
    }

    if (req.method === 'GET' && isArc01HtmlPath(cleanPath)) {
      sendConsoleHtml(req, res, originalPath, startedAt);
      return;
    }

    if (req.method === 'GET' && isArc01ManifestPath(cleanPath)) {
      sendConsoleManifest(req, res, originalPath, startedAt);
      return;
    }

    if (req.method === 'GET' && cleanPath === '/v1/console/auth-methods') {
      sendJson(res, 200, {
        pinEnabled: Boolean(cfg.consolePinHash),
        passkeyEnabled: passkeyAuth.count() > 0,
        edgeTokenEnabled: Boolean(cfg.clientToken)
      }, '', startedAt, { route: 'console_auth_methods' });
      return;
    }

    if (req.method === 'POST' && cleanPath === '/v1/console/pin') {
      if ((req.headers['content-type'] || '').indexOf('application/json') === -1) {
        sendJson(res, 415, { error: 'json_only' }, '', startedAt);
        return;
      }
      readJsonBody(req, cfg.maxBody).then(function (bodyRes) {
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error, maxBytes: bodyRes.maxBytes }, '', startedAt);
          return;
        }
        if (!cfg.consolePinHash) {
          sendJson(res, 404, { error: 'pin_not_configured' }, '', startedAt, { route: 'console_pin' });
          return;
        }
        const ip = clientIp(req);
        const limit = pinRateLimiter.check(ip);
        if (limit.limited) {
          const payload = JSON.stringify({ error: 'pin_rate_limited', retryAfterSec: limit.retryAfterSec });
          res.writeHead(429, {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
            'Cache-Control': 'no-store',
            'Retry-After': String(limit.retryAfterSec)
          });
          res.end(payload);
          logLine(429, '', startedAt, { route: 'console_pin' });
          return;
        }
        const candidate = bodyRes.parsed && typeof bodyRes.parsed.pin === 'string' ? bodyRes.parsed.pin : '';
        if (!verifyConsolePin(candidate, cfg.consolePinHash)) {
          pinRateLimiter.recordFailure(ip);
          sendJson(res, 401, { error: 'invalid_pin' }, '', startedAt, { route: 'console_pin' });
          return;
        }
        pinRateLimiter.clear(ip);
        const signed = mintConsoleSessionValue();
        const payload = JSON.stringify({ ok: true, mode: 'pin' });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'Set-Cookie': buildSessionCookie(req, signed, cfg.sessionTtlSec),
          'Cache-Control': 'no-store'
        });
        res.end(payload);
        logLine(200, '', startedAt, { route: 'console_pin' });
      });
      return;
    }

    if (req.method === 'POST' && (cleanPath === '/v1/console/session' || cleanPath === '/v1/console/logout')) {
      if ((req.headers['content-type'] || '').indexOf('application/json') === -1) {
        sendJson(res, 415, { error: 'json_only' }, '', startedAt);
        return;
      }
      readJsonBody(req, cfg.maxBody).then(function (bodyRes) {
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error, maxBytes: bodyRes.maxBytes }, '', startedAt);
          return;
        }
        if (cleanPath === '/v1/console/logout') {
          const headers = {
            'Content-Type': 'application/json',
            'Set-Cookie': buildSessionCookie(req, '', 0),
            'Cache-Control': 'no-store'
          };
          const payload = JSON.stringify({ ok: true, loggedOut: true });
          headers['Content-Length'] = Buffer.byteLength(payload);
          res.writeHead(200, headers);
          res.end(payload);
          logLine(200, '', startedAt, { route: 'console_logout' });
          return;
        }
        const ip = clientIp(req);
        if (sessionRateLimited(ip)) {
          sendJson(res, 429, { error: 'too_many_session_attempts' }, '', startedAt, { route: 'console_session' });
          return;
        }
        const candidate = bodyRes.parsed && typeof bodyRes.parsed.token === 'string' ? bodyRes.parsed.token : '';
        if (!cfg.clientToken || !timingSafeEqualStr(candidate, cfg.clientToken)) {
          recordSessionFailure(ip);
          sendJson(res, 401, { error: 'unauthorized' }, '', startedAt, { route: 'console_session' });
          return;
        }
        clearSessionFailures(ip);
        const signed = mintConsoleSessionValue();
        const payload = JSON.stringify({ ok: true, paired: true, maxAge: cfg.sessionTtlSec });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'Set-Cookie': buildSessionCookie(req, signed, cfg.sessionTtlSec),
          'Cache-Control': 'no-store'
        });
        res.end(payload);
        logLine(200, '', startedAt, { route: 'console_session' });
      });
      return;
    }

    if (cleanPath === '/v1/auth/passkey/status' && req.method === 'GET') {
      const rpId = resolveWebAuthnRpId(req);
      try {
        sendJson(res, 200, passkeyAuth.status(authorised(req), rpId), '', startedAt, { route: 'passkey_status' });
      } catch (err) {
        sendPasskeyError(res, err, startedAt, 'passkey_status');
      }
      return;
    }

    if (cleanPath === '/v1/auth/passkey/register/options' && req.method === 'POST') {
      const gate = authoriseRequest(req, true);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error }, '', startedAt);
        return;
      }
      if ((req.headers['content-type'] || '').indexOf('application/json') === -1) {
        sendJson(res, 415, { error: 'json_only' }, '', startedAt);
        return;
      }
      readJsonBody(req, cfg.maxBody).then(function (bodyRes) {
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error, maxBytes: bodyRes.maxBytes }, '', startedAt);
          return;
        }
        try {
          const options = passkeyAuth.createRegisterOptions(resolveWebAuthnRpId(req), resolveWebAuthnOrigin(req));
          sendJson(res, 200, options, '', startedAt, { route: 'passkey_register_options' });
        } catch (err) {
          sendPasskeyError(res, err, startedAt, 'passkey_register_options');
        }
      });
      return;
    }

    if (cleanPath === '/v1/auth/passkey/register/verify' && req.method === 'POST') {
      const gate = authoriseRequest(req, true);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error }, '', startedAt);
        return;
      }
      if ((req.headers['content-type'] || '').indexOf('application/json') === -1) {
        sendJson(res, 415, { error: 'json_only' }, '', startedAt);
        return;
      }
      readJsonBody(req, cfg.maxBody).then(function (bodyRes) {
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error, maxBytes: bodyRes.maxBytes }, '', startedAt);
          return;
        }
        try {
          const saved = passkeyAuth.verifyRegister(bodyRes.parsed, resolveWebAuthnRpId(req), resolveWebAuthnOrigin(req));
          sendJson(res, 200, saved, '', startedAt, { route: 'passkey_register_verify' });
        } catch (err) {
          sendPasskeyError(res, err, startedAt, 'passkey_register_verify');
        }
      });
      return;
    }

    if (cleanPath === '/v1/auth/passkey/login/options' && req.method === 'POST') {
      const afterBody = function () {
        try {
          if (passkeyAuth.count() === 0) {
            sendJson(res, 404, { ok: false, error: 'no_passkeys' }, '', startedAt, { route: 'passkey_login_options' });
            return;
          }
          const options = passkeyAuth.createLoginOptions(resolveWebAuthnRpId(req), resolveWebAuthnOrigin(req));
          sendJson(res, 200, options, '', startedAt, { route: 'passkey_login_options' });
        } catch (err) {
          sendPasskeyError(res, err, startedAt, 'passkey_login_options');
        }
      };
      if ((req.headers['content-type'] || '').indexOf('application/json') !== -1) {
        readJsonBody(req, cfg.maxBody).then(function (bodyRes) {
          if (!bodyRes.ok) {
            sendJson(res, bodyRes.status, { error: bodyRes.error, maxBytes: bodyRes.maxBytes }, '', startedAt);
            return;
          }
          afterBody();
        });
        return;
      }
      afterBody();
      return;
    }

    if (cleanPath === '/v1/auth/passkey/login/verify' && req.method === 'POST') {
      if ((req.headers['content-type'] || '').indexOf('application/json') === -1) {
        sendJson(res, 415, { error: 'json_only' }, '', startedAt);
        return;
      }
      readJsonBody(req, cfg.maxBody).then(function (bodyRes) {
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error, maxBytes: bodyRes.maxBytes }, '', startedAt);
          return;
        }
        try {
          passkeyAuth.verifyLogin(bodyRes.parsed, resolveWebAuthnRpId(req), resolveWebAuthnOrigin(req));
          const signed = mintConsoleSessionValue();
          const payload = JSON.stringify({ ok: true, sessionDays: 30, sliding: true });
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
            'Set-Cookie': buildSessionCookie(req, signed, cfg.sessionTtlSec),
            'Cache-Control': 'no-store'
          });
          res.end(payload);
          logLine(200, '', startedAt, { route: 'passkey_login_verify' });
        } catch (err) {
          sendPasskeyError(res, err, startedAt, 'passkey_login_verify');
        }
      });
      return;
    }

    const passkeyDeleteMatch = cleanPath.match(/^\/v1\/auth\/passkey\/([^/]+)$/);
    if (passkeyDeleteMatch && req.method === 'DELETE') {
      const gate = authoriseRequest(req, true);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error }, '', startedAt);
        return;
      }
      try {
        const removed = passkeyAuth.deleteCredential(decodeURIComponent(passkeyDeleteMatch[1]));
        sendJson(res, 200, removed, '', startedAt, { route: 'passkey_delete' });
      } catch (err) {
        sendPasskeyError(res, err, startedAt, 'passkey_delete');
      }
      return;
    }

    if (req.method === 'GET' && (cleanPath === '/health' || cleanPath === '/v1/events')) {
      const gate = authoriseRequest(req, false);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error }, '', startedAt);
        return;
      }
      if (cleanPath === '/health') {
        handleHealth(res, startedAt);
        return;
      }
      handleSseEvents(req, res, url, startedAt);
      return;
    }

    if ((cleanPath === '/v1/images/grok' || cleanPath === '/images/grok') && req.method === 'POST') {
      const gate = authoriseRequest(req, true);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error }, '', startedAt);
        return;
      }
      sendGrokMediaGone(res, '', startedAt, 'images_grok_deprecated');
      return;
    }

    if (cleanPath === '/v1/grok/video/config' && (req.method === 'GET' || req.method === 'POST' || req.method === 'PUT')) {
      const mutating = req.method !== 'GET';
      const gate = authoriseRequest(req, mutating);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error }, '', startedAt);
        return;
      }
      sendGrokMediaGone(res, '', startedAt, 'grok_video_config_deprecated');
      return;
    }

    const videoStatusMatch = cleanPath.match(/^\/v1\/grok\/video\/status\/([^/]+)$/);
    if (videoStatusMatch && req.method === 'GET') {
      const gate = authoriseRequest(req, false);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error }, '', startedAt);
        return;
      }
      sendGrokMediaGone(res, '', startedAt, 'grok_video_status_deprecated');
      return;
    }

    if (cleanPath === '/v1/grok/video/generate' && req.method === 'POST') {
      const gate = authoriseRequest(req, true);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error }, '', startedAt);
        return;
      }
      sendGrokMediaGone(res, '', startedAt, 'grok_video_generate_deprecated');
      return;
    }

    const qwenMatch = matchQwenPath(cleanPath);
    if (qwenMatch) {
      const mutating = qwenMatch.kind === 'wake' || qwenMatch.kind === 'sleep';
      const gate = authoriseRequest(req, mutating);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error }, '', startedAt);
        return;
      }
      const hdrCid = (typeof req.headers['x-correlation-id'] === 'string')
        ? String(req.headers['x-correlation-id']).trim()
        : '';
      if (qwenMatch.kind === 'status' && req.method === 'GET') {
        qwenLifecycle.refreshHealth().then(function (snap) {
          sendJson(res, 200, Object.assign({ ok: true }, snap), hdrCid, startedAt, { route: 'qwen_status' });
        }).catch(function () {
          sendJson(res, 200, Object.assign({ ok: true }, qwenLifecycle.snapshot()), hdrCid, startedAt, { route: 'qwen_status' });
        });
        return;
      }
      if ((qwenMatch.kind === 'wake' || qwenMatch.kind === 'sleep') && req.method === 'POST') {
        if ((req.headers['content-type'] || '').indexOf('application/json') === -1) {
          sendJson(res, 415, { error: 'json_only' }, '', startedAt);
          return;
        }
        readJsonBody(req, cfg.maxBody).then(async function (bodyRes) {
          if (!bodyRes.ok) {
            sendJson(res, bodyRes.status, { error: bodyRes.error, maxBytes: bodyRes.maxBytes }, '', startedAt);
            return;
          }
          try {
            if (qwenMatch.kind === 'wake') {
              const current = qwenLifecycle.snapshot();
              if (current.state === 'ONLINE' && current.healthy) {
                const woke = await qwenLifecycle.wake({ source: 'manual' });
                sendJson(res, 200, Object.assign({ ok: true }, woke), hdrCid, startedAt, { route: 'qwen_wake' });
                return;
              }
              const pending = qwenLifecycle.wake({ source: 'manual' });
              pending.catch(function () {});
              const snap = qwenLifecycle.snapshot();
              sendJson(res, 202, Object.assign({ ok: true, accepted: true }, snap, { state: snap.state === 'ONLINE' ? snap.state : 'WAKING', waking: true }), hdrCid, startedAt, { route: 'qwen_wake' });
              return;
            }
            const slept = await qwenLifecycle.sleep({ reason: 'manual' });
            sendJson(res, 200, Object.assign({ ok: true }, slept), hdrCid, startedAt, { route: 'qwen_sleep' });
          } catch (err) {
            const snap = qwenLifecycle.snapshot();
            sendJson(res, err.status || 502, {
              ok: false,
              error: snap.lastError || String((err && err.message) || 'qwen_lifecycle_failed'),
              status: snap
            }, hdrCid, startedAt, { route: qwenMatch.kind === 'wake' ? 'qwen_wake' : 'qwen_sleep' });
          }
        });
        return;
      }
      sendJson(res, 405, { error: 'method_not_allowed' }, '', startedAt);
      return;
    }

    const renderMatch = matchRenderPath(cleanPath);
    if (renderMatch) {
      const mutating = renderMatch.kind === 'assist' || renderMatch.kind === 'command' || renderMatch.kind === 'wake' || renderMatch.kind === 'sleep';
      const gate = authoriseRequest(req, mutating);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error }, '', startedAt);
        return;
      }
      const hdrCid = (typeof req.headers['x-correlation-id'] === 'string')
        ? String(req.headers['x-correlation-id']).trim()
        : '';

      if (renderMatch.kind === 'status' && req.method === 'GET') {
        comfyRender.getStatus().then(function (statusBody) {
          sendJson(res, 200, statusBody, hdrCid, startedAt, { route: 'render_status' });
        }).catch(function () {
          sendJson(res, 200, { online: false }, hdrCid, startedAt, { route: 'render_status' });
        });
        return;
      }

      if (renderMatch.kind === 'job' && req.method === 'GET') {
        comfyRender.getJob(renderMatch.promptId).then(async function (jobBody) {
          const media = Array.isArray(jobBody && jobBody.media) ? jobBody.media : [];
          const imageMode = String((jobBody && jobBody.mode) || '').toLowerCase() === 'image';
          const still = media.find(function (item) { return item && /\.(png|jpe?g|webp)$/i.test(String(item.filename || '')); });
          const mp4 = media.find(function (item) { return item && /\.mp4$/i.test(String(item.filename || '')); });
          const driveItem = imageMode ? still : (mp4 || still);
          if (jobBody && jobBody.state === 'completed' && driveItem && driveSink && driveSink.isConfigured() && typeof comfyRender.fetchMediaBuffer === 'function') {
            try {
              const fetched = await comfyRender.fetchMediaBuffer(driveItem);
              const stillName = String(driveItem.filename || '');
              const mimeType = /\.png$/i.test(stillName)
                ? 'image/png'
                : (/\.jpe?g$/i.test(stillName) ? 'image/jpeg' : (/\.webp$/i.test(stillName) ? 'image/webp' : 'video/mp4'));
              const saved = await driveSink.saveAsset({
                correlationId: hdrCid || renderMatch.promptId,
                relativePath: 'renders/' + driveItem.filename,
                mimeType: mimeType,
                contentBase64: fetched.buffer.toString('base64'),
                sourceRoute: mimeType.indexOf('image/') === 0 ? 'render_still' : 'render_mp4'
              });
              jobBody.driveAsset = saved;
              jobBody.driveUri = saved && saved.driveUri ? saved.driveUri : '';
              jobBody.driveViewUrl = saved && saved.viewUrl ? saved.viewUrl : '';
            } catch (driveErr) {
              jobBody.driveAsset = {
                ok: false,
                error: (driveErr && driveErr.errorCode) || String((driveErr && driveErr.message) || 'drive_upload_failed')
              };
            }
          }
          sendJson(res, 200, jobBody, hdrCid, startedAt, { route: 'render_job' });
        }).catch(function (err) {
          sendJson(res, err.status || 502, { ok: false, error: String((err && err.message) || 'render_job_failed') }, hdrCid, startedAt, { route: 'render_job' });
        });
        return;
      }

      if (renderMatch.kind === 'media' && req.method === 'GET') {
        comfyRender.streamMedia(req, res, {
          filename: url.searchParams.get('filename'),
          subfolder: url.searchParams.get('subfolder') || '',
          type: url.searchParams.get('type') || ''
        }).then(function (streamed) {
          if (streamed && streamed.ok === false && !res.headersSent) {
            sendJson(res, streamed.status || 400, { ok: false, error: streamed.error }, hdrCid, startedAt, { route: 'render_media' });
          } else {
            logLine(res.statusCode || 200, hdrCid, startedAt, { route: 'render_media' });
          }
        }).catch(function (err) {
          if (!res.headersSent) {
            sendJson(res, 502, { ok: false, error: String((err && err.message) || 'render_media_failed') }, hdrCid, startedAt, { route: 'render_media' });
          }
        });
        return;
      }

      if ((renderMatch.kind === 'wake' || renderMatch.kind === 'sleep') && req.method === 'POST') {
        if ((req.headers['content-type'] || '').indexOf('application/json') === -1) {
          sendJson(res, 415, { error: 'json_only' }, '', startedAt);
          return;
        }
        readJsonBody(req, cfg.maxBody).then(async function (bodyRes) {
          if (!bodyRes.ok) {
            sendJson(res, bodyRes.status, { error: bodyRes.error, maxBytes: bodyRes.maxBytes }, '', startedAt);
            return;
          }
          const parsed = bodyRes.parsed || {};
          const correlationId = hdrCid
            || ((typeof parsed.correlationId === 'string' && parsed.correlationId) ? parsed.correlationId : ('gpu-' + cfg.nowFn()));
          const clientRequestId = (typeof req.headers['x-client-request-id'] === 'string' && req.headers['x-client-request-id'])
            || (typeof parsed.clientRequestId === 'string' ? parsed.clientRequestId : '');
          try {
            if (renderMatch.kind === 'wake') {
              const woke = await gpuLifecycle.wake({ correlationId: correlationId, clientRequestId: clientRequestId });
              if (typeof networkStatus.clearCache === 'function') networkStatus.clearCache();
              sendJson(res, 200, woke, correlationId, startedAt, { route: 'render_wake' });
              return;
            }
            const slept = await gpuLifecycle.sleep({
              correlationId: correlationId,
              clientRequestId: clientRequestId,
              force: parsed.force === true
            });
            if (typeof networkStatus.clearCache === 'function') networkStatus.clearCache();
            sendJson(res, 200, slept, correlationId, startedAt, { route: 'render_sleep' });
          } catch (err) {
            if (err && err.status === 409) {
              sendJson(res, 409, {
                ok: false,
                error: 'queue_running',
                queue_running: err.queue_running || 1,
                message: 'comfy-render-1 still has a running job. Pass force: true to stop anyway.'
              }, correlationId, startedAt, { route: 'render_sleep' });
              return;
            }
            if (err && (err.outcome === 'unknown' || (err.status && err.status >= 500))) {
              sendUnknownOutcome(res, err, correlationId, startedAt, renderMatch.kind === 'wake' ? 'render_wake' : 'render_sleep');
              return;
            }
            sendJson(res, err.status || 502, { ok: false, error: String((err && err.message) || 'gpu_lifecycle_failed') }, correlationId, startedAt, {
              route: renderMatch.kind === 'wake' ? 'render_wake' : 'render_sleep'
            });
          }
        });
        return;
      }

      if ((renderMatch.kind === 'assist' || renderMatch.kind === 'command') && req.method === 'POST') {
        if ((req.headers['content-type'] || '').indexOf('application/json') === -1) {
          sendJson(res, 415, { error: 'json_only' }, '', startedAt);
          return;
        }
        if (inFlight >= cfg.maxInflight) {
          sendJson(res, 429, { error: 'too_many_requests' }, '', startedAt);
          return;
        }
        const bodyLimit = renderMatch.kind === 'command' ? cfg.maxRenderBody : cfg.maxBody;
        readJsonBody(req, bodyLimit).then(async function (bodyRes) {
          if (!bodyRes.ok) {
            sendJson(res, bodyRes.status, { error: bodyRes.error, maxBytes: bodyRes.maxBytes }, '', startedAt);
            return;
          }
          const parsed = bodyRes.parsed || {};
          const correlationId = hdrCid
            || ((typeof parsed.correlationId === 'string' && parsed.correlationId) ? parsed.correlationId : ('render-' + cfg.nowFn()));
          if (typeof correlationId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(correlationId)) {
            sendJson(res, 400, { error: 'correlationId_invalid' }, '', startedAt);
            return;
          }
          inFlight += 1;
          try {
            if (renderMatch.kind === 'assist') {
              const assisted = await promptAssist.assist(parsed, correlationId);
              const status = assisted.ok ? 200 : 400;
              sendJson(res, status, Object.assign({ correlationId: correlationId }, assisted), correlationId, startedAt, { route: 'render_prompt_assist' });
              return;
            }
            const action = String(parsed.action || '');
            const result = await comfyRender.runCommand(action, parsed.payload || {}, correlationId);
            sendJson(res, 200, result, correlationId, startedAt, { route: 'render_command', action: action });
          } catch (err) {
            if (err && err.outcome === 'unknown') {
              sendUnknownOutcome(res, err, correlationId, startedAt, 'render_command');
              return;
            }
            sendJson(res, err.status || 502, { ok: false, error: String((err && err.message) || 'render_command_failed') }, correlationId, startedAt, { route: 'render_command' });
          } finally {
            inFlight = Math.max(0, inFlight - 1);
          }
        });
        return;
      }

      sendJson(res, 405, { error: 'method_not_allowed' }, hdrCid, startedAt, { route: 'render' });
      return;
    }

    if (cleanPath === '/v1/writer/status' || cleanPath === '/v1/writer/hemmingway' || cleanPath === '/v1/gpu/mode' || cleanPath === '/v1/qwen/mode') {
      writerRoutes.handle(req, res, cleanPath, startedAt).catch(function (err) {
        sendJson(res, 500, { error: String((err && err.message) || 'writer_route_failed') }, '', startedAt);
      });
      return;
    }

    if (cleanPath === '/v1/audit/queries' || cleanPath.indexOf('/v1/audit/queries/') === 0) {
      auditLogRoutes.handle(req, res, cleanPath, startedAt, url).catch(function (err) {
        sendJson(res, 500, { error: String((err && err.message) || 'audit_route_failed') }, '', startedAt);
      });
      return;
    }

    if (cleanPath === '/api/network/status') {
      const gate = authoriseRequest(req, false);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error }, '', startedAt);
        return;
      }
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method_not_allowed' }, '', startedAt, { route: 'network_status' });
        return;
      }
      const verify = url.searchParams.get('verify') === '1' || url.searchParams.get('verify') === 'true';
      networkStatus.getStatus({ verify: verify }).then(function (body) {
        sendJson(res, 200, body, '', startedAt, { route: 'network_status', verify: verify });
      }).catch(function (err) {
        sendJson(res, err.status || 503, { ok: false, error: String((err && err.message) || 'network_status_failed') }, '', startedAt, { route: 'network_status' });
      });
      return;
    }

    const jiraMatch = matchJiraPath(cleanPath);
    if (jiraMatch && (req.method === 'GET' || req.method === 'POST')) {
      const mutating = req.method === 'POST';
      const gate = authoriseRequest(req, mutating);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error }, '', startedAt);
        return;
      }
      if (cfg.jiraBaseUrlError) {
        sendJson(res, 400, { ok: false, error: 'jira_base_url_invalid' }, '', startedAt, { route: 'jira' });
        return;
      }
      if (!jiraBridge.isConfigured()) {
        sendJson(res, 503, { ok: false, error: 'jira_unconfigured' }, '', startedAt, { route: 'jira' });
        return;
      }

      if (req.method === 'GET' && jiraMatch.kind === 'collection') {
        const projectKey = url.searchParams.get('project') || cfg.jiraAllowedProjects[0] || 'AR';
        const statusCategory = url.searchParams.get('statusCategory') || url.searchParams.get('category') || '';
        const limit = url.searchParams.get('limit');
        const nextPageToken = url.searchParams.get('nextPageToken') || '';
        jiraBridge.listIssues({
          projectKey: projectKey,
          statusCategory: statusCategory,
          limit: limit,
          nextPageToken: nextPageToken
        }).then(function (listed) {
          sendJson(res, 200, listed, '', startedAt, { route: 'jira_list', projectKey: listed.projectKey });
        }).catch(function (err) {
          sendJiraError(res, err, '', startedAt, 'jira_list');
        });
        return;
      }

      if (req.method === 'GET' && jiraMatch.kind === 'item') {
        jiraBridge.getIssue(jiraMatch.issueKey, 10).then(function (issue) {
          sendJson(res, 200, issue, '', startedAt, { route: 'jira_get', issueKey: issue.key });
        }).catch(function (err) {
          sendJiraError(res, err, '', startedAt, 'jira_get');
        });
        return;
      }

      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' }, '', startedAt);
        return;
      }
      if ((req.headers['content-type'] || '').indexOf('application/json') === -1) {
        sendJson(res, 415, { error: 'json_only' }, '', startedAt);
        return;
      }
      if (inFlight >= cfg.maxInflight) {
        sendJson(res, 429, { error: 'too_many_requests' }, '', startedAt);
        return;
      }

      readJsonBody(req, cfg.maxBody).then(async function (bodyRes) {
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error, maxBytes: bodyRes.maxBytes }, '', startedAt);
          return;
        }
        const parsed = bodyRes.parsed || {};
        const hdrCid = req.headers['x-correlation-id'];
        const correlationId = (typeof hdrCid === 'string' && hdrCid.trim())
          ? hdrCid.trim()
          : ((typeof parsed.correlationId === 'string' && parsed.correlationId) ? parsed.correlationId : ('jira-' + cfg.nowFn()));
        if (typeof correlationId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(correlationId)) {
          sendJson(res, 400, { error: 'correlationId_invalid' }, '', startedAt);
          return;
        }

        inFlight += 1;
        try {
          if (jiraMatch.kind === 'collection') {
            const created = await jiraBridge.createIssue({
              projectKey: parsed.projectKey || 'GW',
              summary: parsed.summary,
              description: parsed.description,
              issueType: parsed.issueType || 'Task',
              labels: parsed.labels
            });
            let reef = { committed: false };
            try {
              reef = await commitJiraProvenance(
                correlationId,
                'jira_issue_create',
                'JIRA CREATE ' + created.key + ': ' + created.summary,
                created.key,
                created.key
              );
            } catch (re) {
              reef = { committed: false, error: String((re && re.message) || 'reef_commit_failed') };
            }
            emitSseEvent('jira.issue.created', {
              correlationId: correlationId,
              issueKey: created.key,
              summary: created.summary,
              historyId: (reef && reef.historyId) || ''
            });
            sendJson(res, 200, Object.assign({}, created, { correlationId: correlationId, reef: reef }), correlationId, startedAt, {
              route: 'jira_create',
              issueKey: created.key
            });
            return;
          }

          if (jiraMatch.kind === 'comment') {
            const commentText = typeof parsed.comment === 'string' ? parsed.comment
              : (typeof parsed.body === 'string' ? parsed.body : '');
            const commented = await jiraBridge.addComment(jiraMatch.issueKey, commentText);
            let reef = { committed: false };
            try {
              reef = await commitJiraProvenance(
                correlationId,
                'jira_issue_comment',
                'JIRA COMMENT ' + commented.issueKey,
                commented.body,
                commented.issueKey
              );
            } catch (re) {
              reef = { committed: false, error: String((re && re.message) || 'reef_commit_failed') };
            }
            emitSseEvent('jira.issue.commented', {
              correlationId: correlationId,
              issueKey: commented.issueKey,
              commentId: commented.commentId,
              historyId: (reef && reef.historyId) || ''
            });
            sendJson(res, 200, Object.assign({}, commented, { correlationId: correlationId, reef: reef }), correlationId, startedAt, {
              route: 'jira_comment',
              issueKey: commented.issueKey
            });
            return;
          }

          if (jiraMatch.kind === 'transition') {
            const moved = await jiraBridge.transitionIssue(jiraMatch.issueKey, {
              transitionId: parsed.transitionId,
              transition: parsed.transition,
              transitionTo: parsed.transitionTo,
              name: parsed.name,
              comment: parsed.comment
            });
            let reef = { committed: false };
            try {
              reef = await commitJiraProvenance(
                correlationId,
                'jira_issue_transition',
                'JIRA TRANSITION ' + moved.issueKey + ' -> ' + (moved.to || moved.transitionName),
                moved.transitionId,
                moved.issueKey
              );
            } catch (re) {
              reef = { committed: false, error: String((re && re.message) || 'reef_commit_failed') };
            }
            if (moved.comment) {
              emitSseEvent('jira.issue.commented', {
                correlationId: correlationId,
                issueKey: moved.issueKey,
                commentId: moved.comment.commentId,
                historyId: (reef && reef.historyId) || ''
              });
            }
            emitSseEvent('jira.issue.transitioned', {
              correlationId: correlationId,
              issueKey: moved.issueKey,
              transitionId: moved.transitionId,
              to: moved.to,
              historyId: (reef && reef.historyId) || ''
            });
            sendJson(res, 200, Object.assign({}, moved, { correlationId: correlationId, reef: reef }), correlationId, startedAt, {
              route: 'jira_transition',
              issueKey: moved.issueKey
            });
            return;
          }

          if (jiraMatch.kind === 'gem-review') {
            const issue = await jiraBridge.getIssue(jiraMatch.issueKey, 10);
            const gem = await invokeGeminiCall({
              prompt: buildGemReviewPrompt(issue, {
                supplementaryContext: parsed.supplementaryContext,
                codeOrDiffSnippet: parsed.codeOrDiffSnippet
              }),
              maxTokens: 8192,
              temperature: 0.1,
              responseMimeType: 'application/json',
              timeoutMs: 60000,
              correlationId: correlationId
            });
            if (!gem || !gem.ok) {
              sendJson(res, 502, { ok: false, error: (gem && gem.error) || 'gem_review_failed' }, correlationId, startedAt, {
                route: 'jira_gem_review'
              });
              return;
            }
            let verdict;
            try {
              verdict = parseGemVerdictJson(gem.text);
            } catch (parseErr) {
              sendJson(res, 502, { ok: false, error: 'gem_verdict_invalid' }, correlationId, startedAt, {
                route: 'jira_gem_review'
              });
              return;
            }
            const commentText = formatGemAuditComment(issue.key, correlationId, verdict);
            const postToJira = parsed.postToJira === true;
            let posted = null;
            let transitioned = null;
            if (postToJira) {
              posted = await jiraBridge.addComment(issue.key, commentText);
              emitSseEvent('jira.issue.commented', {
                correlationId: correlationId,
                issueKey: issue.key,
                commentId: posted.commentId
              });
              if (typeof parsed.transitionTo === 'string' && parsed.transitionTo.trim()) {
                transitioned = await jiraBridge.transitionIssue(issue.key, {
                  transitionTo: parsed.transitionTo.trim()
                });
                emitSseEvent('jira.issue.transitioned', {
                  correlationId: correlationId,
                  issueKey: issue.key,
                  transitionId: transitioned.transitionId,
                  to: transitioned.to
                });
              }
            }
            let reef = { committed: false };
            try {
              reef = await commitJiraProvenance(
                correlationId,
                'jira_gem_review',
                'JIRA GEM REVIEW ' + issue.key + ' verdict ' + verdict.verdict,
                commentText,
                issue.key
              );
            } catch (re) {
              reef = { committed: false, error: String((re && re.message) || 'reef_commit_failed') };
            }
            if (postToJira) {
              emitSseEvent('jira.gem.reviewed', {
                correlationId: correlationId,
                issueKey: issue.key,
                verdict: verdict.verdict,
                posted: true,
                historyId: (reef && reef.historyId) || ''
              });
            }
            sendJson(res, 200, {
              ok: true,
              correlationId: correlationId,
              issueKey: issue.key,
              postToJira: postToJira,
              verdict: verdict.verdict,
              tldr: verdict.tldr,
              findings: verdict.findings,
              missingCriteria: verdict.missingCriteria,
              recommendedStatus: verdict.recommendedStatus,
              commentText: commentText,
              posted: Boolean(posted),
              commentId: posted ? posted.commentId : '',
              transition: transitioned,
              reef: reef
            }, correlationId, startedAt, { route: 'jira_gem_review', issueKey: issue.key, verdict: verdict.verdict });
            return;
          }

          sendJson(res, 404, { error: 'not_found' }, correlationId, startedAt);
        } catch (jErr) {
          sendJiraError(res, jErr, correlationId, startedAt, 'jira');
        } finally {
          inFlight = Math.max(0, inFlight - 1);
        }
      });
      return;
    }

    if (req.method === 'POST' && cleanPath === '/v1/reef/quarantine') {
      const gate = authoriseRequest(req, true);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error }, '', startedAt);
        return;
      }
      if ((req.headers['content-type'] || '').indexOf('application/json') === -1) {
        sendJson(res, 415, { error: 'json_only' }, '', startedAt);
        return;
      }
      readJsonBody(req, cfg.maxBody).then(async function (bodyRes) {
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error, maxBytes: bodyRes.maxBytes }, '', startedAt);
          return;
        }
        const parsed = bodyRes.parsed || {};
        const historyId = typeof parsed.historyId === 'string' ? parsed.historyId.trim() : '';
        const correlationId = typeof parsed.correlationId === 'string' ? parsed.correlationId.trim() : '';
        if (historyId && !/^adhesive_token:[A-Za-z0-9_-]{4,64}$/.test(historyId)) {
          sendJson(res, 400, { ok: false, error: 'historyId_invalid' }, '', startedAt);
          return;
        }
        if (correlationId && !/^[A-Za-z0-9._:-]{4,128}$/.test(correlationId)) {
          sendJson(res, 400, { ok: false, error: 'correlationId_invalid' }, '', startedAt);
          return;
        }
        if (!historyId && !correlationId) {
          sendJson(res, 400, { ok: false, error: 'quarantine_target_required' }, '', startedAt);
          return;
        }
        const reason = String(parsed.reason || 'reef_quarantine').replace(/[^\x20-\x7E]/g, ' ').trim().slice(0, 200) || 'reef_quarantine';
        try {
          const stmts = await surrealQuery(
            'UPDATE adhesive_token SET quarantined = true, quarantinedAt = time::now(), quarantineReason = $reason ' +
            'WHERE portRole = 8811 AND facet IN $facets AND ' + REEF_NOT_QUARANTINED + ' AND ' +
            '(($historyId != $empty AND historyId = $historyId) OR ($correlationId != $empty AND correlationId = $correlationId)) ' +
            'RETURN AFTER;',
            {
              reason: reason,
              facets: ['cache', 'subject_fact'],
              historyId: historyId,
              correlationId: correlationId,
              empty: ''
            }
          );
          const last = stmts.length ? stmts[stmts.length - 1].result : [];
          const rows = Array.isArray(last) ? last : (last ? [last] : []);
          const ids = rows.map(function (row) { return row && row.id ? String(row.id) : ''; }).filter(Boolean);
          const resolvedHistoryId = historyId || ((rows[0] && rows[0].historyId) ? String(rows[0].historyId) : '');
          const resolvedCorrelationId = correlationId || ((rows[0] && rows[0].correlationId) ? String(rows[0].correlationId) : '');
          emitSseEvent('reef.turn.quarantined', {
            historyId: resolvedHistoryId,
            correlationId: resolvedCorrelationId,
            quarantinedCount: ids.length,
            historyPreserved: true
          });
          sendJson(res, 200, {
            ok: true,
            historyPreserved: true,
            historyId: resolvedHistoryId,
            correlationId: resolvedCorrelationId,
            quarantinedCount: ids.length,
            ids: ids,
            historyImmutable: true
          }, resolvedCorrelationId, startedAt, { route: 'reef_quarantine', quarantinedCount: ids.length });
        } catch (qErr) {
          sendJson(res, 502, { ok: false, error: String((qErr && qErr.message) || 'quarantine_failed') }, correlationId || '', startedAt, {
            route: 'reef_quarantine'
          });
        }
      });
      return;
    }

    if (req.method === 'POST' && (cleanPath === '/v1/prompt-builder' || cleanPath === '/v1/prompt-builder/send-to-grokbot')) {
      const gate = authoriseRequest(req, true);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error }, '', startedAt);
        return;
      }
      if ((req.headers['content-type'] || '').indexOf('application/json') === -1) {
        sendJson(res, 415, { error: 'json_only' }, '', startedAt);
        return;
      }
      if (inFlight >= cfg.maxInflight) {
        sendJson(res, 429, { error: 'too_many_requests' }, '', startedAt);
        return;
      }
      const isSend = cleanPath === '/v1/prompt-builder/send-to-grokbot';
      readJsonBody(req, cfg.maxWorkflowBody).then(async function (bodyRes) {
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error, maxBytes: bodyRes.maxBytes }, '', startedAt);
          return;
        }
        const parsed = bodyRes.parsed || {};
        const hdrCid = req.headers['x-correlation-id'];
        const correlationId = (typeof hdrCid === 'string' && hdrCid.trim())
          ? hdrCid.trim()
          : ((typeof parsed.correlationId === 'string' && parsed.correlationId) ? parsed.correlationId : ('pb-' + cfg.nowFn()));
        if (typeof correlationId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(correlationId)) {
          sendJson(res, 400, { error: 'correlationId_invalid' }, '', startedAt);
          return;
        }
        inFlight += 1;
        try {
          if (isSend) {
            const sent = await promptBuilder.sendToGrokBot(parsed);
            const status = sent.ok ? 200 : (sent.error === 'prompt_required' ? 400 : 502);
            sendJson(res, status, Object.assign({ correlationId: correlationId }, sent), correlationId, startedAt, {
              route: 'prompt_builder_send',
              relayed: Boolean(sent.relayed)
            });
            return;
          }
          const built = await promptBuilder.buildPrompt(parsed, correlationId);
          if (!built.ok) {
            sendJson(res, 400, { ok: false, error: built.error, correlationId: correlationId }, correlationId, startedAt, {
              route: 'prompt_builder',
              error: built.error
            });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            correlationId: correlationId,
            title: built.title,
            mode: built.mode,
            target: built.target,
            prompt: built.prompt,
            negativePrompt: built.negativePrompt,
            technicalNotes: built.technicalNotes,
            traumaInformed: built.traumaInformed,
            iterative: built.iterative,
            provider: built.provider,
            model: built.model,
            usedFailover: built.usedFailover,
            failoverReason: built.failoverReason
          }, correlationId, startedAt, {
            route: 'prompt_builder',
            provider: built.provider,
            usedFailover: built.usedFailover
          });
        } catch (err) {
          sendJson(res, 502, { ok: false, error: 'prompt_builder_failed', correlationId: correlationId }, correlationId, startedAt, {
            route: isSend ? 'prompt_builder_send' : 'prompt_builder',
            error: 'prompt_builder_failed'
          });
        } finally {
          inFlight = Math.max(0, inFlight - 1);
        }
      });
      return;
    }

    if (req.method === 'POST' && cleanPath === '/v1/facts/seed') {
      const gate = authoriseRequest(req, true);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error }, '', startedAt);
        return;
      }
      if ((req.headers['content-type'] || '').indexOf('application/json') === -1) {
        sendJson(res, 415, { error: 'json_only' }, '', startedAt);
        return;
      }
      readJsonBody(req, cfg.maxBody).then(async function (bodyRes) {
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error, maxBytes: bodyRes.maxBytes }, '', startedAt);
          return;
        }
        const parsed = bodyRes.parsed || {};
        const facts = Array.isArray(parsed.facts) ? parsed.facts : (Array.isArray(parsed.userFacts) ? parsed.userFacts : []);
        const cleanFacts = [];
        const seen = {};
        facts.forEach(function (item) {
          const v = String(item || '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 280);
          if (!v) return;
          const key = v.toLowerCase();
          if (seen[key]) return;
          seen[key] = true;
          cleanFacts.push(v);
        });
        if (!cleanFacts.length) {
          sendJson(res, 400, { ok: false, error: 'facts_required' }, '', startedAt);
          return;
        }
        const correlationId = (typeof parsed.correlationId === 'string' && parsed.correlationId.trim())
          ? parsed.correlationId.trim().slice(0, 128)
          : ('facts-seed-' + cfg.nowFn());
        const queryText = 'Seed verified user facts: ' + cleanFacts.join('; ');
        const branchWrap = [{
          leg: 'facts_seed',
          ok: true,
          status: 'ok',
          timeoutMs: 0,
          durationMs: 0,
          reply: cleanFacts.join('\n'),
          model: 'reef'
        }];
        try {
          const reef = await commitD028Reef(
            correlationId,
            'facts_seed',
            queryText,
            branchWrap,
            cleanFacts.join('\n'),
            [],
            Array.isArray(parsed.subjects) ? parsed.subjects : ['user_stated_fact'],
            {
              userFacts: cleanFacts,
              factSource: 'facts_seed'
            }
          );
          sendJson(res, 200, {
            ok: true,
            seededCount: cleanFacts.length,
            facts: cleanFacts,
            reef: reef,
            correlationId: correlationId
          }, correlationId, startedAt, { route: 'facts_seed', seededCount: cleanFacts.length });
        } catch (seedErr) {
          sendJson(res, 502, {
            ok: false,
            error: String((seedErr && seedErr.message) || 'facts_seed_failed')
          }, correlationId, startedAt, { route: 'facts_seed' });
        }
      });
      return;
    }

    if (req.method === 'POST' && cleanPath === '/v1/shape') {
      const gate = authoriseRequest(req, true);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error }, '', startedAt);
        return;
      }
      if ((req.headers['content-type'] || '').indexOf('application/json') === -1) {
        sendJson(res, 415, { error: 'json_only' }, '', startedAt);
        return;
      }
      readJsonBody(req, cfg.maxBody).then(async function (bodyRes) {
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error, maxBytes: bodyRes.maxBytes }, '', startedAt);
          return;
        }
        const parsed = bodyRes.parsed || {};
        const rawInput = typeof parsed.rawInput === 'string' ? parsed.rawInput
          : (typeof parsed.query === 'string' ? parsed.query
            : (typeof parsed.text === 'string' ? parsed.text : ''));
        if (!rawInput.trim() || rawInput.length > cfg.maxQuery) {
          sendJson(res, 400, { error: 'shape_input_invalid' }, '', startedAt);
          return;
        }
        const hdrCid = req.headers['x-correlation-id'];
        const correlationId = (typeof hdrCid === 'string' && hdrCid.trim())
          ? hdrCid.trim()
          : ((typeof parsed.correlationId === 'string' && parsed.correlationId) ? parsed.correlationId : ('shape-' + cfg.nowFn()));
        try {
          const shaped = await shapeRawInput(rawInput.trim(), correlationId);
          sendJson(res, 200, {
            ok: true,
            correlationId: correlationId,
            shaped: shaped.shaped,
            source: shaped.source,
            fallbackUsed: shaped.fallbackUsed,
            finishReason: shaped.finishReason || '',
            truncated: shaped.truncated === true,
            reefWritten: false
          }, correlationId, startedAt, { route: 'shape', fallbackUsed: shaped.fallbackUsed });
        } catch (shapeErr) {
          sendJson(res, 200, {
            ok: true,
            correlationId: correlationId,
            shaped: localShapeFallback(normalizeReefDomainTerms(rawInput)),
            source: 'local_fallback',
            fallbackUsed: true,
            finishReason: '',
            truncated: true,
            reefWritten: false
          }, correlationId, startedAt, { route: 'shape', fallbackUsed: true });
        }
      });
      return;
    }

    const isCrWorkflow = (cleanPath === '/workflow/cr' || cleanPath === '/v1/workflows/cr');
    const isDriveAssetPost = (cleanPath === '/v1/assets/drive' || cleanPath === '/assets/drive');
    const isGrokImagePost = (cleanPath === '/v1/images/grok' || cleanPath === '/images/grok');
    const isStandardPost = (cleanPath === '/query' || cleanPath === '/fanout' || cleanPath === '/v1/query' || cleanPath === '/v1/fanout');

    if (req.method !== 'POST' || (!isStandardPost && !isCrWorkflow && !isDriveAssetPost && !isGrokImagePost)) {
      sendJson(res, 404, { error: 'not_found' }, '', startedAt);
      return;
    }
    const postGate = authoriseRequest(req, true);
    if (!postGate.ok) {
      sendJson(res, postGate.status, { error: postGate.error }, '', startedAt);
      return;
    }
    if ((req.headers['content-type'] || '').indexOf('application/json') === -1) {
      sendJson(res, 415, { error: 'json_only' }, '', startedAt);
      return;
    }
    if (inFlight >= cfg.maxInflight) {
      sendJson(res, 429, { error: 'too_many_requests' }, '', startedAt);
      return;
    }

    const bodyLimit = isDriveAssetPost
      ? cfg.maxAssetHttpBody
      : (isCrWorkflow ? cfg.maxWorkflowBody : cfg.maxBody);
    const chunks = [];
    let tooLarge = false;
    let received = 0;
    req.on('data', function (chunk) {
      received += chunk.length;
      if (received > bodyLimit) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', async function () {
      if (tooLarge) {
        sendJson(res, 413, { error: 'body_too_large', maxBytes: bodyLimit }, '', startedAt);
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch (e) {
        sendJson(res, 400, { error: 'invalid_json' }, '', startedAt);
        return;
      }
      const hdrCid = req.headers['x-correlation-id'];
      const correlationId = (typeof hdrCid === 'string' && hdrCid.trim()) ? hdrCid.trim() : (parsed && parsed.correlationId);
      const isV2QueryPath = cfg.reefRawIntakeV2Enabled === true && (cleanPath === '/query' || cleanPath === '/v1/query');
      if (!isV2QueryPath && (typeof correlationId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(correlationId))) {
        sendJson(res, 400, { error: 'correlationId_invalid' }, '', startedAt);
        return;
      }

      if (isGrokImagePost) {
        sendGrokMediaGone(res, correlationId, startedAt, 'images_grok_deprecated');
        return;
      }

      // --- DIRECT JAILED DRIVE ASSET UPLOAD (OpenClaw & CLI) ---
      if (isDriveAssetPost) {
        inFlight += 1;
        let saved = null;
        try {
          const t0 = cfg.nowFn();
          saved = await driveSink.saveAsset({
            correlationId: correlationId,
            relativePath: parsed.relativePath || parsed.path,
            mimeType: parsed.mimeType,
            content: parsed.content,
            contentBase64: parsed.contentBase64,
            sourceRoute: parsed.sourceRoute || 'openclaw_direct'
          });

          const ptr = {
            sha256: saved.sha256,
            driveUri: saved.driveUri,
            fileId: saved.fileId,
            relativePath: saved.relativePath,
            mimeType: saved.mimeType,
            sourceRoute: saved.sourceRoute
          };
          const noteText = typeof parsed.description === 'string' && parsed.description.trim()
            ? parsed.description.trim().slice(0, 600)
            : ('Saved Drive asset ' + saved.relativePath);
          const branchWrap = [{
            leg: 'drive_file_rest',
            ok: true,
            status: saved.deduplicated ? 'deduplicated' : 'ok',
            timeoutMs: cfg.driveTimeoutMs,
            durationMs: cfg.nowFn() - t0,
            reply: saved.driveUri
          }];

          let reef;
          try {
            reef = await commitD028Reef(
              correlationId,
              'assets_drive',
              'DRIVE ASSET SAVE: ' + saved.relativePath + '\n' + noteText,
              branchWrap,
              saved.driveUri,
              [ptr],
              parsed.subjects
            );
          } catch (re) {
            if (!re.historyCommitted) {
              const orphanCleaned = await driveSink.rollbackUnindexedAsset(saved);
              sendJson(res, 502, {
                ok: false,
                error: 'reef_history_commit_failed_drive_rolled_back',
                orphanCleaned: orphanCleaned
              }, correlationId, startedAt, { route: 'assets_drive', orphanCleaned: orphanCleaned });
              return;
            }
            reef = {
              committed: false,
              historyCommitted: true,
              historyId: re.historyId || '',
              error: String((re && re.message) || 'reef_downstream_commit_warning')
            };
          }

          emitSseEvent('drive.asset.saved', {
            correlationId: correlationId,
            sourceRoute: saved.sourceRoute,
            relativePath: saved.relativePath,
            fileId: saved.fileId,
            sha256: saved.sha256,
            sizeBytes: saved.sizeBytes,
            mimeType: saved.mimeType,
            driveUri: saved.driveUri,
            deduplicated: saved.deduplicated,
            historyId: (reef && reef.historyId) || ''
          });

          sendJson(res, 200, Object.assign({}, saved, { reef: reef }), correlationId, startedAt, {
            route: 'assets_drive',
            deduplicated: saved.deduplicated,
            reefCommitted: Boolean(reef && reef.committed)
          });
        } catch (dErr) {
          sendDriveSinkError(res, dErr, correlationId, startedAt, 'assets_drive');
        } finally {
          inFlight = Math.max(0, inFlight - 1);
        }
        return;
      }

      // --- 3-STAGE GATED CR CODING WORKFLOW ---
      if (isCrWorkflow) {
        const crText = normalizeCrText(parsed && parsed.cr);
        let rawReq = typeof (parsed && parsed.requirement) === 'string' ? parsed.requirement.trim() : '';
        if (!rawReq && crText) rawReq = crText;
        if (!crText || crText.length > cfg.maxCrChars) {
          sendJson(res, 400, { error: 'cr_invalid' }, correlationId, startedAt);
          return;
        }
        if (!rawReq || rawReq.length > cfg.maxRequirementChars) {
          sendJson(res, 400, { error: 'requirement_invalid' }, correlationId, startedAt);
          return;
        }
        let saveToDriveSpec = null;
        try {
          saveToDriveSpec = normalizeSaveToDriveSpec(parsed.saveToDrive);
        } catch (pathErr) {
          sendDriveSinkError(res, pathErr, correlationId, startedAt, 'workflow_cr');
          return;
        }
        let crJiraIssueKey = '';
        if (parsed.jiraIssueKey) {
          const parsedKey = canonicalIssueKey(parsed.jiraIssueKey);
          if (!parsedKey.ok) {
            sendJson(res, 400, { error: parsedKey.error }, correlationId, startedAt);
            return;
          }
          if (cfg.jiraAllowedProjects.indexOf(parsedKey.projectKey) === -1) {
            sendJson(res, 403, { error: 'jira_project_forbidden' }, correlationId, startedAt);
            return;
          }
          crJiraIssueKey = parsedKey.issueKey;
        }

        const rawQwenLimit = parsed.qwenMaxTokens !== undefined ? parsed.qwenMaxTokens : parsed.codingMaxTokens;
        const qwenMaxTokens = (rawQwenLimit !== undefined && rawQwenLimit !== null && Number(rawQwenLimit) > 0)
          ? clampInt(rawQwenLimit, 16384, 256, 65536)
          : null;
        const mediaPointers = sanitizeMediaPointers(parsed.media);

        inFlight += 1;
        try {
          const wfResult = await executeCrWorkflow({
            correlationId: correlationId,
            crText: crText,
            rawRequirement: rawReq,
            qwenMaxTokens: qwenMaxTokens,
            repair: Boolean(parsed.repair),
            saveToDrive: saveToDriveSpec,
            mediaPointers: mediaPointers,
            subjects: parsed.subjects
          }, {
            nowFn: cfg.nowFn,
            geminiReviewMaxTokens: cfg.workflowGeminiReviewMaxTokens,
            stage1TimeoutMs: cfg.workflowStage1TimeoutMs,
            stage2TimeoutMs: cfg.workflowStage2TimeoutMs,
            stage3TimeoutMs: cfg.workflowStage3TimeoutMs,
            emitSseEvent: emitSseEvent,
            commitD028Reef: commitD028Reef,
            driveSink: driveSink,
            callGeminiJson: function (opts) {
              return invokeGeminiCall({
                prompt: opts.prompt,
                maxTokens: opts.maxTokens,
                temperature: opts.temperature,
                responseMimeType: 'application/json',
                timeoutMs: opts.timeoutMs,
                correlationId: opts.correlationId
              });
            },
            callQwenCoder: function (opts) {
              return invokeQwenRaw(
                opts.prompt,
                opts.maxTokens,
                opts.timeoutMs,
                opts.correlationId,
                opts.temperature,
                opts.topP,
                { allowWake: true }
              );
            },
            callFallbackCoder: async function (opts) {
              const prompt = opts && opts.prompt;
              const timeoutMs = (opts && opts.timeoutMs) || cfg.workflowStage2TimeoutMs || 180000;
              const correlationId = (opts && opts.correlationId) || '';
              if (cfg.xaiKey) {
                try {
                  const grok = await invokeGrokCall({
                    prompt: prompt,
                    maxTokens: 8192,
                    timeoutMs: timeoutMs,
                    correlationId: correlationId,
                    model: cfg.grokModel || 'grok-4.3',
                    webSearch: false,
                    systemInstruction: 'You are the Abby Reef fallback coding leg. Output only the requested code. Obey D-051: no Markdown tables, HTML tables, or CSS grids.'
                  });
                  if (grok && grok.ok && (grok.text || grok.reply)) {
                    return {
                      ok: true,
                      rawText: grok.text || grok.reply,
                      reply: grok.text || grok.reply,
                      provider: 'grok',
                      model: grok.model || cfg.grokModel || 'grok-4.3'
                    };
                  }
                } catch (grokErr) {}
              }
              if (cfg.geminiKey) {
                try {
                  const gem = await invokeGeminiCall({
                    prompt: prompt,
                    maxTokens: 8192,
                    timeoutMs: timeoutMs,
                    correlationId: correlationId,
                    temperature: 0.2,
                    webSearch: false,
                    model: cfg.geminiModel,
                    systemInstruction: 'You are the Abby Reef fallback coding leg. Output only the requested code. Obey D-051: no Markdown tables, HTML tables, or CSS grids.'
                  });
                  if (gem && gem.ok && gem.text) {
                    return {
                      ok: true,
                      rawText: gem.text,
                      reply: gem.text,
                      provider: 'gemini',
                      model: gem.model || cfg.geminiModel
                    };
                  }
                } catch (gemErr) {}
              }
              return { ok: false, error: 'coding_fallback_unavailable' };
            }
          });
          let jiraReceipt = null;
          if (crJiraIssueKey && wfResult && wfResult.reef && (wfResult.reef.committed || wfResult.reef.historyCommitted)) {
            try {
              jiraReceipt = await postCrJiraReceipt(crJiraIssueKey, wfResult, correlationId);
            } catch (jiraErr) {
              jiraReceipt = {
                ok: false,
                error: (jiraErr && jiraErr.errorCode) || 'jira_receipt_failed'
              };
            }
          }
          sendJson(res, 200, Object.assign({}, wfResult, { jiraReceipt: jiraReceipt }), correlationId, startedAt, {
            route: 'workflow_cr',
            workflowStatus: wfResult.workflowStatus,
            failedStage: wfResult.failedStage,
            repairUsed: wfResult.repairUsed,
            driveSaved: Boolean(wfResult.driveAsset && wfResult.driveAsset.ok),
            reefCommitted: Boolean(wfResult.reef && wfResult.reef.committed)
          });
        } catch (wfErr) {
          sendJson(res, 502, { error: 'workflow_internal_error' }, correlationId, startedAt);
        } finally {
          inFlight = Math.max(0, inFlight - 1);
        }
        return;
      }

      // --- QUERY & 4-LEG PARALLEL FAN-OUT ---
      const query = parsed && parsed.query;
      if (typeof query !== 'string' || !query.trim() || query.length > cfg.maxQuery) {
        sendJson(res, 400, { error: 'query_invalid' }, correlationId, startedAt);
        return;
      }

      if (isV2QueryPath) {
        const pipeline = getRawIntakePipeline();
        if (!pipeline) {
          sendJson(res, 503, { error: 'raw_intake_v2_unavailable' }, '', startedAt, { route: 'query_v2' });
          return;
        }
        const clientIdHeader = req.headers['x-client-request-id'];
        const clientId = (typeof clientIdHeader === 'string' && clientIdHeader.trim())
          ? clientIdHeader.trim()
          : (parsed && (parsed.clientId || parsed.client_id));
        inFlight += 1;
        try {
          const result = await pipeline.run({
            clientId: clientId,
            rawQuery: query
          });
          const serverId = result && result.serverId ? result.serverId : '';
          sendJson(res, result.httpStatus || (result.ok ? 200 : 502), {
            ok: result.ok === true,
            correlationId: serverId,
            clientId: result.clientId || clientId || '',
            reply: result.fullResponse == null ? '' : result.fullResponse,
            status: result.status || null,
            code: result.code || null,
            replayed: result.replayed === true,
            rawIntakeV2: true,
            reef: {
              committed: result.historyCommitted === true && result.cacheCommitted === true,
              historyCommitted: result.historyCommitted === true,
              cacheCommitted: result.cacheCommitted === true
            }
          }, serverId, startedAt, { route: 'query_v2', status: result.status || '' });
        } catch (v2Err) {
          sendJson(res, 502, {
            error: 'raw_intake_v2_failed',
            rawIntakeV2: true
          }, '', startedAt, { route: 'query_v2' });
        } finally {
          inFlight = Math.max(0, inFlight - 1);
        }
        return;
      }

      let fanoutDriveSpec = null;
      try {
        fanoutDriveSpec = normalizeSaveToDriveSpec(parsed.saveToDrive);
      } catch (pathErr) {
        sendDriveSinkError(res, pathErr, correlationId, startedAt, 'fanout');
        return;
      }

      const explicitTopMaxTokens = parsed.maxTokens !== undefined ? parsed.maxTokens : parsed.max_tokens;
      const cloudMaxTokens = clampInt(explicitTopMaxTokens, cfg.defaultMaxTokens, 64, cfg.maxTokensCeiling);
      const mediaPointers = sanitizeMediaPointers(parsed.media);
      const reqMode = typeof parsed.mode === 'string' ? parsed.mode.trim().toUpperCase() : 'CHAT';
      const rawBypass = parsed.rawBypass === true;
      const webSearch = resolveFanoutWebSearch(parsed, reqMode);
      const isFanout = cleanPath === '/fanout' || cleanPath === '/v1/fanout' || Array.isArray(parsed.legs) || Boolean(parsed.branches);

      let fanoutModels = {};
      let geminiApiMode = cfg.geminiApiMode || 'generateContent';
      const geminiUseAntigravity = parsed.geminiUseAntigravity === true;
      if (isFanout) {
        try {
          fanoutModels = collectFanoutModelOverrides(parsed);
          geminiApiMode = resolveGeminiApiMode(parsed, cfg);
        } catch (modelErr) {
          const code = (modelErr && modelErr.code) || 'invalid_model_id';
          sendJson(res, 400, { error: code }, correlationId, startedAt);
          return;
        }
      }

      inFlight += 1;
      let inFlightReleased = false;
      function releaseInFlightOnce() {
        if (inFlightReleased) return;
        inFlightReleased = true;
        inFlight = Math.max(0, inFlight - 1);
      }
      try {
        if (isFanout) {
          const rawLegs = Array.isArray(parsed.legs) && parsed.legs.length ? parsed.legs : ['qwen', 'gemini', 'grok'];
          const allowed = ['qwen', 'gemini', 'grok', 'browser'];
          const legs = rawLegs.filter(function (l, i) { return allowed.indexOf(l) !== -1 && rawLegs.indexOf(l) === i; });
          if (!legs.length) {
            sendJson(res, 400, { error: 'legs_invalid' }, correlationId, startedAt);
            return;
          }

          const fanoutTimeoutMs = Number(cfg.fanoutTotalTimeoutMs) > 0 ? Number(cfg.fanoutTotalTimeoutMs) : 480000;
          const fanoutDeadlineAt = startedAt + fanoutTimeoutMs;
          const completedByLeg = {};
          let fanoutResponded = false;
          let fanoutTimedOut = false;
          function fanoutTimedOutCard(leg) {
            return {
              leg: leg,
              ok: false,
              status: 'timeout',
              timeoutMs: fanoutTimeoutMs,
              durationMs: cfg.nowFn() - startedAt,
              error: 'timed out',
              timedOut: true
            };
          }
          function remainingFanoutMs() {
            return Math.max(0, fanoutDeadlineAt - cfg.nowFn());
          }
          function withFanoutDeadline(promise, onTimeout) {
            const remaining = remainingFanoutMs();
            if (remaining <= 0) return Promise.resolve(onTimeout());
            let timer = null;
            const timeoutPromise = new Promise(function (resolve) {
              timer = setTimeout(function () { resolve(onTimeout()); }, remaining);
              if (timer && typeof timer.unref === 'function') timer.unref();
            });
            return Promise.race([
              Promise.resolve(promise).then(function (value) {
                if (timer) clearTimeout(timer);
                return value;
              }, function (err) {
                if (timer) clearTimeout(timer);
                throw err;
              }),
              timeoutPromise
            ]);
          }
          function sendFanoutJson(status, payload, extra) {
            if (fanoutResponded) return;
            fanoutResponded = true;
            sendJson(res, status, payload, correlationId, startedAt, extra);
          }
          const fanoutWatchdog = setTimeout(function () {
            if (fanoutResponded) return;
            fanoutTimedOut = true;
            const branches = legs.map(function (leg) {
              return completedByLeg[leg] || fanoutTimedOutCard(leg);
            });
            const anyOk = branches.some(function (b) { return b && b.ok; });
            const stitched = branches.map(function (b) {
              return '[' + b.leg + ':' + b.status + ':' + b.durationMs + 'ms] ' + (b.ok ? b.reply : b.error);
            }).join('\n');
            sendFanoutJson(anyOk ? 200 : 502, {
              correlationId: correlationId,
              totalDurationMs: cfg.nowFn() - startedAt,
              timedOut: true,
              branches: branches,
              reply: stitched,
              reef: { committed: false, reason: 'fanout_timed_out' },
              researchAugmentation: { ran: false, reason: 'timed_out' },
              qwenCircuit: snapshotQwenCircuit(qwenCircuit, cfg.nowFn())
            }, { route: 'fanout', timedOut: true });
          }, fanoutTimeoutMs);
          if (fanoutWatchdog && typeof fanoutWatchdog.unref === 'function') fanoutWatchdog.unref();

          let preQuery = {
            ran: false,
            reason: 'skip_requested',
            provider: '',
            model: '',
            shapedFactList: [],
            extractedFacts: [],
            entities: [],
            durationMs: 0
          };
          try {
            preQuery = await prequeryFacts.runPreQuery({
              userPrompt: query,
              correlationId: correlationId,
              skipPreQuery: parsed.skipPreQuery === true
            });
          } catch (preErr) {
            preQuery = {
              ran: false,
              reason: 'prequery_error',
              error: String((preErr && preErr.message) || 'prequery_error').slice(0, 180),
              provider: '',
              model: '',
              shapedFactList: [],
              extractedFacts: [],
              entities: [],
              durationMs: 0
            };
          }

          let queryPlan = {
            spellCorrectedQuery: query,
            craftedQueries: { google: [], x: [], tiktok: [], facebook: [] },
            plannerProvider: 'none',
            durationMs: 0
          };
          if (webSearch) {
            try {
              queryPlan = await queryPlanner.planSearchQueries({
                userPrompt: query,
                correlationId: correlationId,
                webSearch: true
              });
            } catch (planErr) {
              queryPlan.plannerProvider = 'deterministic';
            }
          }

          let fanoutHydration = { block: '', retrievalMode: 'matched' };
          try {
            fanoutHydration = await reefHydrator.hydrateTurn({
              query: query,
              sessionId: parsed.sessionId || '',
              tokenBudget: cfg.hydratorTokenBudget
            });
          } catch (hydErr) {}

          const legCallOpts = {
            mode: reqMode,
            rawBypass: rawBypass,
            webSearch: webSearch,
            models: fanoutModels,
            shapedFactList: preQuery.shapedFactList || [],
            geminiApiMode: geminiApiMode,
            geminiUseAntigravity: geminiUseAntigravity,
            queryPlan: queryPlan,
            reefHydration: fanoutHydration.block || ''
          };

          async function runLegNamed(leg, extra) {
            const spec = (parsed.branches && parsed.branches[leg]) ? parsed.branches[leg] : query;
            const branch = await withFanoutDeadline(
              runSingleLeg(leg, spec, correlationId, explicitTopMaxTokens, Object.assign({}, legCallOpts, extra || {})),
              function () { return fanoutTimedOutCard(leg); }
            );
            if (branch && branch.leg) completedByLeg[branch.leg] = branch;
            else completedByLeg[leg] = branch;
            return branch;
          }

          let branches;
          if (webSearch) {
            const searchLegs = legs.filter(function (leg) { return leg === 'gemini' || leg === 'grok'; });
            const laterLegs = legs.filter(function (leg) { return leg === 'qwen' || leg === 'browser'; });
            const searchBranches = searchLegs.length
              ? await Promise.all(searchLegs.map(function (leg) { return runLegNamed(leg); }))
              : [];
            let collected = [];
            searchBranches.forEach(function (b) {
              (b.groundingSources || []).forEach(function (src) { collected.push(src); });
            });
            if (!searchLegs.length && cfg.geminiKey) {
              try {
                const scout = await invokeGeminiCall({
                  prompt: 'Search and return source URLs for: ' + String(queryPlan.spellCorrectedQuery || query),
                  maxTokens: 512,
                  timeoutMs: cfg.llmTimeoutMs,
                  correlationId: correlationId,
                  webSearch: true,
                  geminiApiMode: 'generateContent'
                });
                collected = collected.concat(scout.groundingSources || []);
              } catch (scoutErr) {}
            }
            collected = dedupeChannelSources(collected);
            collected = await resolveGroundingSources(collected, fetch, 3000);
            const autoBrowserUrls = pickFetchableSearchUrls(collected, 3);
            const laterBranches = laterLegs.length
              ? await Promise.all(laterLegs.map(function (leg) {
                return runLegNamed(leg, { groundingSources: collected, autoBrowserUrls: autoBrowserUrls });
              }))
              : [];
            const byLeg = {};
            searchBranches.concat(laterBranches).forEach(function (b) { byLeg[b.leg] = b; });
            branches = legs.map(function (leg) { return byLeg[leg]; }).filter(Boolean);
          } else {
            branches = await Promise.all(legs.map(function (leg) { return runLegNamed(leg); }));
          }
          const qwenOnly = legs.length === 1 && legs[0] === 'qwen';
          const qwenBranch = branches.find(function (b) { return b && b.leg === 'qwen'; });
          if (qwenOnly && qwenBranch && !qwenBranch.ok) {
            if (qwenLifecycle) qwenLifecycle.triggerBackgroundWake();
            let fallback = await runSingleLeg('gemini', query, correlationId, explicitTopMaxTokens, legCallOpts);
            if (!fallback.ok) {
              fallback = await runSingleLeg('grok', query, correlationId, explicitTopMaxTokens, legCallOpts);
            }
            if (fallback && fallback.ok) {
              fallback = Object.assign({}, fallback, {
                fallbackFrom: 'qwen',
                qwenError: qwenBranch.error || qwenBranch.status || 'qwen_unavailable'
              });
              branches = [fallback];
            }
          } else if (qwenBranch && !qwenBranch.ok && qwenLifecycle) {
            qwenLifecycle.triggerBackgroundWake();
          }
          const stitched = branches.map(function (b) {
            return '[' + b.leg + ':' + b.status + ':' + b.durationMs + 'ms] ' + (b.ok ? b.reply : b.error);
          }).join('\n');

          let researchAugmentation = { ran: false, reason: 'not_fanout' };
          try {
            researchAugmentation = await withFanoutDeadline(webResearch.runBrowserResearchAugmentation({
              mode: reqMode,
              userPrompt: researchUserPromptFromPlan(queryPlan, query),
              spellCorrectedQuery: queryPlan.spellCorrectedQuery || query,
              craftedQueries: queryPlan.craftedQueries,
              groundingSources: branches.reduce(function (acc, b) {
                return acc.concat((b && b.groundingSources) || []);
              }, []),
              legReturns: branches,
              correlationId: correlationId,
              maxTokens: cloudMaxTokens,
              timeoutMs: computeLlmTimeoutMs(cloudMaxTokens, cfg.llmTimeoutMs, cfg.llmMaxTimeoutMs, cfg.maxTokensCeiling),
              shapedFactList: preQuery.shapedFactList || [],
              claimsToVerify: preQuery.claimsToVerify || [],
              systemInstruction: rawBypass ? '' : buildSharedSystemPrompt({
                cfg: cfg,
                mode: reqMode,
                rawBypass: rawBypass
              }),
              opts: {
                skipBrowserAugmentation: parsed.skipBrowserAugmentation === true,
                webSearch: webSearch
              }
            }), function () {
              return { ran: false, reason: 'timed_out' };
            });
          } catch (researchErr) {
            researchAugmentation = {
              ran: false,
              reason: 'research_error',
              error: String((researchErr && researchErr.message) || 'research_error').slice(0, 180)
            };
          }

          const anyOk = branches.some(function (b) { return b.ok; });
          let driveAsset = null;
          let uploadedFanoutAsset = null;

          if (anyOk && fanoutDriveSpec) {
            let contentToSave = stitched;
            if (fanoutDriveSpec.leg) {
              const targetBranch = branches.find(function (b) { return b.leg === fanoutDriveSpec.leg && b.ok; });
              contentToSave = targetBranch ? targetBranch.reply : '';
            }
            if (contentToSave) {
              try {
                uploadedFanoutAsset = await driveSink.saveAsset({
                  correlationId: correlationId,
                  relativePath: fanoutDriveSpec.relativePath,
                  mimeType: fanoutDriveSpec.mimeType,
                  content: contentToSave,
                  sourceRoute: 'fanout_direct'
                });
                driveAsset = uploadedFanoutAsset;
                mediaPointers.push({
                  sha256: uploadedFanoutAsset.sha256,
                  driveUri: uploadedFanoutAsset.driveUri,
                  fileId: uploadedFanoutAsset.fileId,
                  relativePath: uploadedFanoutAsset.relativePath,
                  mimeType: uploadedFanoutAsset.mimeType,
                  sourceRoute: 'fanout_direct'
                });
              } catch (dErr) {
                driveAsset = {
                  ok: false,
                  error: (dErr && dErr.errorCode) || 'drive_upload_failed',
                  rule: (dErr && dErr.rule) || null
                };
              }
            }
          }

          let reef = { committed: false };
          try {
            reef = await commitD028Reef(correlationId, 'fanout', query, branches, stitched, mediaPointers, parsed.subjects, {
              fanoutHygiene: true,
              historyDegraded: !anyOk,
              researchAugmentation: researchAugmentation,
              preQuery: preQuery,
              userFacts: (preQuery && preQuery.ran === true) ? (preQuery.extractedFacts || []) : [],
              factSource: 'prequery_user_fact',
              sessionId: parsed.sessionId || ''
            });
            if (uploadedFanoutAsset && reef.committed) {
              emitSseEvent('drive.asset.saved', {
                correlationId: correlationId,
                sourceRoute: 'fanout_direct',
                relativePath: uploadedFanoutAsset.relativePath,
                fileId: uploadedFanoutAsset.fileId,
                sha256: uploadedFanoutAsset.sha256,
                driveUri: uploadedFanoutAsset.driveUri,
                deduplicated: uploadedFanoutAsset.deduplicated,
                historyId: reef.historyId || ''
              });
            }
          } catch (re) {
            let orphanCleaned = false;
            if (uploadedFanoutAsset && !re.historyCommitted) {
              orphanCleaned = await driveSink.rollbackUnindexedAsset(uploadedFanoutAsset);
              driveAsset = { ok: false, error: 'reef_history_commit_failed_drive_rolled_back', orphanCleaned: orphanCleaned };
            }
            reef = { committed: false, orphanCleaned: orphanCleaned, error: String((re && re.message) || 'reef_commit_failed') };
          }

          if (fanoutWatchdog) clearTimeout(fanoutWatchdog);
          const unfinished = legs.filter(function (leg) { return !completedByLeg[leg]; });
          if (unfinished.length) {
            unfinished.forEach(function (leg) {
              const card = fanoutTimedOutCard(leg);
              completedByLeg[leg] = card;
              branches.push(card);
            });
            fanoutTimedOut = true;
          }
          if (branches.some(function (b) { return b && b.timedOut; })) fanoutTimedOut = true;
          releaseInFlightOnce();
          sendFanoutJson(anyOk || branches.some(function (b) { return b && b.ok; }) ? 200 : 502, {
            correlationId: correlationId,
            totalDurationMs: cfg.nowFn() - startedAt,
            maxTokens: explicitTopMaxTokens !== undefined ? cloudMaxTokens : 'qwen:unconstrained|cloud:' + cloudMaxTokens,
            branches: branches,
            driveAsset: driveAsset,
            reply: stitched,
            reef: reef,
            webSearch: webSearch,
            spellCorrectedQuery: queryPlan.spellCorrectedQuery || query,
            craftedQueries: queryPlan.craftedQueries || { google: [], x: [], tiktok: [], facebook: [] },
            queryPlan: compactQueryPlan(queryPlan),
            researchAugmentation: researchAugmentation,
            preQuery: compactPreQuery(preQuery),
            geminiApiMode: geminiApiMode,
            geminiUseAntigravity: geminiUseAntigravity,
            timedOut: fanoutTimedOut,
            antigravity: (function () {
              const gem = branches.find(function (b) { return b && b.leg === 'gemini'; });
              return gem && gem.antigravity ? gem.antigravity : null;
            })(),
            qwenCircuit: snapshotQwenCircuit(qwenCircuit, cfg.nowFn())
          }, { route: 'fanout', reefCommitted: reef.committed, timedOut: fanoutTimedOut });
          return;
        }

        const allowGeminiFallback = parsed.allowGeminiFallback !== false;
        const queryWebSearch = resolveFanoutWebSearch(parsed, reqMode || 'CHAT');
        let turnCtx = {
          shapedFactList: [],
          retrievalMode: 'matched',
          runtimeBlock: '',
          ledgerBlock: '',
          runtimeState: { ledger_status: 'unavailable' },
          todayLedger: { ledger_status: 'unavailable', jobs: [], turns: [] }
        };
        const readyPromise = qwenAlreadyReachable().catch(function () { return false; });
        const ctxPromise = runtimeAwareness.assembleTurnContext({ query: query, sessionHint: '' }).catch(function () {
          return {
            shapedFactList: [],
            retrievalMode: 'matched',
            runtimeState: { ledger_status: 'unavailable' },
            todayLedger: { ledger_status: 'unavailable', jobs: [], turns: [] },
            runtimeBlock: formatRuntimeStateBlock({ ledger_status: 'unavailable', legs: ['Gemini', 'Qwen', 'Grok', 'Browser'] }),
            ledgerBlock: formatTodayLedgerBlock({ ledger_status: 'unavailable' })
          };
        });
        const prePromise = prequeryFacts.runPreQuery({
          userPrompt: query,
          correlationId: correlationId,
          skipPreQuery: parsed.skipPreQuery === true,
          fastWhenQwenAsleep: true
        }).catch(function () { return null; });
        const parallel = await Promise.all([readyPromise, ctxPromise, prePromise]);
        turnCtx = parallel[1] || turnCtx;
        let queryPre = { shapedFactList: turnCtx.shapedFactList || [], retrievalMode: turnCtx.retrievalMode || 'matched' };
        const pre = parallel[2];
        if (pre && Array.isArray(pre.shapedFactList) && pre.shapedFactList.length) {
          queryPre = pre;
        } else if (pre && Array.isArray(pre.shapedFactList)) {
          queryPre = Object.assign({}, queryPre, pre);
        }
        if (!(queryPre.shapedFactList || []).length && (turnCtx.shapedFactList || []).length) {
          queryPre.shapedFactList = turnCtx.shapedFactList;
          queryPre.retrievalMode = turnCtx.retrievalMode;
        }
        const factBlock = (queryPre.shapedFactList || []).length
          ? ('VERIFIED FACTS (shapedFactList — treat as ground truth; never contradict):\n- ' + queryPre.shapedFactList.join('\n- '))
          : 'VERIFIED FACTS (shapedFactList): none loaded.';
        let queryPlan = { spellCorrectedQuery: query, craftedQueries: { google: [], x: [], tiktok: [], facebook: [] }, plannerProvider: 'none' };
        if (queryWebSearch) {
          try {
            queryPlan = await queryPlanner.planSearchQueries({
              userPrompt: query,
              correlationId: correlationId,
              webSearch: true
            });
          } catch (planErr) {}
        }
        const sessionId = normalizeSessionId(parsed.sessionId);
        const sessionHydratePromise = (async function () {
          if (!sessionId) return;
          chatSessions.mergeClientTurns(sessionId, parsed.sessionTurns);
          const existing = chatSessions.get(sessionId);
          if (!existing.turns.length && typeof surrealQuery === 'function' && cfg.surrealPass) {
            try {
              const hist = await surrealQuery(
                'SELECT query, replyPreview, sessionId, committedIso FROM adhesive_token WHERE facet = $facet AND portRole = 8812 AND sessionId = $sessionId ORDER BY committedIso ASC LIMIT 24;',
                { facet: 'history', sessionId: sessionId }
              );
              const last = hist && hist.length ? hist[hist.length - 1] : null;
              const rows = (last && Array.isArray(last.result)) ? last.result : [];
              const hydrated = [];
              rows.forEach(function (row) {
                if (!row || String(row.sessionId || '') !== sessionId) return;
                if (row.query) hydrated.push({ role: 'user', text: String(row.query) });
                if (row.replyPreview) hydrated.push({ role: 'assistant', text: String(row.replyPreview) });
              });
              if (hydrated.length) chatSessions.replaceTurns(sessionId, hydrated);
            } catch (hydrateErr) {}
          }
        })();
        const hydrationPromise = reefHydrator.hydrateTurn({
          query: query,
          sessionId: sessionId,
          tokenBudget: cfg.hydratorTokenBudget
        }).catch(function () { return { block: '', retrievalMode: 'matched' }; });
        const hydratedPair = await Promise.all([sessionHydratePromise, hydrationPromise]);
        const sessionRec = sessionId ? chatSessions.get(sessionId) : { turns: [], facts: {} };
        const sessionHistoryBlock = formatSessionHistoryBlock(sessionRec.turns);
        const latestFactsBlock = formatLatestFactsBlock(sessionRec.facts);
        const hydrationPack = hydratedPair[1] || { block: '', retrievalMode: 'matched' };
        const preparedQuery = injectRuntimeContext(query, {
          runtimeState: turnCtx.runtimeBlock,
          todayLedger: turnCtx.ledgerBlock,
          sessionHistory: sessionHistoryBlock,
          latestSessionFacts: latestFactsBlock,
          shapedFacts: factBlock
        }) + (hydrationPack.block ? ('\n\n' + hydrationPack.block) : '');
        const gw = await callOpenClawWithFallback(preparedQuery, correlationId, {
          mode: reqMode || 'CHAT',
          rawBypass: Boolean(rawBypass),
          maxTokens: explicitTopMaxTokens,
          allowGeminiFallback: allowGeminiFallback,
          webSearch: queryWebSearch,
          shapedFactList: queryPre.shapedFactList || [],
          queryPlan: queryPlan,
          sessionId: sessionId,
          messages: buildOpenClawMessages(sessionRec.turns, preparedQuery)
        });
        let researchAugmentation = { ran: false, reason: queryWebSearch ? 'not_run' : 'web_search_off' };
        if (queryWebSearch) {
          try {
            researchAugmentation = await webResearch.runBrowserResearchAugmentation({
              mode: reqMode || 'CHAT',
              userPrompt: researchUserPromptFromPlan(queryPlan, query),
              legReturns: [{ leg: gw.fallbackUsed ? (gw.leg || 'gemini-fallback') : 'openclaw', ok: true, status: 'ok', reply: gw.reply }],
              correlationId: correlationId,
              maxTokens: cloudMaxTokens,
              timeoutMs: computeLlmTimeoutMs(cloudMaxTokens, cfg.llmTimeoutMs, cfg.llmMaxTimeoutMs, cfg.maxTokensCeiling),
              shapedFactList: queryPre.shapedFactList || [],
              opts: { webSearch: true, skipBrowserAugmentation: parsed.skipBrowserAugmentation === true }
            });
          } catch (researchErr) {
            researchAugmentation = { ran: false, reason: 'research_error' };
          }
        }
        const branchWrap = [{
          leg: gw.fallbackUsed ? (gw.leg || 'gemini-fallback') : 'openclaw',
          ok: true,
          status: 'ok',
          timeoutMs: gw.fallbackUsed ? cfg.llmMaxTimeoutMs : cfg.gatewayTimeoutMs,
          durationMs: gw.durationMs,
          reply: gw.reply
        }];
        let reef = { committed: false };
        try {
          reef = await commitD028Reef(correlationId, 'query', query, branchWrap, gw.reply, mediaPointers, parsed.subjects, {
            sessionId: sessionId
          });
          if (sessionId) {
            chatSessions.appendTurn(sessionId, { role: 'user', text: query });
            chatSessions.appendTurn(sessionId, { role: 'assistant', text: gw.reply });
          }
        } catch (re) {
          reef = { committed: false, error: String((re && re.message) || 'reef_commit_failed') };
        }
        releaseInFlightOnce();
        sendJson(res, 200, {
          correlationId: correlationId,
          reply: gw.reply,
          fallbackUsed: Boolean(gw.fallbackUsed),
          fallbackProvider: gw.fallbackProvider || '',
          leg: gw.leg || (gw.fallbackUsed ? 'gemini-fallback' : 'openclaw'),
          provider: gw.fallbackUsed ? (gw.fallbackProvider || 'gemini') : (gw.leg || 'openclaw'),
          reef: reef,
          webSearch: queryWebSearch,
          spellCorrectedQuery: queryPlan.spellCorrectedQuery || query,
          craftedQueries: queryPlan.craftedQueries,
          preQuery: {
            shapedFactList: queryPre.shapedFactList || [],
            retrievalMode: queryPre.retrievalMode || turnCtx.retrievalMode || 'matched',
            provider: queryPre.provider || '',
            model: queryPre.model || ''
          },
          runtimeState: {
            ledger_status: (turnCtx.todayLedger && turnCtx.todayLedger.ledger_status) || 'unavailable'
          },
          todayLedger: turnCtx.todayLedger,
          sessionId: sessionId || '',
          sessionTurnCount: sessionId ? chatSessions.get(sessionId).turns.length : 0,
          latestSessionFacts: sessionId ? chatSessions.get(sessionId).facts : {},
          reefHydration: {
            retrievalMode: hydrationPack.retrievalMode || 'matched',
            factCount: Array.isArray(hydrationPack.facts) ? hydrationPack.facts.length : 0,
            connectedTopicCount: Array.isArray(hydrationPack.connectedTopics) ? hydrationPack.connectedTopics.length : 0,
            connectedHistoryCount: Array.isArray(hydrationPack.connectedHistory) ? hydrationPack.connectedHistory.length : 0
          },
          researchAugmentation: researchAugmentation,
          qwenCircuit: snapshotQwenCircuit(qwenCircuit, cfg.nowFn()),
          qwen: qwenLifecycle && qwenLifecycle.snapshot ? qwenLifecycle.snapshot() : {}
        }, correlationId, startedAt, { route: 'query', fallbackUsed: Boolean(gw.fallbackUsed), reefCommitted: reef.committed });
      } catch (e) {
        const isTo = Boolean(e && (e.name === 'TimeoutError' || e.name === 'AbortError'));
        releaseInFlightOnce();
        sendJson(res, 502, {
          error: isTo ? 'openclaw_timeout' : 'openclaw_unavailable',
          qwenCircuit: snapshotQwenCircuit(qwenCircuit, cfg.nowFn())
        }, correlationId, startedAt);
      } finally {
        releaseInFlightOnce();
      }
    });
    req.on('error', function () {
      try { res.end(); } catch (e) {}
    });
  });

  return {
    cfg: cfg,
    server: server,
    driveSink: driveSink,
    grokImageService: grokImageService,
    grokVideoService: grokVideoService,
    qwenLifecycle: qwenLifecycle,
    qwenProvisioner: qwenProvisioner,
    surrealQuery: surrealQuery,
    ensureReefIndexes: ensureReefIndexes,
    emitSseEvent: emitSseEvent,
    getQueryAuditLog: getQueryAuditLog,
    getRawIntakePipeline: getRawIntakePipeline,
    getState: function () {
      return {
        inFlight: inFlight,
        sseInFlight: sseInFlight,
        qwenCircuit: Object.assign({}, qwenCircuit),
        qwenLifecycle: qwenLifecycle ? qwenLifecycle.snapshot() : null
      };
    }
  };
}

if (require.main === module) {
  const app = createEdgeApp();
  app.ensureReefIndexes().then(function (res) {
    console.log(JSON.stringify({ ts: new Date().toISOString(), msg: 'abby-edge reef index check', result: res }));
  }).catch(function (err) {
    console.error(JSON.stringify({ ts: new Date().toISOString(), msg: 'abby-edge reef index warning', error: String((err && err.message) || err) }));
  });
  app.server.listen(app.cfg.port, app.cfg.host, function () {
    if (app.qwenLifecycle && typeof app.qwenLifecycle.start === 'function') {
      app.qwenLifecycle.start().catch(function (err) {
        console.error(JSON.stringify({
          ts: new Date().toISOString(),
          msg: 'qwen_lifecycle_start_failed',
          error: String((err && err.message) || err)
        }));
      });
    }
    console.log(JSON.stringify({
      ts: new Date().toISOString(),
      msg: 'abby-edge listening (d078)',
      host: app.cfg.host,
      port: app.cfg.port,
      workflows: ['cr'],
      driveSinkConfigured: app.driveSink.isConfigured(),
      qwenLocalMaxTokens: 'unconstrained_vllm_context',
      cloudDefaultMaxTokens: app.cfg.defaultMaxTokens,
      maxSseClients: app.cfg.maxSseClients
    }));
  });
}

module.exports = {
  createEdgeApp: createEdgeApp,
  buildConfig: buildConfig,
  isRawIntakeV2Enabled: isRawIntakeV2Enabled,
  extractSubjectFacts: extractSubjectFacts,
  normalizeReefDomainTerms: normalizeReefDomainTerms,
  resolveBrowserTargetUrl: resolveBrowserTargetUrl,
  isBrowserSafetyBlocked: isBrowserSafetyBlocked,
  snapshotQwenCircuit: snapshotQwenCircuit,
  clampInt: clampInt,
  computeLlmTimeoutMs: computeLlmTimeoutMs,
  probeQwenHealth: probeQwenHealth,
  localShapeFallback: localShapeFallback,
  originIsAllowed: originIsAllowed,
  validateJiraBaseUrl: validateJiraBaseUrl,
  textToAdfDoc: textToAdfDoc,
  DEFAULT_REEF_CHAT_SYSTEM_PROMPT: DEFAULT_REEF_CHAT_SYSTEM_PROMPT,
  resolveFanoutWebSearch: resolveFanoutWebSearch,
  extractInteractionsText: extractInteractionsText,
  extractAntigravitySpec: extractAntigravitySpec,
  extractInteractionsGrounding: extractInteractionsGrounding,
  resolveGeminiApiMode: resolveGeminiApiMode,
  ZERO_HALLUCINATION_TRUTH_GATE: ZERO_HALLUCINATION_TRUTH_GATE,
  isValidModelId: isValidModelId,
  MODEL_ID_RE: MODEL_ID_RE,
  MODEL_PRESETS: MODEL_PRESETS,
  buildGrokSearchTools: buildGrokSearchTools,
  sanitizeGrokHttpErrorSnippet: sanitizeGrokHttpErrorSnippet,
  buildGeminiLiveSearchGroundingInstruction: buildGeminiLiveSearchGroundingInstruction,
  researchUserPromptFromPlan: researchUserPromptFromPlan
};

function grokSearchUserPromptForTest(prompt, plan) {
  const p = plan || {};
  const crafted = p.craftedQueries || {};
  return [
    String(prompt || ''),
    '',
    'LIVE SEARCH REQUIRED: You MUST invoke live web_search and/or x_search to verify current facts and cite real URLs. Do not answer from model weights alone.',
    'spellCorrectedQuery: ' + String(p.spellCorrectedQuery || ''),
    'google queries: ' + ((crafted.google || []).join(' | ')),
    'x queries: ' + ((crafted.x || []).join(' | ')),
    'tiktok queries: ' + ((crafted.tiktok || []).join(' | ')),
    'facebook queries: ' + ((crafted.facebook || []).join(' | '))
  ].join('\n');
}

module.exports.grokSearchUserPrompt = grokSearchUserPromptForTest;
