'use strict';

const {
  pickFetchableSearchUrls,
  resolveGroundingSources,
  isGoogleSearchOrSorryUrl,
  isFetchableOpenUrl
} = require('./query_planner.js');
const {
  buildBrowserTaskPayload,
  browserStartUrlFits,
  fetchOpenWebPageText,
  isCookieConsentSafetyBlock
} = require('./browser_open_web.js');

const EXEMPT_MODES = {
  CHAT: true,
  CR: true,
  DEV_CR: true,
  DEV: true,
  CODE_REVIEW: true
};

const GOOGLE_QUERY_MAX = 180;
const MANUFACTURED_PROMPT_MAX = 6000;
const LEG_RETURN_SLICE = 900;
const BROWSER_FINDINGS_MAX = 4000;
const AUGMENTED_REPLY_MAX = 8000;
const PASS1_QUERY_MIN = 8;
const PASS1_QUERY_MAX = 16;
const PASS2_QUERY_MAX = 8;
const SITE_CHECKS = [
  'site:facebook.com',
  'site:reddit.com',
  'site:tiktok.com',
  'site:youtube.com',
  'site:ebay.co.uk',
  'site:company-information.service.gov.uk'
];

const SECRET_PATTERNS = [
  /AIza[0-9A-Za-z_-]{20,}/g,
  /xai-[0-9A-Za-z_-]{16,}/g,
  /\bsk-(?!test-)[0-9A-Za-z_-]{20,}/g,
  /ya29\.[0-9A-Za-z._-]{20,}/g,
  /\bgh[pousr]_[0-9A-Za-z]{20,}/g
];

function normalizeModeToken(mode) {
  return String(mode || '').trim().toUpperCase().replace(/^-+/, '');
}

function shouldRunBrowserAugmentation(mode, opts) {
  const o = opts || {};
  if (o.skipBrowserAugmentation === true) return false;
  if (o.webSearch === true) return true;
  const raw = String(mode || '').trim();
  if (!raw) return true;
  const token = normalizeModeToken(raw);
  if (EXEMPT_MODES[token]) return false;
  if (raw.toUpperCase() === '--CR' || raw.toUpperCase() === '-CR') return false;
  return true;
}

function resolveFanoutWebSearch(parsed, mode) {
  const body = parsed || {};
  if (body.webSearch === true) return true;
  if (body.webSearch === false) return false;
  const token = normalizeModeToken(mode || 'CHAT') || 'CHAT';
  return token !== 'CHAT';
}

function shouldAttachGeminiGoogleSearch(opts) {
  const o = opts || {};
  if (o.webSearch !== true) return false;
  if (String(o.responseMimeType || '') === 'application/json') return false;
  return true;
}

function stripControlAndSecrets(text) {
  let out = String(text || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ');
  SECRET_PATTERNS.forEach(function (re) {
    out = out.replace(re, ' ');
  });
  return out.replace(/\s+/g, ' ').trim();
}

function clip(text, maxLen) {
  const s = String(text || '');
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 1)).trim() + '…';
}

function uniquePush(list, seen, value) {
  const v = String(value || '').trim();
  if (!v) return;
  const key = v.toLowerCase();
  if (seen[key]) return;
  seen[key] = true;
  list.push(v);
}

