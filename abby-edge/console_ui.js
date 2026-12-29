'use strict';

const CONSOLE_CSP = "default-src 'self'; img-src 'self' data: blob: https:; media-src 'self' blob: https:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'";

const CONSOLE_THEME = '#0B0E14';

function consoleSecurityHeaders(extra) {
  return Object.assign({
    'Content-Security-Policy': CONSOLE_CSP,
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  }, extra || {});
}

function shouldBypassShaper(mode, route) {
  const m = String(mode || '').toUpperCase();
  const r = String(route || '').toLowerCase();
  return m === 'IMAGE' || m === 'IMAGE / VIDEO' || m === 'STUDIO' || r === 'images' || r === 'video' || r === 'studio' || r === '/api/render/command';
}

function defaultShaperEnabled(mode, route) {
  if (shouldBypassShaper(mode, route)) return false;
  return String(mode || '').toUpperCase() !== 'CHAT';
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

  function renderSafeMarkdown(src) {
  const escaped = escapeHtml(src);
  const lines = escaped.split(/\n/);
  const out = [];
  let inList = false;
  let inCode = false;
  const codeLines = [];
  function closeList() {
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
  }
  function closeCode() {
    if (inCode) {
      out.push('<pre><code>' + codeLines.join('\n') + '</code></pre>');
      codeLines.length = 0;
      inCode = false;
    }
  }
  function inline(text) {
    return String(text || '')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" rel="noreferrer" target="_blank">$1</a>');
  }
  lines.forEach(function (line) {
    if (/^```/.test(line.trim())) {
      closeList();
      if (inCode) closeCode();
      else inCode = true;
      return;
    }
    if (inCode) {
      codeLines.push(line);
      return;
    }
    if (/^\s*\|/.test(line) || /^\s*[-:| ]+$/.test(line)) {
      closeList();
      out.push('<p>' + inline(line) + '</p>');
      return;
    }
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    if (bullet) {
      if (!inList) {
        out.push('<ul>');
        inList = true;
      }
      out.push('<li>' + inline(bullet[1]) + '</li>');
      return;
    }
    closeList();
    if (!line.trim()) {
      out.push('');
      return;
    }
    out.push('<p>' + inline(line) + '</p>');
  });
  closeList();
  closeCode();
  return out.join('');
}

function answerProviderLabel(response) {
  const r = response || {};
  const provider = String(r.provider || r.fallbackProvider || r.leg || '').toLowerCase();
  if (r.fallbackUsed === true && (provider.indexOf('gemini') !== -1 || !provider || provider === 'openclaw')) {
    return 'Answered by Gemini (Qwen asleep)';
  }
  if (provider.indexOf('grok') !== -1) return 'Answered by Grok';
  if (provider.indexOf('qwen') !== -1) return 'Answered by Qwen';
  if (provider.indexOf('gemini') !== -1) return 'Answered by Gemini';
  if (provider === 'openclaw' || provider === 'abby') return 'Answered by Abby';
  return '';
}

function qwenCircuitCaption(circuit, qwenSnap) {
  const snap = qwenSnap || {};
  const state = String(snap.state || '').toUpperCase();
  if (state === 'STOPPED' || snap.activeMode === 'stopped' || snap.healthy === false && state !== 'ONLINE' && state !== 'WAKING') {
    return 'Qwen asleep';
  }
  const c = circuit || {};
  const stateName = c.state || (c.open ? 'open' : 'closed');
  if (stateName === 'closed') return 'Qwen circuit: closed';
  return 'Qwen circuit: ' + stateName;
}

function qwenWakeFailureText(payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const status = body.status && typeof body.status === 'object' ? body.status : {};
  const raw = String(body.error || body.message || body.lastError || status.lastError || body.lastErrorCode || status.lastErrorCode || '');
  if (/capacity_unavailable|no G4 free|\/tun\/m\/assign/i.test(raw)) {
    return 'Colab has no G4 free right now. Retrying automatically.';
  }
  if (/sign-in|oauth|auth|login|credential/i.test(raw)) return 'Wake failed: Colab sign-in needed';
  if (raw) return 'Wake failed: ' + raw;
  return 'Wake failed.';
}

function writerUsedCloudFallback(payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  if (body.fallbackUsed === true) return true;
  if (String(body.fallbackProvider || '').toLowerCase() === 'gemini') return true;
  if (String(body.license || '').toLowerCase() === 'cloud-fallback') return true;
  if (String(body.activeMode || body.gpuMode || '').toLowerCase() === 'gemini-fallback') return true;
  return false;
}

function writerOneLineReason(data) {
  const d = data || {};
  const raw = String((d.lastWake && d.lastWake.error) || d.lastError || d.error || d.message || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return '';
  if (/sign-in|oauth|auth|login|credential/i.test(raw)) return 'Colab sign-in needed';
  return raw.replace(/\.$/, '');
}

function writerIsWaking(data) {
  const d = data || {};
  const mode = String(d.activeMode || d.gpuMode || '').toLowerCase();
  const life = String(d.lifecycle_state || d.state || '').toUpperCase();
  return d.waking === true || mode === 'switching' || life === 'WAKING' || life === 'STARTING';
}

function writerIsAwake(data) {
  const d = data || {};
  if (writerIsWaking(d)) return false;
  const mode = String(d.activeMode || d.gpuMode || '').toLowerCase();
  const layout = String(d.layout || '').toLowerCase();
  if (layout === 'coresident' || mode === 'coresident') return Boolean(d.hemmingwayHealthy);
  return Boolean(d.hemmingwayHealthy || mode === 'hemmingway');
}

function writerStatusLabel(data) {
  const d = data || {};
  if (writerIsWaking(d)) return 'Hemmingway is waking up…';
  if (writerIsAwake(d)) return 'Hemmingway is awake and ready.';
  const wakeFailed = d.lastWake && d.lastWake.ok === false;
  const reason = writerOneLineReason(d);
  if (wakeFailed && reason) return "Couldn't wake Hemmingway: " + reason + '. Using Gemini.';
  return 'Hemmingway is asleep. Your writing will use Gemini for now.';
}

function writerWriteButtonLabel(data) {
  return writerIsAwake(data) ? 'Write with Hemmingway' : 'Write (uses Gemini — G4 stays asleep)';
}

function writerResultBadge(payload) {
  if (writerUsedCloudFallback(payload)) return 'Written by Gemini (Hemmingway asleep)';
  return 'Written by Hemmingway';
}

function writerIntensityLevel(choice) {
  const raw = String(choice || '').trim().toLowerCase();
  if (raw === 'light' || raw === 'low') return 'low';
  if (raw === 'strong' || raw === 'xhigh' || raw === 'extra high') return 'xhigh';
  if (raw === 'off') return 'off';
  return 'medium';
}

function writerFriendlyError(payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const raw = String(body.message || body.error || '').replace(/\s+/g, ' ').trim();
  const code = String(body.error || raw).toLowerCase();
  if (!raw) return 'Writing failed. Your text is still here.';
  if (code.indexOf('gemini') !== -1 || raw.toLowerCase().indexOf('gemini') !== -1) {
    return 'Gemini could not write just now. Your text is still here.';
  }
  if (code === 'writer_fallback_not_configured') {
    return 'Gemini is not configured on claw-vm yet. Your text is still here.';
  }
  if (code === 'prompt_required') return 'Add some text or a direction first.';
  if (/^[a-z0-9_]+$/.test(raw)) return 'Writing failed. Your text is still here.';
  return raw;
}

function shouldShowWriterSwitchingBanner(status, payload) {
  var httpStatus = Number(status || 0);
  var body = payload && typeof payload === 'object' ? payload : {};
  var code = String(body.error || body.reason || body.code || '').trim().toLowerCase();
  if (code === 'gemma_not_configured' || code === 'writer_fallback_not_configured' || code === 'hemmingway_not_configured' || code === 'writer_primary_unavailable' || code === 'gemini_fallback_failed') {
    return false;
  }
  if (code === 'switching' || code === 'qwen_mode_switching' || code === 'switching_to_qwen' || code === 'switching_to_hemmingway' || code === 'gpu_mode_busy' || code === 'mode_switching' || code === 'qwen_busy') {
    return true;
  }
  if (String(body.activeMode || '').toLowerCase() === 'switching' || String(body.gpuMode || '').toLowerCase() === 'switching') {
    return true;
  }
  return httpStatus === 409;
}

function buildManifest(startUrl) {
  const start = String(startUrl || '/ARC01');
  return {
    name: 'Abby Reef Console',
    short_name: 'ARC01',
    description: 'Temporary Abby Reef mobile supervision and routing console',
    start_url: start,
    scope: start.replace(/\/ARC01$/i, '/') || '/',
    display: 'standalone',
    background_color: CONSOLE_THEME,
    theme_color: CONSOLE_THEME,
    lang: 'en-GB'
  };
}

function buildConsoleHtml(opts) {
  const o = opts || {};
  const manifestHref = String(o.manifestHref || '/ARC01/manifest.json');
  const mountPrefix = String(o.mountPrefix || '');

  return '<!DOCTYPE html>\n' +
    '<html lang="en-GB">\n' +
    '<head>\n' +
    '<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n' +
    '<meta name="theme-color" content="#0B0E14">\n' +
    '<meta name="referrer" content="no-referrer">\n' +
    '<meta name="mobile-web-app-capable" content="yes">\n' +
    '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">\n' +
    '<title>Abby Reef Console</title>\n' +
    '<link rel="manifest" href="' + manifestHref + '">\n' +
    '<style>\n' +
    ':root{--bg:#0B0E14;--card:#131924;--text:#E6EDF3;--muted:#9BA8B7;--line:#243044;--cyan:#7FDBDA;--violet:#B8A4E8;--ok:#8FCB9B;--warn:#E0C07A;--bad:#E09A9A;--tap:48px}\n' +
    '*{box-sizing:border-box}\n' +
    'html,body{margin:0;padding:0;background:var(--bg);color:var(--text);font:16px/1.45 system-ui,-apple-system,Segoe UI,sans-serif}\n' +
    'body{min-height:100vh;padding:12px 12px 28px}\n' +
    'h1,h2,h3,p{margin:0}\n' +
    'button,input,select,textarea{font:inherit;color:inherit}\n' +
    'button,.pill,.tap{min-height:var(--tap);min-width:var(--tap);border:1px solid var(--line);background:#182131;color:var(--text);border-radius:14px;padding:10px 14px}\n' +
    'button:focus,input:focus,select:focus,textarea:focus{outline:2px solid var(--cyan);outline-offset:2px}\n' +
    '.wrap{max-width:760px;margin:0 auto;display:flex;flex-direction:column;gap:12px}\n' +
    '.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:14px;display:flex;flex-direction:column;gap:10px}\n' +
    '.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}\n' +
    '.grow{flex:1 1 160px}\n' +
    '.muted{color:var(--muted);font-size:13px}\n' +
    '.status{min-height:24px;color:var(--muted);overflow-wrap:anywhere;word-break:break-word;white-space:normal}\n' +
    '.caption{overflow-wrap:anywhere;word-break:break-word;white-space:normal}\n' +
    '.replyBody{display:flex;flex-direction:column;gap:8px}\n' +
    '.replyBody p,.replyBody li{margin:0}\n' +
    '.replyBody ul{margin:0;padding-left:1.2em}\n' +
    '.replyBody code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:#0F1520;border-radius:6px;padding:1px 4px}\n' +
    '.pill[aria-pressed="true"],.leg[aria-pressed="true"]{border-color:var(--cyan);color:var(--cyan)}\n' +
    '.primary{background:#1C3340;border-color:#2E5A66;color:var(--cyan)}\n' +
    '.danger{border-color:#6A3A3A;color:var(--bad)}\n' +
    '.warnBanner{border:1px solid #8A6A2A;background:#2A2416;color:var(--warn);border-radius:14px;padding:10px 12px;display:flex;flex-direction:column;gap:8px}\n' +
    'label{display:flex;flex-direction:column;gap:6px;font-size:14px;color:var(--muted)}\n' +
    'input,select,textarea{width:100%;min-height:var(--tap);background:#0F1520;border:1px solid var(--line);border-radius:12px;padding:10px 12px}\n' +
    'input[type=file]{padding:8px}\n' +
    'input[type=file]::file-selector-button{min-height:36px;margin-right:10px;border:1px solid var(--line);background:#182131;color:var(--text);border-radius:10px;padding:6px 12px}\n' +
    'textarea{min-height:120px;resize:vertical}\n' +
    '.hidden{display:none !important}\n' +
    '.turn{border-top:1px solid var(--line);padding-top:10px;display:flex;flex-direction:column;gap:8px}\n' +
    '.caption{min-height:20px;font-size:13px;color:var(--muted);overflow-wrap:anywhere;word-break:break-word;white-space:normal}\n' +
    '#hdr .caption,#hdr .status{max-width:100%}\n' +
    '.badge{display:inline-flex;align-items:center;min-height:32px;padding:4px 10px;border-radius:999px;border:1px solid var(--line);color:var(--cyan);font-size:13px}\n' +
    '.badgeDown{border-color:#6A3A3A;color:var(--bad)}\n' +
    '.badgeWarn{border-color:#8A6A2A;color:var(--warn)}\n' +
    '.badgeOnDemand{border-color:#8A6A2A;color:var(--warn);background:#2A2416}\n' +
    '.issueCard{width:100%;text-align:left;display:flex;flex-direction:column;gap:8px;background:#182131;margin-top:8px}\n' +
    '#jiraIssueList{display:flex;flex-direction:column;gap:8px}\n' +
    '.issueMeta{display:flex;flex-wrap:wrap;gap:8px;align-items:center}\n' +
    '#passkeyList{display:flex;flex-direction:column;gap:8px}\n' +
    '.passkeyRow{display:flex;flex-wrap:wrap;gap:8px;align-items:center}\n' +
    'pre{white-space:pre-wrap;word-break:break-word;margin:0;font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;color:#D5DEE8}\n' +
    'summary{min-height:var(--tap);display:flex;align-items:center}\n' +
    'img.preview{max-width:100%;border-radius:12px;border:1px solid var(--line)}\n' +
    'a{color:var(--cyan)}\n' +
    '.legCard,.researchCard{display:flex;flex-direction:column;gap:8px;border:1px solid var(--line);border-radius:14px;padding:10px;background:#101722}\n' +
    '.citeLink{display:flex;align-items:center;min-height:var(--tap);padding:8px 4px;overflow-wrap:anywhere;word-break:break-word;white-space:normal}\n' +
    '.legCard,.researchCard,.turn{overflow-wrap:anywhere;word-break:break-word}\n' +
    '.sourceList{display:flex;flex-direction:column;gap:4px}\n' +
    '.sourceRow{display:flex;flex-wrap:wrap;gap:8px;align-items:center}\n' +
    '.listenPill{display:inline-flex;align-items:center;min-height:var(--tap);padding:8px 12px;border-radius:999px;border:1px solid var(--line);color:var(--cyan);background:#182131}\n' +
    '.factPills,.searchChips{display:flex;flex-wrap:wrap;gap:8px;align-items:center}\n' +
    '.factPill,.searchChip{display:inline-flex;align-items:center;min-height:var(--tap);padding:8px 12px;border-radius:999px;border:1px solid var(--line);color:var(--cyan);background:#182131;text-decoration:none;overflow-wrap:anywhere}\n' +
    '.factCard{display:flex;flex-direction:column;gap:8px;border:1px solid var(--line);border-radius:14px;padding:10px;background:#101722}\n' +
    '#networkNodeList{display:flex;flex-direction:column;gap:8px}\n' +
    '#writerCard,#writerOutputCard{display:flex;flex-direction:column;gap:10px;max-width:100%;overflow-x:hidden}\n' +
    '#writerModePills,#writerThinkPills,#writerModelPills,.writerChoiceList{display:flex;flex-direction:column;gap:8px}\n' +
    '.writerChoice{display:flex;flex-direction:column;align-items:flex-start;gap:4px;width:100%;text-align:left}\n' +
    '.writerChoice strong{font-size:16px;color:var(--text)}\n' +
    '.writerChoice[aria-pressed="true"]{border-color:var(--cyan);color:var(--cyan);background:#1C3340}\n' +
    '.writerChoice[aria-pressed="true"] strong{color:var(--cyan)}\n' +
    '.writerComposerRow{display:flex;flex-wrap:wrap;gap:8px;align-items:stretch}\n' +
    '.writerComposerRow label{flex:1 1 220px;min-width:0}\n' +
    '#writerPrompt{min-height:180px}\n' +
    '#btnWriterVoice{flex:0 0 auto;align-self:stretch}\n' +
    '#btnWriterSend{width:100%}\n' +
    '#btnWriterGpuSwitch{align-self:flex-start}\n' +
    '.composerRow{display:flex;flex-wrap:nowrap;gap:8px;align-items:stretch}\n' +
    '.composerRow label{flex:1 1 auto;min-width:0}\n' +
    '#btnVoice,#btnPbVoice{flex:0 0 auto;align-self:stretch}\n' +
    '#promptBuilderCard{border-color:#2E5A66}\n' +
    '#btnSendGrokBot{background:#1C3340;border-color:#2E5A66;color:var(--cyan)}\n' +
    '.pbOut{display:flex;flex-direction:column;gap:8px;border:1px solid var(--line);border-radius:14px;padding:10px;background:#101722}\n' +
    'video.preview{max-width:100%;border-radius:12px;border:1px solid var(--line);background:#0F1520}\n' +
    '@media (prefers-reduced-motion:reduce){*{animation:none !important;transition:none !important}}\n' +
    '@media (max-width:412px){.writerComposerRow{flex-direction:column}#writerCard button,#writerCard .writerChoice,#btnWriterVoice,#btnWriterSend,#btnWriterGpuSwitch,#btnWriterCopy,#btnWriterSaveDrive{width:100%;max-width:100%}#writerCard,#writerOutputCard{overflow-wrap:anywhere}}\n' +
    '</style>\n' +
    '</head>\n' +
    '<body>\n' +
    '<div class="wrap">\n' +
    '<header class="card" id="hdr">\n' +
    '<h1>Abby Reef Console</h1>\n' +
    '<div class="row hidden" id="hdrActions"><button type="button" id="btnPromptBuilder" class="tap">Prompt Builder</button><button type="button" id="btnPasskey" class="tap">Passkey</button><button type="button" id="btnLogout" class="tap">Sign out</button></div>\n' +
    '<p class="caption" id="connCaption">Connection: checking</p>\n' +
    '<p class="caption" id="circuitCaption">Qwen circuit: unknown</p>\n' +
    '<p class="caption" id="poolCaption">In flight: unknown</p>\n' +
    '<p class="status" id="liveStatus" role="status">Waiting for a paired session.</p>\n' +
    '</header>\n' +
    '<section class="card hidden" id="unlockSheet">\n' +
    '<h2>Unlock this phone</h2>\n' +
    '<p class="muted">Enter the console PIN, or use this phone\'s fingerprint or passkey when one is registered. The edge token remains the bootstrap and recovery path, exchanged for a sliding 30-day HttpOnly cookie and never stored in the page.</p>\n' +
    '<div id="pinUnlockBlock" class="hidden">\n' +
    '<label>Console PIN<input id="pinField" type="password" inputmode="numeric" autocomplete="one-time-code" placeholder="Enter 6–8 digit PIN" spellcheck="false"></label>\n' +
    '<button type="button" class="primary" id="btnPinUnlock">Unlock with PIN</button>\n' +
    '</div>\n' +
    '<button type="button" class="primary hidden" id="btnPasskeyLogin">Sign in with Fingerprint / Passkey</button>\n' +
    '<details id="edgeTokenDetails">\n' +
    '<summary>Use Edge token instead</summary>\n' +
    '<label>Edge token<input id="tokenField" type="password" autocomplete="off" spellcheck="false"></label>\n' +
    '<button type="button" class="primary" id="btnUnlock">Unlock console</button>\n' +
    '</details>\n' +
    '<p class="status" id="unlockStatus"></p>\n' +
    '</section>\n' +
    '<main class="hidden" id="consoleMain">\n' +
    '<section class="card hidden" id="passkeyPanel">\n' +
    '<h2>Passkey</h2>\n' +
    '<p class="muted" id="passkeyCountCaption">Registered passkeys: 0</p>\n' +
    '<button type="button" class="primary" id="btnPasskeyRegister">Register this device\'s fingerprint / passkey</button>\n' +
    '<div id="passkeyList"></div>\n' +
    '<p class="status" id="passkeyStatus"></p>\n' +
    '<button type="button" id="btnPasskeyClose">Close</button>\n' +
    '</section>\n' +
    '<section class="card">\n' +
    '<h2>Surface</h2>\n' +
    '<div class="row" id="surfacePills"></div>\n' +
    '<section class="card hidden" id="promptBuilderCard">\n' +
    '<div class="row"><h2 class="grow">Prompt Builder</h2><button type="button" id="btnPromptBuilderClose">Close</button></div>\n' +
    '<p class="muted">Build or refine an image or film prompt at any time. Chat and research stay where you left them.</p>\n' +
    '<div class="row" id="pbModePills"></div>\n' +
    '<div class="row" id="pbTargetPills"></div>\n' +
    '<div class="row" id="pbModelPills"></div>\n' +
    '<div class="composerRow">\n' +
    '<label class="grow">Idea / brief<textarea id="pbBrief" maxlength="8000" placeholder="Rough notes, photo references, or a scene to expand"></textarea></label>\n' +
    '<button type="button" class="tap" id="btnPbVoice">Mic / Voice</button>\n' +
    '</div>\n' +
    '<label>Style (optional)<input id="pbStyle" type="text" maxlength="240" autocomplete="off"></label>\n' +
    '<label>Mood (optional)<input id="pbMood" type="text" maxlength="240" autocomplete="off"></label>\n' +
    '<label>Aspect ratio (optional)<input id="pbAspect" type="text" maxlength="32" placeholder="16:9 or 9:16" autocomplete="off"></label>\n' +
    '<label id="pbDurationWrap">Duration seconds (optional)<input id="pbDuration" type="number" min="1" max="30" inputmode="numeric"></label>\n' +
    '<label class="row" id="pbTraumaWrap"><input id="pbTrauma" type="checkbox" style="width:auto;min-width:24px;min-height:24px"> Trauma-informed gentle mode</label>\n' +
    '<button type="button" class="primary" id="btnPbBuild">Build Prompt</button>\n' +
    '<label>Refine this prompt<textarea id="pbRefine" maxlength="8000" placeholder="Make the lighting warmer, keep my photo likeness, slow the camera"></textarea></label>\n' +
    '<button type="button" id="btnPbRefine">Refine</button>\n' +
    '<div class="pbOut hidden" id="pbOutput">\n' +
    '<div class="row"><span class="badge" id="pbModelBadge">Model</span><span class="caption" id="pbTitleCaption"></span></div>\n' +
    '<pre id="pbPromptOut"></pre>\n' +
    '<p class="caption">Negative prompt</p>\n' +
    '<pre id="pbNegativeOut"></pre>\n' +
    '<p class="caption">Technical notes</p>\n' +
    '<pre id="pbNotesOut"></pre>\n' +
    '</div>\n' +
    '<button type="button" class="primary" id="btnSendGrokBot">Send to Grok Bot</button>\n' +
    '<div class="row">\n' +
    '<button type="button" id="btnUseStudioImage">Use in Studio as image</button>\n' +
    '<button type="button" id="btnUseStudioVideo">Use in Studio as T2V</button>\n' +
    '</div>\n' +
    '<p class="status" id="pbStatus"></p>\n' +
    '</section>\n' +
    '</section>\n' +
    '<section class="card hidden" id="jiraBoardCard">\n' +
    '<h2>JIRA (AR)</h2>\n' +
    '<p class="muted" id="jiraHealthCaption">Jira status: checking</p>\n' +
    '<div class="row" id="jiraFilterPills"></div>\n' +
    '<div class="row">\n' +
    '<button type="button" id="btnJiraRefresh">Refresh</button>\n' +
    '<button type="button" class="primary" id="btnJiraNew">+ New AR Ticket</button>\n' +
    '</div>\n' +
    '<div class="hidden" id="jiraCreateSheet">\n' +
    '<label>Summary<input id="jiraNewSummary" type="text" maxlength="255"></label>\n' +
    '<label>Description<textarea id="jiraNewDescription"></textarea></label>\n' +
    '<button type="button" class="primary" id="btnJiraCreate">Create AR ticket</button>\n' +
    '</div>\n' +
    '<div id="jiraIssueList"></div>\n' +
    '<p class="status" id="jiraBoardStatus"></p>\n' +
    '</section>\n' +
    '<section class="card hidden" id="jiraTicketCard">\n' +
    '<div class="row"><h2 class="grow" id="jiraTicketTitle">Ticket</h2><button type="button" id="btnJiraBack">Back to board</button></div>\n' +
    '<p class="issueMeta" id="jiraTicketMeta"></p>\n' +
    '<h3>Description</h3>\n' +
    '<pre id="jiraTicketDescription"></pre>\n' +
    '<details id="jiraCommentsWrap"><summary>Recent comments</summary><div id="jiraCommentList"></div></details>\n' +
    '<h3>Live status</h3>\n' +
    '<div class="row" id="jiraTransitionPills"></div>\n' +
    '<label>Optional paste box for PR URL or diff notes<textarea id="jiraGemNotes"></textarea></label>\n' +
    '<button type="button" class="primary" id="btnGemAudit">Gem Audit Ticket</button>\n' +
    '<div class="card hidden" id="jiraGemCard">\n' +
    '<h3 id="jiraGemVerdict">Gem verdict</h3>\n' +
    '<pre id="jiraGemBody"></pre>\n' +
    '<button type="button" class="primary hidden" id="btnGemPost">Post Gem Verdict to AR-X</button>\n' +
    '</div>\n' +
    '<button type="button" id="btnLoadCrGate">Load into CR Gate</button>\n' +
    '<label>Quick comment<textarea id="jiraQuickComment"></textarea></label>\n' +
    '<button type="button" id="btnJiraComment">Post [SK • /ARC01] comment</button>\n' +
    '<p class="status" id="jiraTicketStatus"></p>\n' +
    '</section>\n' +
    '<section class="card" id="modeCard">\n' +
    '<h2>Mode</h2>\n' +
    '<div class="row" id="modePills"></div>\n' +
    '<h2>Route and engine</h2>\n' +
    '<div class="row" id="routePills"></div>\n' +
    '</section>\n' +
    '<section class="card hidden" id="fanoutCard">\n' +
    '<h2>Fan-out legs</h2>\n' +
    '<div class="row" id="legPills"></div>\n' +
    '<div class="row" id="presetPills"></div>\n' +
    '<div class="row" id="webSearchPills"></div>\n' +
    '<p class="caption" id="webSearchCaption">Web Search plans Google, X, TikTok, and Facebook queries, then grounds Gemini and Grok in every mode.</p>\n' +
    '<div class="row" id="geminiOptionPills"></div>\n' +
    '<p class="caption" id="geminiOptionCaption">Gemini Decisions API uses the Interactions endpoint. Antigravity (AG) asks Gemini for a handoff spec, or forwards it live when the bridge URL is configured on claw-vm.</p>\n' +
    '<details id="modelsBar">\n' +
    '<summary>Models / Options</summary>\n' +
    '<p class="caption">Pick a preset or type a custom model for each text leg. Choices stay on this phone and travel with every fan-out.</p>\n' +
    '<label>Gemini model<select id="modelGemini"></select></label>\n' +
    '<label>Gemini custom model<input id="modelGeminiCustom" type="text" maxlength="120" autocomplete="off" spellcheck="false"></label>\n' +
    '<label>Grok model<select id="modelGrok"></select></label>\n' +
    '<label>Grok custom model<input id="modelGrokCustom" type="text" maxlength="120" autocomplete="off" spellcheck="false"></label>\n' +
    '<label>Qwen model<select id="modelQwen"></select></label>\n' +
    '<label>Qwen custom model<input id="modelQwenCustom" type="text" maxlength="120" autocomplete="off" spellcheck="false"></label>\n' +
    '<button type="button" id="btnResetModels">Reset to Defaults</button>\n' +
    '</details>\n' +
    '<div id="browserFields" class="hidden">\n' +
    '<label>Browser Target URL (https://...)<input id="startUrl" type="url" placeholder="https://"></label>\n' +
    '<label>Browser goal (optional)<input id="browserGoal" type="text"></label>\n' +
    '</div>\n' +
    '<div class="warnBanner hidden" id="healthyLegGuard">\n' +
    '<p class="caption" id="healthyLegNotice">No healthy text leg is selected. Enable Gem and Grok before sending this fan-out.</p>\n' +
    '<button type="button" class="primary" id="btnEnableGemGrokSend">Enable Gem + Grok &amp; Send</button>\n' +
    '</div>\n' +
    '<button type="button" id="btnDrawer">Routing options</button>\n' +
    '<div class="hidden" id="optionsDrawer">\n' +
    '<p class="caption">Cloud maxTokens</p>\n' +
    '<div class="row" id="tokenPills"></div>\n' +
    '<label>Cloud max tokens (64 to 8192)<input id="maxTokens" type="number" min="64" max="8192" inputmode="numeric" value="8192"></label>\n' +
    '<label class="row"><input id="qwenUnconstrained" type="checkbox" checked style="width:auto;min-width:24px;min-height:24px"> Leave local Colab Qwen unconstrained</label>\n' +
    '<label>Reef subjects (comma separated)<input id="subjects" type="text" autocomplete="off"></label>\n' +
    '<label class="row"><input id="perLegToggle" type="checkbox" style="width:auto;min-width:24px;min-height:24px"> Override prompts per leg</label>\n' +
    '<div id="perLegFields" class="hidden"></div>\n' +
    '<label class="row"><input id="saveDriveToggle" type="checkbox" style="width:auto;min-width:24px;min-height:24px"> Save to jailed Drive (Abby Reef — Assets)</label>\n' +
    '<div id="saveDriveFields" class="hidden">\n' +
    '<label>Relative path<input id="drivePath" type="text" placeholder="notes/turn.txt"></label>\n' +
    '<label>MIME type<input id="driveMime" type="text" value="text/plain"></label>\n' +
    '<label>Save a single leg (optional)<input id="driveLeg" type="text" placeholder="qwen"></label>\n' +
    '</div>\n' +
    '</div>\n' +
    '</section>\n' +
    '<section class="card hidden" id="crCard">\n' +
    '<h2>CR workflow</h2>\n' +
    '<label>Change request<textarea id="crText" maxlength="48000"></textarea></label>\n' +
    '<label>Requirement<textarea id="crReq" maxlength="24000"></textarea></label>\n' +
    '<p class="caption" id="crFieldCaption">Fill Change request, Requirement, or both. A blank field is copied from the other before submit so the CR workflow does not return HTTP 400.</p>\n' +
    '<label>Qwen max tokens (blank leaves vLLM unconstrained)<input id="crQwenTokens" type="number" min="256" max="65536"></label>\n' +
    '<label class="row"><input id="crRepair" type="checkbox" checked style="width:auto;min-width:24px;min-height:24px"> Auto-repair on Stage 3 audit fail</label>\n' +
    '<label>Reef subjects (comma separated)<input id="crSubjects" type="text"></label>\n' +
    '<label class="row"><input id="crSaveToggle" type="checkbox" style="width:auto;min-width:24px;min-height:24px"> Save passed artefact to Drive</label>\n' +
    '<label>Drive relative path<input id="crDrivePath" type="text"></label>\n' +
    '<button type="button" class="primary" id="btnSendCr">Run CR workflow</button>\n' +
    '</section>\n' +
    '<section class="card hidden" id="studioCard">\n' +
    '<h2>Studio / Render</h2>\n' +
    '<p class="badge" id="studioStatusBadge">RENDER BOX OFFLINE</p>\n' +
    '<p class="caption" id="studioStatusCaption">The private Wan 2.2 box is checked through claw-vm. ComfyUI is never called from this phone.</p>\n' +
    '<h3>Qwen Prompt Co-Writer</h3>\n' +
    '<label>Rough scene notes<textarea id="studioIdea" maxlength="8000" placeholder="A paper boat on the Isis at dusk, slow push-in"></textarea></label>\n' +
    '<button type="button" class="primary" id="btnStudioAssist">Ask Qwen to co-write</button>\n' +
    '<p class="status" id="studioAssistReply"></p>\n' +
    '<div class="row" id="studioModePills"></div>\n' +
    '<div class="row" id="studioPresetPills"></div>\n' +
    '<label class="hidden" id="studioPhotoWrap">I2V source photo<input id="studioPhoto" type="file" accept="image/*"></label>\n' +
    '<label>Prompt<textarea id="studioPrompt" maxlength="8000"></textarea></label>\n' +
    '<label>Negative prompt<textarea id="studioNegative" maxlength="4000"></textarea></label>\n' +
    '<p class="caption" id="studioCommandCaption">Command card: draft 832x480, 49 frames, 8 steps.</p>\n' +
    '<div class="row">\n' +
    '<button type="button" class="primary" id="btnStudioSend">Send to Render Box</button>\n' +
    '<button type="button" id="btnStudioReroll">Re-roll Seed</button>\n' +
    '<button type="button" id="btnStudioMaster">Lock Seed &amp; Render Master</button>\n' +
    '<button type="button" class="danger" id="btnStudioHalt">Halt</button>\n' +
    '</div>\n' +
    '<p class="status" id="studioJobStatus"></p>\n' +
    '<img class="preview hidden" id="studioImagePreview" alt="Rendered still preview">\n' +
    '<video class="preview hidden" id="studioPlayer" controls playsinline preload="metadata"></video>\n' +
    '<a class="citeLink tap hidden" id="studioDownload" rel="noreferrer">Download</a>\n' +
    '<a class="citeLink tap hidden" id="studioDrive" rel="noreferrer">Drive</a>\n' +
    '</section>\n' +
    '<section class="card hidden" id="networkCard">\n' +
    '<h2>Network</h2>\n' +
    '<p class="muted">Tailnet status is collected on claw-vm. This phone never pings peers or calls GCP directly.</p>\n' +
    '<div class="row" id="networkSummaryBar">\n' +
    '<span class="badge" id="networkTotalBadge">Nodes: 0</span>\n' +
    '<span class="badge" id="networkUpBadge">Verified up: 0</span>\n' +
    '<span class="badge" id="networkDownBadge">Down: 0</span>\n' +
    '</div>\n' +
    '<p class="caption" id="networkVerifiedAt">Last verified: not yet</p>\n' +
    '<button type="button" class="primary" id="btnNetworkVerify">Verify Ping Now</button>\n' +
    '<div class="card" id="gpuPowerCard">\n' +
    '<h3>comfy-render-1 power</h3>\n' +
    '<p class="caption">ComfyUI only. Hemmingway does not run on this box.</p>\n' +
    '<p class="badge" id="gpuPowerBadge">GCP UNKNOWN</p>\n' +
    '<p class="caption" id="gpuLifecycleCaption">Lifecycle: UNKNOWN</p>\n' +
    '<p class="caption" id="gpuActiveZoneCaption">Active zone: unknown</p>\n' +
    '<p class="caption" id="gpuActiveInstanceCaption">Active instance: unknown</p>\n' +
    '<p class="badge" id="gpuBillingTierBadge">Billing tier: SPOT</p>\n' +
    '<p class="warnBanner hidden" id="gpuOnDemandBanner">Standard On-Demand fallback is active. This is pay-per-second compute until idle sleep.</p>\n' +
    '<p class="caption" id="gpuCooldownCaption">Idle cooldown: idle</p>\n' +
    '<div class="row">\n' +
    '<button type="button" class="primary" id="btnGpuWake">Wake GPU</button>\n' +
    '<button type="button" class="danger" id="btnGpuSleep">Sleep GPU</button>\n' +
    '</div>\n' +
    '<p class="status" id="gpuPowerStatus"></p>\n' +
    '</div>\n' +
    '<div class="card" id="qwenPowerCard">\n' +
    '<h3>colab-qwen-g4</h3>\n' +
    '<p class="badge" id="qwenPowerBadge">Qwen UNKNOWN</p>\n' +
    '<p class="caption" id="qwenBackendCaption">Backend: colab</p>\n' +
    '<p class="caption" id="qwenStateCaption">State: STOPPED</p>\n' +
    '<p class="caption" id="qwenIpCaption">Tailscale IP: none</p>\n' +
    '<p class="caption" id="qwenIdleCaption">Idle sleep: idle</p>\n' +
    '<p class="caption" id="qwenCircuitCaption">Circuit breaker: closed</p>\n' +
    '<p class="caption" id="qwenModeCaption">Active mode: stopped</p>\n' +
    '<p class="caption" id="qwenLayoutCaption">Layout: coresident</p>\n' +
    '<p class="caption" id="qwenModelHealthCaption">Qwen: unknown · Hemmingway: unknown</p>\n' +
    '<p class="caption" id="qwenHostCaption">Qwen and Hemmingway share the 96 GB card. Co-resident layout keeps both awake.</p>\n' +
    '<div class="row">\n' +
    '<button type="button" class="primary" id="btnQwenWake">Wake Qwen</button>\n' +
    '<button type="button" class="danger" id="btnQwenSleep">Stop Qwen</button>\n' +
    '</div>\n' +
    '<p class="status" id="qwenPowerStatus"></p>\n' +
    '</div>\n' +
    '<div id="networkNodeList"></div>\n' +
    '<p class="status" id="networkStatusLine"></p>\n' +
    '</section>\n' +
    '<section class="card hidden" id="writerCard">\n' +
    '<p class="status" id="writerStatusLine" role="status">Hemmingway is asleep. Your writing will use Gemini for now.</p>\n' +
    '<h2 id="writerModeHeading">What do you want to do?</h2>\n' +
    '<div class="writerChoiceList" id="writerModePills" role="group" aria-labelledby="writerModeHeading"></div>\n' +
    '<h2 id="writerChangeHeading">How much should it change?</h2>\n' +
    '<div class="writerChoiceList" id="writerThinkPills" role="group" aria-labelledby="writerChangeHeading"></div>\n' +
    '<div class="writerComposerRow">\n' +
    '<label class="grow" for="writerPrompt">Your text or direction<textarea id="writerPrompt" maxlength="16000" placeholder="Paste text, or describe what you want written."></textarea></label>\n' +
    '<button type="button" class="tap" id="btnWriterVoice">Dictate</button>\n' +
    '</div>\n' +
    '<button type="button" class="primary" id="btnWriterSend">Write (uses Gemini — G4 stays asleep)</button>\n' +
    '<p class="warnBanner hidden" id="writerBusyBanner">Hemmingway is waking up. Your text is still here. Write still uses Gemini until Hemmingway is ready.</p>\n' +
    '<div class="legCard hidden" id="writerOutputCard">\n' +
    '<h2>Result</h2>\n' +
    '<p class="caption" id="writerAuthorLabel"></p>\n' +
    '<pre id="writerProseOut"></pre>\n' +
    '<details id="writerThinkingWrap" class="hidden">\n' +
    '<summary>Thinking trace</summary>\n' +
    '<pre id="writerThinkingOut"></pre>\n' +
    '</details>\n' +
    '<div class="row">\n' +
    '<button type="button" id="btnWriterCopy">Copy</button>\n' +
    '<button type="button" id="btnWriterSaveDrive">Save to Drive</button>\n' +
    '</div>\n' +
    '<p class="status" id="writerDriveStatus"></p>\n' +
    '</div>\n' +
    '<button type="button" id="btnWriterGpuSwitch">Wake Hemmingway on the G4</button>\n' +
    '<p class="caption" id="writerWakeWarning">Hemmingway runs alongside Qwen. Wake takes a few minutes if the G4 is asleep.</p>\n' +
    '<details id="writerAdvanced">\n' +
    '<summary>Advanced</summary>\n' +
    '<p class="caption" id="writerModelHeading">Model</p>\n' +
    '<div class="writerChoiceList" id="writerModelPills" role="group" aria-labelledby="writerModelHeading"></div>\n' +
    '<div class="writerChoiceList" id="writerOffPills" role="group" aria-label="Optional intensity"></div>\n' +
    '<label for="writerTemp">Temperature <span id="writerTempValue">1.0</span> (1.0 recommended)<input id="writerTemp" type="range" min="0.1" max="1.5" step="0.1" value="1.0"></label>\n' +
    '<p class="caption" id="writerLicenceBadge">Hemmingway-1.5 is for personal, non-commercial use (CC BY-NC 4.0).</p>\n' +
    '</details>\n' +
    '</section>\n' +

    '<section class="card hidden" id="driveCard">\n' +
    '<h2>Direct Drive upload</h2>\n' +
    '<p class="muted">The 25 MB asset cap is enforced on this phone before upload.</p>\n' +
    '<label>File<input id="driveFile" type="file"></label>\n' +
    '<label>Or paste text<textarea id="driveText"></textarea></label>\n' +
    '<label>Relative path<input id="directDrivePath" type="text"></label>\n' +
    '<label>MIME type<input id="directDriveMime" type="text" value="text/plain"></label>\n' +
    '<label>Description<input id="directDriveDesc" type="text"></label>\n' +
    '<label>Reef subjects (comma separated)<input id="directDriveSubjects" type="text"></label>\n' +
    '<button type="button" class="primary" id="btnSendDrive">Upload to Drive</button>\n' +
    '</section>\n' +
    '<section class="card" id="composerCard">\n' +
    '<h2>Composer</h2>\n' +
    '<div class="composerRow">\n' +
    '<label class="grow">Request<textarea id="composer" maxlength="8000"></textarea></label>\n' +
    '<button type="button" class="tap" id="btnVoice">Mic / Voice</button>\n' +
    '</div>\n' +
    '<p class="listenPill hidden" id="listenPill" role="status">Listening...</p>\n' +
    '<p class="caption hidden" id="voiceUnsupported">This browser cannot run SpeechRecognition, so voice-to-text is unavailable. Type the request instead.</p>\n' +
    '<div class="row" id="shaperBar">\n' +
    '<label class="row grow"><input id="autoShape" type="checkbox" style="width:auto;min-width:24px;min-height:24px"> Auto-shape</label>\n' +
    '<button type="button" id="btnShapePreview">Shape Preview</button>\n' +
    '</div>\n' +
    '<p class="caption" id="shaperCaption">Shaper idle.</p>\n' +
    '<div class="card hidden" id="shapePreview">\n' +
    '<div class="row"><h3 class="grow">Shaped request preview</h3><button type="button" class="pill tap" id="btnClosePreview">Close Preview</button></div>\n' +
    '<pre id="shapeText"></pre>\n' +
    '<div class="row">\n' +
    '<button type="button" class="primary" id="btnSendWrapped">Send Wrapped</button>\n' +
    '<button type="button" id="btnEditWrapped">Edit Wrapped</button>\n' +
    '<button type="button" id="btnSendRaw">Send Raw</button>\n' +
    '</div>\n' +
    '</div>\n' +
    '<div class="row" id="sendRow">\n' +
    '<button type="button" class="primary grow" id="btnSend">Send</button>\n' +
    '<button type="button" id="btnSendRawAlways">Send Raw</button>\n' +
    '</div>\n' +
    '<p class="status" id="sendStatus"></p>\n' +
    '</section>\n' +
    '<section class="card" id="ledgerCard">\n' +
    '<div class="row"><h2 class="grow">Turns</h2><button type="button" id="btnNewChat">New Chat</button></div>\n' +
    '<div id="turnList"></div>\n' +
    '</section>\n' +
    '</main>\n' +
    '</div>\n' +
    '<script>\n' +
    '(function () {\n' +
    '  var MOUNT = ' + JSON.stringify(mountPrefix) + ';\n' +
    '  var MAX_ASSET = 25 * 1024 * 1024;\n' +
    '  var state = {\n' +
    '    mode: "CHAT",\n' +
    '    route: "query",\n' +
    '    legs: ["qwen", "gemini", "grok"],\n' +
    '    maxTokens: 8192,\n' +
    '    timeoutMs: 60000,\n' +
    '    shaped: "",\n' +
    '    originalPrompt: "",\n' +
    '    sendInFlight: false,\n' +
    '    sessionId: "",\n' +
    '    sessionTurns: [],\n' +
    '    shapeTimer: null,\n' +
    '    sse: null,\n' +
    '    lastHealthAt: 0,\n' +
    '    stickyIds: null,\n' +
    '    surface: "console",\n' +
    '    jiraFilter: "All",\n' +
    '    jiraIssueKey: "",\n' +
    '    jiraIssue: null,\n' +
    '    jiraGemPreview: null,\n' +
    '    jiraConfigured: false,\n' +
    '    previewOpen: false,\n' +
    '    qwenCircuitOpen: false,\n' +
    '    passkeyStatus: null,\n' +
    '    webSearch: false,\n' +
    '    geminiApiMode: "generateContent",\n' +
    '    geminiUseAntigravity: false,\n' +
    '    models: { gemini: "", grok: "", qwen: "" },\n' +
    '    modelDefaults: { gemini: "gemini-3.8-flash", grok: "grok-4.3", qwen: "qwen4-35b-a3b", grokImage: "grok-imagine-image", grokVideo: "grok-imagine-video" },\n' +
    '    modelPresets: { gemini: [], grok: [], qwen: [], grokImage: [], grokVideo: [] },\n' +
    '    listening: false,\n' +
    '    recognition: null,\n' +
    '    voiceBase: "",\n' +
    '    voiceTarget: "composer",\n' +
    '    promptBuilderOpen: false,\n' +
    '    pbMode: "image",\n' +
    '    pbTarget: "wan-image",\n' +
    '    pbProvider: "qwen",\n' +
    '    pbResult: null,\n' +
    '    videoGenSeq: 0,\n' +
    '    videoPollTimer: null,\n' +
    '    videoActiveRequestId: "",\n' +
    '    videoPromptSource: "composer",\n' +
    '    studioMode: "t2v",\n' +
    '    studioPreset: "draft",\n' +
    '    studioSeed: null,\n' +
    '    studioPromptId: "",\n' +
    '    studioPollTimer: null,\n' +
    '    studioGenSeq: 0,\n' +
    '    studioHistory: [],\n' +
    '    studioImageData: "",\n' +
    '    networkPollTimer: null,\n' +
    '    writerMode: "draft",\n' +
    '    writerThink: "medium",\n' +
    '    writerModel: "hemmingway-1.5",\n' +
    '    writerGpuMode: "idle",\n' +
    '    writerStatus: {},\n' +
    '    writerLastFallback: false,\n' +
    '    writerWakePoll: null,\n' +
    '    writerWakeTries: 0,\n' +
    '    qwenSnap: {},\n' +
    '    shaperOnReply: false,\n' +
    '    writerProse: ""\n' +
    '  };\n' +
    '  var MODES = ["CHAT", "DEV", "DOCS", "RESEARCH", "STUDIO"];\n' +
    '  var ROUTES = [\n' +
    '    { id: "query", label: "Abby /query" },\n' +
    '    { id: "fanout", label: "Fan-out /fanout" },\n' +
    '    { id: "cr", label: "CR workflow" },\n' +
    '    { id: "studio", label: "Studio / Render" },\n' +
    '    { id: "drive", label: "Drive upload" }\n' +
    '  ];\n' +
    '  var LEGS = ["qwen", "gemini", "grok", "browser"];\n' +
    '  var PRESETS = [\n' +
    '    { label: "Text 3 (Qwen + Gem + Grok)", legs: ["qwen", "gemini", "grok"] },\n' +
    '    { label: "All 4 (+ Browser)", legs: ["qwen", "gemini", "grok", "browser"] },\n' +
    '    { label: "Qwen Only", legs: ["qwen"] },\n' +
    '    { label: "Gem Only", legs: ["gemini"] },\n' +
    '    { label: "Grok Only", legs: ["grok"] },\n' +
    '    { label: "Qwen + Gem", legs: ["qwen", "gemini"] }\n' +
    '  ];\n' +
    '  function $(id) { return document.getElementById(id); }\n' +
    '  function api(path) { return (MOUNT || "") + path; }\n' +
    '  function uuid() {\n' +
    '    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();\n' +
    '    var b = new Uint8Array(16);\n' +
    '    crypto.getRandomValues(b);\n' +
    '    b[6] = (b[6] & 15) | 64;\n' +
    '    b[8] = (b[8] & 63) | 128;\n' +
    '    var h = Array.prototype.map.call(b, function (x) { return ("0" + x.toString(16)).slice(-2); }).join("");\n' +
    '    return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);\n' +
    '  }\n' +
    '  function parseSubjects(raw) {\n' +
    '    return String(raw || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);\n' +
    '  }\n' +
    '  function shouldBypassShaper() {\n' +
    '    return state.mode === "STUDIO" || state.mode === "IMAGE / VIDEO" || state.route === "studio" || state.route === "images" || state.route === "video";\n' +
    '  }\n' +
    '  function defaultShaperOn() {\n' +
    '    if (shouldBypassShaper()) return false;\n' +
    '    return state.mode !== "CHAT";\n' +
    '  }\n' +
    '  function setStatus(text) { $("liveStatus").textContent = text; }\n' +
    '  function showUnlock(msg) {\n' +
    '    $("unlockSheet").classList.remove("hidden");\n' +
    '    $("consoleMain").classList.add("hidden");\n' +
    '    $("unlockStatus").textContent = msg || "";\n' +
    '    if ($("hdrActions")) $("hdrActions").classList.add("hidden");\n' +
    '    if ($("passkeyPanel")) $("passkeyPanel").classList.add("hidden");\n' +
    '    refreshUnlockMethods();\n' +
    '  }\n' +
    '  function showConsole() {\n' +
    '    $("unlockSheet").classList.add("hidden");\n' +
    '    $("consoleMain").classList.remove("hidden");\n' +
    '    if ($("hdrActions")) $("hdrActions").classList.remove("hidden");\n' +
    '  }\n' +
    '  function b64urlToBuf(value) {\n' +
    '    var s = String(value || "").replace(/-/g, "+").replace(/_/g, "/");\n' +
    '    var pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));\n' +
    '    var raw = atob(s + pad);\n' +
    '    var out = new Uint8Array(raw.length);\n' +
    '    for (var i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);\n' +
    '    return out.buffer;\n' +
    '  }\n' +
    '  function bufToB64url(buf) {\n' +
    '    var bytes = new Uint8Array(buf || []);\n' +
    '    var str = "";\n' +
    '    for (var i = 0; i < bytes.length; i += 1) str += String.fromCharCode(bytes[i]);\n' +
    '    return btoa(str).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/g, "");\n' +
    '  }\n' +
    '  function passkeysSupported() {\n' +
    '    return Boolean(window.PublicKeyCredential && navigator.credentials && navigator.credentials.create && navigator.credentials.get);\n' +
    '  }\n' +
    '  async function fetchPasskeyStatus() {\n' +
    '    var res = await fetch(api("/v1/auth/passkey/status"), { credentials: "same-origin" });\n' +
    '    if (!res.ok) return { enabled: false, hasPasskeys: false, count: 0, passkeys: [] };\n' +
    '    return res.json();\n' +
    '  }\n' +
    '  async function refreshPasskeyLoginButton() {\n' +
    '    var btn = $("btnPasskeyLogin");\n' +
    '    if (!btn) return;\n' +
    '    try {\n' +
    '      var status = await fetchPasskeyStatus();\n' +
    '      state.passkeyStatus = status;\n' +
    '      var show = Boolean(status && status.hasPasskeys && passkeysSupported());\n' +
    '      btn.classList.toggle("hidden", !show);\n' +
    '    } catch (e) {\n' +
    '      btn.classList.add("hidden");\n' +
    '    }\n' +
    '  }\n' +
    '  async function refreshUnlockMethods() {\n' +
    '    var pinBlock = $("pinUnlockBlock");\n' +
    '    try {\n' +
    '      var res = await fetch(api("/v1/console/auth-methods"), { credentials: "same-origin" });\n' +
    '      var json = res.ok ? await res.json() : {};\n' +
    '      if (pinBlock) pinBlock.classList.toggle("hidden", !(json && json.pinEnabled));\n' +
    '    } catch (e) {\n' +
    '      if (pinBlock) pinBlock.classList.add("hidden");\n' +
    '    }\n' +
    '    refreshPasskeyLoginButton();\n' +
    '  }\n' +
    '  async function unlockWithPin() {\n' +
    '    var field = $("pinField");\n' +
    '    var pin = field ? String(field.value || "") : "";\n' +
    '    if (field) field.value = "";\n' +
    '    $("unlockStatus").textContent = "Checking PIN.";\n' +
    '    try {\n' +
    '      var res = await fetch(api("/v1/console/pin"), {\n' +
    '        method: "POST",\n' +
    '        credentials: "same-origin",\n' +
    '        headers: { "Content-Type": "application/json" },\n' +
    '        body: JSON.stringify({ pin: pin })\n' +
    '      });\n' +
    '      pin = "";\n' +
    '      var json = null;\n' +
    '      try { json = await res.json(); } catch (e) { json = {}; }\n' +
    '      if (res.status === 429) {\n' +
    '        var waitSec = Number((json && json.retryAfterSec) || res.headers.get("Retry-After") || 0);\n' +
    '        $("unlockStatus").textContent = waitSec > 0 ? ("Too many PIN attempts. Try again in " + waitSec + " seconds.") : "Too many PIN attempts. Wait and try again.";\n' +
    '        return;\n' +
    '      }\n' +
    '      if (!res.ok) {\n' +
    '        $("unlockStatus").textContent = (json && json.error) === "pin_not_configured" ? "PIN unlock is not configured on this console." : "That PIN was not accepted.";\n' +
    '        return;\n' +
    '      }\n' +
    '      $("unlockStatus").textContent = "Unlocked.";\n' +
    '      await bootUnlocked();\n' +
    '    } catch (e) {\n' +
    '      pin = "";\n' +
    '      $("unlockStatus").textContent = "PIN unlock failed. Try again.";\n' +
    '    }\n' +
    '  }\n' +
    '  function publicKeyFromOptions(options, creating) {\n' +
    '    var copy = JSON.parse(JSON.stringify(options || {}));\n' +
    '    copy.challenge = b64urlToBuf(copy.challenge);\n' +
    '    if (creating && copy.user && copy.user.id) copy.user.id = b64urlToBuf(copy.user.id);\n' +
    '    ["excludeCredentials", "allowCredentials"].forEach(function (key) {\n' +
    '      if (!Array.isArray(copy[key])) return;\n' +
    '      copy[key] = copy[key].map(function (cred) {\n' +
    '        return Object.assign({}, cred, { id: b64urlToBuf(cred.id) });\n' +
    '      });\n' +
    '    });\n' +
    '    return copy;\n' +
    '  }\n' +
    '  function attestationPayload(cred, label) {\n' +
    '    var transports = [];\n' +
    '    try {\n' +
    '      if (cred.response && typeof cred.response.getTransports === "function") transports = cred.response.getTransports() || [];\n' +
    '    } catch (e) {}\n' +
    '    return {\n' +
    '      id: cred.id,\n' +
    '      rawId: bufToB64url(cred.rawId),\n' +
    '      type: cred.type,\n' +
    '      label: label || "Pixel fingerprint",\n' +
    '      response: {\n' +
    '        clientDataJSON: bufToB64url(cred.response.clientDataJSON),\n' +
    '        attestationObject: bufToB64url(cred.response.attestationObject),\n' +
    '        transports: transports\n' +
    '      }\n' +
    '    };\n' +
    '  }\n' +
    '  function assertionPayload(cred) {\n' +
    '    return {\n' +
    '      id: cred.id,\n' +
    '      rawId: bufToB64url(cred.rawId),\n' +
    '      type: cred.type,\n' +
    '      response: {\n' +
    '        clientDataJSON: bufToB64url(cred.response.clientDataJSON),\n' +
    '        authenticatorData: bufToB64url(cred.response.authenticatorData),\n' +
    '        signature: bufToB64url(cred.response.signature),\n' +
    '        userHandle: cred.response.userHandle ? bufToB64url(cred.response.userHandle) : null\n' +
    '      }\n' +
    '    };\n' +
    '  }\n' +
    '  function renderPasskeyPanel(status) {\n' +
    '    var list = $("passkeyList");\n' +
    '    var caption = $("passkeyCountCaption");\n' +
    '    if (!list || !caption) return;\n' +
    '    var passkeys = (status && status.passkeys) || [];\n' +
    '    caption.textContent = "Registered passkeys: " + String((status && status.count) || passkeys.length || 0);\n' +
    '    list.innerHTML = "";\n' +
    '    passkeys.forEach(function (pk) {\n' +
    '      var row = document.createElement("div");\n' +
    '      row.className = "passkeyRow";\n' +
    '      var label = document.createElement("p");\n' +
    '      label.className = "grow";\n' +
    '      label.textContent = (pk.label || "Passkey") + (pk.lastUsedAt ? (" · last used " + String(pk.lastUsedAt).replace("T", " ").replace(".000Z", " UTC")) : "");\n' +
    '      var remove = document.createElement("button");\n' +
    '      remove.type = "button";\n' +
    '      remove.className = "danger";\n' +
    '      remove.textContent = "Remove";\n' +
    '      remove.addEventListener("click", function () { removePasskey(pk.id); });\n' +
    '      row.appendChild(label);\n' +
    '      row.appendChild(remove);\n' +
    '      list.appendChild(row);\n' +
    '    });\n' +
    '  }\n' +
    '  async function openPasskeyPanel() {\n' +
    '    $("passkeyPanel").classList.remove("hidden");\n' +
    '    $("passkeyStatus").textContent = "";\n' +
    '    try {\n' +
    '      var status = await fetchPasskeyStatus();\n' +
    '      state.passkeyStatus = status;\n' +
    '      renderPasskeyPanel(status);\n' +
    '    } catch (e) {\n' +
    '      $("passkeyStatus").textContent = "Could not load passkeys.";\n' +
    '    }\n' +
    '  }\n' +
    '  async function registerPasskey() {\n' +
    '    if (!passkeysSupported()) {\n' +
    '      $("passkeyStatus").textContent = "This browser cannot use fingerprint or passkey sign-in.";\n' +
    '      return;\n' +
    '    }\n' +
    '    $("passkeyStatus").textContent = "Waiting for fingerprint / passkey.";\n' +
    '    try {\n' +
    '      var optRes = await fetch(api("/v1/auth/passkey/register/options"), {\n' +
    '        method: "POST",\n' +
    '        credentials: "same-origin",\n' +
    '        headers: { "Content-Type": "application/json", "X-Abby-Csrf": "1" },\n' +
    '        body: "{}"\n' +
    '      });\n' +
    '      var options = await optRes.json();\n' +
    '      if (!optRes.ok) {\n' +
    '        $("passkeyStatus").textContent = (options && options.error) || "Could not start passkey registration.";\n' +
    '        return;\n' +
    '      }\n' +
    '      var cred = await navigator.credentials.create({ publicKey: publicKeyFromOptions(options, true) });\n' +
    '      if (!cred) {\n' +
    '        $("passkeyStatus").textContent = "Passkey registration was cancelled.";\n' +
    '        return;\n' +
    '      }\n' +
    '      var verRes = await fetch(api("/v1/auth/passkey/register/verify"), {\n' +
    '        method: "POST",\n' +
    '        credentials: "same-origin",\n' +
    '        headers: { "Content-Type": "application/json", "X-Abby-Csrf": "1" },\n' +
    '        body: JSON.stringify(attestationPayload(cred, "Pixel fingerprint"))\n' +
    '      });\n' +
    '      var saved = await verRes.json();\n' +
    '      if (!verRes.ok) {\n' +
    '        $("passkeyStatus").textContent = (saved && saved.error) || "Passkey registration failed.";\n' +
    '        return;\n' +
    '      }\n' +
    '      $("passkeyStatus").textContent = "Passkey saved. This phone can sign in with fingerprint next time.";\n' +
    '      await openPasskeyPanel();\n' +
    '      $("passkeyStatus").textContent = "Passkey saved. This phone can sign in with fingerprint next time.";\n' +
    '    } catch (e) {\n' +
    '      $("passkeyStatus").textContent = "Passkey registration was cancelled or failed.";\n' +
    '    }\n' +
    '  }\n' +
    '  async function removePasskey(id) {\n' +
    '    $("passkeyStatus").textContent = "Removing passkey.";\n' +
    '    try {\n' +
    '      var res = await fetch(api("/v1/auth/passkey/" + encodeURIComponent(id)), {\n' +
    '        method: "DELETE",\n' +
    '        credentials: "same-origin",\n' +
    '        headers: { "X-Abby-Csrf": "1" }\n' +
    '      });\n' +
    '      var json = await res.json();\n' +
    '      if (!res.ok) {\n' +
    '        $("passkeyStatus").textContent = (json && json.error) || "Could not remove that passkey.";\n' +
    '        return;\n' +
    '      }\n' +
    '      $("passkeyStatus").textContent = "Passkey removed.";\n' +
    '      await openPasskeyPanel();\n' +
    '      $("passkeyStatus").textContent = "Passkey removed.";\n' +
    '    } catch (e) {\n' +
    '      $("passkeyStatus").textContent = "Could not remove that passkey.";\n' +
    '    }\n' +
    '  }\n' +
    '  async function loginWithPasskey() {\n' +
    '    if (!passkeysSupported()) {\n' +
    '      $("unlockStatus").textContent = "This browser cannot use fingerprint or passkey sign-in.";\n' +
    '      return;\n' +
    '    }\n' +
    '    $("unlockStatus").textContent = "Waiting for fingerprint / passkey.";\n' +
    '    try {\n' +
    '      var optRes = await fetch(api("/v1/auth/passkey/login/options"), {\n' +
    '        method: "POST",\n' +
    '        credentials: "same-origin",\n' +
    '        headers: { "Content-Type": "application/json" },\n' +
    '        body: "{}"\n' +
    '      });\n' +
    '      var options = await optRes.json();\n' +
    '      if (!optRes.ok) {\n' +
    '        $("unlockStatus").textContent = (options && options.error) || "Passkey sign-in is not available.";\n' +
    '        return;\n' +
    '      }\n' +
    '      var cred = await navigator.credentials.get({ publicKey: publicKeyFromOptions(options, false) });\n' +
    '      if (!cred) {\n' +
    '        $("unlockStatus").textContent = "Passkey sign-in was cancelled.";\n' +
    '        return;\n' +
    '      }\n' +
    '      var verRes = await fetch(api("/v1/auth/passkey/login/verify"), {\n' +
    '        method: "POST",\n' +
    '        credentials: "same-origin",\n' +
    '        headers: { "Content-Type": "application/json" },\n' +
    '        body: JSON.stringify(assertionPayload(cred))\n' +
    '      });\n' +
    '      var json = await verRes.json();\n' +
    '      if (!verRes.ok) {\n' +
    '        $("unlockStatus").textContent = (json && json.error) || "Passkey sign-in failed.";\n' +
    '        return;\n' +
    '      }\n' +
    '      await bootUnlocked();\n' +
    '    } catch (e) {\n' +
    '      $("unlockStatus").textContent = "Passkey sign-in was cancelled or failed.";\n' +
    '    }\n' +
    '  }\n' +
    '  function mintHeaders(extra) {\n' +
    '    var ids = state.stickyIds || { correlationId: uuid(), clientRequestId: uuid() };\n' +
    '    state.stickyIds = ids;\n' +
    '    return Object.assign({\n' +
    '      "Content-Type": "application/json",\n' +
    '      "X-Correlation-Id": ids.correlationId,\n' +
    '      "X-Client-Request-Id": ids.clientRequestId,\n' +
    '      "X-Abby-Csrf": "1"\n' +
    '    }, extra || {});\n' +
    '  }\n' +
    '  function clearSticky() { state.stickyIds = null; }\n' +
    '  async function postJson(path, body, retryUnknown) {\n' +
    '    var headers = mintHeaders();\n' +
    '    var payload = Object.assign({ correlationId: headers["X-Correlation-Id"] }, body || {});\n' +
    '    try {\n' +
    '      var res = await fetch(api(path), {\n' +
    '        method: "POST",\n' +
    '        credentials: "same-origin",\n' +
    '        headers: headers,\n' +
    '        cache: "no-store",\n' +
    '        body: JSON.stringify(payload)\n' +
    '      });\n' +
    '      var text = await res.text();\n' +
    '      var json = null;\n' +
    '      try { json = text ? JSON.parse(text) : {}; } catch (e) { json = { raw: text }; }\n' +
    '      if (res.ok) clearSticky();\n' +
    '      return { ok: res.ok, status: res.status, json: json, headers: headers, latencyMs: 0 };\n' +
    '    } catch (err) {\n' +
    '      if (retryUnknown) {\n' +
    '        return postJson(path, body, false);\n' +
    '      }\n' +
    '      throw err;\n' +
    '    }\n' +
    '  }\n' +
    '  async function mintSession(token) {\n' +
    '    var res = await fetch(api("/v1/console/session"), {\n' +
    '      method: "POST",\n' +
    '      credentials: "same-origin",\n' +
    '      headers: { "Content-Type": "application/json" },\n' +
    '      body: JSON.stringify({ token: token })\n' +
    '    });\n' +
    '    return res;\n' +
    '  }\n' +
    '  async function probeHealth() {\n' +
    '    var res = await fetch(api("/health"), { credentials: "same-origin" });\n' +
    '    if (res.status === 401) return null;\n' +
    '    if (!res.ok) throw new Error("health_" + res.status);\n' +
    '    return res.json();\n' +
    '  }\n' +
    '  var MODEL_STORE_KEY = "abby.arc01.models.v1";\n' +
    '  function fillModelSelect(selectId, presets, selected) {\n' +
    '    var sel = $(selectId);\n' +
    '    if (!sel) return;\n' +
    '    var current = selected || sel.value;\n' +
    '    sel.innerHTML = "";\n' +
    '    (presets || []).forEach(function (id) {\n' +
    '      var opt = document.createElement("option");\n' +
    '      opt.value = id;\n' +
    '      opt.textContent = id;\n' +
    '      sel.appendChild(opt);\n' +
    '    });\n' +
    '    var custom = document.createElement("option");\n' +
    '    custom.value = "__custom__";\n' +
    '    custom.textContent = "Custom";\n' +
    '    sel.appendChild(custom);\n' +
    '    if (current && (presets || []).indexOf(current) !== -1) sel.value = current;\n' +
    '    else if (current) sel.value = "__custom__";\n' +
    '  }\n' +
    '  function persistModels() {\n' +
    '    try {\n' +
    '      localStorage.setItem(MODEL_STORE_KEY, JSON.stringify({\n' +
    '        gemini: selectedLegModel("gemini"),\n' +
    '        grok: selectedLegModel("grok"),\n' +
    '        qwen: selectedLegModel("qwen")\n' +
    '      }));\n' +
    '    } catch (e) {}\n' +
    '  }\n' +
    '  function selectedLegModel(leg) {\n' +
    '    var cap = leg.charAt(0).toUpperCase() + leg.slice(1);\n' +
    '    var sel = $("model" + cap);\n' +
    '    var custom = $("model" + cap + "Custom");\n' +
    '    if (custom && custom.value.trim()) return custom.value.trim();\n' +
    '    if (sel && sel.value && sel.value !== "__custom__") return sel.value;\n' +
    '    return state.modelDefaults[leg] || "";\n' +
    '  }\n' +
    '  function selectedMediaModel(selectId, customId, fallback) {\n' +
    '    var custom = $(customId);\n' +
    '    if (custom && custom.value.trim()) return custom.value.trim();\n' +
    '    var sel = $(selectId);\n' +
    '    if (sel && sel.value && sel.value !== "__custom__") return sel.value;\n' +
    '    return fallback || "";\n' +
    '  }\n' +
    '  function collectSelectedModels() {\n' +
    '    return {\n' +
    '      gemini: selectedLegModel("gemini"),\n' +
    '      grok: selectedLegModel("grok"),\n' +
    '      qwen: selectedLegModel("qwen")\n' +
    '    };\n' +
    '  }\n' +
    '  function restoreStoredModels() {\n' +
    '    var stored = null;\n' +
    '    try { stored = JSON.parse(localStorage.getItem(MODEL_STORE_KEY) || "null"); } catch (e) { stored = null; }\n' +
    '    ["gemini", "grok", "qwen"].forEach(function (leg) {\n' +
    '      var cap = leg.charAt(0).toUpperCase() + leg.slice(1);\n' +
    '      var value = stored && stored[leg] ? String(stored[leg]) : (state.modelDefaults[leg] || "");\n' +
    '      fillModelSelect("model" + cap, state.modelPresets[leg] || [], value);\n' +
    '      var sel = $("model" + cap);\n' +
    '      var custom = $("model" + cap + "Custom");\n' +
    '      if (sel && custom) {\n' +
    '        if ((state.modelPresets[leg] || []).indexOf(value) === -1 && value) {\n' +
    '          sel.value = "__custom__";\n' +
    '          custom.value = value;\n' +
    '        } else {\n' +
    '          custom.value = "";\n' +
    '        }\n' +
    '      }\n' +
    '    });\n' +
    '    if ($("imgModel")) fillModelSelect("imgModel", state.modelPresets.grokImage || [], state.modelDefaults.grokImage);\n' +
    '    if ($("vidModel")) fillModelSelect("vidModel", state.modelPresets.grokVideo || [], state.modelDefaults.grokVideo);\n' +
    '  }\n' +
    '  function applyHealthModels(models) {\n' +
    '    state.modelDefaults = Object.assign({}, state.modelDefaults, (models && models.defaults) || {});\n' +
    '    state.modelPresets = Object.assign({}, state.modelPresets, (models && models.presets) || {});\n' +
    '    restoreStoredModels();\n' +
    '  }\n' +
    '  function resetModelsToDefaults() {\n' +
    '    try { localStorage.removeItem(MODEL_STORE_KEY); } catch (e) {}\n' +
    '    ["Gemini", "Grok", "Qwen"].forEach(function (cap) {\n' +
    '      if ($("model" + cap + "Custom")) $("model" + cap + "Custom").value = "";\n' +
    '    });\n' +
    '    restoreStoredModels();\n' +
    '  }\n' +
    '  function speechEngine() {\n' +
    '    return window.SpeechRecognition || window.webkitSpeechRecognition || null;\n' +
    '  }\n' +
    '  function setListening(on) {\n' +
    '    state.listening = Boolean(on);\n' +
    '    if ($("listenPill")) $("listenPill").classList.toggle("hidden", !state.listening);\n' +
    '    if ($("btnVoice")) $("btnVoice").textContent = state.listening && state.voiceTarget === "composer" ? "Stop Voice" : "Mic / Voice";\n' +
    '    if ($("btnPbVoice")) $("btnPbVoice").textContent = state.listening && state.voiceTarget === "pbBrief" ? "Stop Voice" : "Mic / Voice";\n' +
    '    if ($("btnWriterVoice")) $("btnWriterVoice").textContent = state.listening && state.voiceTarget === "writerPrompt" ? "Stop dictation" : "Dictate";\n' +
    '  }\n' +
    '  function stopVoice() {\n' +
    '    if (state.recognition) {\n' +
    '      try { state.recognition.stop(); } catch (e) {}\n' +
    '    }\n' +
    '    setListening(false);\n' +
    '  }\n' +
    '  function startVoice() {\n' +
    '    var Ctor = speechEngine();\n' +
    '    if (!Ctor) {\n' +
    '      if ($("voiceUnsupported")) $("voiceUnsupported").classList.remove("hidden");\n' +
    '      return;\n' +
    '    }\n' +
    '    if (!state.recognition) {\n' +
    '      state.recognition = new Ctor();\n' +
    '      state.recognition.lang = "en-GB";\n' +
    '      state.recognition.interimResults = true;\n' +
    '      state.recognition.continuous = true;\n' +
    '      state.recognition.onresult = function (ev) {\n' +
    '        var spoken = "";\n' +
    '        for (var i = 0; i < ev.results.length; i += 1) {\n' +
    '          spoken += ev.results[i][0].transcript;\n' +
    '        }\n' +
    '        var base = String(state.voiceBase || "");\n' +
    '        var glue = base && spoken && !/\\s$/.test(base) ? " " : "";\n' +
    '        var field = state.voiceTarget === "pbBrief" ? $("pbBrief") : (state.voiceTarget === "writerPrompt" ? $("writerPrompt") : $("composer"));\n' +
    '        if (field) field.value = (base + glue + spoken).trim();\n' +
    '        if (state.voiceTarget !== "pbBrief" && state.voiceTarget !== "writerPrompt") scheduleShape();\n' +
    '      };\n' +
    '      state.recognition.onerror = function (ev) {\n' +
    '        setListening(false);\n' +
    '        var reason = ev && ev.error ? String(ev.error) : "";\n' +
    '        if ($("voiceUnsupported") && (reason === "not-allowed" || reason === "service-not-allowed")) {\n' +
    '          $("voiceUnsupported").textContent = "Microphone permission was declined, so voice-to-text stopped. Type the request, or allow the microphone and tap Mic / Voice again.";\n' +
    '          $("voiceUnsupported").classList.remove("hidden");\n' +
    '        }\n' +
    '      };\n' +
    '      state.recognition.onend = function () {\n' +
    '        if (state.listening) {\n' +
    '          try { state.recognition.start(); } catch (e) { setListening(false); }\n' +
    '        }\n' +
    '      };\n' +
    '    }\n' +
    '    var voiceField = state.voiceTarget === "pbBrief" ? $("pbBrief") : (state.voiceTarget === "writerPrompt" ? $("writerPrompt") : $("composer"));\n' +
    '    state.voiceBase = voiceField ? voiceField.value : "";\n' +
    '    try {\n' +
    '      state.recognition.start();\n' +
    '      setListening(true);\n' +
    '    } catch (e) {\n' +
    '      setListening(false);\n' +
    '    }\n' +
    '  }\n' +
    '  function toggleVoice(target) {\n' +
    '    if (!speechEngine()) {\n' +
    '      if ($("voiceUnsupported")) $("voiceUnsupported").classList.remove("hidden");\n' +
    '      if ($("pbStatus") && target === "pbBrief") $("pbStatus").textContent = "This browser cannot run SpeechRecognition, so voice-to-text is unavailable. Type the brief instead.";\n' +
    '      return;\n' +
    '    }\n' +
    '    if (state.listening) {\n' +
    '      stopVoice();\n' +
    '      return;\n' +
    '    }\n' +
    '    state.voiceTarget = target === "pbBrief" ? "pbBrief" : (target === "writerPrompt" ? "writerPrompt" : "composer");\n' +
    '    startVoice();\n' +
    '  }\n' +
    '  async function loadVideoConfig() {\n' +
    '    var res = await getJson("/v1/grok/video/config");\n' +
    '    var cfg = res.json && res.json.config;\n' +
    '    if (!cfg) return;\n' +
    '    if ($("vidDuration")) $("vidDuration").value = String(cfg.defaultDurationSec || 8);\n' +
    '    if ($("vidAspect") && cfg.defaultAspectRatio) $("vidAspect").value = cfg.defaultAspectRatio;\n' +
    '    if ($("vidResolution") && cfg.defaultResolution) $("vidResolution").value = cfg.defaultResolution;\n' +
    '    if ($("vidRole")) $("vidRole").value = cfg.subAgentRole || "";\n' +
    '    if ($("vidBotPrompt")) $("vidBotPrompt").value = cfg.botSystemPrompt || "";\n' +
    '    if ($("vidMotion")) $("vidMotion").value = cfg.motionGuidance || "";\n' +
    '    if ($("vidSaveToggle")) $("vidSaveToggle").checked = cfg.autoSaveToDrive === true;\n' +
    '    if ($("vidFilenamePrefix")) $("vidFilenamePrefix").value = cfg.filenamePrefix || "v1-grok-video";\n' +
    '    if (cfg.model) {\n' +
    '      fillModelSelect("vidModel", state.modelPresets.grokVideo || [], cfg.model);\n' +
    '      if ((state.modelPresets.grokVideo || []).indexOf(cfg.model) === -1 && $("vidModelCustom")) {\n' +
    '        $("vidModel").value = "__custom__";\n' +
    '        $("vidModelCustom").value = cfg.model;\n' +
    '      }\n' +
    '    }\n' +
    '  }\n' +
    '  function videoConfigPayload() {\n' +
    '    return {\n' +
    '      model: selectedMediaModel("vidModel", "vidModelCustom", state.modelDefaults.grokVideo),\n' +
    '      defaultDurationSec: Number($("vidDuration").value || 8),\n' +
    '      defaultAspectRatio: $("vidAspect").value,\n' +
    '      defaultResolution: $("vidResolution").value,\n' +
    '      subAgentRole: $("vidRole").value.trim(),\n' +
    '      botSystemPrompt: $("vidBotPrompt").value.trim(),\n' +
    '      motionGuidance: $("vidMotion").value.trim(),\n' +
    '      autoSaveToDrive: $("vidSaveToggle").checked,\n' +
    '      filenamePrefix: $("vidFilenamePrefix").value.trim()\n' +
    '    };\n' +
    '  }\n' +
    '  async function saveVideoConfig() {\n' +
    '    $("videoStatus").textContent = "Saving video config.";\n' +
    '    var r = await postJson("/v1/grok/video/config", videoConfigPayload(), true);\n' +
    '    $("videoStatus").textContent = r.ok ? "Video config saved." : ((r.json && r.json.error) || "Could not save video config.");\n' +
    '  }\n' +
    '  function cacheBustVideoUrl(url, seq) {\n' +
    '    var raw = String(url || "").trim();\n' +
    '    if (!raw) return "";\n' +
    '    var token = String(seq || 0) + "-" + String(Date.now());\n' +
    '    return raw + (raw.indexOf("?") === -1 ? "?" : "&") + "abbyVid=" + encodeURIComponent(token);\n' +
    '  }\n' +
    '  function liveVideoPrompt() {\n' +
    '    var panel = $("vidPrompt") ? $("vidPrompt").value.trim() : "";\n' +
    '    var composer = $("composer") ? $("composer").value.trim() : "";\n' +
    '    if (state.videoPromptSource === "vidPrompt") return panel || composer;\n' +
    '    return composer || panel;\n' +
    '  }\n' +
    '  function syncVideoPromptFromComposer() {\n' +
    '    if (!$("vidPrompt") || !$("composer")) return;\n' +
    '    if (state.videoPromptSource === "vidPrompt") return;\n' +
    '    $("vidPrompt").value = $("composer").value;\n' +
    '  }\n' +
    '  function syncComposerFromVideoPrompt() {\n' +
    '    if (!$("vidPrompt") || !$("composer")) return;\n' +
    '    $("composer").value = $("vidPrompt").value;\n' +
    '    state.videoPromptSource = "vidPrompt";\n' +
    '  }\n' +
    '  function cancelVideoPoll() {\n' +
    '    if (state.videoPollTimer) {\n' +
    '      clearTimeout(state.videoPollTimer);\n' +
    '      clearInterval(state.videoPollTimer);\n' +
    '      state.videoPollTimer = null;\n' +
    '    }\n' +
    '  }\n' +
    '  function clearVideoPlayer() {\n' +
    '    var vid = $("vidPlayer");\n' +
    '    if (vid) {\n' +
    '      try { vid.pause(); } catch (ePause) {}\n' +
    '      vid.removeAttribute("src");\n' +
    '      try { vid.load(); } catch (eLoad) {}\n' +
    '      vid.classList.add("hidden");\n' +
    '    }\n' +
    '    if ($("vidDownload")) {\n' +
    '      $("vidDownload").removeAttribute("href");\n' +
    '      $("vidDownload").classList.add("hidden");\n' +
    '    }\n' +
    '    if ($("vidDriveLink")) {\n' +
    '      $("vidDriveLink").removeAttribute("href");\n' +
    '      $("vidDriveLink").classList.add("hidden");\n' +
    '    }\n' +
    '  }\n' +
    '  function clearVideoReceipt() {\n' +
    '    if ($("vidReceipt")) {\n' +
    '      $("vidReceipt").textContent = "";\n' +
    '      $("vidReceipt").classList.add("hidden");\n' +
    '    }\n' +
    '  }\n' +
    '  function isStaleVideoJob(seq, requestId) {\n' +
    '    if (seq !== state.videoGenSeq) return true;\n' +
    '    if (requestId && state.videoActiveRequestId && requestId !== state.videoActiveRequestId) return true;\n' +
    '    return false;\n' +
    '  }\n' +
    '  function showVideoResult(videoUrl, driveUri, seq) {\n' +
    '    if (seq !== state.videoGenSeq) return;\n' +
    '    var bust = cacheBustVideoUrl(videoUrl, seq);\n' +
    '    var vid = $("vidPlayer");\n' +
    '    if (vid && bust) {\n' +
    '      try { vid.pause(); } catch (ePause) {}\n' +
    '      vid.removeAttribute("src");\n' +
    '      try { vid.load(); } catch (eLoad) {}\n' +
    '      vid.src = bust;\n' +
    '      try { vid.load(); } catch (eLoad2) {}\n' +
    '      vid.classList.remove("hidden");\n' +
    '    }\n' +
    '    if ($("vidDownload") && bust) {\n' +
    '      $("vidDownload").href = bust;\n' +
    '      $("vidDownload").classList.remove("hidden");\n' +
    '    }\n' +
    '    if ($("vidDriveLink") && driveUri) {\n' +
    '      $("vidDriveLink").href = driveUri;\n' +
    '      $("vidDriveLink").classList.remove("hidden");\n' +
    '    }\n' +
    '  }\n' +
    '  function beginFreshVideoJob() {\n' +
    '    state.videoGenSeq += 1;\n' +
    '    cancelVideoPoll();\n' +
    '    state.videoActiveRequestId = "";\n' +
    '    if ($("vidRequestId")) $("vidRequestId").value = "";\n' +
    '    clearVideoPlayer();\n' +
    '    clearVideoReceipt();\n' +
    '    clearSticky();\n' +
    '    return state.videoGenSeq;\n' +
    '  }\n' +
    '  function resetVideoJob(opts) {\n' +
    '    var options = opts || {};\n' +
    '    beginFreshVideoJob();\n' +
    '    if (options.clearImage && $("vidImageUrl")) $("vidImageUrl").value = "";\n' +
    '    if ($("videoStatus")) {\n' +
    '      $("videoStatus").textContent = options.statusText || "Video job cleared. Edit the prompt and tap Generate Video or Regenerate Fresh.";\n' +
    '    }\n' +
    '    if (options.focusPrompt !== false) {\n' +
    '      var focusEl = $("vidPrompt") || $("composer");\n' +
    '      if (focusEl) focusEl.focus();\n' +
    '    }\n' +
    '  }\n' +
    '  async function generateVideo() {\n' +
    '    var prompt = liveVideoPrompt();\n' +
    '    if (!prompt) {\n' +
    '      $("videoStatus").textContent = "Write a video prompt first.";\n' +
    '      return;\n' +
    '    }\n' +
    '    var seq = beginFreshVideoJob();\n' +
    '    $("videoStatus").textContent = "Submitting a fresh video job.";\n' +
    '    var correlationId = uuid();\n' +
    '    var body = {\n' +
    '      prompt: prompt,\n' +
    '      correlationId: correlationId,\n' +
    '      model: selectedMediaModel("vidModel", "vidModelCustom", state.modelDefaults.grokVideo),\n' +
    '      duration: Number($("vidDuration").value || 8),\n' +
    '      aspect_ratio: $("vidAspect").value,\n' +
    '      resolution: $("vidResolution").value,\n' +
    '      subAgentProfile: $("vidApplyProfile").checked\n' +
    '    };\n' +
    '    if ($("vidImageUrl") && $("vidImageUrl").value.trim()) body.image_url = $("vidImageUrl").value.trim();\n' +
    '    var r = await postJson("/v1/grok/video/generate", body, true);\n' +
    '    if (seq !== state.videoGenSeq) return;\n' +
    '    var nextId = r.json && r.json.requestId ? String(r.json.requestId) : "";\n' +
    '    if (r.ok && nextId) {\n' +
    '      state.videoActiveRequestId = nextId;\n' +
    '      if ($("vidRequestId")) $("vidRequestId").value = nextId;\n' +
    '    }\n' +
    '    $("videoStatus").textContent = r.ok\n' +
    '      ? ("Video submitted: " + (nextId || "") + " · " + ((r.json && r.json.status) || ""))\n' +
    '      : ((r.json && r.json.error) || "Video generate failed.");\n' +
    '    if ($("vidReceipt")) {\n' +
    '      $("vidReceipt").textContent = JSON.stringify({\n' +
    '        seq: seq,\n' +
    '        prompt: prompt,\n' +
    '        correlationId: (r.json && r.json.correlationId) || correlationId,\n' +
    '        requestId: nextId,\n' +
    '        status: r.json && r.json.status,\n' +
    '        error: r.json && r.json.error\n' +
    '      }, null, 2);\n' +
    '      $("vidReceipt").classList.remove("hidden");\n' +
    '    }\n' +
    '    addTurn("Grok video", (r.json && (r.json.requestId || r.json.error)) || JSON.stringify(r.json), {\n' +
    '      correlationId: (r.json && r.json.correlationId) || correlationId,\n' +
    '      historyId: r.json && r.json.reef && r.json.reef.historyId,\n' +
    '      response: r.json\n' +
    '    });\n' +
    '    if (r.ok && nextId) startVideoPollLoop(seq, nextId);\n' +
    '  }\n' +
    '  function startVideoPollLoop(seq, requestId) {\n' +
    '    cancelVideoPoll();\n' +
    '    var attempts = 0;\n' +
    '    function tick() {\n' +
    '      if (isStaleVideoJob(seq, requestId)) return;\n' +
    '      attempts += 1;\n' +
    '      pollVideo(seq, requestId).then(function (done) {\n' +
    '        if (done || isStaleVideoJob(seq, requestId) || attempts >= 90) return;\n' +
    '        state.videoPollTimer = setTimeout(tick, 2000);\n' +
    '      }).catch(function () {\n' +
    '        if (isStaleVideoJob(seq, requestId) || attempts >= 90) return;\n' +
    '        state.videoPollTimer = setTimeout(tick, 2000);\n' +
    '      });\n' +
    '    }\n' +
    '    tick();\n' +
    '  }\n' +
    '  async function pollVideo(seqArg, requestIdArg) {\n' +
    '    var seq = seqArg == null ? state.videoGenSeq : seqArg;\n' +
    '    var requestId = String(requestIdArg || ($("vidRequestId") && $("vidRequestId").value) || "").trim();\n' +
    '    if (!requestId) {\n' +
    '      $("videoStatus").textContent = "Generate a video first, or paste a request id.";\n' +
    '      return true;\n' +
    '    }\n' +
    '    if (seqArg == null) {\n' +
    '      state.videoActiveRequestId = requestId;\n' +
    '    }\n' +
    '    if (isStaleVideoJob(seq, requestId)) return true;\n' +
    '    $("videoStatus").textContent = "Polling video status.";\n' +
    '    var bust = "_ts=" + Date.now() + "&seq=" + encodeURIComponent(String(seq));\n' +
    '    var r = await getJson("/v1/grok/video/status/" + encodeURIComponent(requestId) + "?" + bust);\n' +
    '    if (isStaleVideoJob(seq, requestId)) return true;\n' +
    '    if (r.json && r.json.requestId && String(r.json.requestId) !== requestId) return true;\n' +
    '    $("videoStatus").textContent = r.ok\n' +
    '      ? ("Status " + (r.json.status || "") + (r.json.videoUrl ? " · ready" : ""))\n' +
    '      : ((r.json && r.json.error) || "Poll failed.");\n' +
    '    if (r.ok && r.json && r.json.videoUrl) {\n' +
    '      showVideoResult(r.json.videoUrl, r.json.driveUri || (r.json.driveAsset && r.json.driveAsset.driveUri), seq);\n' +
    '      cancelVideoPoll();\n' +
    '      addTurn("Grok video status", r.json.videoUrl, {\n' +
    '        videoUrl: r.json.videoUrl,\n' +
    '        driveUri: r.json.driveUri || (r.json.driveAsset && r.json.driveAsset.driveUri),\n' +
    '        response: r.json\n' +
    '      });\n' +
    '      return true;\n' +
    '    }\n' +
    '    var statusName = String((r.json && r.json.status) || "").toLowerCase();\n' +
    '    if (!r.ok || statusName === "failed" || statusName === "error" || statusName === "expired") {\n' +
    '      cancelVideoPoll();\n' +
    '      addTurn("Grok video status", (r.json && (r.json.status || r.json.error)) || JSON.stringify(r.json), {\n' +
    '        response: r.json\n' +
    '      });\n' +
    '      return true;\n' +
    '    }\n' +
    '    return false;\n' +
    '  }\n' +
    '  function cleanResetVideo() {\n' +
    '    resetVideoJob({ clearImage: true, focusPrompt: true });\n' +
    '  }\n' +
    '  function regenerateFreshVideo() {\n' +
    '    generateVideo();\n' +
    '  }\n' +
    '  function renderHealth(h) {\n' +
    '    state.lastHealthAt = Date.now();\n' +
    '    $("connCaption").textContent = "Connection: Connected";\n' +
    '    if (h && h.qwen) state.qwenSnap = h.qwen;\n' +
    '    renderQwenCircuit(h && h.qwenCircuit);\n' +
    '    var pools = (h && h.pools) || {};\n' +
    '    $("poolCaption").textContent = "In flight: " + String(pools.inFlight == null ? "?" : pools.inFlight);\n' +
    '    var jira = (h && h.jira) || {};\n' +
    '    state.jiraConfigured = Boolean(jira.configured);\n' +
    '    if (h && h.models) applyHealthModels(h.models);\n' +
    '    if ($("jiraHealthCaption")) {\n' +
    '      $("jiraHealthCaption").textContent = state.jiraConfigured\n' +
    '        ? ("Jira status: configured for " + ((jira.allowedProjects || ["AR"]).join(", ")))\n' +
    '        : "Jira status: not configured on claw-vm";\n' +
    '    }\n' +
    '  }\n' +
    '  function renderQwenCircuit(circuit) {\n' +
    '    var snap = circuit || {};\n' +
    '    var stateName = snap.state || (snap.open ? "open" : "closed");\n' +
    '    var extra = snap.lastError ? (" · " + snap.lastError) : "";\n' +
    '    state.qwenCircuitOpen = Boolean(snap.open);\n' +
    '    $("circuitCaption").textContent = qwenCircuitCaption(snap, state.qwenSnap || {});\n' +
    '  }\n' +
    '  function normalizeMobileTypos(text) {\n' +
    '    var out = String(text || "");\n' +
    '    var pairs = [\n' +
    '      [/\\bmibile\\b/gi, "mobile"], [/\\brealidtic\\b/gi, "realistic"], [/\\bindulin\\b/gi, "insulin"],\n' +
    '      [/\\bladt\\b/gi, "last"], [/\\baccidently\\b/gi, "accidentally"], [/\\bwgen\\b/gi, "when"],\n' +
    '      [/\\bimdpect\\b/gi, "inspect"], [/\\bwebt\\b/gi, "went"], [/\\bthd\\b/gi, "the"],\n' +
    '      [/\\byour going\\b/gi, "you\'re going"], [/\\bwhat request\\b/gi, "what requests"],\n' +
    '      [/\\bwhats\\b/gi, "what\'s"], [/\\bcant\\b/gi, "cannot"]\n' +
    '    ];\n' +
    '    pairs.forEach(function (pair) { out = out.replace(pair[0], pair[1]); });\n' +
    '    return out;\n' +
    '  }\n' +
    '  function conciseShapedPrompt(raw, shaped) {\n' +
    '    var clean = normalizeMobileTypos(raw);\n' +
    '    var text = normalizeMobileTypos(shaped || "");\n' +
    '    if (!text) {\n' +
    '      return "TL;DR:\\n" + clean + "\\n\\nFACTS:\\n- The request was cleaned of mobile typos.\\n\\nDIRECTIVES:\\n- Carry out the normalised request.";\n' +
    '    }\n' +
    '    var rawNeedle = String(raw || "").trim();\n' +
    '    if (rawNeedle && text.split(rawNeedle).length > 2) {\n' +
    '      text = text.split(rawNeedle).join(clean);\n' +
    '    }\n' +
    '    return text;\n' +
    '  }\n' +
    '  function setPreviewOpen(open) {\n' +
    '    state.previewOpen = Boolean(open);\n' +
    '    $("shapePreview").classList.toggle("hidden", !state.previewOpen);\n' +
    '    $("sendRow").classList.toggle("hidden", state.previewOpen);\n' +
    '  }\n' +
    '  function healthyTextLegBlocked() {\n' +
    '    if (state.route !== "fanout") return false;\n' +
    '    if (state.mode !== "CHAT" && state.mode !== "DEV" && state.mode !== "DOCS") return false;\n' +
    '    var hasCloud = state.legs.indexOf("gemini") !== -1 || state.legs.indexOf("grok") !== -1;\n' +
    '    if (hasCloud) return false;\n' +
    '    return state.legs.indexOf("qwen") === -1 || state.qwenCircuitOpen === true;\n' +
    '  }\n' +
    '  function markStale() {\n' +
    '    if (!state.lastHealthAt) {\n' +
    '      $("connCaption").textContent = "Connection: Reconnecting";\n' +
    '      return;\n' +
    '    }\n' +
    '    $("connCaption").textContent = (Date.now() - state.lastHealthAt > 25000) ? "Connection: Stale" : "Connection: Connected";\n' +
    '  }\n' +
    '  function connectSse() {\n' +
    '    if (state.sse) { try { state.sse.close(); } catch (e) {} }\n' +
    '    try {\n' +
    '      state.sse = new EventSource(api("/v1/events"), { withCredentials: true });\n' +
    '    } catch (e) {\n' +
    '      $("connCaption").textContent = "Connection: Reconnecting";\n' +
    '      return;\n' +
    '    }\n' +
    '    state.sse.addEventListener("connected", function () {\n' +
    '      $("connCaption").textContent = "Connection: Connected";\n' +
    '    });\n' +
    '    state.sse.addEventListener("qwen.circuit.updated", function (ev) {\n' +
    '      var data = {};\n' +
    '      try { data = JSON.parse(ev.data); } catch (e) {}\n' +
    '      renderQwenCircuit(data);\n' +
    '    });\n' +
    '    state.sse.addEventListener("reef.turn.committed", function (ev) {\n' +
    '      var data = {};\n' +
    '      try { data = JSON.parse(ev.data); } catch (e) {}\n' +
    '      setStatus("Saved.");\n' +
    '    });\n' +
    '    state.sse.addEventListener("drive.asset.saved", function (ev) {\n' +
    '      var data = {};\n' +
    '      try { data = JSON.parse(ev.data); } catch (e) {}\n' +
    '      setStatus("Drive asset saved: " + (data.relativePath || data.driveUri || ""));\n' +
    '    });\n' +
    '    state.sse.addEventListener("WAKING_GPU", function (ev) {\n' +
    '      var data = {};\n' +
    '      try { data = JSON.parse(ev.data); } catch (e) {}\n' +
    '      var phase = data.phase || "starting";\n' +
    '      var zoneBit = data.zone ? (" · " + data.zone) : "";\n' +
    '      var tierBit = data.billingTier ? (" · " + data.billingTier) : "";\n' +
    '      var reasonBit = data.reason ? (" · " + data.reason) : "";\n' +
    '      var msg = "Waking GPU: " + phase + zoneBit + tierBit + reasonBit + (data.wake_id ? (" · " + data.wake_id) : "") + ".";\n' +
    '      if ($("studioJobStatus") && state.route === "studio") $("studioJobStatus").textContent = msg;\n' +
    '      if ($("gpuPowerStatus")) $("gpuPowerStatus").textContent = msg;\n' +
    '      if ($("studioStatusBadge")) $("studioStatusBadge").textContent = "WAKING GPU";\n' +
    '      refreshStudioStatus().catch(function () {});\n' +
    '      if (state.surface === "network") refreshNetworkStatus(false).catch(function () {});\n' +
    '    });\n' +
    '    state.sse.addEventListener("SWITCHING_GPU_MODE", function (ev) {\n' +
    '      var data = {};\n' +
    '      try { data = JSON.parse(ev.data); } catch (e) {}\n' +
    '      var toMode = data.to || data.gpuMode || "";\n' +
    '      if ($("writerStatusLine") && state.surface === "writer") $("writerStatusLine").textContent = writerStatusLabel(state.writerStatus || {});\n' +
    '    });\n' +
    '    state.sse.addEventListener("qwen.mode.switching", function (ev) {\n' +
    '      var data = {};\n' +
    '      try { data = JSON.parse(ev.data); } catch (e) {}\n' +
    '      var toMode = data.to || data.activeMode || "";\n' +
    '      if (state.surface === "writer" && $("writerStatusLine")) {\n' +
    '        $("writerStatusLine").textContent = toMode === "qwen" ? "Hemmingway is waking up…" : "Hemmingway is waking up…";\n' +
    '      }\n' +
    '      if ($("writerBusyBanner") && state.surface === "writer") $("writerBusyBanner").classList.remove("hidden");\n' +
    '    });\n' +

    '    ["jira.issue.created", "jira.issue.commented", "jira.issue.transitioned", "jira.gem.reviewed"].forEach(function (evtName) {\n' +
    '      state.sse.addEventListener(evtName, function () {\n' +
    '        if (state.surface !== "jira") return;\n' +
    '        if (state.jiraIssueKey) openJiraTicket(state.jiraIssueKey);\n' +
    '        else refreshJiraBoard();\n' +
    '      });\n' +
    '    });\n' +
    '    state.sse.onerror = function () {\n' +
    '      $("connCaption").textContent = "Connection: Reconnecting";\n' +
    '    };\n' +
    '  }\n' +
    '  function applyModeDefaults() {\n' +
    '    if (state.mode === "CHAT") state.route = "query";\n' +
    '    if (state.mode === "DEV") state.route = "fanout";\n' +
    '    if (state.mode === "DOCS") state.route = "fanout";\n' +
    '    if (state.mode === "RESEARCH") state.route = "fanout";\n' +
    '    if (state.mode === "STUDIO" || state.mode === "IMAGE / VIDEO") state.route = "studio";\n' +
    '    if (state.mode === "CHAT") {\n' +
    '      state.legs = ["qwen", "gemini", "grok"];\n' +
    '      if ($("startUrl") && !$("startUrl").value.trim()) {\n' +
    '        state.legs = state.legs.filter(function (leg) { return leg !== "browser"; });\n' +
    '      }\n' +
    '    }\n' +
    '    if (state.mode === "DEV") state.legs = ["qwen"];\n' +
    '    if (state.mode === "DOCS") state.legs = ["gemini"];\n' +
    '    if (state.mode === "RESEARCH") state.legs = ["grok", "browser"];\n' +
    '    state.webSearch = state.mode !== "CHAT";\n' +
    '    if (state.mode === "CHAT") state.geminiUseAntigravity = false;\n' +
    '    if ($("maxTokens") && !$("maxTokens").value) $("maxTokens").value = "8192";\n' +
    '    $("autoShape").checked = defaultShaperOn();\n' +
    '    $("autoShape").disabled = shouldBypassShaper();\n' +
    '    $("btnShapePreview").disabled = shouldBypassShaper();\n' +
    '    $("shaperCaption").textContent = shouldBypassShaper()\n' +
    '      ? "Shaper hard-bypassed for Studio / Render prompts."\n' +
    '      : (defaultShaperOn() ? "Shaper default on for this mode." : "Shaper default off. Raw pass-through for chat.");\n' +
    '    renderChrome();\n' +
    '  }\n' +
    '  function pill(label, pressed, onClick, extraClass) {\n' +
    '    var b = document.createElement("button");\n' +
    '    b.type = "button";\n' +
    '    b.className = "pill tap" + (extraClass ? (" " + extraClass) : "");\n' +
    '    b.textContent = label;\n' +
    '    b.setAttribute("aria-pressed", pressed ? "true" : "false");\n' +
    '    b.addEventListener("click", onClick);\n' +
    '    return b;\n' +
    '  }\n' +
    '  function jiraErrorText(err) {\n' +
    '    if (err === "jira_unconfigured") return "Jira is not configured on claw-vm.";\n' +
    '    if (err === "jira_base_url_invalid") return "The Jira base URL was rejected.";\n' +
    '    if (err === "jira_project_forbidden") return "That ticket is outside the allowed Jira projects.";\n' +
    '    if (err === "csrf_rejected") return "The request was blocked by the console CSRF check.";\n' +
    '    return err || "The Jira request failed.";\n' +
    '  }\n' +
    '  function relativeUpdated(iso) {\n' +
    '    var t = Date.parse(iso || "");\n' +
    '    if (!t) return "updated time unknown";\n' +
    '    var delta = Math.max(0, Date.now() - t);\n' +
    '    var mins = Math.round(delta / 60000);\n' +
    '    if (mins < 1) return "updated just now";\n' +
    '    if (mins < 60) return "updated " + mins + " min ago";\n' +
    '    var hours = Math.round(mins / 60);\n' +
    '    if (hours < 48) return "updated " + hours + " h ago";\n' +
    '    return "updated " + Math.round(hours / 24) + " d ago";\n' +
    '  }\n' +
    '  async function getJson(path) {\n' +
    '    var res = await fetch(api(path), { credentials: "same-origin", cache: "no-store" });\n' +
    '    var text = await res.text();\n' +
    '    var json = null;\n' +
    '    try { json = text ? JSON.parse(text) : {}; } catch (e) { json = { raw: text }; }\n' +
    '    return { ok: res.ok, status: res.status, json: json };\n' +
    '  }\n' +
    '  function applySurface() {\n' +
    '    var pbOn = state.promptBuilderOpen === true;\n' +
    '    if ($("promptBuilderCard")) $("promptBuilderCard").classList.toggle("hidden", !pbOn);\n' +
    '    var jiraOn = state.surface === "jira" && !pbOn;\n' +
    '    var netOn = state.surface === "network" && !pbOn;\n' +
    '    var writerOn = state.surface === "writer" && !pbOn;\n' +
    '    $("jiraBoardCard").classList.toggle("hidden", !jiraOn || Boolean(state.jiraIssueKey));\n' +
    '    $("jiraTicketCard").classList.toggle("hidden", !jiraOn || !state.jiraIssueKey);\n' +
    '    if ($("networkCard")) $("networkCard").classList.toggle("hidden", !netOn);\n' +
    '    if ($("writerCard")) $("writerCard").classList.toggle("hidden", !writerOn);\n' +
    '    $("modeCard").classList.toggle("hidden", jiraOn || pbOn || netOn || writerOn);\n' +
    '    if (jiraOn || pbOn || netOn || writerOn) {\n' +
    '      $("fanoutCard").classList.add("hidden");\n' +
    '      $("crCard").classList.add("hidden");\n' +
    '      if ($("studioCard")) $("studioCard").classList.add("hidden");\n' +
    '      if ($("writerCard") && !writerOn) $("writerCard").classList.add("hidden");\n' +
    '      $("driveCard").classList.add("hidden");\n' +
    '      $("composerCard").classList.add("hidden");\n' +
    '      if ($("ledgerCard")) $("ledgerCard").classList.toggle("hidden", pbOn || writerOn);\n' +
    '    } else if ($("ledgerCard")) {\n' +
    '      $("ledgerCard").classList.remove("hidden");\n' +
    '    }\n' +

    '  }\n' +
    '  async function refreshJiraBoard() {\n' +
    '    if (!state.jiraConfigured) {\n' +
    '      $("jiraIssueList").innerHTML = "";\n' +
    '      $("jiraBoardStatus").textContent = "Jira is not configured on claw-vm.";\n' +
    '      return;\n' +
    '    }\n' +
    '    $("jiraBoardStatus").textContent = "Loading AR tickets.";\n' +
    '    var qs = "/v1/jira/issues?project=AR&limit=25";\n' +
    '    if (state.jiraFilter && state.jiraFilter !== "All") qs += "&statusCategory=" + encodeURIComponent(state.jiraFilter);\n' +
    '    var listed = await getJson(qs);\n' +
    '    var host = $("jiraIssueList");\n' +
    '    host.innerHTML = "";\n' +
    '    if (!listed.ok) {\n' +
    '      $("jiraBoardStatus").textContent = jiraErrorText(listed.json && listed.json.error) || "Could not load Jira tickets.";\n' +
    '      return;\n' +
    '    }\n' +
    '    ((listed.json && listed.json.issues) || []).forEach(function (issue) {\n' +
    '      var btn = document.createElement("button");\n' +
    '      btn.type = "button";\n' +
    '      btn.className = "issueCard tap";\n' +
    '      var meta = document.createElement("div");\n' +
    '      meta.className = "issueMeta";\n' +
    '      var badge = document.createElement("span");\n' +
    '      badge.className = "badge";\n' +
    '      badge.textContent = issue.key;\n' +
    '      var status = document.createElement("span");\n' +
    '      status.className = "badge";\n' +
    '      status.textContent = issue.status || "Unknown";\n' +
    '      meta.appendChild(badge);\n' +
    '      meta.appendChild(status);\n' +
    '      var summary = document.createElement("strong");\n' +
    '      summary.textContent = issue.summary || "(no summary)";\n' +
    '      var when = document.createElement("span");\n' +
    '      when.className = "muted";\n' +
    '      when.textContent = relativeUpdated(issue.updated);\n' +
    '      btn.appendChild(meta);\n' +
    '      btn.appendChild(summary);\n' +
    '      btn.appendChild(when);\n' +
    '      btn.addEventListener("click", function () { openJiraTicket(issue.key); });\n' +
    '      host.appendChild(btn);\n' +
    '    });\n' +
    '    $("jiraBoardStatus").textContent = "AR board refreshed.";\n' +
    '  }\n' +
    '  function renderJiraTicket(issue) {\n' +
    '    state.jiraIssue = issue;\n' +
    '    state.jiraIssueKey = issue.key;\n' +
    '    $("jiraTicketTitle").textContent = issue.key + " · " + (issue.summary || "");\n' +
    '    $("jiraTicketMeta").textContent = (issue.status || "") + " · " + relativeUpdated(issue.updated);\n' +
    '    $("jiraTicketDescription").textContent = issue.description || "(no description)";\n' +
    '    var comments = $("jiraCommentList");\n' +
    '    comments.innerHTML = "";\n' +
    '    (issue.comments || []).forEach(function (c) {\n' +
    '      var block = document.createElement("article");\n' +
    '      block.className = "turn";\n' +
    '      var h = document.createElement("h3");\n' +
    '      h.textContent = (c.author || "Unknown") + " · " + (c.created || "");\n' +
    '      var pre = document.createElement("pre");\n' +
    '      pre.textContent = c.body || "";\n' +
    '      block.appendChild(h);\n' +
    '      block.appendChild(pre);\n' +
    '      comments.appendChild(block);\n' +
    '    });\n' +
    '    var pills = $("jiraTransitionPills");\n' +
    '    pills.innerHTML = "";\n' +
    '    (issue.transitions || []).forEach(function (tr) {\n' +
    '      pills.appendChild(pill(tr.name || tr.to || tr.id, false, function () { runJiraTransition(tr); }));\n' +
    '    });\n' +
    '    $("btnGemPost").textContent = "Post Gem Verdict to " + issue.key;\n' +
    '    applySurface();\n' +
    '  }\n' +
    '  async function openJiraTicket(issueKey) {\n' +
    '    $("jiraTicketStatus").textContent = "Loading " + issueKey + ".";\n' +
    '    var got = await getJson("/v1/jira/issues/" + encodeURIComponent(issueKey));\n' +
    '    if (!got.ok) {\n' +
    '      $("jiraBoardStatus").textContent = jiraErrorText(got.json && got.json.error) || "Could not open ticket.";\n' +
    '      return;\n' +
    '    }\n' +
    '    renderJiraTicket(got.json);\n' +
    '    $("jiraTicketStatus").textContent = "Ticket loaded.";\n' +
    '  }\n' +
    '  async function runJiraTransition(tr) {\n' +
    '    $("jiraTicketStatus").textContent = "Moving ticket.";\n' +
    '    var r = await postJson("/v1/jira/issues/" + encodeURIComponent(state.jiraIssueKey) + "/transition", {\n' +
    '      transitionId: tr.id\n' +
    '    }, true);\n' +
    '    if (!r.ok) {\n' +
    '      $("jiraTicketStatus").textContent = (r.json && r.json.error) || "Transition failed.";\n' +
    '      return;\n' +
    '    }\n' +
    '    await openJiraTicket(state.jiraIssueKey);\n' +
    '  }\n' +
    '  function renderChrome() {\n' +
    '    var surfaceHost = $("surfacePills");\n' +
    '    surfaceHost.innerHTML = "";\n' +
    '    surfaceHost.appendChild(pill("Console", state.surface === "console" && !state.promptBuilderOpen, function () {\n' +
    '      state.surface = "console";\n' +
    '      state.promptBuilderOpen = false;\n' +
    '      state.jiraIssueKey = "";\n' +
    '      renderChrome();\n' +
    '    }));\n' +
    '    surfaceHost.appendChild(pill("JIRA (AR)", state.surface === "jira" && !state.promptBuilderOpen, function () {\n' +
    '      state.surface = "jira";\n' +
    '      state.promptBuilderOpen = false;\n' +
    '      state.jiraIssueKey = "";\n' +
    '      renderChrome();\n' +
    '      refreshJiraBoard();\n' +
    '    }));\n' +
    '    surfaceHost.appendChild(pill("Network", state.surface === "network" && !state.promptBuilderOpen, function () {\n' +
    '      state.surface = "network";\n' +
    '      state.promptBuilderOpen = false;\n' +
    '      state.jiraIssueKey = "";\n' +
    '      renderChrome();\n' +
    '      refreshNetworkStatus(false).catch(function () {});\n' +
    '      refreshGpuPower().catch(function () {});\n' +
    '    }));\n' +
    '    surfaceHost.appendChild(pill("Writer", state.surface === "writer" && !state.promptBuilderOpen, function () {\n' +
    '      state.surface = "writer";\n' +
    '      state.promptBuilderOpen = false;\n' +
    '      state.jiraIssueKey = "";\n' +
    '      renderChrome();\n' +
    '      refreshWriterStatus().catch(function () {});\n' +
    '    }));\n' +

    '    surfaceHost.appendChild(pill("Prompt Builder", state.promptBuilderOpen === true, function () {\n' +
    '      openPromptBuilder();\n' +
    '    }));\n' +
    '    var filterHost = $("jiraFilterPills");\n' +
    '    filterHost.innerHTML = "";\n' +
    '    ["All", "To Do", "In Progress", "Done"].forEach(function (label) {\n' +
    '      filterHost.appendChild(pill(label, state.jiraFilter === label, function () {\n' +
    '        state.jiraFilter = label;\n' +
    '        renderChrome();\n' +
    '        refreshJiraBoard();\n' +
    '      }));\n' +
    '    });\n' +
    '    var modeHost = $("modePills");\n' +
    '    modeHost.innerHTML = "";\n' +
    '    MODES.forEach(function (m) {\n' +
    '      modeHost.appendChild(pill(m, state.mode === m, function () { state.mode = m; applyModeDefaults(); }));\n' +
    '    });\n' +
    '    var routeHost = $("routePills");\n' +
    '    routeHost.innerHTML = "";\n' +
    '    ROUTES.forEach(function (r) {\n' +
    '      routeHost.appendChild(pill(r.label, state.route === r.id, function () {\n' +
    '        state.route = r.id;\n' +
    '        if (r.id === "studio") state.mode = "STUDIO";\n' +
    '        else if (state.mode === "STUDIO") state.mode = "CHAT";\n' +
    '        $("autoShape").checked = defaultShaperOn();\n' +
    '        $("autoShape").disabled = shouldBypassShaper();\n' +
    '        $("btnShapePreview").disabled = shouldBypassShaper();\n' +
    '        $("shaperCaption").textContent = shouldBypassShaper()\n' +
    '          ? "Shaper hard-bypassed for Studio / Render prompts."\n' +
    '          : (defaultShaperOn() ? "Shaper default on for this mode." : "Shaper default off. Raw pass-through for chat.");\n' +
    '        renderChrome();\n' +
    '      }));\n' +
    '    });\n' +
    '    $("fanoutCard").classList.toggle("hidden", state.route !== "fanout");\n' +
    '    $("crCard").classList.toggle("hidden", state.route !== "cr");\n' +
    '    var showStudio = state.route === "studio";\n' +
    '    if ($("studioCard")) $("studioCard").classList.toggle("hidden", !showStudio);\n' +
    '    if (showStudio) renderStudioChrome();\n' +
    '    $("driveCard").classList.toggle("hidden", state.route !== "drive");\n' +
    '    $("composerCard").classList.toggle("hidden", state.surface === "jira" || state.surface === "network" || state.surface === "writer" || state.route === "drive" || state.route === "cr" || state.route === "studio");\n' +
    '    if (state.surface === "network") {\n' +
    '      if ($("studioCard")) $("studioCard").classList.add("hidden");\n' +
    '      if ($("networkCard")) $("networkCard").classList.remove("hidden");\n' +
    '    }\n' +
    '    if (state.surface === "writer") {\n' +
    '      if ($("studioCard")) $("studioCard").classList.add("hidden");\n' +
    '      if ($("writerCard")) $("writerCard").classList.remove("hidden");\n' +
    '      renderWriterChrome();\n' +
    '    }\n' +

    '    var legHost = $("legPills");\n' +
    '    legHost.innerHTML = "";\n' +
    '    LEGS.forEach(function (leg) {\n' +
    '      var on = state.legs.indexOf(leg) !== -1;\n' +
    '      legHost.appendChild(pill(leg, on, function () {\n' +
    '        if (on) state.legs = state.legs.filter(function (x) { return x !== leg; });\n' +
    '        else state.legs = state.legs.concat([leg]);\n' +
    '        renderChrome();\n' +
    '      }, "leg"));\n' +
    '    });\n' +
    '    var presetHost = $("presetPills");\n' +
    '    presetHost.innerHTML = "";\n' +
    '    PRESETS.forEach(function (p) {\n' +
    '      var same = p.legs.length === state.legs.length && p.legs.every(function (leg) { return state.legs.indexOf(leg) !== -1; });\n' +
    '      presetHost.appendChild(pill(p.label, same, function () { state.legs = p.legs.slice(); renderChrome(); }));\n' +
    '    });\n' +
    '    var tokenHost = $("tokenPills");\n' +
    '    if (tokenHost) {\n' +
    '      tokenHost.innerHTML = "";\n' +
    '      [2048, 4096, 8192].forEach(function (n) {\n' +
    '        tokenHost.appendChild(pill(String(n), Number($("maxTokens").value || state.maxTokens) === n, function () {\n' +
    '          $("maxTokens").value = String(n);\n' +
    '          state.maxTokens = n;\n' +
    '          state.timeoutMs = n >= 8192 ? 60000 : 30000;\n' +
    '          renderChrome();\n' +
    '        }));\n' +
    '      });\n' +
    '    }\n' +
    '    var webHost = $("webSearchPills");\n' +
    '    if (webHost) {\n' +
    '      webHost.innerHTML = "";\n' +
    '      webHost.appendChild(pill("Web Search", state.webSearch === true, function () {\n' +
    '        state.webSearch = !state.webSearch;\n' +
    '        renderChrome();\n' +
    '      }));\n' +
    '    }\n' +
    '    if ($("webSearchCaption")) {\n' +
    '      $("webSearchCaption").textContent = state.webSearch\n' +
    '        ? "Web Search is on. All modes plan Google, X, TikTok, and Facebook queries, then ground Gemini and Grok and run research augmentation."\n' +
    '        : "Web Search is off. Chat stays ungrounded unless you turn Web Search on.";\n' +
    '    }\n' +
    '    var gemOptHost = $("geminiOptionPills");\n' +
    '    if (gemOptHost) {\n' +
    '      gemOptHost.innerHTML = "";\n' +
    '      gemOptHost.appendChild(pill("Gemini Decisions API", state.geminiApiMode === "interactions", function () {\n' +
    '        state.geminiApiMode = state.geminiApiMode === "interactions" ? "generateContent" : "interactions";\n' +
    '        renderChrome();\n' +
    '      }));\n' +
    '      gemOptHost.appendChild(pill("Use Antigravity (AG)", state.geminiUseAntigravity === true, function () {\n' +
    '        state.geminiUseAntigravity = !state.geminiUseAntigravity;\n' +
    '        renderChrome();\n' +
    '      }));\n' +
    '    }\n' +
    '    $("browserFields").classList.toggle("hidden", state.legs.indexOf("browser") === -1);\n' +
    '    if ($("healthyLegGuard")) $("healthyLegGuard").classList.toggle("hidden", !healthyTextLegBlocked());\n' +
    '    if (!healthyTextLegBlocked() && $("sendStatus") && $("sendStatus").textContent === "No healthy text leg is selected.") {\n' +
    '      $("sendStatus").textContent = "";\n' +
    '    }\n' +
    '    applySurface();\n' +
    '    var perHost = $("perLegFields");\n' +
    '    perHost.innerHTML = "";\n' +
    '    if ($("perLegToggle").checked) {\n' +
    '      perHost.classList.remove("hidden");\n' +
    '      state.legs.forEach(function (leg) {\n' +
    '        var lab = document.createElement("label");\n' +
    '        lab.textContent = "Prompt override for " + leg;\n' +
    '        var inp = document.createElement("textarea");\n' +
    '        inp.id = "legPrompt_" + leg;\n' +
    '        lab.appendChild(inp);\n' +
    '        perHost.appendChild(lab);\n' +
    '      });\n' +
    '    } else {\n' +
    '      perHost.classList.add("hidden");\n' +
    '    }\n' +
    '  }\n' +
    '  function citationItems(sources) {\n' +
    '    if (!sources) return [];\n' +
    '    if (Array.isArray(sources)) return sources;\n' +
    '    if (Array.isArray(sources.chunks)) return sources.chunks;\n' +
    '    return [];\n' +
    '  }\n' +
    '  function appendSourceLinks(host, sources) {\n' +
    '    var list = document.createElement("div");\n' +
    '    list.className = "sourceList";\n' +
    '    citationItems(sources).forEach(function (src) {\n' +
    '      var url = String((src && (src.url || src.uri)) || "").trim();\n' +
    '      var title = String((src && (src.title || src.query)) || url || "Source");\n' +
    '      if (url) {\n' +
    '        var row = document.createElement("div");\n' +
    '        row.className = "sourceRow";\n' +
    '        var badge = document.createElement("span");\n' +
    '        badge.className = "badge";\n' +
    '        var channel = String((src && src.channel) || "google").toLowerCase();\n' +
    '        badge.textContent = channel === "x" ? "X" : (channel === "tiktok" ? "TikTok" : (channel === "facebook" ? "Facebook" : "Google"));\n' +
    '        var a = document.createElement("a");\n' +
    '        a.className = "citeLink tap";\n' +
    '        a.href = url;\n' +
    '        a.rel = "noreferrer";\n' +
    '        a.target = "_blank";\n' +
    '        a.textContent = title;\n' +
    '        row.appendChild(badge);\n' +
    '        row.appendChild(a);\n' +
    '        list.appendChild(row);\n' +
    '      } else if (title) {\n' +
    '        var p = document.createElement("p");\n' +
    '        p.className = "caption";\n' +
    '        p.textContent = title;\n' +
    '        list.appendChild(p);\n' +
    '      }\n' +
    '    });\n' +
    '    if (list.childNodes.length) host.appendChild(list);\n' +
    '  }\n' +
    '  function renderFanoutDetails(card, response) {\n' +
    '    if (response && (response.spellCorrectedQuery || response.craftedQueries)) {\n' +
    '      var planBox = document.createElement("section");\n' +
    '      planBox.className = "factCard";\n' +
    '      var planTitle = document.createElement("h3");\n' +
    '      planTitle.textContent = "Crafted search queries";\n' +
    '      planBox.appendChild(planTitle);\n' +
    '      if (response.spellCorrectedQuery) {\n' +
    '        var spell = document.createElement("p");\n' +
    '        spell.className = "caption";\n' +
    '        spell.textContent = "Spell-corrected: " + String(response.spellCorrectedQuery);\n' +
    '        planBox.appendChild(spell);\n' +
    '      }\n' +
    '      var crafted = response.craftedQueries || {};\n' +
    '      ["google", "x", "tiktok", "facebook"].forEach(function (channel) {\n' +
    '        var list = Array.isArray(crafted[channel]) ? crafted[channel] : [];\n' +
    '        if (!list.length) return;\n' +
    '        var line = document.createElement("p");\n' +
    '        line.className = "caption";\n' +
    '        var label = channel === "x" ? "X" : (channel === "tiktok" ? "TikTok" : (channel === "facebook" ? "Facebook" : "Google"));\n' +
    '        line.textContent = label + ": " + list.join(" · ");\n' +
    '        planBox.appendChild(line);\n' +
    '      });\n' +
    '      card.appendChild(planBox);\n' +
    '    }\n' +
    '    var pre = response.preQuery;\n' +
    '    var showFacts = pre && Array.isArray(pre.shapedFactList) && pre.shapedFactList.length && state.shaperOnReply !== false;\n' +
    '    if (showFacts) {\n' +
    '      var factBox = document.createElement("section");\n' +
    '      factBox.className = "factCard";\n' +
    '      var factTitle = document.createElement("h3");\n' +
    '      factTitle.textContent = "Shaped Fact List";\n' +
    '      var factMeta = document.createElement("p");\n' +
    '      factMeta.className = "caption";\n' +
    '      var providerName = String(pre.provider || "").trim();\n' +
    '      factMeta.textContent = providerName ? ("Provider " + providerName + (pre.model ? (" · " + pre.model) : "")) : "Provider Reef";\n' +
    '      var pills = document.createElement("div");\n' +
    '      pills.className = "factPills";\n' +
    '      pre.shapedFactList.forEach(function (fact) {\n' +
    '        var pillEl = document.createElement("span");\n' +
    '        pillEl.className = "factPill";\n' +
    '        pillEl.textContent = String(fact || "");\n' +
    '        pills.appendChild(pillEl);\n' +
    '      });\n' +
    '      factBox.appendChild(factTitle);\n' +
    '      factBox.appendChild(factMeta);\n' +
    '      factBox.appendChild(pills);\n' +
    '      card.appendChild(factBox);\n' +
    '    }\n' +
    '    (response.branches || []).forEach(function (b) {\n' +
    '      var legCard = document.createElement("section");\n' +
    '      legCard.className = "legCard";\n' +
    '      var h = document.createElement("h3");\n' +
    '      h.textContent = String(b.leg || "leg") + " · " + String(b.status || "");\n' +
    '      var modelBadge = document.createElement("span");\n' +
    '      modelBadge.className = "badge";\n' +
    '      modelBadge.textContent = "Model " + String(b.model || "default");\n' +
    '      var pre = document.createElement("pre");\n' +
    '      pre.textContent = b.ok ? String(b.reply || "") : String(b.error || "");\n' +
    '      legCard.appendChild(h);\n' +
    '      legCard.appendChild(modelBadge);\n' +
    '      legCard.appendChild(pre);\n' +
    '      if (b.leg === "browser" && b.status === "skipped" && response.researchAugmentation && response.researchAugmentation.ran === true) {\n' +
    '        var note = document.createElement("p");\n' +
    '        note.className = "caption";\n' +
    '        note.textContent = "This fan-out browser leg had no target URL. Google research below used the browser separately.";\n' +
    '        legCard.appendChild(note);\n' +
    '      }\n' +
    '      if (b.leg === "gemini" && b.geminiApiMode) {\n' +
    '        var modeBadge = document.createElement("span");\n' +
    '        modeBadge.className = "badge";\n' +
    '        modeBadge.textContent = "Gemini API " + String(b.geminiApiMode);\n' +
    '        legCard.appendChild(modeBadge);\n' +
    '      }\n' +
    '      if (b.leg === "gemini" && b.fallbackNote) {\n' +
    '        var fb = document.createElement("p");\n' +
    '        fb.className = "caption";\n' +
    '        fb.textContent = String(b.fallbackNote);\n' +
    '        legCard.appendChild(fb);\n' +
    '      }\n' +
    '      if (b.leg === "gemini" && b.antigravity) {\n' +
    '        var ag = document.createElement("p");\n' +
    '        ag.className = "caption";\n' +
    '        ag.textContent = "Antigravity " + String(b.antigravity.mode || "") + (b.antigravity.status ? (" · " + b.antigravity.status) : "");\n' +
    '        legCard.appendChild(ag);\n' +
    '      }\n' +
    '      if ((b.leg === "gemini" || b.leg === "grok") && b.groundingSources) {\n' +
    '        appendSourceLinks(legCard, b.groundingSources);\n' +
    '      }\n' +
    '      card.appendChild(legCard);\n' +
    '    });\n' +
    '    var research = response.researchAugmentation;\n' +
    '    if (research && research.ran === true) {\n' +
    '      var box = document.createElement("section");\n' +
    '      box.className = "researchCard";\n' +
    '      var title = document.createElement("h3");\n' +
    '      title.textContent = "GOOGLE RESEARCH & AUGMENTATION";\n' +
    '      var query = document.createElement("p");\n' +
    '      query.className = "caption";\n' +
    '      query.textContent = "Google query: " + String(research.googleQuery || "");\n' +
    '      query.style.overflowWrap = "anywhere";\n' +
    '      var status = document.createElement("span");\n' +
    '      status.className = "badge";\n' +
    '      status.textContent = "Browser " + String(research.browserStatus || "unknown");\n' +
    '      var reply = document.createElement("pre");\n' +
    '      reply.textContent = String(research.augmentedReply || research.browserFindings || "");\n' +
    '      box.appendChild(title);\n' +
    '      var planner = document.createElement("span");\n' +
    '      planner.className = "badge";\n' +
    '      var plannerName = String(research.plannerProvider || "deterministic");\n' +
    '      planner.textContent = "Planner " + plannerName.charAt(0).toUpperCase() + plannerName.slice(1);\n' +
    '      box.appendChild(planner);\n' +
    '      box.appendChild(query);\n' +
    '      box.appendChild(status);\n' +
    '      if (Array.isArray(research.searchChips) && research.searchChips.length) {\n' +
    '        var chipHost = document.createElement("div");\n' +
    '        chipHost.className = "searchChips";\n' +
    '        research.searchChips.forEach(function (chip) {\n' +
    '          var a = document.createElement("a");\n' +
    '          a.className = "searchChip tap";\n' +
    '          a.href = String((chip && chip.url) || "#");\n' +
    '          a.rel = "noreferrer";\n' +
    '          a.target = "_blank";\n' +
    '          a.textContent = "G " + String((chip && chip.query) || "search");\n' +
    '          chipHost.appendChild(a);\n' +
    '        });\n' +
    '        box.appendChild(chipHost);\n' +
    '      }\n' +
    '      if (Array.isArray(research.unverifiedClaims) && research.unverifiedClaims.length) {\n' +
    '        var unver = document.createElement("p");\n' +
    '        unver.className = "caption";\n' +
    '        unver.textContent = "Unverified: " + research.unverifiedClaims.join("; ");\n' +
    '        box.appendChild(unver);\n' +
    '      }\n' +
    '      if (research.googleUrl) {\n' +
    '        var g = document.createElement("a");\n' +
    '        g.className = "citeLink tap";\n' +
    '        g.href = research.googleUrl;\n' +
    '        g.rel = "noreferrer";\n' +
    '        g.target = "_blank";\n' +
    '        g.textContent = "Open Google search";\n' +
    '        box.appendChild(g);\n' +
    '      }\n' +
    '      box.appendChild(reply);\n' +
    '      appendSourceLinks(box, research.sources);\n' +
    '      card.appendChild(box);\n' +
    '    }\n' +
    '  }\n' +
    '  function addTurn(title, body, meta) {\n' +
    '    var card = document.createElement("article");\n' +
    '    card.className = "turn";\n' +
    '    var h = document.createElement("h3");\n' +
    '    h.textContent = title;\n' +
    '    var reply = document.createElement("div");\n' +
    '    reply.className = "replyBody";\n' +
    '    reply.innerHTML = renderSafeMarkdown(body);\n' +
    '    card.appendChild(h);\n' +
    '    var providerLabel = answerProviderLabel(meta && meta.response);\n' +
    '    if (providerLabel) {\n' +
    '      var providerEl = document.createElement("p");\n' +
    '      providerEl.className = "caption";\n' +
    '      providerEl.textContent = providerLabel;\n' +
    '      card.appendChild(providerEl);\n' +
    '    }\n' +
    '    if (meta && meta.response && Array.isArray(meta.response.branches)) {\n' +
    '      renderFanoutDetails(card, meta.response);\n' +
    '    } else {\n' +
    '      card.appendChild(reply);\n' +
    '      if (meta && meta.response) renderFanoutDetails(card, meta.response);\n' +
    '    }\n' +
    '    if (meta && meta.imageUrl) {\n' +
    '      var img = document.createElement("img");\n' +
    '      img.className = "preview";\n' +
    '      img.alt = "Rendered image preview";\n' +
    '      img.src = meta.imageUrl;\n' +
    '      card.appendChild(img);\n' +
    '    }\n' +
    '    if (meta && meta.videoUrl) {\n' +
    '      var vid = document.createElement("video");\n' +
    '      vid.className = "preview";\n' +
    '      vid.controls = true;\n' +
    '      vid.setAttribute("playsinline", "");\n' +
    '      vid.preload = "metadata";\n' +
    '      vid.src = cacheBustVideoUrl(meta.videoUrl, state.videoGenSeq);\n' +
    '      try { vid.load(); } catch (eVid) {}\n' +
    '      card.appendChild(vid);\n' +
    '    }\n' +
    '    if (meta && meta.driveUri) {\n' +
    '      var a = document.createElement("a");\n' +
    '      a.href = meta.driveUri;\n' +
    '      a.rel = "noreferrer";\n' +
    '      a.textContent = meta.driveUri;\n' +
    '      card.appendChild(a);\n' +
    '    }\n' +
    '    var insp = document.createElement("details");\n' +
    '    var sum = document.createElement("summary");\n' +
    '    sum.textContent = "Wire and provenance inspector";\n' +
    '    var dump = document.createElement("pre");\n' +
    '    dump.textContent = JSON.stringify(meta || {}, null, 2);\n' +
    '    insp.appendChild(sum);\n' +
    '    insp.appendChild(dump);\n' +
    '    card.appendChild(insp);\n' +
    '    $("turnList").insertBefore(card, $("turnList").firstChild);\n' +
    '  }\n' +
    '  async function requestShape(raw) {\n' +
    '    if (shouldBypassShaper()) return raw;\n' +
    '    var clean = normalizeMobileTypos(raw);\n' +
    '    $("shaperCaption").textContent = "Shaping request.";\n' +
    '    var result = await postJson("/v1/shape", { rawInput: clean }, false);\n' +
    '    state.originalPrompt = raw;\n' +
    '    if (!result.ok) {\n' +
    '      $("shaperCaption").textContent = "Shaper unavailable. Using a cleaned structured prompt.";\n' +
    '      state.shaped = conciseShapedPrompt(raw, "");\n' +
    '      $("shapeText").textContent = state.shaped;\n' +
    '      setPreviewOpen(true);\n' +
    '      return state.shaped;\n' +
    '    }\n' +
    '    state.shaped = conciseShapedPrompt(raw, String((result.json && result.json.shaped) || clean));\n' +
    '    $("shapeText").textContent = state.shaped;\n' +
    '    setPreviewOpen(true);\n' +
    '    $("shaperCaption").textContent = "Shaped preview ready.";\n' +
    '    return state.shaped;\n' +
    '  }\n' +
    '  function scheduleShape() {\n' +
    '    if (shouldBypassShaper() || !$("autoShape").checked) return;\n' +
    '    if (state.shapeTimer) clearTimeout(state.shapeTimer);\n' +
    '    state.shapeTimer = setTimeout(function () {\n' +
    '      var raw = $("composer").value.trim();\n' +
    '      if (raw) requestShape(raw);\n' +
    '    }, 350);\n' +
    '  }\n' +
    '  function saveDriveSpec(pathId, mimeId, legId) {\n' +
    '    var relativePath = $(pathId).value.trim();\n' +
    '    if (!relativePath) return null;\n' +
    '    var spec = { relativePath: relativePath, mimeType: ($(mimeId) && $(mimeId).value.trim()) || "text/plain" };\n' +
    '    if (legId && $(legId) && $(legId).value.trim()) spec.leg = $(legId).value.trim();\n' +
    '    return spec;\n' +
    '  }\n' +
    '  function mintChatSessionId() {\n' +
    '    return "chat-" + uuid();\n' +
    '  }\n' +
    '  function ensureChatSession() {\n' +
    '    if (!state.sessionId) state.sessionId = mintChatSessionId();\n' +
    '    return state.sessionId;\n' +
    '  }\n' +
    '  function setSendBusy(busy) {\n' +
    '    state.sendInFlight = Boolean(busy);\n' +
    '    ["btnSend", "btnSendRaw", "btnSendRawAlways", "btnSendWrapped", "btnSendCr"].forEach(function (id) {\n' +
    '      if ($(id)) $(id).disabled = state.sendInFlight;\n' +
    '    });\n' +
    '  }\n' +
    '  function startNewChat() {\n' +
    '    if (state.sendInFlight) return;\n' +
    '    state.sessionId = mintChatSessionId();\n' +
    '    state.sessionTurns = [];\n' +
    '    state.shaped = "";\n' +
    '    state.originalPrompt = "";\n' +
    '    if ($("turnList")) $("turnList").innerHTML = "";\n' +
    '    if ($("composer")) $("composer").value = "";\n' +
    '    setPreviewOpen(false);\n' +
    '    $("sendStatus").textContent = "New chat started.";\n' +
    '  }\n' +
    '  async function sendCurrent(kind) {\n' +
    '    if (state.sendInFlight) {\n' +
    '      $("sendStatus").textContent = "A turn is already sending.";\n' +
    '      return;\n' +
    '    }\n' +
    '    var composerRaw = $("composer").value.trim();\n' +
    '    var raw = (kind === "raw" && state.originalPrompt) ? state.originalPrompt : composerRaw;\n' +
    '    if (!raw) {\n' +
    '      $("sendStatus").textContent = "Type a request before sending.";\n' +
    '      return;\n' +
    '    }\n' +
    '    var text = raw;\n' +
    '    if (kind === "wrapped") text = state.shaped || raw;\n' +
    '    if (kind === "auto" && !shouldBypassShaper() && $("autoShape").checked && state.shaped) text = state.shaped;\n' +
    '    if (kind === "raw") text = raw;\n' +
    '    if (shouldBypassShaper()) text = raw;\n' +
    '    setSendBusy(true);\n' +
    '    $("sendStatus").textContent = "Sending.";\n' +
    '    var t0 = Date.now();\n' +
    '    try {\n' +
    '      var rawBypass = kind === "raw";\n' +
    '      var maxTokens = Number($("maxTokens").value || state.maxTokens || 8192);\n' +
    '      if (state.route === "query") {\n' +
    '        var q = await postJson("/query", {\n' +
    '          query: text,\n' +
    '          subjects: parseSubjects($("subjects").value),\n' +
    '          mode: state.mode,\n' +
    '          rawBypass: rawBypass,\n' +
    '          maxTokens: maxTokens,\n' +
    '          allowGeminiFallback: true,\n' +
    '          webSearch: state.webSearch === true,\n' +
    '          sessionId: ensureChatSession(),\n' +
    '          sessionTurns: state.sessionTurns.slice()\n' +
    '        }, true);\n' +
    '        if (q.json && q.json.qwen) state.qwenSnap = q.json.qwen;\n' +
    '        if (q.json && q.json.qwenCircuit) renderQwenCircuit(q.json.qwenCircuit);\n' +
    '        state.shaperOnReply = Boolean($("autoShape") && $("autoShape").checked);\n' +
    '        addTurn("Abby reply", (q.json && q.json.reply) || JSON.stringify(q.json), {\n' +
    '          correlationId: q.headers["X-Correlation-Id"],\n' +
    '          clientRequestId: q.headers["X-Client-Request-Id"],\n' +
    '          historyId: q.json && q.json.reef && q.json.reef.historyId,\n' +
    '          fallbackUsed: q.json && q.json.fallbackUsed,\n' +
    '          subjectCount: q.json && q.json.reef && q.json.reef.subjectCount,\n' +
    '          latencyMs: Date.now() - t0,\n' +
    '          response: q.json\n' +
    '        });\n' +
    '        state.sessionTurns.push({ role: "user", text: text });\n' +
    '        state.sessionTurns.push({ role: "assistant", text: String((q.json && q.json.reply) || "") });\n' +
    '        if (state.sessionTurns.length > 40) state.sessionTurns = state.sessionTurns.slice(-40);\n' +
    '        if (q.ok && $("composer")) $("composer").value = "";\n' +
    '      } else if (state.route === "fanout") {\n' +
    '        if (healthyTextLegBlocked()) {\n' +
    '          $("healthyLegGuard").classList.remove("hidden");\n' +
    '          $("sendStatus").textContent = "No healthy text leg is selected.";\n' +
    '          return;\n' +
    '        }\n' +
    '        var branches = {};\n' +
    '        state.legs.forEach(function (leg) {\n' +
    '          var spec = { prompt: text };\n' +
    '          var ov = $("legPrompt_" + leg);\n' +
    '          if ($("perLegToggle").checked && ov && ov.value.trim()) spec.prompt = ov.value.trim();\n' +
    '          if (leg === "browser") {\n' +
    '            if ($("startUrl").value.trim()) spec.start_url = $("startUrl").value.trim();\n' +
    '            if ($("browserGoal").value.trim()) spec.goal = $("browserGoal").value.trim();\n' +
    '          }\n' +
    '          if (leg === "qwen" && $("qwenUnconstrained").checked) spec.maxTokens = null;\n' +
    '          branches[leg] = spec;\n' +
    '        });\n' +
    '        var body = {\n' +
    '          query: text,\n' +
    '          legs: state.legs.slice(),\n' +
    '          branches: branches,\n' +
    '          subjects: parseSubjects($("subjects").value),\n' +
    '          mode: state.mode,\n' +
    '          rawBypass: rawBypass,\n' +
    '          maxTokens: maxTokens,\n' +
    '          webSearch: state.webSearch === true,\n' +
    '          models: collectSelectedModels(),\n' +
    '          geminiApiMode: state.geminiApiMode === "interactions" ? "interactions" : "generateContent",\n' +
    '          geminiUseAntigravity: state.geminiUseAntigravity === true\n' +
    '        };\n' +
    '        if ($("saveDriveToggle").checked) body.saveToDrive = saveDriveSpec("drivePath", "driveMime", "driveLeg");\n' +
    '        state.shaperOnReply = Boolean($("autoShape") && $("autoShape").checked);\n' +
    '        var f = await postJson("/fanout", body, true);\n' +
    '        var lines = ((f.json && f.json.branches) || []).map(function (b) {\n' +
    '          var body = b.ok ? b.reply : (b.error || "");\n' +
    '          if (b.timedOut || b.status === "timeout" || String(body).toLowerCase().indexOf("timed out") !== -1) {\n' +
    '            body = "timed out" + (body && body !== "timed out" ? (" · " + body) : "");\n' +
    '          }\n' +
    '          return b.leg + " · " + b.status + " · " + b.durationMs + " ms\\n" + body;\n' +
    '        }).join("\\n\\n");\n' +
    '        if (f.json && f.json.timedOut) lines = "Fan-out timed out. Completed branches are shown below.\\n\\n" + lines;\n' +
    '        if (f.json && f.json.qwenCircuit) renderQwenCircuit(f.json.qwenCircuit);\n' +
    '        if (f.ok && $("composer")) $("composer").value = "";\n' +
    '        addTurn("Fan-out branches", lines || JSON.stringify(f.json), {\n' +
    '          correlationId: f.headers["X-Correlation-Id"],\n' +
    '          clientRequestId: f.headers["X-Client-Request-Id"],\n' +
    '          historyId: f.json && f.json.reef && f.json.reef.historyId,\n' +
    '          latencyMs: Date.now() - t0,\n' +
    '          driveUri: f.json && f.json.driveAsset && f.json.driveAsset.driveUri,\n' +
    '          response: f.json\n' +
    '        });\n' +
    '      } else if (state.route === "studio") {\n' +
    '        if ($("studioIdea") && !$("studioIdea").value.trim()) $("studioIdea").value = raw;\n' +
    '        if ($("studioPrompt") && !$("studioPrompt").value.trim()) $("studioPrompt").value = raw;\n' +
    '        await sendStudioCommand("render");\n' +
    '      }\n' +
    '      $("sendStatus").textContent = "Turn finished.";\n' +
    '      setPreviewOpen(false);\n' +
    '    } catch (err) {\n' +
    '      $("sendStatus").textContent = "The request outcome is unknown. A retry will reuse the same request identifiers.";\n' +
    '    } finally {\n' +
    '      setSendBusy(false);\n' +
    '    }\n' +
    '  }\n' +
    '  async function sendCr() {\n' +
    '    if (state.sendInFlight) {\n' +
    '      $("sendStatus").textContent = "A turn is already sending.";\n' +
    '      return;\n' +
    '    }\n' +
    '    var crVal = $("crText").value.trim();\n' +
    '    var reqVal = $("crReq").value.trim();\n' +
    '    if (!crVal && reqVal) { crVal = reqVal; $("crText").value = reqVal; }\n' +
    '    if (!reqVal && crVal) { reqVal = crVal; $("crReq").value = crVal; }\n' +
    '    if (!crVal || !reqVal) {\n' +
    '      $("sendStatus").textContent = "Fill Change request or Requirement before running the CR workflow.";\n' +
    '      return;\n' +
    '    }\n' +
    '    setSendBusy(true);\n' +
    '    $("sendStatus").textContent = "Running CR workflow.";\n' +
    '    var t0 = Date.now();\n' +
    '    var body = {\n' +
    '      cr: crVal,\n' +
    '      requirement: reqVal,\n' +
    '      repair: $("crRepair").checked,\n' +
    '      subjects: parseSubjects($("crSubjects").value)\n' +
    '    };\n' +
    '    if (state.jiraIssueKey) body.jiraIssueKey = state.jiraIssueKey;\n' +
    '    if ($("crQwenTokens").value) body.qwenMaxTokens = Number($("crQwenTokens").value);\n' +
    '    if ($("crSaveToggle").checked && $("crDrivePath").value.trim()) {\n' +
    '      body.saveToDrive = { relativePath: $("crDrivePath").value.trim(), mimeType: "text/plain" };\n' +
    '    }\n' +
    '    try {\n' +
    '      var r = await postJson("/v1/workflows/cr", body, true);\n' +
    '      var j = r.json || {};\n' +
    '      var summary = "workflowStatus: " + (j.workflowStatus || r.status) + "\\nrepairUsed: " + String(j.repairUsed);\n' +
    '      if (j.codingFallbackUsed) summary += "\\ncodingFallbackUsed: true · " + String(j.codingFallbackProvider || "") + " · " + String(j.codingFallbackModel || "");\n' +
    '      addTurn("CR workflow", summary, {\n' +
    '        correlationId: r.headers["X-Correlation-Id"],\n' +
    '        clientRequestId: r.headers["X-Client-Request-Id"],\n' +
    '        historyId: j.reef && j.reef.historyId,\n' +
    '        latencyMs: Date.now() - t0,\n' +
    '        driveUri: j.driveAsset && j.driveAsset.driveUri,\n' +
    '        response: j\n' +
    '      });\n' +
    '      $("sendStatus").textContent = "CR workflow finished.";\n' +
    '    } catch (crErr) {\n' +
    '      $("sendStatus").textContent = "The CR workflow outcome is unknown. A retry will reuse the same request identifiers.";\n' +
    '    } finally {\n' +
    '      setSendBusy(false);\n' +
    '    }\n' +
    '  }\n' +
    '  function readFileAsPayload(file) {\n' +
    '    return new Promise(function (resolve, reject) {\n' +
    '      if (file.size > MAX_ASSET) {\n' +
    '        reject(new Error("asset_too_large"));\n' +
    '        return;\n' +
    '      }\n' +
    '      var reader = new FileReader();\n' +
    '      reader.onload = function () {\n' +
    '        var s = String(reader.result || "");\n' +
    '        var comma = s.indexOf(",");\n' +
    '        resolve({ contentBase64: comma >= 0 ? s.slice(comma + 1) : s, mimeType: file.type || "application/octet-stream" });\n' +
    '      };\n' +
    '      reader.onerror = function () { reject(new Error("file_read_failed")); };\n' +
    '      reader.readAsDataURL(file);\n' +
    '    });\n' +
    '  }\n' +
    '  async function sendDrive() {\n' +
    '    var file = $("driveFile").files && $("driveFile").files[0];\n' +
    '    var body = {\n' +
    '      relativePath: $("directDrivePath").value.trim(),\n' +
    '      mimeType: $("directDriveMime").value.trim() || "text/plain",\n' +
    '      description: $("directDriveDesc").value.trim(),\n' +
    '      subjects: parseSubjects($("directDriveSubjects").value),\n' +
    '      sourceRoute: "mobile_web_console"\n' +
    '    };\n' +
    '    if (file) {\n' +
    '      if (file.size > MAX_ASSET) {\n' +
    '        $("sendStatus").textContent = "That file is larger than the 25 MB cap.";\n' +
    '        return;\n' +
    '      }\n' +
    '      var packed = await readFileAsPayload(file);\n' +
    '      body.contentBase64 = packed.contentBase64;\n' +
    '      if (file.type) body.mimeType = file.type;\n' +
    '    } else {\n' +
    '      body.content = $("driveText").value;\n' +
    '      if (body.content.length > MAX_ASSET) {\n' +
    '        $("sendStatus").textContent = "That text is larger than the 25 MB cap.";\n' +
    '        return;\n' +
    '      }\n' +
    '    }\n' +
    '    var r = await postJson("/v1/assets/drive", body, true);\n' +
    '    addTurn("Drive upload", (r.json && (r.json.driveUri || r.json.error)) || JSON.stringify(r.json), {\n' +
    '      correlationId: r.headers["X-Correlation-Id"],\n' +
    '      clientRequestId: r.headers["X-Client-Request-Id"],\n' +
    '      historyId: r.json && r.json.reef && r.json.reef.historyId,\n' +
    '      driveUri: r.json && r.json.driveUri,\n' +
    '      response: r.json\n' +
    '    });\n' +
    '  }\n' +
    '  function studioPresetDims() {\n' +
    '    if (state.studioMode === "image") {\n' +
    '      return state.studioPreset === "master"\n' +
    '        ? { width: 1280, height: 720, frames: 5, steps: 20 }\n' +
    '        : { width: 832, height: 480, frames: 5, steps: 8 };\n' +
    '    }\n' +
    '    return state.studioPreset === "master"\n' +
    '      ? { width: 1280, height: 720, frames: 81, steps: 20 }\n' +
    '      : { width: 832, height: 480, frames: 49, steps: 8 };\n' +
    '  }\n' +
    '  function renderStudioChrome() {\n' +
    '    var modeHost = $("studioModePills");\n' +
    '    if (modeHost) {\n' +
    '      modeHost.innerHTML = "";\n' +
    '      [["t2v", "T2V"], ["i2v", "I2V"], ["image", "Image"]].forEach(function (pair) {\n' +
    '        modeHost.appendChild(pill(pair[1], state.studioMode === pair[0], function () {\n' +
    '          state.studioMode = pair[0];\n' +
    '          renderStudioChrome();\n' +
    '        }));\n' +
    '      });\n' +
    '    }\n' +
    '    var presetHost = $("studioPresetPills");\n' +
    '    if (presetHost) {\n' +
    '      presetHost.innerHTML = "";\n' +
    '      [["draft", "Draft"], ["master", "Master"]].forEach(function (pair) {\n' +
    '        presetHost.appendChild(pill(pair[1], state.studioPreset === pair[0], function () {\n' +
    '          state.studioPreset = pair[0];\n' +
    '          renderStudioChrome();\n' +
    '        }));\n' +
    '      });\n' +
    '    }\n' +
    '    if ($("studioPhotoWrap")) $("studioPhotoWrap").classList.toggle("hidden", state.studioMode !== "i2v");\n' +
    '    var dims = studioPresetDims();\n' +
    '    if ($("studioCommandCaption")) {\n' +
    '      $("studioCommandCaption").textContent = "Command card: " + state.studioPreset + " " + dims.width + "x" + dims.height + ", " + dims.frames + " frames, " + dims.steps + " steps" + (state.studioSeed !== null ? (", seed " + state.studioSeed) : "") + ".";\n' +
    '    }\n' +
    '  }\n' +
    '  function resetStudioPlayer() {\n' +
    '    var player = $("studioPlayer");\n' +
    '    if (player) {\n' +
    '      try { player.pause(); } catch (e) {}\n' +
    '      player.removeAttribute("src");\n' +
    '      try { player.load(); } catch (e2) {}\n' +
    '      player.classList.add("hidden");\n' +
    '    }\n' +
    '    if ($("studioImagePreview")) {\n' +
    '      $("studioImagePreview").removeAttribute("src");\n' +
    '      $("studioImagePreview").classList.add("hidden");\n' +
    '    }\n' +
    '    if ($("studioDownload")) {\n' +
    '      $("studioDownload").classList.add("hidden");\n' +
    '      $("studioDownload").removeAttribute("href");\n' +
    '    }\n' +
    '    if ($("studioDrive")) {\n' +
    '      $("studioDrive").classList.add("hidden");\n' +
    '      $("studioDrive").removeAttribute("href");\n' +
    '    }\n' +
    '  }\n' +
    '  function cancelStudioPoll() {\n' +
    '    if (state.studioPollTimer) {\n' +
    '      clearTimeout(state.studioPollTimer);\n' +
    '      state.studioPollTimer = null;\n' +
    '    }\n' +
    '  }\n' +
    '  async function refreshStudioStatus() {\n' +
    '    var r = await getJson("/api/render/status");\n' +
    '    var badge = $("studioStatusBadge");\n' +
    '    var caption = $("studioStatusCaption");\n' +
    '    if (!badge) return;\n' +
    '    if (r.json && r.json.online === true) {\n' +
    '      badge.textContent = "RTX PRO 6000 · ONLINE";\n' +
    '      if (caption) caption.textContent = (r.json.gpu_name || "RTX PRO 6000") + " · VRAM " + (r.json.vram_free_mb || 0) + " / " + (r.json.vram_total_mb || 0) + " MB free · queue " + (r.json.queue_running || 0) + " running, " + (r.json.queue_pending || 0) + " pending.";\n' +
    '    } else if (r.json && (r.json.lifecycle_state === "STARTING" || (r.json.pending_wake_jobs || 0) > 0)) {\n' +
    '      badge.textContent = "WAKING GPU";\n' +
    '      if (caption) caption.textContent = "comfy-render-1 is starting. Parked jobs dispatch automatically when ComfyUI answers.";\n' +
    '    } else {\n' +
    '      badge.textContent = "RENDER BOX OFFLINE";\n' +
    '      if (caption) caption.textContent = "The Spot render box is off or unreachable. Drafts wait until it is back.";\n' +
    '    }\n' +
    '    renderGpuPower(r.json || {});\n' +
    '  }\n' +
    '  function comfyPowerNode(data) {\n' +
    '    var nodes = (data && data.nodes) || [];\n' +
    '    var i;\n' +
    '    for (i = 0; i < nodes.length; i++) {\n' +
    '      var node = nodes[i] || {};\n' +
    '      if (String(node.hostname || "") === "comfy-render-1") return node;\n' +
    '    }\n' +
    '    return {};\n' +
    '  }\n' +
    '  function renderGpuPower(info) {\n' +
    '    var data = info || {};\n' +
    '    var node = comfyPowerNode(data);\n' +
    '    var gpu = data.gpu || {};\n' +
    '    var services = node.services || {};\n' +
    '    var gcp = data.gcp_status || node.gcp_status || services.gcp_status || gpu.gcp_status || "UNKNOWN";\n' +
    '    var life = data.lifecycle_state || node.lifecycle_state || gpu.lifecycle_state || "UNKNOWN";\n' +
    '    if ($("gpuPowerBadge")) $("gpuPowerBadge").textContent = "GCP " + gcp;\n' +
    '    if ($("gpuLifecycleCaption")) $("gpuLifecycleCaption").textContent = "Lifecycle: " + life;\n' +
    '    if ($("gpuActiveZoneCaption")) $("gpuActiveZoneCaption").textContent = "Active zone: " + (data.activeZone || "unknown");\n' +
    '    if ($("gpuActiveInstanceCaption")) $("gpuActiveInstanceCaption").textContent = "Active instance: " + (data.activeInstanceName || "unknown") + (data.activeIp ? (" · " + data.activeIp) : "");\n' +
    '    var tier = data.billingTier || "SPOT";\n' +
    '    if ($("gpuBillingTierBadge")) {\n' +
    '      $("gpuBillingTierBadge").textContent = "Billing tier: " + tier;\n' +
    '      $("gpuBillingTierBadge").className = "badge" + (tier === "STANDARD_ON_DEMAND" ? " badgeOnDemand" : "");\n' +
    '    }\n' +
    '    if ($("gpuOnDemandBanner")) {\n' +
    '      if (tier === "STANDARD_ON_DEMAND") $("gpuOnDemandBanner").classList.remove("hidden");\n' +
    '      else $("gpuOnDemandBanner").classList.add("hidden");\n' +
    '    }\n' +
    '    if ($("gpuCooldownCaption")) {\n' +
    '      var cool = Number(data.cooldown_remaining_sec || 0);\n' +
    '      var mode = data.gpuMode || data.gpu_mode || "";\n' +
    '      var coolText = cool > 0 ? ("Idle cooldown: " + cool + " s remaining") : "Idle cooldown: idle";\n' +
    '      $("gpuCooldownCaption").textContent = (mode ? ("GPU mode: " + mode + " · ") : "") + coolText;\n' +
    '    }\n' +
    '  }\n' +
    '  async function refreshGpuPower() {\n' +
    '    var r = await getJson("/api/render/status");\n' +
    '    renderGpuPower(r.json || {});\n' +
    '  }\n' +
    '  ' + shouldShowWriterSwitchingBanner.toString().replace(/\n/g, '\n  ') + '\n' +
    '  ' + writerUsedCloudFallback.toString().replace(/\n/g, '\n  ') + '\n' +
    '  ' + writerOneLineReason.toString().replace(/\n/g, '\n  ') + '\n' +
    '  ' + writerIsWaking.toString().replace(/\n/g, '\n  ') + '\n' +
    '  ' + writerIsAwake.toString().replace(/\n/g, '\n  ') + '\n' +
    '  ' + writerStatusLabel.toString().replace(/\n/g, '\n  ') + '\n' +
    '  ' + writerWriteButtonLabel.toString().replace(/\n/g, '\n  ') + '\n' +
    '  ' + writerResultBadge.toString().replace(/\n/g, '\n  ') + '\n' +
    '  ' + writerIntensityLevel.toString().replace(/\n/g, '\n  ') + '\n' +
    '  ' + writerFriendlyError.toString().replace(/\n/g, '\n  ') + '\n' +
    '  ' + escapeHtml.toString().replace(/\n/g, '\n  ') + '\n' +
    '  ' + renderSafeMarkdown.toString().replace(/\n/g, '\n  ') + '\n' +
    '  ' + answerProviderLabel.toString().replace(/\n/g, '\n  ') + '\n' +
    '  ' + qwenCircuitCaption.toString().replace(/\n/g, '\n  ') + '\n' +
    '  ' + qwenWakeFailureText.toString().replace(/\n/g, '\n  ') + '\n' +
    '  function writerChoiceButton(title, hint, pressed, onClick) {\n' +
    '    var b = document.createElement("button");\n' +
    '    b.type = "button";\n' +
    '    b.className = "writerChoice tap";\n' +
    '    b.setAttribute("aria-pressed", pressed ? "true" : "false");\n' +
    '    var strong = document.createElement("strong");\n' +
    '    strong.textContent = title;\n' +
    '    b.appendChild(strong);\n' +
    '    if (hint) {\n' +
    '      var cap = document.createElement("span");\n' +
    '      cap.className = "caption";\n' +
    '      cap.textContent = hint;\n' +
    '      b.appendChild(cap);\n' +
    '    }\n' +
    '    b.addEventListener("click", onClick);\n' +
    '    return b;\n' +
    '  }\n' +
    '  function applyWriterStatus(data) {\n' +
    '    var snap = data || {};\n' +
    '    state.writerStatus = snap;\n' +
    '    state.writerGpuMode = snap.activeMode || snap.gpuMode || "stopped";\n' +
    '    if ($("writerStatusLine")) $("writerStatusLine").textContent = writerStatusLabel(snap);\n' +
    '    if ($("btnWriterSend")) $("btnWriterSend").textContent = writerWriteButtonLabel(snap);\n' +
    '    if ($("btnWriterGpuSwitch")) {\n' +
    '      var awake = writerIsAwake(snap);\n' +
    '      $("btnWriterGpuSwitch").disabled = awake || writerIsWaking(snap);\n' +
    '      $("btnWriterGpuSwitch").textContent = awake ? "Hemmingway is already awake" : "Wake Hemmingway on the G4";\n' +
    '    }\n' +
    '    if ($("writerBusyBanner")) $("writerBusyBanner").classList.toggle("hidden", !writerIsWaking(snap));\n' +
    '    if ($("writerWakeWarning")) {\n' +
    '      var layout = String(snap.layout || "coresident").toLowerCase();\n' +
    '      $("writerWakeWarning").textContent = layout === "exclusive"\n' +
    '        ? "This takes a few minutes and pauses Qwen while Hemmingway runs."\n' +
    '        : "Hemmingway runs alongside Qwen. Wake takes a few minutes if the G4 is asleep.";\n' +
    '    }\n' +
    '  }\n' +
    '  function renderWriterChrome() {\n' +
    '    var modeHost = $("writerModePills");\n' +
    '    if (modeHost) {\n' +
    '      modeHost.innerHTML = "";\n' +
    '      [\n' +
    '        ["draft", "Draft", "Write something new from your direction."],\n' +
    '        ["rewrite", "Rewrite", "Improve text you paste in."],\n' +
    '        ["humanize", "Humanise", "Make text sound more natural."],\n' +
    '        ["dialogue", "Dialogue", "Write a conversation."]\n' +
    '      ].forEach(function (row) {\n' +
    '        modeHost.appendChild(writerChoiceButton(row[1], row[2], state.writerMode === row[0], function () {\n' +
    '          state.writerMode = row[0];\n' +
    '          renderWriterChrome();\n' +
    '        }));\n' +
    '      });\n' +
    '    }\n' +
    '    var thinkHost = $("writerThinkPills");\n' +
    '    if (thinkHost) {\n' +
    '      thinkHost.innerHTML = "";\n' +
    '      [\n' +
    '        ["low", "Light", "Keep close to the original."],\n' +
    '        ["medium", "Medium", "A balanced change."],\n' +
    '        ["xhigh", "Strong", "Allow a freer rewrite."]\n' +
    '      ].forEach(function (row) {\n' +
    '        thinkHost.appendChild(writerChoiceButton(row[1], row[2], state.writerThink === row[0], function () {\n' +
    '          state.writerThink = row[0];\n' +
    '          renderWriterChrome();\n' +
    '        }));\n' +
    '      });\n' +
    '    }\n' +
    '    var offHost = $("writerOffPills");\n' +
    '    if (offHost) {\n' +
    '      offHost.innerHTML = "";\n' +
    '      offHost.appendChild(writerChoiceButton("Off", "Leave the wording almost untouched.", state.writerThink === "off", function () {\n' +
    '        state.writerThink = "off";\n' +
    '        renderWriterChrome();\n' +
    '      }));\n' +
    '    }\n' +
    '    var modelHost = $("writerModelPills");\n' +
    '    if (modelHost) {\n' +
    '      modelHost.innerHTML = "";\n' +
    '      modelHost.appendChild(writerChoiceButton("Hemmingway-1.5", "Personal, non-commercial drafts.", state.writerModel === "hemmingway-1.5", function () {\n' +
    '        state.writerModel = "hemmingway-1.5";\n' +
    '        if ($("writerLicenceBadge")) $("writerLicenceBadge").textContent = "Hemmingway-1.5 is for personal, non-commercial use (CC BY-NC 4.0).";\n' +
    '        renderWriterChrome();\n' +
    '      }));\n' +
    '      modelHost.appendChild(writerChoiceButton("Gemma 4 31B", "Commercial-safe seam when it is configured.", state.writerModel === "gemma-4-31b", function () {\n' +
    '        state.writerModel = "gemma-4-31b";\n' +
    '        if ($("writerLicenceBadge")) $("writerLicenceBadge").textContent = "Gemma 4 31B is the commercial-safe seam. If it is not configured, writing uses Gemini.";\n' +
    '        renderWriterChrome();\n' +
    '      }));\n' +
    '    }\n' +
    '    applyWriterStatus(state.writerStatus || {});\n' +
    '  }\n' +
    '  async function refreshWriterStatus() {\n' +
    '    var r = await getJson("/v1/writer/status");\n' +
    '    if (!r.ok) {\n' +
    '      if ($("writerStatusLine")) $("writerStatusLine").textContent = (r.json && r.json.error) || "Writer status failed.";\n' +
    '      return;\n' +
    '    }\n' +
    '    applyWriterStatus(r.json || {});\n' +
    '  }\n' +
    '  function writerRequestBody() {\n' +
    '    var text = $("writerPrompt") ? $("writerPrompt").value : "";\n' +
    '    var rewriteLike = state.writerMode === "rewrite" || state.writerMode === "humanize";\n' +
    '    return {\n' +
    '      mode: state.writerMode,\n' +
    '      prompt: rewriteLike ? (state.writerMode === "humanize" ? "Humanise this text." : "Rewrite this text.") : text,\n' +
    '      sourceText: rewriteLike ? text : "",\n' +
    '      thinkingLevel: writerIntensityLevel(state.writerThink),\n' +
    '      temperature: Number(($("writerTemp") && $("writerTemp").value) || 1.0),\n' +
    '      modelTarget: state.writerModel,\n' +
    '      allowGpuWake: false\n' +
    '    };\n' +
    '  }\n' +
    '  async function sendWriterRequest() {\n' +
    '    state.writerLastFallback = false;\n' +
    '    if ($("writerDriveStatus")) $("writerDriveStatus").textContent = "";\n' +
    '    if ($("writerStatusLine")) $("writerStatusLine").textContent = writerIsAwake(state.writerStatus) ? "Writing with Hemmingway." : "Writing with Gemini. The G4 stays asleep.";\n' +
    '    var r = await postJson("/v1/writer/hemmingway", writerRequestBody(), false);\n' +
    '    if (!r.ok) {\n' +
    '      if ($("writerStatusLine")) $("writerStatusLine").textContent = writerFriendlyError(r.json || {});\n' +
    '      return;\n' +
    '    }\n' +
    '    var data = r.json || {};\n' +
    '    state.writerProse = data.text || "";\n' +
    '    if ($("writerProseOut")) $("writerProseOut").textContent = state.writerProse;\n' +
    '    if ($("writerOutputCard")) $("writerOutputCard").classList.remove("hidden");\n' +
    '    if ($("writerAuthorLabel")) $("writerAuthorLabel").textContent = writerResultBadge(data);\n' +
    '    if (data.thinking) {\n' +
    '      if ($("writerThinkingOut")) $("writerThinkingOut").textContent = data.thinking;\n' +
    '      if ($("writerThinkingWrap")) {\n' +
    '        $("writerThinkingWrap").classList.remove("hidden");\n' +
    '        $("writerThinkingWrap").open = false;\n' +
    '      }\n' +
    '    } else if ($("writerThinkingWrap")) {\n' +
    '      $("writerThinkingWrap").classList.add("hidden");\n' +
    '    }\n' +
    '    state.writerLastFallback = writerUsedCloudFallback(data);\n' +
    '    refreshWriterStatus().catch(function () {});\n' +
    '  }\n' +
    '  function pollWriterWake() {\n' +
    '    if (state.writerWakePoll) clearTimeout(state.writerWakePoll);\n' +
    '    state.writerWakeTries = Number(state.writerWakeTries || 0) + 1;\n' +
    '    if (state.writerWakeTries > 45) {\n' +
    '      if ($("writerStatusLine")) $("writerStatusLine").textContent = "Couldn\'t wake Hemmingway: wake timed out. Using Gemini.";\n' +
    '      if ($("btnWriterGpuSwitch")) $("btnWriterGpuSwitch").disabled = false;\n' +
    '      return;\n' +
    '    }\n' +
    '    state.writerWakePoll = setTimeout(function () {\n' +
    '      refreshWriterStatus().then(function () {\n' +
    '        if (writerIsAwake(state.writerStatus)) return;\n' +
    '        if (state.writerStatus.lastWake && state.writerStatus.lastWake.ok === false) return;\n' +
    '        pollWriterWake();\n' +
    '      }).catch(function () { pollWriterWake(); });\n' +
    '    }, 4000);\n' +
    '  }\n' +
    '  async function switchWriterGpuMode() {\n' +
    '    if (writerIsAwake(state.writerStatus)) return;\n' +
    '    if ($("writerStatusLine")) $("writerStatusLine").textContent = "Hemmingway is waking up…";\n' +
    '    if ($("writerBusyBanner")) $("writerBusyBanner").classList.remove("hidden");\n' +
    '    if ($("btnWriterGpuSwitch")) $("btnWriterGpuSwitch").disabled = true;\n' +
    '    state.writerWakeTries = 0;\n' +
    '    var r = await postJson("/v1/gpu/mode", { mode: "hemmingway", force: false }, false);\n' +
    '    if (!r.ok) {\n' +
    '      var reason = writerOneLineReason(r.json || {}) || "the G4 did not start";\n' +
    '      if ($("writerStatusLine")) $("writerStatusLine").textContent = "Couldn\'t wake Hemmingway: " + reason + ". Using Gemini.";\n' +
    '      if ($("writerBusyBanner")) $("writerBusyBanner").classList.add("hidden");\n' +
    '      if ($("btnWriterGpuSwitch")) $("btnWriterGpuSwitch").disabled = false;\n' +
    '      if ($("btnWriterSend")) $("btnWriterSend").textContent = writerWriteButtonLabel({});\n' +
    '      return;\n' +
    '    }\n' +
    '    state.writerGpuMode = (r.json && r.json.gpuMode) || "hemmingway";\n' +
    '    await refreshWriterStatus();\n' +
    '    if (!writerIsAwake(state.writerStatus)) pollWriterWake();\n' +
    '  }\n' +
    '  function copyWriterProse() {\n' +
    '    var text = state.writerProse || (($("writerProseOut") && $("writerProseOut").textContent) || "");\n' +
    '    if (navigator.clipboard && navigator.clipboard.writeText) {\n' +
    '      navigator.clipboard.writeText(text).catch(function () {});\n' +
    '    }\n' +
    '    if ($("writerDriveStatus")) $("writerDriveStatus").textContent = "Copied.";\n' +
    '  }\n' +
    '  async function saveWriterProseToDrive() {\n' +
    '    var text = state.writerProse || (($("writerProseOut") && $("writerProseOut").textContent) || "");\n' +
    '    if (!text) {\n' +
    '      if ($("writerDriveStatus")) $("writerDriveStatus").textContent = "Write something first.";\n' +
    '      return;\n' +
    '    }\n' +
    '    var relativePath = "writing/arc01-writer.md";\n' +
    '    if ($("writerDriveStatus")) $("writerDriveStatus").textContent = "Saving to Drive.";\n' +
    '    var r = await postJson("/v1/assets/drive", {\n' +
    '      relativePath: relativePath,\n' +
    '      mimeType: "text/markdown",\n' +
    '      content: text,\n' +
    '      sourceRoute: "arc01_writer"\n' +
    '    }, true);\n' +
    '    if (!r.ok) {\n' +
    '      if ($("writerDriveStatus")) $("writerDriveStatus").textContent = (r.json && (r.json.error || r.json.message)) || "Could not save to Drive.";\n' +
    '      return;\n' +
    '    }\n' +
    '    var savedPath = (r.json && (r.json.relativePath || (r.json.drive && r.json.drive.relativePath))) || relativePath;\n' +
    '    var uri = (r.json && (r.json.driveUri || (r.json.drive && r.json.drive.driveUri))) || "";\n' +
    '    if ($("writerDriveStatus")) $("writerDriveStatus").textContent = "Saved to Abby Reef — Assets: " + savedPath + (uri ? (" · " + uri) : "");\n' +
    '  }\n' +
    '  function renderNetworkCards(payload) {\n' +
    '    var data = payload || {};\n' +
    '    if ($("networkTotalBadge")) $("networkTotalBadge").textContent = "Nodes: " + (data.total_nodes || 0);\n' +
    '    if ($("networkUpBadge")) $("networkUpBadge").textContent = "Verified up: " + (data.verified_up || 0);\n' +
    '    if ($("networkDownBadge")) $("networkDownBadge").textContent = "Down: " + (data.down || 0);\n' +
    '    if ($("networkVerifiedAt")) $("networkVerifiedAt").textContent = "Last verified: " + (data.last_verified_at || "not yet");\n' +
    '    var host = $("networkNodeList");\n' +
    '    if (!host) return;\n' +
    '    host.innerHTML = "";\n' +
    '    (data.nodes || []).forEach(function (node) {\n' +
    '      var card = document.createElement("div");\n' +
    '      card.className = "legCard";\n' +
    '      var badge = document.createElement("span");\n' +
    '      badge.className = "badge" + (node.classification === "DOWN" ? " badgeDown" : ((node.classification === "STARTING / STOPPING") ? " badgeWarn" : ""));\n' +
    '      badge.textContent = node.classification || "DOWN";\n' +
    '      var title = document.createElement("h3");\n' +
    '      title.textContent = node.hostname || "unknown";\n' +
    '      var ip = document.createElement("p");\n' +
    '      ip.className = "caption";\n' +
    '      ip.textContent = "Tailscale IP: " + (node.tailscale_ip || "none");\n' +
    '      var ping = document.createElement("p");\n' +
    '      ping.className = "caption";\n' +
    '      ping.textContent = "Ping: " + (node.rtt_ms === null || node.rtt_ms === undefined ? "n/a" : (node.rtt_ms + " ms")) + " · " + (node.path || "unreachable");\n' +
    '      card.appendChild(badge);\n' +
    '      card.appendChild(title);\n' +
    '      card.appendChild(ip);\n' +
    '      card.appendChild(ping);\n' +
    '      if (node.classification === "DOWN" && node.last_seen) {\n' +
    '        var seen = document.createElement("p");\n' +
    '        seen.className = "caption";\n' +
    '        seen.textContent = "LastSeen: " + node.last_seen;\n' +
    '        card.appendChild(seen);\n' +
    '      }\n' +
    '      if (node.hostname === "colab-qwen-g4") {\n' +
    '        var qwenModeLine = document.createElement("p");\n' +
    '        qwenModeLine.className = "caption";\n' +
    '        var layout = String(node.layout || "coresident");\n' +
    '        qwenModeLine.textContent = layout === "exclusive"\n' +
    '          ? ("Active mode: " + (node.activeMode || node.gpuMode || "stopped") + " · Qwen and Hemmingway share this card one at a time.")\n' +
    '          : ("Layout: co-resident · Qwen " + (node.qwenHealthy ? "healthy" : "down") + " · Hemmingway " + (node.hemmingwayHealthy ? "healthy" : "down") + " · Always on (no idle sleep)");\n' +
    '        card.appendChild(qwenModeLine);\n' +
    '      }\n' +
    '      if (node.hostname === "comfy-render-1") {\n' +
    '        var gpuLine = document.createElement("p");\n' +
    '        gpuLine.className = "caption";\n' +
    '        var coolSec = Number(node.cooldown_remaining_sec || 0);\n' +
    '        gpuLine.textContent = "ComfyUI only · GPU mode: " + (node.gpuMode || "comfyui") + " · idle watchdog: " + (coolSec > 0 ? (coolSec + " s remaining") : "idle");\n' +
    '        card.appendChild(gpuLine);\n' +
    '        var placeLine = document.createElement("p");\n' +
    '        placeLine.className = "caption";\n' +
    '        placeLine.textContent = "Active zone: " + (node.activeZone || data.activeZone || "unknown") + " · instance: " + (node.activeInstanceName || data.activeInstanceName || "unknown") + " · billing: " + (node.billingTier || data.billingTier || "SPOT");\n' +
    '        card.appendChild(placeLine);\n' +
    '        if ((node.billingTier || data.billingTier) === "STANDARD_ON_DEMAND") {\n' +
    '          var odBadge = document.createElement("span");\n' +
    '          odBadge.className = "badge badgeOnDemand";\n' +
    '          odBadge.textContent = "Standard On-Demand fallback active";\n' +
    '          card.appendChild(odBadge);\n' +
    '        }\n' +
    '      }\n' +
    '      if (node.services) {\n' +
    '        var svc = document.createElement("div");\n' +
    '        svc.className = "row";\n' +
    '        Object.keys(node.services).forEach(function (key) {\n' +
    '          var b = document.createElement("span");\n' +
    '          b.className = "badge";\n' +
    '          b.textContent = key + ": " + String(node.services[key]);\n' +
    '          svc.appendChild(b);\n' +
    '        });\n' +
    '        card.appendChild(svc);\n' +
    '      }\n' +
    '      host.appendChild(card);\n' +
    '    });\n' +
    '  }\n' +
    '  async function refreshNetworkStatus(verify) {\n' +
    '    if ($("networkStatusLine")) $("networkStatusLine").textContent = verify ? "Running verified pings." : "Refreshing tailnet status.";\n' +
    '    var r = await getJson("/api/network/status" + (verify ? "?verify=1" : ""));\n' +
    '    if (!r.ok) {\n' +
    '      if ($("networkStatusLine")) $("networkStatusLine").textContent = (r.json && r.json.error) || "Network status failed.";\n' +
    '      return;\n' +
    '    }\n' +
    '    renderNetworkCards(r.json || {});\n' +
    '    renderGpuPower(r.json || {});\n' +
    '    refreshQwenPower().catch(function () {});\n' +
    '    if ($("networkStatusLine")) $("networkStatusLine").textContent = verify ? "Verified ping complete." : "Tailnet snapshot loaded.";\n' +
    '  }\n' +
    '  async function wakeGpu() {\n' +
    '    if ($("gpuPowerStatus")) $("gpuPowerStatus").textContent = "Waking comfy-render-1.";\n' +
    '    var r = await postJson("/api/render/wake", {}, true);\n' +
    '    if (!r.ok) {\n' +
    '      var err = (r.json && (r.json.error || r.json.detail)) || "Wake failed.";\n' +
    '      if (r.json && r.json.outcome === "unknown") err = "Wake outcome is unknown. Retry with the same request id.";\n' +
    '      if ($("gpuPowerStatus")) $("gpuPowerStatus").textContent = err;\n' +
    '      return;\n' +
    '    }\n' +
    '    renderGpuPower(r.json || {});\n' +
    '    if ($("gpuPowerStatus")) $("gpuPowerStatus").textContent = "Wake accepted. Lifecycle " + ((r.json && r.json.lifecycle_state) || "") + ".";\n' +
    '    refreshNetworkStatus(false).catch(function () {});\n' +
    '  }\n' +
    '  async function sleepGpu() {\n' +
    '    if ($("gpuPowerStatus")) $("gpuPowerStatus").textContent = "Checking the render queue before sleep.";\n' +
    '    var r = await postJson("/api/render/sleep", {}, true);\n' +
    '    if (r.status === 409) {\n' +
    '      if ($("gpuPowerStatus")) $("gpuPowerStatus").textContent = "Sleep refused: a ComfyUI job is still running. Halt the job or retry with force.";\n' +
    '      return;\n' +
    '    }\n' +
    '    if (!r.ok) {\n' +
    '      var err = (r.json && (r.json.error || r.json.detail)) || "Sleep failed.";\n' +
    '      if (r.json && r.json.outcome === "unknown") err = "Sleep outcome is unknown. Retry with the same request id.";\n' +
    '      if ($("gpuPowerStatus")) $("gpuPowerStatus").textContent = err;\n' +
    '      return;\n' +
    '    }\n' +
    '    renderGpuPower(r.json || {});\n' +
    '    if ($("gpuPowerStatus")) $("gpuPowerStatus").textContent = "Sleep accepted. GCP " + ((r.json && r.json.gcp_status) || "") + ".";\n' +
    '    refreshNetworkStatus(false).catch(function () {});\n' +
    '  }\n' +
    '  function renderQwenPower(info) {\n' +
    '    var data = info || {};\n' +
    '    var healthy = data.healthy === true;\n' +
    '    var state = data.state || "UNKNOWN";\n' +
    '    var asleep = !healthy && (state === "STOPPED" || state === "ERROR" || data.activeMode === "stopped");\n' +
    '    if ($("qwenPowerBadge")) $("qwenPowerBadge").textContent = healthy ? "Qwen ONLINE" : (asleep ? "Qwen asleep" : ("Qwen " + state));\n' +
    '    if ($("qwenBackendCaption")) $("qwenBackendCaption").textContent = "Backend: " + (data.backend || "colab");\n' +
    '    if ($("qwenStateCaption")) $("qwenStateCaption").textContent = asleep ? "State: asleep" : ("State: " + state + (data.waking ? " · waking" : ""));\n' +
    '    if ($("qwenIpCaption")) $("qwenIpCaption").textContent = "Tailscale IP: " + (data.activeIp || "none");\n' +
    '    var layout = String(data.layout || "coresident");\n' +
    '    if ($("qwenIdleCaption")) {\n' +
    '      if (layout !== "exclusive") {\n' +
    '        $("qwenIdleCaption").textContent = "Always on (no idle sleep)";\n' +
    '      } else {\n' +
    '        var idle = Number(data.idleRemainingSec || 0);\n' +
    '        $("qwenIdleCaption").textContent = idle > 0 ? ("Idle sleep in " + idle + " s") : "Idle sleep: idle";\n' +
    '      }\n' +
    '    }\n' +
    '    var circuit = data.circuitBreaker || {};\n' +
    '    if ($("qwenCircuitCaption")) $("qwenCircuitCaption").textContent = "Circuit breaker: " + (circuit.state || "closed");\n' +
    '    if ($("qwenModeCaption")) $("qwenModeCaption").textContent = "Active mode: " + (data.activeMode || "stopped");\n' +
    '    if ($("qwenLayoutCaption")) $("qwenLayoutCaption").textContent = "Layout: " + layout;\n' +
    '    if ($("qwenModelHealthCaption")) {\n' +
    '      $("qwenModelHealthCaption").textContent = "Qwen: " + (data.qwenHealthy ? "healthy" : "down") + " · Hemmingway: " + (data.hemmingwayHealthy ? "healthy" : "down");\n' +
    '    }\n' +
    '    if ($("qwenHostCaption")) {\n' +
    '      $("qwenHostCaption").textContent = layout === "exclusive"\n' +
    '        ? "Hosts Qwen and Hemmingway one at a time on the 96 GB card."\n' +
    '        : "Qwen and Hemmingway run together on the 96 GB card.";\n' +
    '    }\n' +
    '    if ($("qwenPowerStatus") && (data.lastErrorCode === "capacity_unavailable" || data.lastError === "capacity_unavailable" || data.lastLossReason === "capacity_unavailable")) {\n' +
    '      $("qwenPowerStatus").textContent = "Colab has no G4 free right now. Retrying automatically.";\n' +
    '    }\n' +
    '  }\n' +
    '  async function refreshQwenPower() {\n' +
    '    var r = await getJson("/api/qwen/status");\n' +
    '    if (!r.ok) {\n' +
    '      if ($("qwenPowerStatus")) $("qwenPowerStatus").textContent = (r.json && r.json.error) || "Qwen status failed.";\n' +
    '      return;\n' +
    '    }\n' +
    '    state.qwenSnap = r.json || {};\n' +
    '    renderQwenPower(r.json || {});\n' +
    '    if ($("circuitCaption")) $("circuitCaption").textContent = qwenCircuitCaption((r.json && r.json.circuitBreaker) || {}, r.json || {});\n' +
    '  }\n' +
    '  async function wakeQwen() {\n' +
    '    if ($("qwenPowerStatus")) $("qwenPowerStatus").textContent = "Waking colab-qwen-g4.";\n' +
    '    var r = await postJson("/api/qwen/wake", {}, true);\n' +
    '    if (!r.ok && r.status !== 202) {\n' +
    '      if ($("qwenPowerStatus")) $("qwenPowerStatus").textContent = qwenWakeFailureText(r.json || {});\n' +
    '      refreshQwenPower().catch(function () {});\n' +
    '      return;\n' +
    '    }\n' +
    '    renderQwenPower(r.json || {});\n' +
    '    if ($("qwenPowerStatus")) $("qwenPowerStatus").textContent = "Wake accepted. State " + ((r.json && r.json.state) || "WAKING") + ".";\n' +
    '    refreshQwenPower().catch(function () {});\n' +
    '  }\n' +
    '  async function sleepQwen() {\n' +
    '    if ($("qwenPowerStatus")) $("qwenPowerStatus").textContent = "Stopping colab-qwen-g4.";\n' +
    '    var r = await postJson("/api/qwen/sleep", {}, true);\n' +
    '    if (!r.ok) {\n' +
    '      if ($("qwenPowerStatus")) $("qwenPowerStatus").textContent = (r.json && r.json.error) || "Stop Qwen failed.";\n' +
    '      return;\n' +
    '    }\n' +
    '    renderQwenPower(r.json || {});\n' +
    '    if ($("qwenPowerStatus")) $("qwenPowerStatus").textContent = "Stop accepted. State " + ((r.json && r.json.state) || "") + ".";\n' +
    '  }\n' +

    '  function readStudioPhoto() {\n' +
    '    var input = $("studioPhoto");\n' +
    '    if (!input || !input.files || !input.files[0]) { state.studioImageData = ""; return; }\n' +
    '    var file = input.files[0];\n' +
    '    var reader = new FileReader();\n' +
    '    reader.onload = function () { state.studioImageData = String(reader.result || ""); };\n' +
    '    reader.readAsDataURL(file);\n' +
    '  }\n' +
    '  async function askStudioAssist() {\n' +
    '    var idea = ($("studioIdea") && $("studioIdea").value.trim()) || "";\n' +
    '    if (!idea) {\n' +
    '      $("studioAssistReply").textContent = "Write a rough scene note first.";\n' +
    '      return;\n' +
    '    }\n' +
    '    $("studioAssistReply").textContent = "Qwen is co-writing the Wan prompt.";\n' +
    '    var r = await postJson("/api/render/prompt-assist", {\n' +
    '      user_idea: idea,\n' +
    '      mode: state.studioMode,\n' +
    '      history: state.studioHistory,\n' +
    '      current_prompt: $("studioPrompt") ? $("studioPrompt").value.trim() : ""\n' +
    '    }, true);\n' +
    '    if (!r.ok) {\n' +
    '      $("studioAssistReply").textContent = (r.json && (r.json.error || r.json.reply)) || "Prompt Director failed.";\n' +
    '      return;\n' +
    '    }\n' +
    '    $("studioAssistReply").textContent = (r.json && r.json.reply) || "Prompt ready.";\n' +
    '    var cmd = r.json && r.json.ready_command;\n' +
    '    if (cmd) {\n' +
    '      if ($("studioPrompt") && cmd.prompt) $("studioPrompt").value = cmd.prompt;\n' +
    '      if ($("studioNegative") && cmd.negative_prompt) $("studioNegative").value = cmd.negative_prompt;\n' +
    '      if (cmd.preset === "master" || cmd.preset === "draft") state.studioPreset = cmd.preset;\n' +
    '      if (cmd.mode) state.studioMode = cmd.mode;\n' +
    '    }\n' +
    '    state.studioHistory = state.studioHistory.concat([\n' +
    '      { role: "user", content: idea },\n' +
    '      { role: "assistant", content: (r.json && r.json.reply) || "" }\n' +
    '    ]).slice(-12);\n' +
    '    renderStudioChrome();\n' +
    '  }\n' +
    '  function studioPayload(action) {\n' +
    '    var dims = studioPresetDims();\n' +
    '    var payload = {\n' +
    '      mode: state.studioMode,\n' +
    '      preset: action === "promote_master" ? "master" : state.studioPreset,\n' +
    '      prompt: $("studioPrompt") ? $("studioPrompt").value.trim() : "",\n' +
    '      negative_prompt: $("studioNegative") ? $("studioNegative").value.trim() : "",\n' +
    '      width: dims.width,\n' +
    '      height: dims.height,\n' +
    '      frames: dims.frames,\n' +
    '      steps: dims.steps\n' +
    '    };\n' +
    '    if (action === "promote_master" && state.studioSeed !== null) payload.seed = state.studioSeed;\n' +
    '    if (state.studioMode === "i2v" && state.studioImageData) payload.image_base64 = state.studioImageData;\n' +
    '    return payload;\n' +
    '  }\n' +
    '  function showStudioMedia(media, job) {\n' +
    '    resetStudioPlayer();\n' +
    '    if (!media || !media.length) return;\n' +
    '    var preferStill = state.studioMode === "image" || (job && job.mode === "image");\n' +
    '    var still = media.filter(function (entry) { return /\\.(png|jpe?g|webp)$/i.test(String((entry && entry.filename) || "")); })[0];\n' +
    '    var clip = media.filter(function (entry) { return /\\.mp4$/i.test(String((entry && entry.filename) || "")); })[0];\n' +
    '    var item = preferStill ? (still || null) : (clip || media[0]);\n' +
    '    if (!item) {\n' +
    '      if ($("studioJobStatus") && preferStill) $("studioJobStatus").textContent = "Image mode finished without a still PNG or JPEG.";\n' +
    '      return;\n' +
    '    }\n' +
    '    var url = api(item.url) + (item.url.indexOf("?") === -1 ? "?" : "&") + "_ts=" + Date.now() + "&seq=" + state.studioGenSeq;\n' +
    '    var name = String(item.filename || "").toLowerCase();\n' +
    '    var isVideo = !preferStill && (/\\.(mp4|webm|mov|mkv)$/.test(name) || name.indexOf("video") !== -1);\n' +
    '    if (isVideo && $("studioPlayer")) {\n' +
    '      $("studioPlayer").src = url;\n' +
    '      $("studioPlayer").classList.remove("hidden");\n' +
    '      try { $("studioPlayer").load(); } catch (e) {}\n' +
    '    } else if ($("studioImagePreview")) {\n' +
    '      $("studioImagePreview").src = url;\n' +
    '      $("studioImagePreview").classList.remove("hidden");\n' +
    '    }\n' +
    '    if ($("studioDownload")) {\n' +
    '      $("studioDownload").href = url;\n' +
    '      $("studioDownload").setAttribute("download", item.filename || "wan-render");\n' +
    '      $("studioDownload").classList.remove("hidden");\n' +
    '    }\n' +
    '    var driveHref = (job && (job.driveViewUrl || job.driveUri || (job.driveAsset && (job.driveAsset.viewUrl || job.driveAsset.driveUri)))) || "";\n' +
    '    if ($("studioDrive") && driveHref) {\n' +
    '      $("studioDrive").href = driveHref;\n' +
    '      $("studioDrive").classList.remove("hidden");\n' +
    '    }\n' +
    '  }\n' +
    '  async function pollStudioJob(promptId, seq) {\n' +
    '    if (seq !== state.studioGenSeq || promptId !== state.studioPromptId) return;\n' +
    '    var r = await getJson("/api/render/jobs/" + encodeURIComponent(promptId) + "?_ts=" + Date.now() + "&seq=" + seq);\n' +
    '    if (seq !== state.studioGenSeq || promptId !== state.studioPromptId) return;\n' +
    '    var job = r.json || {};\n' +
    '    if (job.prompt_id && job.prompt_id !== promptId) {\n' +
    '      state.studioPromptId = job.prompt_id;\n' +
    '      promptId = job.prompt_id;\n' +
    '    }\n' +
    '    $("studioJobStatus").textContent = (job.status === "waking" ? "WAKING_GPU · " : "") + "Job " + promptId + " is " + (job.state || "unknown") + (job.seed !== null && job.seed !== undefined ? (" · seed " + job.seed) : "") + ".";\n' +
    '    if (job.state === "completed") {\n' +
    '      showStudioMedia(job.media || [], job);\n' +
    '      refreshStudioStatus().catch(function () {});\n' +
    '      return;\n' +
    '    }\n' +
    '    if (job.state === "failed") {\n' +
    '      refreshStudioStatus().catch(function () {});\n' +
    '      return;\n' +
    '    }\n' +
    '    state.studioPollTimer = setTimeout(function () { pollStudioJob(promptId, seq); }, 2000);\n' +
    '  }\n' +
    '  async function sendStudioCommand(action) {\n' +
    '    var prompt = $("studioPrompt") ? $("studioPrompt").value.trim() : "";\n' +
    '    if (!prompt) {\n' +
    '      $("studioJobStatus").textContent = "Write or co-write a prompt first.";\n' +
    '      return;\n' +
    '    }\n' +
    '    if (state.studioMode === "i2v" && !state.studioImageData) {\n' +
    '      $("studioJobStatus").textContent = "Pick a source photo for I2V first.";\n' +
    '      return;\n' +
    '    }\n' +
    '    if (action === "promote_master" && state.studioSeed === null) {\n' +
    '      $("studioJobStatus").textContent = "Render a draft first so the winning seed can be locked.";\n' +
    '      return;\n' +
    '    }\n' +
    '    state.studioGenSeq += 1;\n' +
    '    var seq = state.studioGenSeq;\n' +
    '    cancelStudioPoll();\n' +
    '    resetStudioPlayer();\n' +
    '    $("studioJobStatus").textContent = action === "promote_master" ? "Sending locked-seed master to the render box." : "Sending to the render box.";\n' +
    '    var r = await postJson("/api/render/command", { action: action, payload: studioPayload(action) }, true);\n' +
    '    if (seq !== state.studioGenSeq) return;\n' +
    '    if (!r.ok) {\n' +
    '      $("studioJobStatus").textContent = (r.json && r.json.error) || "Render command failed.";\n' +
    '      return;\n' +
    '    }\n' +
    '    state.studioPromptId = r.json.prompt_id || "";\n' +
    '    if (r.json.seed !== undefined) state.studioSeed = r.json.seed;\n' +
    '    if (r.json.preset) state.studioPreset = r.json.preset;\n' +
    '    renderStudioChrome();\n' +
    '    if (r.json.status === "waking" || String(state.studioPromptId).indexOf("wake-") === 0) {\n' +
    '      $("studioJobStatus").textContent = "WAKING_GPU · parked " + state.studioPromptId + " · seed " + state.studioSeed + ".";\n' +
    '      if ($("studioStatusBadge")) $("studioStatusBadge").textContent = "WAKING GPU";\n' +
    '    } else {\n' +
    '      $("studioJobStatus").textContent = "Queued " + state.studioPromptId + " · seed " + state.studioSeed + " · " + (r.json.preset || state.studioPreset) + ".";\n' +
    '    }\n' +
    '    pollStudioJob(state.studioPromptId, seq);\n' +
    '  }\n' +
    '  async function haltStudio() {\n' +
    '    cancelStudioPoll();\n' +
    '    var r = await postJson("/api/render/command", { action: "interrupt", payload: {} }, true);\n' +
    '    $("studioJobStatus").textContent = r.ok ? "Halt sent to the render box." : ((r.json && r.json.error) || "Halt failed.");\n' +
    '    refreshStudioStatus().catch(function () {});\n' +
    '  }\n' +
    '  async function bootUnlocked() {\n' +
    '    showConsole();\n' +
    '    applyModeDefaults();\n' +
    '    try {\n' +
    '      var h = await probeHealth();\n' +
    '      if (!h) { showUnlock("Session expired. Paste the edge token again."); return; }\n' +
    '      renderHealth(h);\n' +
    '      restoreStoredModels();\n' +
    '      refreshStudioStatus().catch(function () {});\n' +
    '      if (!speechEngine() && $("voiceUnsupported")) $("voiceUnsupported").classList.remove("hidden");\n' +
    '      connectSse();\n' +
    '      setStatus("Console unlocked.");\n' +
    '    } catch (e) {\n' +
    '      $("connCaption").textContent = "Connection: Reconnecting";\n' +
    '    }\n' +
    '  }\n' +
    '  async function boot() {\n' +
    '    var hash = String(window.location.hash || "");\n' +
    '    if (hash.indexOf("#pair=") === 0) {\n' +
    '      var token = decodeURIComponent(hash.slice(6));\n' +
    '      history.replaceState(null, "", window.location.pathname);\n' +
    '      var minted = await mintSession(token);\n' +
    '      token = "";\n' +
    '      if (minted.ok) { await bootUnlocked(); return; }\n' +
    '      showUnlock("Pairing failed. Paste the edge token to unlock.");\n' +
    '      return;\n' +
    '    }\n' +
    '    try {\n' +
    '      var h = await probeHealth();\n' +
    '      if (h) { await bootUnlocked(); return; }\n' +
    '    } catch (e) {}\n' +
    '    showUnlock("");\n' +
    '  }\n' +
    '  if ($("btnPinUnlock")) $("btnPinUnlock").addEventListener("click", function () { unlockWithPin(); });\n' +
    '  if ($("pinField")) $("pinField").addEventListener("keydown", function (ev) {\n' +
    '    if (ev.key === "Enter") { ev.preventDefault(); unlockWithPin(); }\n' +
    '  });\n' +
    '  $("btnPasskeyLogin").addEventListener("click", function () { loginWithPasskey(); });\n' +
    '  $("btnPasskey").addEventListener("click", function () { openPasskeyPanel(); });\n' +
    '  $("btnPasskeyRegister").addEventListener("click", function () { registerPasskey(); });\n' +
    '  $("btnPasskeyClose").addEventListener("click", function () { $("passkeyPanel").classList.add("hidden"); });\n' +
    '  $("btnUnlock").addEventListener("click", async function () {\n' +
    '    var token = $("tokenField").value;\n' +
    '    $("tokenField").value = "";\n' +
    '    var minted = await mintSession(token);\n' +
    '    token = "";\n' +
    '    if (!minted.ok) {\n' +
    '      $("unlockStatus").textContent = minted.status === 429 ? "Too many attempts. Wait a minute and try again." : "That token was not accepted.";\n' +
    '      return;\n' +
    '    }\n' +
    '    await bootUnlocked();\n' +
    '  });\n' +
    '  $("btnLogout").addEventListener("click", async function () {\n' +
    '    await fetch(api("/v1/console/logout"), {\n' +
    '      method: "POST",\n' +
    '      credentials: "same-origin",\n' +
    '      headers: { "Content-Type": "application/json", "X-Abby-Csrf": "1" },\n' +
    '      body: "{}"\n' +
    '    });\n' +
    '    if (state.sse) try { state.sse.close(); } catch (e) {}\n' +
    '    showUnlock("Signed out.");\n' +
    '  });\n' +
    '  $("btnDrawer").addEventListener("click", function () {\n' +
    '    $("optionsDrawer").classList.toggle("hidden");\n' +
    '  });\n' +
    '  if ($("btnResetModels")) $("btnResetModels").addEventListener("click", function () { resetModelsToDefaults(); });\n' +
    '  ["modelGemini", "modelGrok", "modelQwen", "modelGeminiCustom", "modelGrokCustom", "modelQwenCustom"].forEach(function (id) {\n' +
    '    if ($(id)) $(id).addEventListener("change", persistModels);\n' +
    '    if ($(id) && id.indexOf("Custom") !== -1) $(id).addEventListener("input", persistModels);\n' +
    '  });\n' +
    '  function pbTargetsForMode(mode) {\n' +
    '    if (mode === "film") return [{ id: "wan-t2v", label: "Wan T2V" }, { id: "wan-i2v", label: "Wan I2V" }];\n' +
    '    return [{ id: "wan-image", label: "Wan still" }];\n' +
    '  }\n' +
    '  function renderPromptBuilderChrome() {\n' +
    '    var modeHost = $("pbModePills");\n' +
    '    if (modeHost) {\n' +
    '      modeHost.innerHTML = "";\n' +
    '      modeHost.appendChild(pill("Image", state.pbMode === "image", function () {\n' +
    '        state.pbMode = "image";\n' +
    '        state.pbTarget = "wan-image";\n' +
    '        renderPromptBuilderChrome();\n' +
    '      }));\n' +
    '      modeHost.appendChild(pill("Film / Video", state.pbMode === "film", function () {\n' +
    '        state.pbMode = "film";\n' +
    '        if (state.pbTarget === "wan-image") state.pbTarget = "wan-t2v";\n' +
    '        renderPromptBuilderChrome();\n' +
    '      }));\n' +
    '    }\n' +
    '    var targetHost = $("pbTargetPills");\n' +
    '    if (targetHost) {\n' +
    '      targetHost.innerHTML = "";\n' +
    '      pbTargetsForMode(state.pbMode).forEach(function (t) {\n' +
    '        targetHost.appendChild(pill(t.label, state.pbTarget === t.id, function () {\n' +
    '          state.pbTarget = t.id;\n' +
    '          renderPromptBuilderChrome();\n' +
    '        }));\n' +
    '      });\n' +
    '    }\n' +
    '    var modelHost = $("pbModelPills");\n' +
    '    if (modelHost) {\n' +
    '      modelHost.innerHTML = "";\n' +
    '      modelHost.appendChild(pill("Qwen (default, auto-failover)", state.pbProvider === "qwen", function () {\n' +
    '        state.pbProvider = "qwen";\n' +
    '        renderPromptBuilderChrome();\n' +
    '      }));\n' +
    '      modelHost.appendChild(pill("Grok", state.pbProvider === "grok", function () {\n' +
    '        state.pbProvider = "grok";\n' +
    '        renderPromptBuilderChrome();\n' +
    '      }));\n' +
    '      modelHost.appendChild(pill("Gemini", state.pbProvider === "gemini", function () {\n' +
    '        state.pbProvider = "gemini";\n' +
    '        renderPromptBuilderChrome();\n' +
    '      }));\n' +
    '    }\n' +
    '    if ($("pbDurationWrap")) $("pbDurationWrap").classList.toggle("hidden", state.pbMode !== "film");\n' +
    '    if ($("pbTraumaWrap")) $("pbTraumaWrap").classList.toggle("hidden", state.pbMode !== "film");\n' +
    '  }\n' +
    '  function openPromptBuilder() {\n' +
    '    state.promptBuilderOpen = true;\n' +
    '    renderPromptBuilderChrome();\n' +
    '    renderChrome();\n' +
    '    if ($("pbBrief")) $("pbBrief").focus();\n' +
    '  }\n' +
    '  function closePromptBuilder() {\n' +
    '    state.promptBuilderOpen = false;\n' +
    '    if (state.listening && state.voiceTarget === "pbBrief") stopVoice();\n' +
    '    renderChrome();\n' +
    '  }\n' +
    '  function pbBadgeText(result) {\n' +
    '    if (!result) return "Model";\n' +
    '    var provider = String(result.provider || "");\n' +
    '    var pretty = provider === "qwen" ? "Qwen" : (provider === "grok" ? "Grok" : (provider === "gemini" ? "Gemini" : (provider === "local" ? "Local fallback" : provider)));\n' +
    '    if (result.usedFailover) return "Failover: " + pretty;\n' +
    '    return pretty;\n' +
    '  }\n' +
    '  function showPromptBuilderResult(result) {\n' +
    '    state.pbResult = result || null;\n' +
    '    if (!$("pbOutput")) return;\n' +
    '    if (!result || !result.prompt) {\n' +
    '      $("pbOutput").classList.add("hidden");\n' +
    '      return;\n' +
    '    }\n' +
    '    $("pbOutput").classList.remove("hidden");\n' +
    '    $("pbModelBadge").textContent = pbBadgeText(result);\n' +
    '    $("pbTitleCaption").textContent = (result.title || "") + (result.model ? (" · " + result.model) : "");\n' +
    '    $("pbPromptOut").textContent = result.prompt || "";\n' +
    '    $("pbNegativeOut").textContent = result.negativePrompt || "(none)";\n' +
    '    $("pbNotesOut").textContent = result.technicalNotes || "(none)";\n' +
    '  }\n' +
    '  function promptBuilderPayload(refine) {\n' +
    '    var body = {\n' +
    '      mode: state.pbMode,\n' +
    '      target: state.pbTarget === "wan-image" ? "grok-image" : (state.pbTarget === "wan-i2v" || state.pbTarget === "wan-t2v" ? "grok-video" : state.pbTarget),\n' +
    '      provider: state.pbProvider,\n' +
    '      brief: $("pbBrief").value.trim(),\n' +
    '      style: $("pbStyle").value.trim(),\n' +
    '      mood: $("pbMood").value.trim(),\n' +
    '      aspectRatio: $("pbAspect").value.trim(),\n' +
    '      traumaInformed: Boolean($("pbTrauma") && $("pbTrauma").checked && state.pbMode === "film")\n' +
    '    };\n' +
    '    if (state.pbMode === "film" && $("pbDuration").value) body.durationSec = Number($("pbDuration").value);\n' +
    '    if (refine && state.pbResult && state.pbResult.prompt) {\n' +
    '      body.previousPrompt = state.pbResult.prompt;\n' +
    '      body.refinementInstruction = $("pbRefine").value.trim();\n' +
    '    }\n' +
    '    return body;\n' +
    '  }\n' +
    '  async function buildPromptBuilder(refine) {\n' +
    '    var brief = $("pbBrief").value.trim();\n' +
    '    var refineText = $("pbRefine") ? $("pbRefine").value.trim() : "";\n' +
    '    if (!refine && !brief) {\n' +
    '      $("pbStatus").textContent = "Write a rough idea or brief first.";\n' +
    '      return;\n' +
    '    }\n' +
    '    if (refine && !refineText) {\n' +
    '      $("pbStatus").textContent = "Write a refinement instruction first.";\n' +
    '      return;\n' +
    '    }\n' +
    '    if (refine && !(state.pbResult && state.pbResult.prompt)) {\n' +
    '      $("pbStatus").textContent = "Build a prompt before refining it.";\n' +
    '      return;\n' +
    '    }\n' +
    '    $("pbStatus").textContent = refine ? "Refining prompt." : "Building prompt.";\n' +
    '    var r = await postJson("/v1/prompt-builder", promptBuilderPayload(refine), true);\n' +
    '    if (!r.ok) {\n' +
    '      $("pbStatus").textContent = (r.json && r.json.error) || "Prompt builder failed.";\n' +
    '      return;\n' +
    '    }\n' +
    '    showPromptBuilderResult(r.json);\n' +
    '    $("pbStatus").textContent = r.json.usedFailover\n' +
    '      ? ("Built with failover: " + pbBadgeText(r.json) + (r.json.failoverReason ? (" · " + r.json.failoverReason) : ""))\n' +
    '      : ("Built with " + pbBadgeText(r.json) + ".");\n' +
    '  }\n' +
    '  async function copyText(text) {\n' +
    '    var value = String(text || "");\n' +
    '    if (navigator.clipboard && navigator.clipboard.writeText) {\n' +
    '      await navigator.clipboard.writeText(value);\n' +
    '      return true;\n' +
    '    }\n' +
    '    var area = document.createElement("textarea");\n' +
    '    area.value = value;\n' +
    '    document.body.appendChild(area);\n' +
    '    area.select();\n' +
    '    var ok = false;\n' +
    '    try { ok = document.execCommand("copy"); } catch (e) { ok = false; }\n' +
    '    document.body.removeChild(area);\n' +
    '    return ok;\n' +
    '  }\n' +
    '  async function sendPromptToGrokBot() {\n' +
    '    if (!(state.pbResult && state.pbResult.prompt)) {\n' +
    '      $("pbStatus").textContent = "Build a prompt before sending it to Grok Bot.";\n' +
    '      return;\n' +
    '    }\n' +
    '    $("pbStatus").textContent = "Preparing Grok Bot handoff.";\n' +
    '    var r = await postJson("/v1/prompt-builder/send-to-grokbot", {\n' +
    '      title: state.pbResult.title,\n' +
    '      mode: state.pbResult.mode || state.pbMode,\n' +
    '      target: state.pbResult.target || state.pbTarget,\n' +
    '      prompt: state.pbResult.prompt,\n' +
    '      negativePrompt: state.pbResult.negativePrompt,\n' +
    '      technicalNotes: state.pbResult.technicalNotes\n' +
    '    }, true);\n' +
    '    if (!r.ok && !(r.json && r.json.formattedBrief)) {\n' +
    '      $("pbStatus").textContent = (r.json && (r.json.reason || r.json.error)) || "Could not prepare the Grok Bot handoff.";\n' +
    '      return;\n' +
    '    }\n' +
    '    var brief = (r.json && r.json.formattedBrief) || "";\n' +
    '    if (r.json && r.json.relayed === true) {\n' +
    '      $("pbStatus").textContent = "Sent to Grok Bot.";\n' +
    '      return;\n' +
    '    }\n' +
    '    var copied = false;\n' +
    '    try { copied = await copyText(brief); } catch (e) { copied = false; }\n' +
    '    $("pbStatus").textContent = copied\n' +
    '      ? "No Grok Bot webhook is configured. The brief is copied. Paste it into Grok Bot."\n' +
    '      : "No Grok Bot webhook is configured. Copy the brief below and paste it into Grok Bot.";\n' +
    '    if (!copied && brief) {\n' +
    '      $("pbNotesOut").textContent = brief;\n' +
    '    }\n' +
    '  }\n' +
    '  function useBuiltPrompt(route) {\n' +
    '    if (!(state.pbResult && state.pbResult.prompt)) {\n' +
    '      $("pbStatus").textContent = "Build a prompt first.";\n' +
    '      return;\n' +
    '    }\n' +
    '    $("composer").value = state.pbResult.prompt;\n' +
    '    if ($("vidPrompt")) $("vidPrompt").value = state.pbResult.prompt;\n' +
    '    state.videoPromptSource = route === "video" ? "vidPrompt" : "composer";\n' +
    '    state.surface = "console";\n' +
    '    state.mode = "STUDIO";\n' +
    '    state.route = "studio";\n' +
    '    state.promptBuilderOpen = false;\n' +
    '    if (route === "i2v") state.studioMode = "i2v";\n' +
    '    else if (route === "image") state.studioMode = "image";\n' +
    '    else state.studioMode = "t2v";\n' +
    '    if ($("studioPrompt")) $("studioPrompt").value = state.pbResult.prompt;\n' +
    '    if ($("studioNegative") && state.pbResult.negativePrompt) $("studioNegative").value = state.pbResult.negativePrompt;\n' +
    '    applyModeDefaults();\n' +
    '    state.route = "studio";\n' +
    '    renderChrome();\n' +
    '    $("sendStatus").textContent = "Prompt copied into Studio / Render. Tap Send to Render Box when you are ready.";\n' +
    '  }\n' +
    '  if ($("btnWriterVoice")) $("btnWriterVoice").addEventListener("click", function () { toggleVoice("writerPrompt"); });\n' +
    '  if ($("btnWriterSend")) $("btnWriterSend").addEventListener("click", function () { sendWriterRequest(); });\n' +
    '  if ($("btnWriterGpuSwitch")) $("btnWriterGpuSwitch").addEventListener("click", function () { switchWriterGpuMode(); });\n' +
    '  if ($("btnWriterCopy")) $("btnWriterCopy").addEventListener("click", function () { copyWriterProse(); });\n' +
    '  if ($("btnWriterSaveDrive")) $("btnWriterSaveDrive").addEventListener("click", function () { saveWriterProseToDrive(); });\n' +
    '  if ($("writerTemp")) $("writerTemp").addEventListener("input", function () {\n' +
    '    if ($("writerTempValue")) $("writerTempValue").textContent = String($("writerTemp").value || "1.0");\n' +
    '  });\n' +
    '  if ($("btnVoice")) $("btnVoice").addEventListener("click", function () { toggleVoice("composer"); });\n' +
    '  if ($("btnPbVoice")) $("btnPbVoice").addEventListener("click", function () { toggleVoice("pbBrief"); });\n' +
    '  if ($("btnPromptBuilder")) $("btnPromptBuilder").addEventListener("click", function () { openPromptBuilder(); });\n' +
    '  if ($("btnPromptBuilderClose")) $("btnPromptBuilderClose").addEventListener("click", function () { closePromptBuilder(); });\n' +
    '  if ($("btnPbBuild")) $("btnPbBuild").addEventListener("click", function () { buildPromptBuilder(false); });\n' +
    '  if ($("btnPbRefine")) $("btnPbRefine").addEventListener("click", function () { buildPromptBuilder(true); });\n' +
    '  if ($("btnSendGrokBot")) $("btnSendGrokBot").addEventListener("click", function () { sendPromptToGrokBot(); });\n' +
    '  if ($("btnUseStudioImage")) $("btnUseStudioImage").addEventListener("click", function () { useBuiltPrompt("image"); });\n' +
    '  if ($("btnUseStudioVideo")) $("btnUseStudioVideo").addEventListener("click", function () { useBuiltPrompt("t2v"); });\n' +
    '  renderPromptBuilderChrome();\n' +
    '  if ($("btnStudioAssist")) $("btnStudioAssist").addEventListener("click", function () { askStudioAssist(); });\n' +
    '  if ($("btnStudioSend")) $("btnStudioSend").addEventListener("click", function () { sendStudioCommand("render"); });\n' +
    '  if ($("btnStudioReroll")) $("btnStudioReroll").addEventListener("click", function () { sendStudioCommand("reroll"); });\n' +
    '  if ($("btnStudioMaster")) $("btnStudioMaster").addEventListener("click", function () { sendStudioCommand("promote_master"); });\n' +
    '  if ($("btnStudioHalt")) $("btnStudioHalt").addEventListener("click", function () { haltStudio(); });\n' +
    '  if ($("studioPhoto")) $("studioPhoto").addEventListener("change", function () { readStudioPhoto(); });\n' +
    '  if ($("btnNetworkVerify")) $("btnNetworkVerify").addEventListener("click", function () { refreshNetworkStatus(true); });\n' +
    '  if ($("btnGpuWake")) $("btnGpuWake").addEventListener("click", function () { wakeGpu(); });\n' +
    '  if ($("btnGpuSleep")) $("btnGpuSleep").addEventListener("click", function () { sleepGpu(); });\n' +
    '  if ($("btnQwenWake")) $("btnQwenWake").addEventListener("click", function () { wakeQwen(); });\n' +
    '  if ($("btnQwenSleep")) $("btnQwenSleep").addEventListener("click", function () { sleepQwen(); });\n' +

    '  restoreStoredModels();\n' +
    '  $("perLegToggle").addEventListener("change", renderChrome);\n' +
    '  $("saveDriveToggle").addEventListener("change", function () {\n' +
    '    $("saveDriveFields").classList.toggle("hidden", !$("saveDriveToggle").checked);\n' +
    '  });\n' +
    '  $("composer").addEventListener("input", scheduleShape);\n' +
    '  $("composer").addEventListener("input", function () {\n' +
    '    state.videoPromptSource = "composer";\n' +
    '    syncVideoPromptFromComposer();\n' +
    '  });\n' +
    '  $("btnShapePreview").addEventListener("click", function () {\n' +
    '    var raw = $("composer").value.trim();\n' +
    '    if (raw) requestShape(raw);\n' +
    '  });\n' +
    '  $("btnSendWrapped").addEventListener("click", function () { sendCurrent("wrapped"); });\n' +
    '  $("btnEditWrapped").addEventListener("click", function () {\n' +
    '    if (state.shaped) $("composer").value = state.shaped;\n' +
    '  });\n' +
    '  $("btnSendRaw").addEventListener("click", function () { sendCurrent("raw"); });\n' +
    '  $("btnSendRawAlways").addEventListener("click", function () { sendCurrent("raw"); });\n' +
    '  $("btnClosePreview").addEventListener("click", function () { setPreviewOpen(false); });\n' +
    '  $("btnEnableGemGrokSend").addEventListener("click", function () {\n' +
    '    if (state.legs.indexOf("gemini") === -1) state.legs = state.legs.concat(["gemini"]);\n' +
    '    if (state.legs.indexOf("grok") === -1) state.legs = state.legs.concat(["grok"]);\n' +
    '    renderChrome();\n' +
    '    sendCurrent("auto");\n' +
    '  });\n' +
    '  $("btnSend").addEventListener("click", function () {\n' +
    '    if (state.sendInFlight) return;\n' +
    '    if (state.route === "cr") { sendCr(); return; }\n' +
    '    if (state.route === "drive") { sendDrive(); return; }\n' +
    '    sendCurrent("auto");\n' +
    '  });\n' +
    '  if ($("btnNewChat")) $("btnNewChat").addEventListener("click", function () { startNewChat(); });\n' +
    '  $("btnSendCr").addEventListener("click", function () { sendCr(); });\n' +
    '  $("btnSendDrive").addEventListener("click", function () { sendDrive(); });\n' +
    '  $("btnJiraRefresh").addEventListener("click", function () { refreshJiraBoard(); });\n' +
    '  $("btnJiraNew").addEventListener("click", function () {\n' +
    '    $("jiraCreateSheet").classList.toggle("hidden");\n' +
    '  });\n' +
    '  $("btnJiraCreate").addEventListener("click", async function () {\n' +
    '    $("jiraBoardStatus").textContent = "Creating GW ticket.";\n' +
    '    var r = await postJson("/v1/jira/issues", {\n' +
    '      projectKey: "AR",\n' +
    '      summary: $("jiraNewSummary").value.trim(),\n' +
    '      description: $("jiraNewDescription").value,\n' +
    '      issueType: "Task"\n' +
    '    }, true);\n' +
    '    if (!r.ok) {\n' +
    '      $("jiraBoardStatus").textContent = jiraErrorText(r.json && r.json.error) || "Could not create ticket.";\n' +
    '      return;\n' +
    '    }\n' +
    '    $("jiraNewSummary").value = "";\n' +
    '    $("jiraNewDescription").value = "";\n' +
    '    $("jiraCreateSheet").classList.add("hidden");\n' +
    '    await refreshJiraBoard();\n' +
    '  });\n' +
    '  $("btnJiraBack").addEventListener("click", function () {\n' +
    '    state.jiraIssueKey = "";\n' +
    '    state.jiraIssue = null;\n' +
    '    state.jiraGemPreview = null;\n' +
    '    $("jiraGemCard").classList.add("hidden");\n' +
    '    applySurface();\n' +
    '    refreshJiraBoard();\n' +
    '  });\n' +
    '  $("btnGemAudit").addEventListener("click", async function () {\n' +
    '    $("jiraTicketStatus").textContent = "Running Gem audit preview.";\n' +
    '    var r = await postJson("/v1/jira/issues/" + encodeURIComponent(state.jiraIssueKey) + "/gem-review", {\n' +
    '      postToJira: false,\n' +
    '      supplementaryContext: $("jiraGemNotes").value.trim(),\n' +
    '      codeOrDiffSnippet: $("jiraGemNotes").value.trim()\n' +
    '    }, true);\n' +
    '    if (!r.ok) {\n' +
    '      $("jiraTicketStatus").textContent = (r.json && r.json.error) || "Gem audit failed.";\n' +
    '      return;\n' +
    '    }\n' +
    '    state.jiraGemPreview = r.json;\n' +
    '    $("jiraGemCard").classList.remove("hidden");\n' +
    '    $("jiraGemVerdict").textContent = "Gem verdict: " + (r.json.verdict || "");\n' +
    '    $("jiraGemBody").textContent = r.json.commentText || "";\n' +
    '    $("btnGemPost").classList.remove("hidden");\n' +
    '    $("jiraTicketStatus").textContent = "Gem preview ready.";\n' +
    '  });\n' +
    '  $("btnGemPost").addEventListener("click", async function () {\n' +
    '    $("jiraTicketStatus").textContent = "Posting Gem verdict.";\n' +
    '    var r;\n' +
    '    if (state.jiraGemPreview && state.jiraGemPreview.commentText) {\n' +
    '      r = await postJson("/v1/jira/issues/" + encodeURIComponent(state.jiraIssueKey) + "/comment", {\n' +
    '        comment: state.jiraGemPreview.commentText\n' +
    '      }, true);\n' +
    '    } else {\n' +
    '      r = await postJson("/v1/jira/issues/" + encodeURIComponent(state.jiraIssueKey) + "/gem-review", {\n' +
    '        postToJira: true,\n' +
    '        supplementaryContext: $("jiraGemNotes").value.trim(),\n' +
    '        codeOrDiffSnippet: $("jiraGemNotes").value.trim()\n' +
    '      }, true);\n' +
    '    }\n' +
    '    if (!r.ok) {\n' +
    '      $("jiraTicketStatus").textContent = (r.json && r.json.error) || "Could not post Gem verdict.";\n' +
    '      return;\n' +
    '    }\n' +
    '    $("jiraTicketStatus").textContent = "Gem verdict posted to " + state.jiraIssueKey + ".";\n' +
    '    await openJiraTicket(state.jiraIssueKey);\n' +
    '  });\n' +
    '  $("btnLoadCrGate").addEventListener("click", function () {\n' +
    '    var issue = state.jiraIssue || {};\n' +
    '    state.surface = "console";\n' +
    '    state.mode = "DEV";\n' +
    '    state.route = "cr";\n' +
    '    $("crText").value = (issue.key || state.jiraIssueKey) + ": " + (issue.summary || "");\n' +
    '    $("crReq").value = issue.description || "";\n' +
    '    applyModeDefaults();\n' +
    '    setStatus("Loaded " + (issue.key || state.jiraIssueKey) + " into the CR Gate.");\n' +
    '  });\n' +
    '  $("btnJiraComment").addEventListener("click", async function () {\n' +
    '    var text = $("jiraQuickComment").value.trim();\n' +
    '    if (!text) {\n' +
    '      $("jiraTicketStatus").textContent = "Write a comment first.";\n' +
    '      return;\n' +
    '    }\n' +
    '    var r = await postJson("/v1/jira/issues/" + encodeURIComponent(state.jiraIssueKey) + "/comment", {\n' +
    '      comment: "[SK • /ARC01] " + text\n' +
    '    }, true);\n' +
    '    if (!r.ok) {\n' +
    '      $("jiraTicketStatus").textContent = (r.json && r.json.error) || "Comment failed.";\n' +
    '      return;\n' +
    '    }\n' +
    '    $("jiraQuickComment").value = "";\n' +
    '    await openJiraTicket(state.jiraIssueKey);\n' +
    '  });\n' +
    '  setInterval(function () {\n' +
    '    markStale();\n' +
    '    if ($("consoleMain").classList.contains("hidden")) return;\n' +
    '    probeHealth().then(function (h) { if (h) renderHealth(h); }).catch(function () {\n' +
    '      $("connCaption").textContent = "Connection: Reconnecting";\n' +
    '    });\n' +
    '  }, 15000);\n' +
    '  boot();\n' +
    '})();\n' +
    '</script>\n' +
    '</body>\n' +
    '</html>\n';
}

module.exports = {
  CONSOLE_CSP: CONSOLE_CSP,
  CONSOLE_THEME: CONSOLE_THEME,
  consoleSecurityHeaders: consoleSecurityHeaders,
  shouldBypassShaper: shouldBypassShaper,
  defaultShaperEnabled: defaultShaperEnabled,
  shouldShowWriterSwitchingBanner: shouldShowWriterSwitchingBanner,
  writerUsedCloudFallback: writerUsedCloudFallback,
  writerStatusLabel: writerStatusLabel,
  writerWriteButtonLabel: writerWriteButtonLabel,
  writerResultBadge: writerResultBadge,
  writerIntensityLevel: writerIntensityLevel,
  writerFriendlyError: writerFriendlyError,
  writerIsAwake: writerIsAwake,
  writerIsWaking: writerIsWaking,
  escapeHtml: escapeHtml,
  renderSafeMarkdown: renderSafeMarkdown,
  answerProviderLabel: answerProviderLabel,
  qwenCircuitCaption: qwenCircuitCaption,
  qwenWakeFailureText: qwenWakeFailureText,
  buildManifest: buildManifest,
  buildConsoleHtml: buildConsoleHtml
};
