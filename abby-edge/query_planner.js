'use strict';

const QUERY_MAX = 180;
const PLAN_TIMEOUT_MS = 2500;

const SPELL_MAP = [
  [/\bcatfsh\b/gi, 'catfish'],
  [/\bthmes\b/gi, 'Thames'],
  [/\boxfrd\b/gi, 'Oxford'],
  [/\bwels\b/gi, 'wels'],
  [/\briver thames\b/gi, 'River Thames'],
  [/\bindulin\b/gi, 'insulin'],
  [/\binsuline\b/gi, 'insulin'],
  [/\bmibile\b/gi, 'mobile'],
  [/\brealidtic\b/gi, 'realistic'],
  [/\bthd\b/gi, 'the'],
  [/\bladt\b/gi, 'last'],
  [/\bwgen\b/gi, 'when'],
  [/\baccidently\b/gi, 'accidentally'],
  [/\bimdpect\b/gi, 'inspect'],
  [/\bwebt\b/gi, 'went']
];

const LOGIN_WALLED_HOSTS = [
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'tiktok.com',
  'www.tiktok.com',
  'vm.tiktok.com',
  'x.com',
  'www.x.com',
  'twitter.com',
  'www.twitter.com',
  'mobile.twitter.com',
  'instagram.com',
  'www.instagram.com',
  'linkedin.com',
  'www.linkedin.com'
];

const REDIRECT_RESOLVE_TIMEOUT_MS = 3000;

function stripControl(text) {
  return String(text || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
}

function clip(text, maxLen) {
  const s = String(text || '');
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 1)).trim() + '…';
}

function uniquePush(list, seen, value) {
  const v = clip(stripControl(value), QUERY_MAX);
  if (!v) return;
  const key = v.toLowerCase();
  if (seen[key]) return;
  seen[key] = true;
  list.push(v);
}

function deterministicSpellCorrect(raw) {
  let out = stripControl(raw);
  SPELL_MAP.forEach(function (pair) {
    out = out.replace(pair[0], pair[1]);
  });
  out = out.replace(/\briver Thames\b/g, 'River Thames');
  return out;
}

function extractEntities(text) {
  const cleaned = stripControl(text);
  const found = [];
  const seen = {};
  const caps = cleaned.match(/\b[A-Z][A-Za-z0-9.+-]{2,}(?:\s+[A-Z][A-Za-z0-9.+-]{2,}){0,3}\b/g) || [];
  caps.forEach(function (c) { uniquePush(found, seen, c); });
  const words = cleaned.split(/[^A-Za-z0-9.+-]+/).filter(function (w) { return w.length >= 5; });
  words.slice(0, 6).forEach(function (w) { uniquePush(found, seen, w); });
  return found.slice(0, 6);
}

function deterministicCraftedQueries(spellCorrectedQuery) {
  const q = clip(stripControl(spellCorrectedQuery), QUERY_MAX) || 'latest verified sources';
  const entities = extractEntities(q);
  const seed = entities[0] || q;
  const google = [];
  const x = [];
  const tiktok = [];
  const facebook = [];
  const gSeen = {};
  const xSeen = {};
  const tSeen = {};
  const fSeen = {};
  uniquePush(google, gSeen, q);
  if (entities.length >= 2) uniquePush(google, gSeen, entities.slice(0, 3).join(' '));
  uniquePush(google, gSeen, q + ' latest');
  uniquePush(x, xSeen, seed);
  if (entities[1]) uniquePush(x, xSeen, seed + ' ' + entities[1]);
  uniquePush(tiktok, tSeen, 'site:tiktok.com ' + seed);
  uniquePush(tiktok, tSeen, 'site:tiktok.com ' + q);
  uniquePush(facebook, fSeen, 'site:facebook.com ' + seed);
  uniquePush(facebook, fSeen, 'site:facebook.com ' + q);
  return {
    google: google.slice(0, 3),
    x: x.slice(0, 2),
    tiktok: tiktok.slice(0, 2),
    facebook: facebook.slice(0, 2)
  };
}

function normalizeCraftedQueries(raw, fallback) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const fb = fallback || deterministicCraftedQueries('');
  function take(key, min, max) {
    const out = [];
    const seen = {};
    (Array.isArray(src[key]) ? src[key] : []).forEach(function (item) { uniquePush(out, seen, item); });
    (Array.isArray(fb[key]) ? fb[key] : []).forEach(function (item) { uniquePush(out, seen, item); });
    if (out.length < min && fb[key] && fb[key][0]) uniquePush(out, seen, fb[key][0]);
    return out.slice(0, max);
  }
  return {
    google: take('google', 2, 3),
    x: take('x', 1, 2),
    tiktok: take('tiktok', 1, 2),
    facebook: take('facebook', 1, 2)
  };
}