function focusUserPrompt(text) {
  let s = stripControlAndSecrets(text);
  s = s.replace(/\b(?:TL;DR|FACTS|DIRECTIVES|CONSTRAINTS|Scope)\s*:/gi, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  const sentence = s.split(/(?<=[.?!])\s+/)[0] || s;
  return clip(sentence || s, 120);
}

function extractKeyPhrases(text, limit) {
  const cleaned = stripControlAndSecrets(text);
  const phrases = [];
  const seen = {};
  const skip = {
    gemini: true, grok: true, qwen: true, browser: true, return: true, claims: true,
    notes: true, status: true, reply: true, error: true, about: true, ok: true,
    needs: true, says: true, keep: true
  };
  function keepPhrase(value) {
    const parts = String(value || '').split(/\s+/).filter(Boolean);
    if (!parts.length) return false;
    return parts.every(function (p) { return !skip[p.toLowerCase()]; });
  }
  const quoted = cleaned.match(/"([^"]{3,60})"/g) || [];
  quoted.forEach(function (q) {
    const phrase = q.replace(/"/g, '');
    if (keepPhrase(phrase)) uniquePush(phrases, seen, phrase);
  });
  const caps = cleaned.match(/\b[A-Z][A-Za-z0-9.+-]{2,}(?:\s+[A-Z][A-Za-z0-9.+-]{2,}){0,3}\b/g) || [];
  caps.forEach(function (c) {
    if (keepPhrase(c)) uniquePush(phrases, seen, c);
  });
  const words = cleaned.split(/[^A-Za-z0-9.+-]+/).filter(function (w) {
    return w.length >= 5 && keepPhrase(w);
  });
  words.forEach(function (w) {
    uniquePush(phrases, seen, w);
  });
  return phrases.slice(0, limit || 8);
}

function phraseAlreadyInQuery(query, phrase) {
  return String(query || '').toLowerCase().indexOf(String(phrase || '').toLowerCase()) !== -1;
}

function condenseLegReturns(legReturns) {
  const list = Array.isArray(legReturns) ? legReturns : [];
  const lines = [];
  list.forEach(function (leg) {
    if (!leg) return;
    const name = String(leg.leg || 'leg');
    if (name === 'browser') return;
    const status = String(leg.status || (leg.ok ? 'ok' : 'error'));
    const body = stripControlAndSecrets(leg.ok ? (leg.reply || '') : (leg.error || ''));
    lines.push(name + ' [' + status + ']: ' + clip(body, LEG_RETURN_SLICE));
  });
  return lines.join('\n');
}

function buildResearchPromptFromReturns(input) {
  const src = input || {};
  const userPrompt = stripControlAndSecrets(src.userPrompt || '');
  const focusedPrompt = focusUserPrompt(userPrompt);
  const condensed = condenseLegReturns(src.legReturns);
  const phrases = extractKeyPhrases(condensed, 10).filter(function (p) {
    return !phraseAlreadyInQuery(focusedPrompt, p);
  });
  let googleQuery = focusedPrompt;
  if (phrases.length) {
    googleQuery = clip((googleQuery ? googleQuery + ' ' : '') + phrases.slice(0, 4).join(' '), GOOGLE_QUERY_MAX);
  }
  googleQuery = clip(googleQuery || 'latest verified sources', GOOGLE_QUERY_MAX);
  const googleUrl = 'https://www.google.com/search?q=' + encodeURIComponent(googleQuery);
  const manufacturedPrompt = clip([
    'Verify claims from the completed LLM returns by reading direct open-web source URLs. Do not open google.com/search.',
    'Use the original user prompt, spellCorrectedQuery, craftedQueries, and the completed LLM leg returns as the source material.',
    'Obey D-051: reply in plain prose or bullets. Never use Markdown pipe tables, HTML tables, CSS grids, or ASCII box art.',
    '',
    'Original user prompt:',
    userPrompt || '(empty)',
    '',
    'Initial model returns (source of this research prompt):',
    condensed || '(no successful text-leg returns)',
    '',
    'Research query:',
    googleQuery
  ].join('\n'), MANUFACTURED_PROMPT_MAX);
  return {
    googleQuery: googleQuery,
    googleUrl: googleUrl,
    manufacturedPrompt: manufacturedPrompt,
    condensedReturns: condensed
  };
}

function channelFromUrlSafe(url) {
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

function extractGeminiGrounding(responseJson) {
  const d = responseJson || {};
  const cand = d.candidates && d.candidates[0];
  const meta = (cand && cand.groundingMetadata) || d.groundingMetadata || {};
  const chunks = Array.isArray(meta.groundingChunks) ? meta.groundingChunks : [];
  const sources = [];
  const seen = {};
  function addSource(title, uri, snippet) {
    const url = String(uri || '').trim();
    if (!url) return;
    const key = url.toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    sources.push({
      channel: channelFromUrlSafe(url),
      title: String(title || url).trim(),
      uri: url,
      url: url,
      snippet: String(snippet || '').trim()
    });
  }
  chunks.forEach(function (chunk) {
    const web = chunk && chunk.web;
    if (!web) return;
    addSource(web.title, web.uri || web.url, web.snippet || '');
  });
  const parts = cand && cand.content && Array.isArray(cand.content.parts) ? cand.content.parts : [];
  parts.forEach(function (part) {
    const annotations = part && (part.annotations || part.url_citation || part.urlCitations);
    (Array.isArray(annotations) ? annotations : []).forEach(function (ann) {
      const cite = (ann && (ann.url_citation || ann.urlCitation)) || ann;
      addSource(cite && (cite.title || cite.name), cite && (cite.url || cite.uri), cite && (cite.snippet || cite.text));
    });
  });
  const queries = Array.isArray(meta.webSearchQueries)
    ? meta.webSearchQueries.map(function (q) { return String(q || '').trim(); }).filter(Boolean)
    : [];
  queries.forEach(function (q) {
    const key = 'query:' + q.toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    sources.push({ channel: 'google', title: q, uri: '', url: '', query: q, snippet: '' });
  });
  return {
    groundingSources: sources,
    webSearchQueries: queries
  };
}

function citationUrl(item) {
  if (!item) return '';
  if (typeof item === 'string') return item.trim();
  return String(item.url || item.uri || item.link || '').trim();
}

function citationTitle(item, url) {
  if (item && typeof item === 'object') {
    const t = String(item.title || item.name || '').trim();
    if (t) return t;
  }
  return url;
}

function extractGrokCitations(responseJson) {
  const d = responseJson || {};
  const raw = [];
  if (Array.isArray(d.citations)) raw.push.apply(raw, d.citations);
  const choice = d.choices && d.choices[0];
  if (choice && Array.isArray(choice.citations)) raw.push.apply(raw, choice.citations);
  const sources = [];
  const seen = {};
  raw.forEach(function (item) {
    const url = citationUrl(item);
    if (!url) return;
    const key = url.toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    sources.push({
      channel: channelFromUrlSafe(url),
      title: citationTitle(item, url),
      uri: url,
      url: url,
      snippet: item && typeof item === 'object' ? String(item.snippet || item.text || '').trim() : ''
    });
  });
  return sources;
}

function extractGrokResponsesPayload(responseJson) {
  const d = responseJson || {};
  const sources = [];
  const seen = {};
  function add(item) {
    const url = citationUrl(item);
    if (!url) return;
    const key = url.toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    sources.push({
      channel: channelFromUrlSafe(url),
      title: citationTitle(item, url),
      uri: url,
      url: url,
      snippet: item && typeof item === 'object' ? String(item.snippet || item.text || item.cited_text || '').trim() : ''
    });
  }
  extractGrokCitations(d).forEach(add);
  let countedWeb = 0;
  let countedX = 0;
  function countToolItem(node) {
    if (!node || typeof node !== 'object') return;
    const type = String(node.type || node.name || node.tool_name || node.toolName || '').toLowerCase();
    if (type === 'web_search_call' || type === 'web_search' || type === 'web_search_preview') countedWeb += 1;
    if (type === 'x_search_call' || type === 'x_search') countedX += 1;
  }
  function walk(node) {
    if (!node) return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (typeof node !== 'object') return;
    if (node.url || node.uri || node.link) add(node);
    if (node.url_citation) add(node.url_citation);
    if (node.urlCitation) add(node.urlCitation);
    if (Array.isArray(node.annotations)) node.annotations.forEach(walk);
    if (Array.isArray(node.content)) node.content.forEach(walk);
    if (Array.isArray(node.output)) node.output.forEach(walk);
    if (Array.isArray(node.results)) node.results.forEach(walk);
    if (Array.isArray(node.citations)) node.citations.forEach(walk);
  }
  (Array.isArray(d.output) ? d.output : []).forEach(countToolItem);
  walk(d.output);
  walk(d.citations);
  let text = '';
  if (typeof d.output_text === 'string' && d.output_text.trim()) text = d.output_text.trim();
  if (!text && Array.isArray(d.output)) {
    const chunks = [];
    d.output.forEach(function (item) {
      if (!item) return;
      if (typeof item.text === 'string') chunks.push(item.text);
      (Array.isArray(item.content) ? item.content : []).forEach(function (part) {
        if (part && typeof part.text === 'string') chunks.push(part.text);
      });
    });
    text = chunks.join('\n').trim();
  }
  if (!text && d.choices && d.choices[0] && d.choices[0].message) {
    text = String(d.choices[0].message.content || '').trim();
  }
  const usage = (d.usage && (d.usage.server_side_tool_usage || d.usage.serverSideToolUsage))
    || d.server_side_tool_usage
    || d.serverSideToolUsage
    || {};
  const usageWeb = Number(usage.web_search_calls || usage.webSearchCalls || (d.usage && d.usage.web_search_calls) || 0);
  const usageX = Number(usage.x_search_calls || usage.xSearchCalls || (d.usage && d.usage.x_search_calls) || 0);
  return {
    text: text,
    groundingSources: sources,
    serverSideToolUsage: {
      web_search_calls: Math.max(usageWeb, countedWeb),
      x_search_calls: Math.max(usageX, countedX)
    }
  };
}

function dedupeSources(list) {
  const out = [];
  const seen = {};
  (Array.isArray(list) ? list : []).forEach(function (item) {
    if (!item) return;
    const url = String(item.url || item.uri || '').trim();
    const title = String(item.title || url || item.query || '').trim();
    if (!url && !title) return;
    const key = (url || title).toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    out.push({ title: title || url, url: url });
  });
  return out;
}

function extractBrowserFindings(payload) {
  if (payload == null) return '';
  if (typeof payload === 'string') return clip(stripControlAndSecrets(payload), BROWSER_FINDINGS_MAX);
  const out = payload.final_response || payload.result || payload.answer || payload.output || payload;
  if (typeof out === 'string') return clip(stripControlAndSecrets(out), BROWSER_FINDINGS_MAX);
  try {
    return clip(stripControlAndSecrets(JSON.stringify(out)), BROWSER_FINDINGS_MAX);
  } catch (e) {
    return '';
  }
}

function sourceLegsFromReturns(legReturns) {
  return (Array.isArray(legReturns) ? legReturns : [])
    .filter(function (b) { return b && b.ok && b.leg && b.leg !== 'browser'; })
    .map(function (b) { return b.leg; });
}

function googleSearchUrl(query) {
  return 'https://www.google.com/search?q=' + encodeURIComponent(String(query || '').trim());
}

function spellingVariants(phrase) {
  const raw = stripControlAndSecrets(phrase);
  const out = [];
  const seen = {};
  uniquePush(out, seen, raw);
  const compact = raw.replace(/\s+/g, '');
  if (compact && compact.toLowerCase() !== raw.toLowerCase()) uniquePush(out, seen, compact);
  const spaced = raw.replace(/([a-z])([A-Z])/g, '$1 $2');
  uniquePush(out, seen, spaced);
  if (/\s/.test(raw)) uniquePush(out, seen, raw.replace(/\s+/g, ''));
  return out;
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

function craftedQueryList(crafted) {
  const src = crafted && typeof crafted === 'object' ? crafted : {};
  const out = [];
  const seen = {};
  ['google', 'x', 'tiktok', 'facebook'].forEach(function (key) {
    (Array.isArray(src[key]) ? src[key] : []).forEach(function (q) {
      uniquePush(out, seen, q);
    });
  });
  return out;
}

function queryHaystack(input) {
  const src = input || {};
  return [
    src.spellCorrectedQuery || '',
    src.userPrompt || '',
    craftedQueryList(src.craftedQueries).join(' ')
  ].join(' ').toLowerCase();
}

function phraseRelatedToQuery(phrase, haystack) {
  const p = String(phrase || '').trim().toLowerCase();
  if (!p) return false;
  if (haystack.indexOf(p) !== -1) return true;
  const tokens = p.split(/[^a-z0-9.+-]+/).filter(function (t) { return t.length >= 4; });
  if (!tokens.length) return haystack.indexOf(p) !== -1;
  return tokens.some(function (t) { return haystack.indexOf(t) !== -1; });
}

function collectLegGroundingSources(legReturns) {
  const out = [];
  (Array.isArray(legReturns) ? legReturns : []).forEach(function (leg) {
    if (!leg) return;
    (Array.isArray(leg.groundingSources) ? leg.groundingSources : []).forEach(function (src) {
      out.push(src);
    });
  });
  return out;
}

function deterministicPass1Queries(input) {
  const src = input || {};
  const userPrompt = stripControlAndSecrets(src.spellCorrectedQuery || src.userPrompt || '');
  const focused = focusUserPrompt(userPrompt) || 'verified sources';
  const condensed = condenseLegReturns(src.legReturns);
  const haystack = queryHaystack(src);
  const phrases = extractKeyPhrases([userPrompt, condensed].join(' '), 8).filter(function (p) {
    return phraseRelatedToQuery(p, haystack);
  });
  const queries = [];
  const seen = {};
  function add(q) {
    uniquePush(queries, seen, clip(stripControlAndSecrets(q), GOOGLE_QUERY_MAX));
  }
  add(focused);
  spellingVariants(focused).forEach(add);
  craftedQueryList(src.craftedQueries).forEach(add);
  if (phrases.length >= 2) add(phrases.slice(0, 2).join(' OR '));
  phrases.slice(0, 3).forEach(function (p) {
    spellingVariants(p).forEach(add);
  });
  const seed = phrases[0] || focused;
  SITE_CHECKS.forEach(function (site) {
    add(site + ' ' + seed);
  });
  while (queries.length < PASS1_QUERY_MIN) {
    add(focused + ' verified ' + String(queries.length + 1));
  }
  return queries.slice(0, PASS1_QUERY_MAX);
}

function extractLeadsFromFindings(text, existingQueries) {
  const cleaned = stripControlAndSecrets(text);
  const leads = [];
  const seen = {};
  extractKeyPhrases(cleaned, 12).forEach(function (p) {
    uniquePush(leads, seen, p);
  });
  const handles = cleaned.match(/@[A-Za-z0-9._]{3,32}/g) || [];
  handles.forEach(function (h) { uniquePush(leads, seen, h); });
  const existing = {};
  (Array.isArray(existingQueries) ? existingQueries : []).forEach(function (q) {
    existing[String(q || '').toLowerCase()] = true;
  });
  return leads.filter(function (lead) {
    return !existing[String(lead).toLowerCase()];
  }).slice(0, PASS2_QUERY_MAX);
}

function compactResearchProvenance(research) {
  const r = research || {};
  if (r.ran !== true) {
    return { ran: false, reason: String(r.reason || 'exempt') };
  }
  return {
    ran: true,
    mode: String(r.mode || ''),
    googleQuery: String(r.googleQuery || '').slice(0, GOOGLE_QUERY_MAX),
    googleUrl: String(r.googleUrl || '').slice(0, 400),
    browserStatus: String(r.browserStatus || ''),
    durationMs: Number(r.durationMs || 0),
    sourceCount: Array.isArray(r.sources) ? r.sources.length : 0,
    searchChipCount: Array.isArray(r.searchChips) ? r.searchChips.length : 0,
    plannerProvider: String(r.plannerProvider || ''),
    augmentedPreview: String(r.augmentedReply || '').slice(0, 400)
  };
}

function createWebResearchAugmenter(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const nowFn = typeof d.nowFn === 'function' ? d.nowFn : Date.now;
  const emitSseEvent = typeof d.emitSseEvent === 'function' ? d.emitSseEvent : function () {};
  const invokeGeminiCall = d.invokeGeminiCall;
  const invokeQwenRaw = d.invokeQwenRaw;
  const invokeGrokCall = d.invokeGrokCall;
  const isQwenCircuitOpen = typeof d.isQwenCircuitOpen === 'function' ? d.isQwenCircuitOpen : function () { return false; };
  const fetchImpl = d.fetchImpl || fetch;
  const openWebFetchImpl = d.openWebFetchImpl || fetch;

  async function fallbackOpenWebFindings(startUrl, reason) {
    const fetched = await fetchOpenWebPageText(startUrl, openWebFetchImpl, 8000);
    if (fetched && fetched.ok && fetched.text) {
      return {
        browserStatus: 'ok',
        browserFindings: fetched.text,
        fetchFallbackUsed: true,
        fetchFallbackReason: reason
      };
    }
    return null;
  }

  async function callBrowserResearch(startUrl, manufacturedPrompt, correlationId) {
    if (!startUrl || isGoogleSearchOrSorryUrl(startUrl) || !isFetchableOpenUrl(startUrl)) {
      return { browserStatus: 'skipped', browserFindings: '' };
    }
    if (!cfg.browserUrl || !cfg.browserToken) {
      const fetched = await fallbackOpenWebFindings(startUrl, 'browser_unavailable');
      return fetched || { browserStatus: 'unavailable', browserFindings: '' };
    }
    if (!browserStartUrlFits(startUrl)) {
      const fetched = await fallbackOpenWebFindings(startUrl, 'start_url_exceeds_browser_max_500');
      return fetched || { browserStatus: 'error', browserFindings: 'browser_start_url_too_long' };
    }
    try {
      const timeoutMs = Number(cfg.browserTimeoutMs || 25000);
      const payloadOut = buildBrowserTaskPayload(startUrl, manufacturedPrompt);
      const r = await fetchImpl(cfg.browserUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': cfg.browserToken,
          'X-Correlation-Id': correlationId || ''
        },
        body: JSON.stringify(payloadOut),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!r.ok) {
        const fetched = await fallbackOpenWebFindings(startUrl, 'browser_http_' + r.status);
        if (fetched) return fetched;
        return { browserStatus: 'error', browserFindings: 'browser_http_' + r.status };
      }
      const payload = await r.json();
      const findings = extractBrowserFindings(payload);
      const rawDump = typeof payload === 'string' ? payload : JSON.stringify(payload || {});
      if (
        String(findings).indexOf('Blocked by safety policy') !== -1 ||
        isCookieConsentSafetyBlock(findings) ||
        isCookieConsentSafetyBlock(rawDump)
      ) {
        const fetched = await fallbackOpenWebFindings(startUrl, 'browser_safety_confirmation_required');
        if (fetched) return fetched;
        return { browserStatus: 'error', browserFindings: findings || 'browser_safety_confirmation_required' };
      }
      return { browserStatus: 'ok', browserFindings: findings };
    } catch (e) {
      const fetched = await fallbackOpenWebFindings(startUrl, String((e && e.message) || 'browser_error'));
      if (fetched) return fetched;
      return {
        browserStatus: 'error',
        browserFindings: String((e && e.message) || 'browser_error').slice(0, 240)
      };
    }
  }

  async function callPlannerProvider(provider, prompt, correlationId, timeoutMs) {
    if (provider === 'qwen') {
      if (typeof invokeQwenRaw !== 'function' || isQwenCircuitOpen()) {
        return { ok: false, error: 'qwen_unavailable' };
      }
      const res = await invokeQwenRaw(prompt, 1024, timeoutMs, correlationId, 0.2, 0.9, {
        systemInstruction: 'Return strict JSON only. Plan Google search queries. Never invent facts.',
        model: cfg.qwenModel
      });
      if (!res || !res.ok) return { ok: false, error: (res && res.error) || 'qwen_failed' };
      return { ok: true, text: res.reply || '', model: res.model || cfg.qwenModel };
    }
    if (provider === 'grok') {
      if (typeof invokeGrokCall !== 'function') return { ok: false, error: 'grok_unwired' };
      const res = await invokeGrokCall({
        prompt: prompt,
        maxTokens: 1024,
        timeoutMs: timeoutMs,
        correlationId: correlationId,
        model: cfg.prequeryGrokModel || cfg.grokModel,
        systemInstruction: 'Return strict JSON only. Plan Google search queries. Never invent facts.',
        webSearch: false
      });
      if (!res || !res.ok) return { ok: false, error: (res && res.error) || 'grok_failed' };
      return { ok: true, text: res.text || res.reply || '', model: res.model || cfg.grokModel };
    }
    if (provider === 'gemini') {
      if (typeof invokeGeminiCall !== 'function') return { ok: false, error: 'gemini_unwired' };
      const res = await invokeGeminiCall({
        prompt: prompt,
        maxTokens: 1024,
        timeoutMs: timeoutMs,
        correlationId: correlationId,
        temperature: 0.1,
        responseMimeType: 'application/json',
        model: cfg.prequeryModel || cfg.geminiModel,
        systemInstruction: 'Return strict JSON only. Plan Google search queries. Never invent facts.',
        webSearch: false,
        geminiApiMode: 'generateContent'
      });
      if (!res || !res.ok) return { ok: false, error: (res && res.error) || 'gemini_failed' };
      return { ok: true, text: res.text || '', model: res.model || cfg.geminiModel };
    }
    return { ok: false, error: 'unknown_provider' };
  }

  async function planPass1Queries(input, correlationId) {
    const fallback = deterministicPass1Queries(input);
    const plannerPrompt = [
      'Manufacture 8 to 16 targeted research queries as JSON: { "queries": string[] }.',
      'Cover spelling variants, OR operators, and site: checks for facebook.com, reddit.com, tiktok.com, youtube.com, ebay.co.uk, and company-information.service.gov.uk.',
      'Use only spellCorrectedQuery, craftedQueries, the user prompt, and the initial model returns. Never use unrelated user-profile identity facts. Never invent facts.',
      'Obey D-051: JSON only.',
      '',
      'spellCorrectedQuery:',
      stripControlAndSecrets(input.spellCorrectedQuery || input.userPrompt || ''),
      '',
      'craftedQueries:',
      craftedQueryList(input.craftedQueries).join('\n') || '(none)',
      '',
      'User prompt:',
      stripControlAndSecrets(input.userPrompt || ''),
      '',
      'Leg returns:',
      condenseLegReturns(input.legReturns) || '(none)'
    ].join('\n');
    const chain = ['qwen', 'grok', 'gemini'];
    const timeoutMs = Number(cfg.prequeryTimeoutMs || 5000);
    for (let i = 0; i < chain.length; i += 1) {
      try {
        const res = await callPlannerProvider(chain[i], plannerPrompt, correlationId, timeoutMs);
        if (!res || !res.ok) continue;
        const parsed = extractJsonObject(res.text);
        const queries = [];
        const seen = {};
        const raw = parsed && Array.isArray(parsed.queries) ? parsed.queries : [];
        const hay = queryHaystack(input);
        raw.forEach(function (q) {
          const cleaned = clip(stripControlAndSecrets(q), GOOGLE_QUERY_MAX);
          if (!cleaned) return;
          if (!phraseRelatedToQuery(cleaned, hay) && cleaned.toLowerCase().indexOf('site:') === -1) return;
          uniquePush(queries, seen, cleaned);
        });
        fallback.forEach(function (q) { uniquePush(queries, seen, q); });
        if (queries.length >= PASS1_QUERY_MIN) {
          return { queries: queries.slice(0, PASS1_QUERY_MAX), plannerProvider: chain[i] };
        }
      } catch (e) {}
    }
    return { queries: fallback, plannerProvider: 'deterministic' };
  }

  async function synthesiseAugmentedReply(args) {
    const a = args || {};
    const timeoutMs = a.timeoutMs || cfg.llmTimeoutMs || 30000;
    const maxTokens = a.maxTokens || cfg.defaultMaxTokens || 4096;
    const chain = ['qwen', 'grok', 'gemini'];
    for (let i = 0; i < chain.length; i += 1) {
      try {
        if (chain[i] === 'qwen' && typeof invokeQwenRaw === 'function' && !isQwenCircuitOpen()) {
          const q = await invokeQwenRaw(a.prompt, maxTokens, timeoutMs, a.correlationId, 0.3, 0.9, {
            systemInstruction: a.systemInstruction || '',
            model: cfg.qwenModel
          });
          if (q && q.ok && q.reply) return { text: q.reply, provider: 'qwen', sources: [] };
        } else if (chain[i] === 'grok' && typeof invokeGrokCall === 'function') {
          const g = await invokeGrokCall({
            prompt: a.prompt,
            maxTokens: maxTokens,
            timeoutMs: timeoutMs,
            correlationId: a.correlationId,
            systemInstruction: a.systemInstruction || '',
            webSearch: true
          });
          if (g && g.ok && (g.text || g.reply)) {
            return { text: g.text || g.reply, provider: 'grok', sources: g.groundingSources || [] };
          }
        } else if (chain[i] === 'gemini' && typeof invokeGeminiCall === 'function') {
          const gem = await invokeGeminiCall({
            prompt: a.prompt,
            maxTokens: maxTokens,
            timeoutMs: timeoutMs,
            correlationId: a.correlationId,
            webSearch: true,
            systemInstruction: a.systemInstruction || '',
            geminiApiMode: 'generateContent'
          });
          if (gem && gem.ok) {
            return { text: gem.text || '', provider: 'gemini', sources: gem.groundingSources || [] };
          }
        }
      } catch (e) {}
    }
    return { text: '', provider: '', sources: [] };
  }

  async function runDirectUrlBatch(urls, queries, pass, manufacturedPrompt, correlationId) {
    const chips = [];
    const findings = [];
    let browserStatus = (!cfg.browserUrl || !cfg.browserToken) ? 'unavailable' : 'ok';
    const list = (Array.isArray(urls) ? urls : []).filter(function (url) {
      return url && !isGoogleSearchOrSorryUrl(url) && isFetchableOpenUrl(url);
    });
    const queryList = Array.isArray(queries) ? queries : [];
    for (let idx = 0; idx < list.length; idx += 1) {
      const url = list[idx];
      const query = String(queryList[idx] || queryList[0] || url).trim();
      chips.push({ query: query, url: url, pass: pass });
      const goal = clip(manufacturedPrompt + '\n\nOpen-web source URL: ' + url + '\nResearch query: ' + query, MANUFACTURED_PROMPT_MAX);
      const browser = await callBrowserResearch(url, goal, correlationId);
      if (browser.browserStatus === 'unavailable') browserStatus = 'unavailable';
      else if (browser.browserStatus === 'skipped' && browserStatus === 'ok') browserStatus = 'skipped';
      else if (browser.browserStatus === 'error' && browserStatus !== 'unavailable') browserStatus = 'error';
      if (browser.browserFindings) findings.push('Pass ' + pass + ' [' + url + ']: ' + browser.browserFindings);
    }
    if (!list.length && browserStatus === 'ok') browserStatus = 'skipped';
    return {
      chips: chips,
      findings: findings.join('\n'),
      browserStatus: browserStatus
    };
  }

  async function runBrowserResearchAugmentation(args) {
    const a = args || {};
    const mode = a.mode;
    const opts = a.opts || {};
    const correlationId = a.correlationId || '';
    const t0 = nowFn();

    if (!shouldRunBrowserAugmentation(mode, opts)) {
      const token = normalizeModeToken(mode);
      let reason = 'mode_exempt';
      if (opts.skipBrowserAugmentation === true) reason = 'skip_requested';
      else if (opts.webSearch === false) reason = 'web_search_off';
      else if (!String(mode || '').trim()) reason = 'mode_exempt';
      else if (token === 'CHAT') reason = 'mode_exempt_chat';
      else if (token === 'CR' || token === 'DEV_CR' || token === 'CODE_REVIEW') reason = 'mode_exempt_cr';
      else if (token === 'DEV') reason = 'mode_exempt_dev';
      return { ran: false, reason: reason, mode: String(mode || '') };
    }

    const built = buildResearchPromptFromReturns({
      userPrompt: a.userPrompt,
      legReturns: a.legReturns
    });
    const sourceLegs = sourceLegsFromReturns(a.legReturns);
    const planned = await planPass1Queries({
      userPrompt: a.userPrompt,
      spellCorrectedQuery: a.spellCorrectedQuery || a.userPrompt,
      craftedQueries: a.craftedQueries,
      legReturns: a.legReturns
    }, correlationId);

    const rawSources = []
      .concat(Array.isArray(a.groundingSources) ? a.groundingSources : [])
      .concat(collectLegGroundingSources(a.legReturns));
    const resolvedSources = await resolveGroundingSources(rawSources, fetchImpl, 3000);
    const directUrls = pickFetchableSearchUrls(resolvedSources, 3);
    const pass2Urls = [];

    emitSseEvent('fanout.research.started', {
      correlationId: correlationId,
      googleQuery: planned.queries[0] || built.googleQuery,
      googleUrl: directUrls[0] || '',
      sourceLegs: sourceLegs,
      plannerProvider: planned.plannerProvider,
      queryCount: planned.queries.length,
      directUrls: directUrls
    });

    const pass1 = await runDirectUrlBatch(directUrls, planned.queries, 1, built.manufacturedPrompt, correlationId);
    const leads = extractLeadsFromFindings(
      [pass1.findings, condenseLegReturns(a.legReturns)].join('\n'),
      planned.queries
    );
    const pass2Queries = leads.map(function (lead) {
      return clip(lead + ' ' + focusUserPrompt(a.spellCorrectedQuery || a.userPrompt || ''), GOOGLE_QUERY_MAX);
    }).filter(Boolean).slice(0, PASS2_QUERY_MAX);
    const pass2 = pass2Urls.length
      ? await runDirectUrlBatch(pass2Urls, pass2Queries, 2, built.manufacturedPrompt, correlationId)
      : { chips: [], findings: '', browserStatus: pass1.browserStatus };

    const searchChips = pass1.chips.concat(pass2.chips);
    const browserFindings = clip([pass1.findings, pass2.findings].filter(Boolean).join('\n'), BROWSER_FINDINGS_MAX);
    const browserStatus = pass1.browserStatus === 'ok' || pass2.browserStatus === 'ok'
      ? 'ok'
      : (pass1.browserStatus || pass2.browserStatus || 'unavailable');
    const visitedUrls = directUrls.slice();

    const factBlock = Array.isArray(a.shapedFactList) && a.shapedFactList.length
      ? ('shapedFactList (verified ground truth):\n- ' + a.shapedFactList.join('\n- '))
      : 'shapedFactList: none loaded.';
    const augPrompt = [
      built.manufacturedPrompt,
      '',
      factBlock,
      '',
      'Direct open-web URLs visited:',
      visitedUrls.map(function (url) { return '- ' + url; }).join('\n') || '(none)',
      '',
      'Search chips executed:',
      searchChips.map(function (c) { return '- Pass ' + c.pass + ': ' + c.query + ' ' + c.url; }).join('\n') || '(none)',
      '',
      'Browser research status: ' + browserStatus,
      'Browser findings:',
      browserFindings || '(none)',
      '',
      'Write an augmented answer that verifies claims, fills gaps, and lists source URLs in bullets.',
      'If a claim is not in shapedFactList or backed by a live verified source, mark it unverified.',
      'List any unverified claims on their own bullets starting with UNVERIFIED:.',
      'Obey D-051: plain prose or bullets only. Never use Markdown pipe tables, HTML tables, CSS grids, or ASCII box art.'
    ].join('\n');

    const synth = await synthesiseAugmentedReply({
      prompt: augPrompt,
      maxTokens: a.maxTokens || cfg.defaultMaxTokens || 4096,
      timeoutMs: a.timeoutMs || cfg.llmTimeoutMs || 30000,
      correlationId: correlationId,
      systemInstruction: a.systemInstruction || ''
    });

    let augmentedReply = clip(String(synth.text || ''), AUGMENTED_REPLY_MAX);
    let sources = dedupeSources([].concat(synth.sources || [], sourcesFromText(augmentedReply), sourcesFromText(browserFindings)));
    const unverifiedClaims = [];
    const unverifiedSeen = {};
    String(augmentedReply || '').split(/\n+/).forEach(function (line) {
      const m = String(line || '').match(/UNVERIFIED:\s*(.+)$/i);
      if (m) uniquePush(unverifiedClaims, unverifiedSeen, m[1]);
    });
    (Array.isArray(a.claimsToVerify) ? a.claimsToVerify : []).forEach(function (claim) {
      const c = String(claim || '').trim();
      if (!c) return;
      const hay = (augmentedReply + '\n' + (a.shapedFactList || []).join('\n')).toLowerCase();
      if (hay.indexOf(c.toLowerCase()) === -1) uniquePush(unverifiedClaims, unverifiedSeen, c);
    });

    if (!augmentedReply && browserFindings) {
      augmentedReply = clip(browserFindings, AUGMENTED_REPLY_MAX);
    }

    const primaryQuery = (searchChips[0] && searchChips[0].query) || planned.queries[0] || built.googleQuery;
    const researchAugmentation = {
      ran: true,
      mode: String(mode || ''),
      googleQuery: primaryQuery,
      googleUrl: (searchChips[0] && searchChips[0].url) || directUrls[0] || '',
      directUrls: directUrls,
      manufacturedPrompt: built.manufacturedPrompt,
      browserStatus: browserStatus,
      browserFindings: browserFindings,
      augmentedReply: augmentedReply,
      sources: sources,
      searchChips: searchChips,
      plannerProvider: planned.plannerProvider,
      unverifiedClaims: unverifiedClaims,
      durationMs: nowFn() - t0,
      sourceLegs: sourceLegs
    };

    emitSseEvent('fanout.research.completed', {
      correlationId: correlationId,
      researchAugmentation: compactResearchProvenance(researchAugmentation)
    });

    return researchAugmentation;
  }

  return {
    shouldRunBrowserAugmentation: shouldRunBrowserAugmentation,
    buildResearchPromptFromReturns: buildResearchPromptFromReturns,
    runBrowserResearchAugmentation: runBrowserResearchAugmentation,
    planPass1Queries: planPass1Queries
  };
}

function sourcesFromText(text) {
  const found = String(text || '').match(/https:\/\/[^\s<>"')]+/g) || [];
  return found.map(function (url) {
    return { title: url, url: url.replace(/[.,;]+$/, '') };
  });
}

module.exports = {
  EXEMPT_MODES: EXEMPT_MODES,
  shouldRunBrowserAugmentation: shouldRunBrowserAugmentation,
  buildResearchPromptFromReturns: buildResearchPromptFromReturns,
  resolveFanoutWebSearch: resolveFanoutWebSearch,
  shouldAttachGeminiGoogleSearch: shouldAttachGeminiGoogleSearch,
  extractGeminiGrounding: extractGeminiGrounding,
  extractGrokCitations: extractGrokCitations,
  extractGrokResponsesPayload: extractGrokResponsesPayload,
  dedupeSources: dedupeSources,
  compactResearchProvenance: compactResearchProvenance,
  createWebResearchAugmenter: createWebResearchAugmenter,
  deterministicPass1Queries: deterministicPass1Queries,
  extractLeadsFromFindings: extractLeadsFromFindings,
  googleSearchUrl: googleSearchUrl,
  spellingVariants: spellingVariants,
  SITE_CHECKS: SITE_CHECKS,
  collectLegGroundingSources: collectLegGroundingSources,
  craftedQueryList: craftedQueryList
};
