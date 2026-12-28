'use strict';

const { isFetchableOpenUrl } = require('./query_planner.js');

const BROWSER_GOAL_MAX = 2000;
const BROWSER_START_URL_MAX = 500;
const OPEN_WEB_FETCH_TIMEOUT_MS = 8000;
const OPEN_WEB_HTML_MAX_BYTES = 750000;
const OPEN_WEB_TEXT_MAX = 4000;

const COOKIE_BYPASS_INSTRUCTION = [
  'Read the public page and extract the visible article or reference text.',
  'If a cookie, consent, or privacy banner is present, do not click Accept, Agree, Allow, or any consent control.',
  'Ignore the banner, do not submit forms, and do not log in.',
  'Return grounded excerpts from the page itself.'
].join(' ');

function clip(text, maxLen) {
  const s = String(text || '');
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 1)).trim() + '…';
}

function clipBrowserGoal(goal) {
  const raw = String(goal || '').trim();
  if (!raw) return COOKIE_BYPASS_INSTRUCTION.slice(0, BROWSER_GOAL_MAX);
  const withBypass = raw.indexOf('cookie, consent, or privacy banner') !== -1
    ? raw
    : (COOKIE_BYPASS_INSTRUCTION + '\n\n' + raw);
  return clip(withBypass, BROWSER_GOAL_MAX);
}

function browserStartUrlFits(url) {
  const s = String(url || '').trim();
  return Boolean(s) && s.length <= BROWSER_START_URL_MAX;
}

function buildBrowserTaskPayload(startUrl, goal) {
  return {
    start_url: String(startUrl || '').trim(),
    goal: clipBrowserGoal(goal)
  };
}

function isCookieConsentSafetyBlock(text) {
  const s = String(text || '').toLowerCase();
  if (!s) return false;
  const cookieish = s.indexOf('cookie') !== -1 ||
    s.indexOf('consent') !== -1 ||
    s.indexOf('privacy banner') !== -1 ||
    s.indexOf('gdpr') !== -1;
  const blocked = s.indexOf('blocked by safety policy') !== -1 ||
    s.indexOf('require_confirmation') !== -1 ||
    s.indexOf('safety_blocked') !== -1;
  return cookieish && blocked;
}

function decodeHtmlEntities(text) {
  return String(text || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, function (_, n) {
      const code = Number(n);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    });
}

function extractHtmlText(html) {
  let s = String(html || '');
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ');
  s = s.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  s = s.replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<\/(p|div|h[1-6]|li|tr|section|article|header|footer|br)>/gi, '\n');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeHtmlEntities(s);
  s = s.replace(/\r/g, '');
  s = s.replace(/[ \t]+\n/g, '\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  s = s.replace(/[ \t]{2,}/g, ' ');
  return clip(s.trim(), OPEN_WEB_TEXT_MAX);
}

async function fetchOpenWebPageText(url, fetchImpl, timeoutMs) {
  const target = String(url || '').trim();
  if (!isFetchableOpenUrl(target)) {
    return { ok: false, error: 'open_web_url_rejected', text: '' };
  }
  const fetcher = typeof fetchImpl === 'function' ? fetchImpl : fetch;
  const ms = Number(timeoutMs || OPEN_WEB_FETCH_TIMEOUT_MS);
  try {
    const r = await fetcher(target, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
        'User-Agent': 'AbbyReefOpenWeb/1.0'
      },
      signal: AbortSignal.timeout(ms)
    });
    if (!r || !r.ok) {
      return { ok: false, error: 'open_web_http_' + String((r && r.status) || 'error'), text: '' };
    }
    const buf = typeof r.arrayBuffer === 'function'
      ? Buffer.from(await r.arrayBuffer())
      : Buffer.from(String(await r.text()), 'utf8');
    const sliced = buf.length > OPEN_WEB_HTML_MAX_BYTES ? buf.slice(0, OPEN_WEB_HTML_MAX_BYTES) : buf;
    const html = sliced.toString('utf8');
    const text = extractHtmlText(html);
    if (!text) return { ok: false, error: 'open_web_empty_text', text: '' };
    return { ok: true, error: '', text: text, url: target, fetchFallbackUsed: true };
  } catch (e) {
    const isTo = Boolean(e && (e.name === 'TimeoutError' || e.name === 'AbortError'));
    return {
      ok: false,
      error: isTo ? 'open_web_timeout' : String((e && e.message) || 'open_web_fetch_failed'),
      text: ''
    };
  }
}

module.exports = {
  BROWSER_GOAL_MAX: BROWSER_GOAL_MAX,
  BROWSER_START_URL_MAX: BROWSER_START_URL_MAX,
  COOKIE_BYPASS_INSTRUCTION: COOKIE_BYPASS_INSTRUCTION,
  clipBrowserGoal: clipBrowserGoal,
  browserStartUrlFits: browserStartUrlFits,
  buildBrowserTaskPayload: buildBrowserTaskPayload,
  isCookieConsentSafetyBlock: isCookieConsentSafetyBlock,
  extractHtmlText: extractHtmlText,
  fetchOpenWebPageText: fetchOpenWebPageText
};