function extractJsonObject(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch (e) {
    return null;
  }
}

function channelFromUrl(url) {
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

function hostnameOf(url) {
  try {
    return String(new URL(url).hostname || '').toLowerCase();
  } catch (e) {
    return '';
  }
}

function isLoginWalledUrl(url) {
  const host = hostnameOf(url);
  if (!host) return true;
  if (LOGIN_WALLED_HOSTS.some(function (walled) {
    return host === walled || host.endsWith('.' + walled);
  })) return true;
  try {
    const parsed = new URL(String(url || ''));
    const path = String(parsed.pathname || '').toLowerCase();
    if ((host === 'facebook.com' || host.endsWith('.facebook.com')) && path.indexOf('/login') !== -1) return true;
    if ((host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com')) && path.indexOf('/i/flow/login') !== -1) return true;
  } catch (e) {
    return true;
  }
  return false;
}

function isGoogleSearchOrSorryUrl(url) {
  try {
    const parsed = new URL(String(url || ''));
    const host = String(parsed.hostname || '').toLowerCase();
    if (host !== 'google.com' && !host.endsWith('.google.com')) return false;
    const path = String(parsed.pathname || '').toLowerCase();
    return path === '/search' || path.indexOf('/search/') === 0 || path === '/sorry' || path.indexOf('/sorry/') === 0;
  } catch (e) {
    return false;
  }
}

function isVertexGroundingRedirectUrl(url) {
  try {
    const parsed = new URL(String(url || ''));
    const host = String(parsed.hostname || '').toLowerCase();
    return host === 'vertexaisearch.cloud.google.com' || host.endsWith('.vertexaisearch.cloud.google.com');
  } catch (e) {
    return false;
  }
}

function isBlockedBrowserHost(hostname) {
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

function isFetchableOpenUrl(url) {
  try {
    const parsed = new URL(String(url || ''));
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (isBlockedBrowserHost(parsed.hostname)) return false;
    if (isLoginWalledUrl(parsed.toString())) return false;
    if (isGoogleSearchOrSorryUrl(parsed.toString())) return false;
    if (isVertexGroundingRedirectUrl(parsed.toString())) return false;
    return true;
  } catch (e) {
    return false;
  }
}

function absolutizeRedirect(location, baseUrl) {
  const raw = String(location || '').trim();
  if (!raw) return '';
  try {
    return new URL(raw, baseUrl).toString();
  } catch (e) {
    return '';
  }
}

function headerLocation(response) {
  if (!response || !response.headers) return '';
  if (typeof response.headers.get === 'function') return String(response.headers.get('location') || '').trim();
  return String(response.headers.location || response.headers.Location || '').trim();
}

async function resolveGroundingRedirectUrl(url, fetchImpl, timeoutMs) {
  const original = String(url || '').trim();
  if (!original) return '';
  if (!isVertexGroundingRedirectUrl(original)) {
    return isFetchableOpenUrl(original) ? original : '';
  }
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : fetch;
  const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : REDIRECT_RESOLVE_TIMEOUT_MS;
  async function once(method, redirectMode) {
    const r = await fetchFn(original, {
      method: method,
      redirect: redirectMode,
      signal: AbortSignal.timeout(limit)
    });
    const loc = absolutizeRedirect(headerLocation(r), original);
    if (loc) return loc;
    if (r && r.url && String(r.url) !== original) return String(r.url);
    return '';
  }
  let resolved = '';
  try {
    resolved = await once('HEAD', 'manual');
  } catch (e) {
    resolved = '';
  }
  if (!resolved) {
    try {
      resolved = await once('GET', 'manual');
    } catch (e) {
      resolved = '';
    }
  }
  if (!resolved) {
    try {
      resolved = await once('GET', 'follow');
    } catch (e) {
      resolved = '';
    }
  }
  if (!resolved) return '';
  if (isVertexGroundingRedirectUrl(resolved)) return '';
  return isFetchableOpenUrl(resolved) ? resolved : '';
}

async function resolveGroundingSources(sources, fetchImpl, timeoutMs) {
  const list = Array.isArray(sources) ? sources : [];
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const tagged = tagSource(list[i]);
    let url = tagged.url;
    if (!url) {
      out.push(tagged);
      continue;
    }
    if (isVertexGroundingRedirectUrl(url)) {
      url = await resolveGroundingRedirectUrl(url, fetchImpl, timeoutMs);
      if (!url) continue;
    }
    tagged.url = url;
    tagged.uri = url;
    tagged.channel = tagged.channel || channelFromUrl(url);
    out.push(tagged);
  }
  return dedupeChannelSources(out);
}

function tagSource(item) {
  const src = item && typeof item === 'object' ? item : { url: item };
  const url = String(src.url || src.uri || src.link || '').trim();
  const title = String(src.title || src.name || url || src.query || '').trim();
  const snippet = String(src.snippet || src.text || src.description || '').trim();
  const channel = String(src.channel || (url ? channelFromUrl(url) : 'google'));
  return {
    channel: channel,
    title: title || url,
    url: url,
    uri: url,
    snippet: snippet
  };
}

function dedupeChannelSources(list) {
  const out = [];
  const seen = {};
  (Array.isArray(list) ? list : []).forEach(function (item) {
    const tagged = tagSource(item);
    const key = (tagged.url || tagged.title).toLowerCase();
    if (!key || seen[key]) return;
    seen[key] = true;
    out.push(tagged);
  });
  return out;
}

function pickFetchableSearchUrls(sources, limit) {
  const cap = Math.max(1, Math.min(3, Number(limit) || 3));
  const out = [];
  const seen = {};
  dedupeChannelSources(sources).forEach(function (src) {
    if (out.length >= cap) return;
    if (!isFetchableOpenUrl(src.url)) return;
    const key = src.url.toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    out.push(src.url);
  });
  return out;
}

function formatEvidenceBlock(sources) {
  const list = dedupeChannelSources(sources).slice(0, 12);
  if (!list.length) return '';
  return [
    'LIVE SEARCH EVIDENCE (channel-tagged; treat as unverified until corroborated):'
  ].concat(list.map(function (src) {
    const bits = ['[' + src.channel + ']', src.title];
    if (src.snippet) bits.push(src.snippet);
    if (src.url) bits.push(src.url);
    return '- ' + bits.join(' — ');
  })).join('\n');
}

function injectEvidenceIntoPrompt(prompt, sources) {
  const block = formatEvidenceBlock(sources);
  const body = String(prompt || '');
  if (!block) return body;
  if (body.indexOf('LIVE SEARCH EVIDENCE') !== -1) return body;
  return block + '\n\n' + body;
}

function compactQueryPlan(plan) {
  const p = plan || {};
  return {
    spellCorrectedQuery: String(p.spellCorrectedQuery || ''),
    craftedQueries: p.craftedQueries || { google: [], x: [], tiktok: [], facebook: [] },
    plannerProvider: String(p.plannerProvider || 'deterministic'),
    durationMs: Number(p.durationMs || 0)
  };
}

function createQueryPlanner(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const nowFn = typeof d.nowFn === 'function' ? d.nowFn : Date.now;
  const invokeGeminiCall = d.invokeGeminiCall;
  const invokeGrokCall = d.invokeGrokCall;
  const invokeQwenRaw = d.invokeQwenRaw;
  const isQwenCircuitOpen = typeof d.isQwenCircuitOpen === 'function' ? d.isQwenCircuitOpen : function () { return false; };
  const isQwenReady = typeof d.isQwenReady === 'function' ? d.isQwenReady : null;

  function timeoutMs() {
    const n = Number(cfg.queryPlanTimeoutMs || PLAN_TIMEOUT_MS);
    return Number.isFinite(n) && n > 0 ? n : PLAN_TIMEOUT_MS;
  }

  async function tryLlmPlan(userPrompt, deterministicQuery, correlationId) {
    const prompt = [
      'Return strict JSON only: { "spellCorrectedQuery": string, "craftedQueries": { "google": string[], "x": string[], "tiktok": string[], "facebook": string[] } }.',
      'Fix spelling, mobile typos, and mangled proper nouns or locations. Do not change user intent or add unstated scope.',
      'google: 2-3 clean open-web queries. x: 1-2 concise X/Twitter keyword queries. tiktok: 1-2 queries using site:tiktok.com. facebook: 1-2 queries using site:facebook.com.',
      'Never invent facts.',
      '',
      'User query:',
      stripControl(userPrompt)
    ].join('\n');
    const tMs = timeoutMs();
    const chain = [];
    const qwenReady = isQwenReady ? await isQwenReady() : !isQwenCircuitOpen();
    if (typeof invokeQwenRaw === 'function' && !isQwenCircuitOpen() && qwenReady) chain.push('qwen');
    if (typeof invokeGrokCall === 'function') chain.push('grok');
    if (typeof invokeGeminiCall === 'function') chain.push('gemini');
    for (let i = 0; i < chain.length; i += 1) {
      const provider = chain[i];
      try {
        let text = '';
        if (provider === 'qwen') {
          const res = await invokeQwenRaw(prompt, 512, tMs, correlationId, 0.1, 0.9, {
            systemInstruction: 'Return strict JSON only. Never invent facts.',
            model: cfg.qwenModel
          });
          if (!res || !res.ok) continue;
          text = res.reply || res.text || '';
        } else if (provider === 'grok') {
          const res = await invokeGrokCall({
            prompt: prompt,
            maxTokens: 512,
            timeoutMs: tMs,
            correlationId: correlationId,
            model: cfg.prequeryGrokModel || 'grok-3-mini',
            systemInstruction: 'Return strict JSON only. Never invent facts.',
            webSearch: false
          });
          if (!res || !res.ok) continue;
          text = res.text || res.reply || '';
        } else {
          const res = await invokeGeminiCall({
            prompt: prompt,
            maxTokens: 512,
            timeoutMs: tMs,
            correlationId: correlationId,
            temperature: 0.1,
            responseMimeType: 'application/json',
            model: cfg.prequeryModel || 'gemini-2.5-flash-lite',
            systemInstruction: 'Return strict JSON only. Never invent facts.',
            webSearch: false,
            geminiApiMode: 'generateContent'
          });
          if (!res || !res.ok) continue;
          text = res.text || '';
        }
        const parsed = extractJsonObject(text);
        if (!parsed || typeof parsed.spellCorrectedQuery !== 'string' || !parsed.spellCorrectedQuery.trim()) continue;
        const spellCorrectedQuery = deterministicSpellCorrect(parsed.spellCorrectedQuery);
        return {
          spellCorrectedQuery: spellCorrectedQuery,
          craftedQueries: normalizeCraftedQueries(parsed.craftedQueries, deterministicCraftedQueries(spellCorrectedQuery)),
          plannerProvider: provider
        };
      } catch (e) {}
    }
    return null;
  }

  async function planSearchQueries(args) {
    const a = args || {};
    const t0 = nowFn();
    const original = stripControl(a.userPrompt || '');
    const deterministicQuery = deterministicSpellCorrect(original) || original;
    const fallback = {
      spellCorrectedQuery: deterministicQuery,
      craftedQueries: deterministicCraftedQueries(deterministicQuery),
      plannerProvider: 'deterministic',
      durationMs: 0
    };
    if (a.webSearch !== true) {
      fallback.durationMs = nowFn() - t0;
      return fallback;
    }
    let planned = null;
    try {
      planned = await Promise.race([
        tryLlmPlan(original, deterministicQuery, a.correlationId || ''),
        new Promise(function (resolve) {
          setTimeout(function () { resolve(null); }, timeoutMs());
        })
      ]);
    } catch (e) {
      planned = null;
    }
    const result = planned || fallback;
    result.durationMs = nowFn() - t0;
    if (!result.spellCorrectedQuery) result.spellCorrectedQuery = deterministicQuery;
    if (!result.craftedQueries) result.craftedQueries = deterministicCraftedQueries(result.spellCorrectedQuery);
    return result;
  }

  return {
    planSearchQueries: planSearchQueries
  };
}

module.exports = {
  QUERY_MAX: QUERY_MAX,
  PLAN_TIMEOUT_MS: PLAN_TIMEOUT_MS,
  LOGIN_WALLED_HOSTS: LOGIN_WALLED_HOSTS,
  REDIRECT_RESOLVE_TIMEOUT_MS: REDIRECT_RESOLVE_TIMEOUT_MS,
  deterministicSpellCorrect: deterministicSpellCorrect,
  deterministicCraftedQueries: deterministicCraftedQueries,
  normalizeCraftedQueries: normalizeCraftedQueries,
  channelFromUrl: channelFromUrl,
  isLoginWalledUrl: isLoginWalledUrl,
  isGoogleSearchOrSorryUrl: isGoogleSearchOrSorryUrl,
  isVertexGroundingRedirectUrl: isVertexGroundingRedirectUrl,
  isFetchableOpenUrl: isFetchableOpenUrl,
  resolveGroundingRedirectUrl: resolveGroundingRedirectUrl,
  resolveGroundingSources: resolveGroundingSources,
  tagSource: tagSource,
  dedupeChannelSources: dedupeChannelSources,
  pickFetchableSearchUrls: pickFetchableSearchUrls,
  formatEvidenceBlock: formatEvidenceBlock,
  injectEvidenceIntoPrompt: injectEvidenceIntoPrompt,
  compactQueryPlan: compactQueryPlan,
  createQueryPlanner: createQueryPlanner
};
