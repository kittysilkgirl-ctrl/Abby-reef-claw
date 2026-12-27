'use strict';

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
    'Research via Google, verify claims, fill any gaps, and augment these initial model returns.',
    'Use the original user prompt and the completed LLM leg returns as the source material.',
    'Obey D-051: reply in plain prose or bullets. Never use Markdown pipe tables, HTML tables, CSS grids, or ASCII box art.',
    '',
    'Original user prompt:',
    userPrompt || '(empty)',
    '',
    'Initial model returns (source of this research prompt):',
    condensed || '(no successful text-leg returns)',
    '',
    'Google query:',
    googleQuery,
    '',
    'Google URL:',
    googleUrl
  ].join('\n'), MANUFACTURED_PROMPT_MAX);
  return {
    googleQuery: googleQuery,
    googleUrl: googleUrl,
    manufacturedPrompt: manufacturedPrompt,
    condensedReturns: condensed
  };
}

function extractGeminiGrounding(responseJson) {
  const d = responseJson || {};
  const cand = d.candidates && d.candidates[0];
  const meta = (cand && cand.groundingMetadata) || {};
  const chunks = Array.isArray(meta.groundingChunks) ? meta.groundingChunks : [];
  const sources = [];
  const seen = {};
  chunks.forEach(function (chunk) {
    const web = chunk && chunk.web;
    if (!web) return;
    const uri = String(web.uri || web.url || '').trim();
    const title = String(web.title || uri || 'source').trim();
    if (!uri) return;
    const key = uri.toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    sources.push({ title: title, uri: uri, url: uri });
  });
  const queries = Array.isArray(meta.webSearchQueries)
    ? meta.webSearchQueries.map(function (q) { return String(q || '').trim(); }).filter(Boolean)
    : [];
  queries.forEach(function (q) {
    const key = 'query:' + q.toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    sources.push({ title: q, uri: '', url: '', query: q });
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
    sources.push({ title: citationTitle(item, url), uri: url, url: url });
  });
  return sources;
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
    augmentedPreview: String(r.augmentedReply || '').slice(0, 400)
  };
}

function createWebResearchAugmenter(deps) {
  const d = deps || {};
  const cfg = d.cfg || {};
  const nowFn = typeof d.nowFn === 'function' ? d.nowFn : Date.now;
  const emitSseEvent = typeof d.emitSseEvent === 'function' ? d.emitSseEvent : function () {};
  const invokeGeminiCall = d.invokeGeminiCall;
  const fetchImpl = d.fetchImpl || fetch;

  async function callBrowserResearch(googleUrl, manufacturedPrompt, correlationId) {
    if (!cfg.browserUrl || !cfg.browserToken) {
      return { browserStatus: 'unavailable', browserFindings: '' };
    }
    try {
      const timeoutMs = Number(cfg.browserTimeoutMs || 25000);
      const r = await fetchImpl(cfg.browserUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': cfg.browserToken,
          'X-Correlation-Id': correlationId || ''
        },
        body: JSON.stringify({ start_url: googleUrl, goal: manufacturedPrompt }),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!r.ok) {
        return { browserStatus: 'error', browserFindings: 'browser_http_' + r.status };
      }
      const payload = await r.json();
      return { browserStatus: 'ok', browserFindings: extractBrowserFindings(payload) };
    } catch (e) {
      return {
        browserStatus: 'error',
        browserFindings: String((e && e.message) || 'browser_error').slice(0, 240)
      };
    }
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

    emitSseEvent('fanout.research.started', {
      correlationId: correlationId,
      googleQuery: built.googleQuery,
      googleUrl: built.googleUrl,
      sourceLegs: sourceLegs
    });

    const browser = await callBrowserResearch(built.googleUrl, built.manufacturedPrompt, correlationId);

    let augmentedReply = '';
    let sources = [];
    if (typeof invokeGeminiCall === 'function') {
      const augPrompt = [
        built.manufacturedPrompt,
        '',
        'Browser research status: ' + browser.browserStatus,
        'Browser findings:',
        browser.browserFindings || '(none)',
        '',
        'Write an augmented answer that verifies claims, fills gaps, and lists source URLs in bullets.',
        'Obey D-051: plain prose or bullets only.'
      ].join('\n');
      try {
        const gem = await invokeGeminiCall({
          prompt: augPrompt,
          maxTokens: a.maxTokens || cfg.defaultMaxTokens || 4096,
          timeoutMs: a.timeoutMs || cfg.llmTimeoutMs || 30000,
          correlationId: correlationId,
          webSearch: true,
          systemInstruction: a.systemInstruction || ''
        });
        if (gem && gem.ok) {
          augmentedReply = clip(String(gem.text || ''), AUGMENTED_REPLY_MAX);
          sources = dedupeSources([].concat(gem.groundingSources || [], sourcesFromText(augmentedReply)));
        } else {
          augmentedReply = '';
        }
      } catch (e) {
        augmentedReply = '';
      }
    }

    if (!sources.length && browser.browserFindings) {
      sources = dedupeSources(sourcesFromText(browser.browserFindings));
    }

    const researchAugmentation = {
      ran: true,
      mode: String(mode || ''),
      googleQuery: built.googleQuery,
      googleUrl: built.googleUrl,
      manufacturedPrompt: built.manufacturedPrompt,
      browserStatus: browser.browserStatus,
      browserFindings: browser.browserFindings,
      augmentedReply: augmentedReply,
      sources: sources,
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
    runBrowserResearchAugmentation: runBrowserResearchAugmentation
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
  dedupeSources: dedupeSources,
  compactResearchProvenance: compactResearchProvenance,
  createWebResearchAugmenter: createWebResearchAugmenter
};
