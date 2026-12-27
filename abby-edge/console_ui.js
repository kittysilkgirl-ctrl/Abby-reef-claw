'use strict';

const CONSOLE_CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'";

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
  return m === 'IMAGE' || m === 'IMAGE / VIDEO' || r === 'images' || r === '/v1/images/grok';
}

function defaultShaperEnabled(mode, route) {
  if (shouldBypassShaper(mode, route)) return false;
  return String(mode || '').toUpperCase() !== 'CHAT';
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
    '<meta name="apple-mobile-web-app-capable" content="yes">\n' +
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
    '.status{min-height:24px;color:var(--muted)}\n' +
    '.pill[aria-pressed="true"],.leg[aria-pressed="true"]{border-color:var(--cyan);color:var(--cyan)}\n' +
    '.primary{background:#1C3340;border-color:#2E5A66;color:var(--cyan)}\n' +
    '.danger{border-color:#6A3A3A;color:var(--bad)}\n' +
    'label{display:flex;flex-direction:column;gap:6px;font-size:14px;color:var(--muted)}\n' +
    'input,select,textarea{width:100%;min-height:var(--tap);background:#0F1520;border:1px solid var(--line);border-radius:12px;padding:10px 12px}\n' +
    'textarea{min-height:120px;resize:vertical}\n' +
    '.hidden{display:none !important}\n' +
    '.turn{border-top:1px solid var(--line);padding-top:10px;display:flex;flex-direction:column;gap:8px}\n' +
    '.caption{min-height:20px;font-size:13px;color:var(--muted)}\n' +
    'pre{white-space:pre-wrap;word-break:break-word;margin:0;font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;color:#D5DEE8}\n' +
    'img.preview{max-width:100%;border-radius:12px;border:1px solid var(--line)}\n' +
    'a{color:var(--cyan)}\n' +
    '@media (prefers-reduced-motion:reduce){*{animation:none !important;transition:none !important}}\n' +
    '</style>\n' +
    '</head>\n' +
    '<body>\n' +
    '<div class="wrap">\n' +
    '<header class="card" id="hdr">\n' +
    '<div class="row"><h1 class="grow">Abby Reef Console</h1><button type="button" id="btnLogout" class="tap">Sign out</button></div>\n' +
    '<p class="caption" id="connCaption">Connection: checking</p>\n' +
    '<p class="caption" id="circuitCaption">Qwen circuit: unknown</p>\n' +
    '<p class="caption" id="poolCaption">In flight: unknown</p>\n' +
    '<p class="status" id="liveStatus" role="status">Waiting for a paired session.</p>\n' +
    '</header>\n' +
    '<section class="card hidden" id="unlockSheet">\n' +
    '<h2>Unlock this phone</h2>\n' +
    '<p class="muted">Paste the edge token once. It is exchanged for a 30-day HttpOnly cookie and is never stored in the page.</p>\n' +
    '<label>Edge token<input id="tokenField" type="password" autocomplete="off" spellcheck="false"></label>\n' +
    '<button type="button" class="primary" id="btnUnlock">Unlock console</button>\n' +
    '<p class="status" id="unlockStatus"></p>\n' +
    '</section>\n' +
    '<main class="hidden" id="consoleMain">\n' +
    '<section class="card">\n' +
    '<h2>Mode</h2>\n' +
    '<div class="row" id="modePills"></div>\n' +
    '<h2>Route and engine</h2>\n' +
    '<div class="row" id="routePills"></div>\n' +
    '</section>\n' +
    '<section class="card hidden" id="fanoutCard">\n' +
    '<h2>Fan-out legs</h2>\n' +
    '<div class="row" id="legPills"></div>\n' +
    '<div class="row" id="presetPills"></div>\n' +
    '<button type="button" id="btnDrawer">Routing options</button>\n' +
    '<div class="hidden" id="optionsDrawer">\n' +
    '<label>Cloud max tokens (64 to 8192, blank leaves the server default)<input id="maxTokens" type="number" min="64" max="8192" inputmode="numeric"></label>\n' +
    '<label class="row"><input id="qwenUnconstrained" type="checkbox" checked style="width:auto;min-width:24px;min-height:24px"> Leave local Colab Qwen unconstrained</label>\n' +
    '<label>Reef subjects (comma separated)<input id="subjects" type="text" autocomplete="off"></label>\n' +
    '<div id="browserFields" class="hidden">\n' +
    '<label>Browser start URL<input id="startUrl" type="url" value="https://example.com"></label>\n' +
    '<label>Browser goal (optional)<input id="browserGoal" type="text"></label>\n' +
    '</div>\n' +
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
    '<label>Qwen max tokens (blank leaves vLLM unconstrained)<input id="crQwenTokens" type="number" min="256" max="65536"></label>\n' +
    '<label class="row"><input id="crRepair" type="checkbox" checked style="width:auto;min-width:24px;min-height:24px"> Auto-repair on Stage 3 audit fail</label>\n' +
    '<label>Reef subjects (comma separated)<input id="crSubjects" type="text"></label>\n' +
    '<label class="row"><input id="crSaveToggle" type="checkbox" style="width:auto;min-width:24px;min-height:24px"> Save passed artefact to Drive</label>\n' +
    '<label>Drive relative path<input id="crDrivePath" type="text"></label>\n' +
    '<button type="button" class="primary" id="btnSendCr">Run CR workflow</button>\n' +
    '</section>\n' +
    '<section class="card hidden" id="imageCard">\n' +
    '<h2>Grok image</h2>\n' +
    '<p class="muted">Visual prompts go to xAI untouched. The request shaper is hard-bypassed on this route.</p>\n' +
    '<label>Aspect ratio<select id="imgAspect"><option value="1:1">1:1</option><option value="16:9">16:9</option><option value="9:16">9:16</option><option value="4:3">4:3</option><option value="3:4">3:4</option></select></label>\n' +
    '<label class="row"><input id="imgSaveToggle" type="checkbox" style="width:auto;min-width:24px;min-height:24px"> Save rendered asset to Drive</label>\n' +
    '<label>Drive relative path<input id="imgDrivePath" type="text"></label>\n' +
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
    '<label>Request<textarea id="composer" maxlength="8000"></textarea></label>\n' +
    '<div class="row" id="shaperBar">\n' +
    '<label class="row grow"><input id="autoShape" type="checkbox" style="width:auto;min-width:24px;min-height:24px"> Auto-shape</label>\n' +
    '<button type="button" id="btnShapePreview">Shape Preview</button>\n' +
    '</div>\n' +
    '<p class="caption" id="shaperCaption">Shaper idle.</p>\n' +
    '<div class="card hidden" id="shapePreview">\n' +
    '<h3>Shaped request preview</h3>\n' +
    '<pre id="shapeText"></pre>\n' +
    '<div class="row">\n' +
    '<button type="button" class="primary" id="btnSendWrapped">Send Wrapped</button>\n' +
    '<button type="button" id="btnEditWrapped">Edit Wrapped</button>\n' +
    '<button type="button" id="btnSendRaw">Send Raw</button>\n' +
    '</div>\n' +
    '</div>\n' +
    '<div class="row">\n' +
    '<button type="button" class="primary grow" id="btnSend">Send</button>\n' +
    '<button type="button" id="btnSendRawAlways">Send Raw</button>\n' +
    '</div>\n' +
    '<p class="status" id="sendStatus"></p>\n' +
    '</section>\n' +
    '<section class="card" id="ledgerCard">\n' +
    '<h2>Turns</h2>\n' +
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
    '    shaped: "",\n' +
    '    shapeTimer: null,\n' +
    '    sse: null,\n' +
    '    lastHealthAt: 0,\n' +
    '    stickyIds: null\n' +
    '  };\n' +
    '  var MODES = ["CHAT", "DEV", "DOCS", "RESEARCH", "IMAGE / VIDEO"];\n' +
    '  var ROUTES = [\n' +
    '    { id: "query", label: "Abby /query" },\n' +
    '    { id: "fanout", label: "Fan-out /fanout" },\n' +
    '    { id: "cr", label: "CR workflow" },\n' +
    '    { id: "images", label: "Grok image" },\n' +
    '    { id: "drive", label: "Drive upload" }\n' +
    '  ];\n' +
    '  var LEGS = ["qwen", "gemini", "grok", "browser"];\n' +
    '  var PRESETS = [\n' +
    '    { label: "All 4 Legs", legs: ["qwen", "gemini", "grok", "browser"] },\n' +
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
    '    return state.mode === "IMAGE / VIDEO" || state.route === "images";\n' +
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
    '  }\n' +
    '  function showConsole() {\n' +
    '    $("unlockSheet").classList.add("hidden");\n' +
    '    $("consoleMain").classList.remove("hidden");\n' +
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
    '  function renderHealth(h) {\n' +
    '    state.lastHealthAt = Date.now();\n' +
    '    $("connCaption").textContent = "Connection: Connected";\n' +
    '    var open = h && h.qwenCircuit && h.qwenCircuit.open;\n' +
    '    $("circuitCaption").textContent = "Qwen circuit: " + (open ? "open" : "closed");\n' +
    '    var pools = (h && h.pools) || {};\n' +
    '    $("poolCaption").textContent = "In flight: " + String(pools.inFlight == null ? "?" : pools.inFlight);\n' +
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
    '    state.sse.addEventListener("reef.turn.committed", function (ev) {\n' +
    '      var data = {};\n' +
    '      try { data = JSON.parse(ev.data); } catch (e) {}\n' +
    '      setStatus("Reef turn committed. History 8812 then cache 8811. historyId " + (data.historyId || ""));\n' +
    '    });\n' +
    '    state.sse.addEventListener("drive.asset.saved", function (ev) {\n' +
    '      var data = {};\n' +
    '      try { data = JSON.parse(ev.data); } catch (e) {}\n' +
    '      setStatus("Drive asset saved: " + (data.relativePath || data.driveUri || ""));\n' +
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
    '    if (state.mode === "IMAGE / VIDEO") state.route = "images";\n' +
    '    if (state.mode === "DEV") state.legs = ["qwen"];\n' +
    '    if (state.mode === "DOCS") state.legs = ["gemini"];\n' +
    '    if (state.mode === "RESEARCH") state.legs = ["grok", "browser"];\n' +
    '    $("autoShape").checked = defaultShaperOn();\n' +
    '    $("autoShape").disabled = shouldBypassShaper();\n' +
    '    $("btnShapePreview").disabled = shouldBypassShaper();\n' +
    '    $("shaperCaption").textContent = shouldBypassShaper()\n' +
    '      ? "Shaper hard-bypassed for Grok image prompts."\n' +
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
    '  function renderChrome() {\n' +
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
    '        if (r.id === "images") state.mode = "IMAGE / VIDEO";\n' +
    '        $("autoShape").checked = defaultShaperOn();\n' +
    '        $("autoShape").disabled = shouldBypassShaper();\n' +
    '        $("btnShapePreview").disabled = shouldBypassShaper();\n' +
    '        renderChrome();\n' +
    '      }));\n' +
    '    });\n' +
    '    $("fanoutCard").classList.toggle("hidden", state.route !== "fanout");\n' +
    '    $("crCard").classList.toggle("hidden", state.route !== "cr");\n' +
    '    $("imageCard").classList.toggle("hidden", state.route !== "images");\n' +
    '    $("driveCard").classList.toggle("hidden", state.route !== "drive");\n' +
    '    $("composerCard").classList.toggle("hidden", state.route === "drive" || state.route === "cr");\n' +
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
    '      presetHost.appendChild(pill(p.label, false, function () { state.legs = p.legs.slice(); renderChrome(); }));\n' +
    '    });\n' +
    '    $("browserFields").classList.toggle("hidden", state.legs.indexOf("browser") === -1);\n' +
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
    '  function addTurn(title, body, meta) {\n' +
    '    var card = document.createElement("article");\n' +
    '    card.className = "turn";\n' +
    '    var h = document.createElement("h3");\n' +
    '    h.textContent = title;\n' +
    '    var pre = document.createElement("pre");\n' +
    '    pre.textContent = body;\n' +
    '    card.appendChild(h);\n' +
    '    card.appendChild(pre);\n' +
    '    if (meta && meta.imageUrl) {\n' +
    '      var img = document.createElement("img");\n' +
    '      img.className = "preview";\n' +
    '      img.alt = "Rendered image preview";\n' +
    '      img.src = meta.imageUrl;\n' +
    '      card.appendChild(img);\n' +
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
    '    $("shaperCaption").textContent = "Shaping request.";\n' +
    '    var result = await postJson("/v1/shape", { rawInput: raw }, false);\n' +
    '    if (!result.ok) {\n' +
    '      $("shaperCaption").textContent = "Shaper unavailable. Raw text is unchanged.";\n' +
    '      return raw;\n' +
    '    }\n' +
    '    state.shaped = String((result.json && result.json.shaped) || raw);\n' +
    '    $("shapeText").textContent = state.shaped;\n' +
    '    $("shapePreview").classList.remove("hidden");\n' +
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
    '  async function sendCurrent(kind) {\n' +
    '    var raw = $("composer").value.trim();\n' +
    '    var text = raw;\n' +
    '    if (kind === "wrapped") text = state.shaped || raw;\n' +
    '    if (kind === "auto" && !shouldBypassShaper() && $("autoShape").checked && state.shaped) text = state.shaped;\n' +
    '    if (shouldBypassShaper()) text = raw;\n' +
    '    $("sendStatus").textContent = "Sending.";\n' +
    '    var t0 = Date.now();\n' +
    '    try {\n' +
    '      if (state.route === "query") {\n' +
    '        var q = await postJson("/query", { query: text, subjects: parseSubjects($("subjects").value) }, true);\n' +
    '        addTurn("Abby reply", (q.json && q.json.reply) || JSON.stringify(q.json), {\n' +
    '          correlationId: q.headers["X-Correlation-Id"],\n' +
    '          clientRequestId: q.headers["X-Client-Request-Id"],\n' +
    '          historyId: q.json && q.json.reef && q.json.reef.historyId,\n' +
    '          fallbackUsed: q.json && q.json.fallbackUsed,\n' +
    '          subjectCount: q.json && q.json.reef && q.json.reef.subjectCount,\n' +
    '          latencyMs: Date.now() - t0,\n' +
    '          response: q.json\n' +
    '        });\n' +
    '      } else if (state.route === "fanout") {\n' +
    '        var branches = {};\n' +
    '        state.legs.forEach(function (leg) {\n' +
    '          var spec = { prompt: text };\n' +
    '          var ov = $("legPrompt_" + leg);\n' +
    '          if ($("perLegToggle").checked && ov && ov.value.trim()) spec.prompt = ov.value.trim();\n' +
    '          if (leg === "browser") {\n' +
    '            spec.start_url = $("startUrl").value.trim() || "https://example.com";\n' +
    '            if ($("browserGoal").value.trim()) spec.goal = $("browserGoal").value.trim();\n' +
    '          }\n' +
    '          if (leg === "qwen" && $("qwenUnconstrained").checked) spec.maxTokens = null;\n' +
    '          branches[leg] = spec;\n' +
    '        });\n' +
    '        var body = {\n' +
    '          query: text,\n' +
    '          legs: state.legs.slice(),\n' +
    '          branches: branches,\n' +
    '          subjects: parseSubjects($("subjects").value)\n' +
    '        };\n' +
    '        if ($("maxTokens").value) body.maxTokens = Number($("maxTokens").value);\n' +
    '        if ($("saveDriveToggle").checked) body.saveToDrive = saveDriveSpec("drivePath", "driveMime", "driveLeg");\n' +
    '        var f = await postJson("/fanout", body, true);\n' +
    '        var lines = ((f.json && f.json.branches) || []).map(function (b) {\n' +
    '          return b.leg + " · " + b.status + " · " + b.durationMs + " ms\\n" + (b.ok ? b.reply : b.error);\n' +
    '        }).join("\\n\\n");\n' +
    '        addTurn("Fan-out branches", lines || JSON.stringify(f.json), {\n' +
    '          correlationId: f.headers["X-Correlation-Id"],\n' +
    '          clientRequestId: f.headers["X-Client-Request-Id"],\n' +
    '          historyId: f.json && f.json.reef && f.json.reef.historyId,\n' +
    '          latencyMs: Date.now() - t0,\n' +
    '          driveUri: f.json && f.json.driveAsset && f.json.driveAsset.driveUri,\n' +
    '          response: f.json\n' +
    '        });\n' +
    '      } else if (state.route === "images") {\n' +
    '        var imgBody = { prompt: raw, aspectRatio: $("imgAspect").value, subjects: parseSubjects($("subjects").value) };\n' +
    '        if ($("imgSaveToggle").checked && $("imgDrivePath").value.trim()) {\n' +
    '          imgBody.saveToDrive = { relativePath: $("imgDrivePath").value.trim(), mimeType: "image/jpeg" };\n' +
    '        }\n' +
    '        var im = await postJson("/v1/images/grok", imgBody, true);\n' +
    '        addTurn("Grok image", (im.json && (im.json.url || im.json.error)) || JSON.stringify(im.json), {\n' +
    '          correlationId: im.headers["X-Correlation-Id"],\n' +
    '          clientRequestId: im.headers["X-Client-Request-Id"],\n' +
    '          historyId: im.json && im.json.reef && im.json.reef.historyId,\n' +
    '          latencyMs: Date.now() - t0,\n' +
    '          imageUrl: im.json && im.json.url,\n' +
    '          driveUri: im.json && im.json.driveAsset && im.json.driveAsset.driveUri,\n' +
    '          response: im.json\n' +
    '        });\n' +
    '      }\n' +
    '      $("sendStatus").textContent = "Turn finished.";\n' +
    '    } catch (err) {\n' +
    '      $("sendStatus").textContent = "The request outcome is unknown. A retry will reuse the same request identifiers.";\n' +
    '    }\n' +
    '  }\n' +
    '  async function sendCr() {\n' +
    '    $("sendStatus").textContent = "Running CR workflow.";\n' +
    '    var t0 = Date.now();\n' +
    '    var body = {\n' +
    '      cr: $("crText").value,\n' +
    '      requirement: $("crReq").value,\n' +
    '      repair: $("crRepair").checked,\n' +
    '      subjects: parseSubjects($("crSubjects").value)\n' +
    '    };\n' +
    '    if ($("crQwenTokens").value) body.qwenMaxTokens = Number($("crQwenTokens").value);\n' +
    '    if ($("crSaveToggle").checked && $("crDrivePath").value.trim()) {\n' +
    '      body.saveToDrive = { relativePath: $("crDrivePath").value.trim(), mimeType: "text/plain" };\n' +
    '    }\n' +
    '    var r = await postJson("/v1/workflows/cr", body, true);\n' +
    '    var j = r.json || {};\n' +
    '    var summary = "workflowStatus: " + (j.workflowStatus || r.status) + "\\nrepairUsed: " + String(j.repairUsed);\n' +
    '    addTurn("CR workflow", summary, {\n' +
    '      correlationId: r.headers["X-Correlation-Id"],\n' +
    '      clientRequestId: r.headers["X-Client-Request-Id"],\n' +
    '      historyId: j.reef && j.reef.historyId,\n' +
    '      latencyMs: Date.now() - t0,\n' +
    '      driveUri: j.driveAsset && j.driveAsset.driveUri,\n' +
    '      response: j\n' +
    '    });\n' +
    '    $("sendStatus").textContent = "CR workflow finished.";\n' +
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
    '  async function bootUnlocked() {\n' +
    '    showConsole();\n' +
    '    applyModeDefaults();\n' +
    '    try {\n' +
    '      var h = await probeHealth();\n' +
    '      if (!h) { showUnlock("Session expired. Paste the edge token again."); return; }\n' +
    '      renderHealth(h);\n' +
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
    '  $("perLegToggle").addEventListener("change", renderChrome);\n' +
    '  $("saveDriveToggle").addEventListener("change", function () {\n' +
    '    $("saveDriveFields").classList.toggle("hidden", !$("saveDriveToggle").checked);\n' +
    '  });\n' +
    '  $("composer").addEventListener("input", scheduleShape);\n' +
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
    '  $("btnSend").addEventListener("click", function () {\n' +
    '    if (state.route === "cr") { sendCr(); return; }\n' +
    '    if (state.route === "drive") { sendDrive(); return; }\n' +
    '    sendCurrent("auto");\n' +
    '  });\n' +
    '  $("btnSendCr").addEventListener("click", function () { sendCr(); });\n' +
    '  $("btnSendDrive").addEventListener("click", function () { sendDrive(); });\n' +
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
  buildManifest: buildManifest,
  buildConsoleHtml: buildConsoleHtml
};
