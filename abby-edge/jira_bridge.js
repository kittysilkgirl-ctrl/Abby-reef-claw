'use strict';

const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{1,15}-[0-9]{1,7}$/;
const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{1,15}$/;
const JIRA_BASE_RE = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/i;
const LIST_FIELDS = ['summary', 'status', 'issuetype', 'priority', 'assignee', 'labels', 'updated', 'created'];
const ISSUE_FIELDS = ['summary', 'status', 'issuetype', 'priority', 'assignee', 'labels', 'description', 'comment', 'updated', 'created'];
const STATUS_CATEGORIES = {
  'to do': 'To Do',
  'in progress': 'In Progress',
  'done': 'Done'
};

function JiraBridgeError(httpStatus, errorCode, detail) {
  const err = new Error(errorCode);
  err.name = 'JiraBridgeError';
  err.httpStatus = httpStatus;
  err.errorCode = errorCode;
  if (detail) err.detail = String(detail).slice(0, 180);
  return err;
}

function clampInt(raw, fallback, minVal, maxVal) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.trunc(n);
  if (rounded < minVal) return minVal;
  if (rounded > maxVal) return maxVal;
  return rounded;
}

function validateJiraBaseUrl(raw) {
  const stripped = String(raw || '').trim().replace(/\/+$/, '');
  if (!stripped) return { ok: true, empty: true, url: '' };
  if (/^http:\/\//i.test(stripped)) {
    return { ok: false, error: 'jira_base_url_invalid', reason: 'cleartext_http_rejected' };
  }
  if (!JIRA_BASE_RE.test(stripped)) {
    return { ok: false, error: 'jira_base_url_invalid', reason: 'non_atlassian_host_rejected' };
  }
  return { ok: true, empty: false, url: stripped };
}

const PROJECT_ALIASES = { GW: 'AR' };

function canonicalProjectKey(raw) {
  const key = String(raw || '').trim().toUpperCase();
  return PROJECT_ALIASES[key] || key;
}

function canonicalIssueKey(raw) {
  const parsed = parseIssueKey(raw);
  if (!parsed.ok) return parsed;
  const projectKey = canonicalProjectKey(parsed.projectKey);
  const number = parsed.issueKey.split('-')[1];
  return { ok: true, issueKey: projectKey + '-' + number, projectKey: projectKey, aliasedFrom: parsed.issueKey };
}

function parseAllowedProjects(raw) {
  const src = String(raw == null || raw === '' ? 'AR' : raw);
  const out = [];
  src.split(',').forEach(function (part) {
    const key = canonicalProjectKey(part);
    if (!key) return;
    if (!PROJECT_KEY_RE.test(key)) return;
    if (out.indexOf(key) === -1) out.push(key);
  });
  return out.length ? out : ['AR'];
}

function parseIssueKey(raw) {
  const key = String(raw || '').trim().toUpperCase();
  if (!ISSUE_KEY_RE.test(key)) {
    return { ok: false, error: 'jira_issue_key_invalid' };
  }
  const projectKey = key.split('-')[0];
  return { ok: true, issueKey: key, projectKey: projectKey };
}

function projectIsAllowed(projectKey, allowedProjects) {
  const allowed = parseAllowedProjects(Array.isArray(allowedProjects) ? allowedProjects.join(',') : allowedProjects);
  return allowed.indexOf(canonicalProjectKey(projectKey)) !== -1;
}

function adfContainsTable(node) {
  if (!node || typeof node !== 'object') return false;
  const t = String(node.type || '');
  if (t === 'table' || t === 'tableRow' || t === 'tableCell' || t === 'tableHeader') return true;
  const kids = Array.isArray(node.content) ? node.content : [];
  for (let i = 0; i < kids.length; i += 1) {
    if (adfContainsTable(kids[i])) return true;
  }
  return false;
}

function textNode(text) {
  return { type: 'text', text: String(text == null ? '' : text) };
}

function paragraphNode(text) {
  const value = String(text == null ? '' : text);
  return {
    type: 'paragraph',
    content: value ? [textNode(value)] : []
  };
}

function headingNode(level, text) {
  return {
    type: 'heading',
    attrs: { level: clampInt(level, 3, 1, 6) },
    content: [textNode(text)]
  };
}

function bulletItem(text) {
  return {
    type: 'listItem',
    content: [paragraphNode(text)]
  };
}

function codeBlockNode(language, text) {
  const node = {
    type: 'codeBlock',
    content: [textNode(text)]
  };
  if (language) node.attrs = { language: String(language).slice(0, 32) };
  return node;
}

function looksLikeMarkdownTableLine(line) {
  const s = String(line || '').trim();
  if (!s) return false;
  if (s.charAt(0) === '|' && s.indexOf('|', 1) !== -1) return true;
  return /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(s);
}

function textToAdfDoc(text) {
  const raw = String(text == null ? '' : text).replace(/\r\n/g, '\n');
  const lines = raw.split('\n');
  const content = [];
  let i = 0;
  let bulletBuf = [];

  function flushBullets() {
    if (!bulletBuf.length) return;
    content.push({
      type: 'bulletList',
      content: bulletBuf.map(bulletItem)
    });
    bulletBuf = [];
  }

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.indexOf('```') === 0) {
      flushBullets();
      const language = trimmed.slice(3).trim();
      i += 1;
      const codeLines = [];
      while (i < lines.length && lines[i].trim().indexOf('```') !== 0) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && lines[i].trim().indexOf('```') === 0) i += 1;
      content.push(codeBlockNode(language, codeLines.join('\n')));
      continue;
    }

    if (/^###\s+/.test(trimmed)) {
      flushBullets();
      content.push(headingNode(3, trimmed.replace(/^###\s+/, '')));
      i += 1;
      continue;
    }
    if (/^##\s+/.test(trimmed)) {
      flushBullets();
      content.push(headingNode(2, trimmed.replace(/^##\s+/, '')));
      i += 1;
      continue;
    }
    if (/^#\s+/.test(trimmed)) {
      flushBullets();
      content.push(headingNode(1, trimmed.replace(/^#\s+/, '')));
      i += 1;
      continue;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      bulletBuf.push(trimmed.replace(/^[-*]\s+/, ''));
      i += 1;
      continue;
    }

    flushBullets();
    if (!trimmed) {
      i += 1;
      continue;
    }

    if (looksLikeMarkdownTableLine(trimmed)) {
      content.push(paragraphNode(trimmed.replace(/\|/g, ' ').replace(/\s+/g, ' ').trim()));
      i += 1;
      continue;
    }

    const para = [trimmed];
    i += 1;
    while (i < lines.length) {
      const next = lines[i];
      const nextTrim = next.trim();
      if (!nextTrim) break;
      if (nextTrim.indexOf('```') === 0) break;
      if (/^#{1,3}\s+/.test(nextTrim)) break;
      if (/^[-*]\s+/.test(nextTrim)) break;
      para.push(nextTrim);
      i += 1;
    }
    content.push(paragraphNode(para.join(' ')));
  }
  flushBullets();
  if (!content.length) content.push(paragraphNode(''));
  const doc = { version: 1, type: 'doc', content: content };
  if (adfContainsTable(doc)) {
    throw JiraBridgeError(500, 'jira_adf_table_forbidden');
  }
  return doc;
}

function flattenInline(nodes) {
  if (!Array.isArray(nodes)) return '';
  return nodes.map(function (n) {
    if (!n || typeof n !== 'object') return '';
    if (n.type === 'text') return String(n.text || '');
    if (n.type === 'hardBreak') return '\n';
    if (n.type === 'mention') return String((n.attrs && (n.attrs.text || n.attrs.id)) || '');
    if (n.type === 'emoji') return String((n.attrs && (n.attrs.shortName || n.attrs.text)) || '');
    if (n.type === 'inlineCard') return String((n.attrs && n.attrs.url) || '');
    if (Array.isArray(n.content)) return flattenInline(n.content);
    return '';
  }).join('');
}

function adfToPlainText(node) {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (typeof node !== 'object') return String(node);

  const type = String(node.type || '');
  if (type === 'text') return String(node.text || '');
  if (type === 'hardBreak') return '\n';
  if (type === 'doc') {
    return (Array.isArray(node.content) ? node.content : []).map(adfToPlainText).filter(function (s, idx, arr) {
      return s !== '' || idx < arr.length - 1;
    }).join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  if (type === 'paragraph') return flattenInline(node.content);
  if (type === 'heading') {
    const level = clampInt(node.attrs && node.attrs.level, 3, 1, 6);
    const marks = level === 1 ? '# ' : (level === 2 ? '## ' : '### ');
    return marks + flattenInline(node.content);
  }
  if (type === 'bulletList' || type === 'orderedList') {
    return (Array.isArray(node.content) ? node.content : []).map(function (item, idx) {
      const body = adfToPlainText(item).replace(/^\s+/, '');
      const prefix = type === 'orderedList' ? String(idx + 1) + '. ' : '- ';
      return prefix + body;
    }).join('\n');
  }
  if (type === 'listItem') {
    return (Array.isArray(node.content) ? node.content : []).map(adfToPlainText).join('\n');
  }
  if (type === 'codeBlock') {
    const lang = (node.attrs && node.attrs.language) ? String(node.attrs.language) : '';
    return '```' + lang + '\n' + flattenInline(node.content) + '\n```';
  }
  if (type === 'blockquote') {
    return (Array.isArray(node.content) ? node.content : []).map(adfToPlainText).join('\n');
  }
  if (type === 'table' || type === 'tableRow' || type === 'tableCell' || type === 'tableHeader') {
    return (Array.isArray(node.content) ? node.content : []).map(adfToPlainText).join(' ');
  }
  if (Array.isArray(node.content)) {
    return node.content.map(adfToPlainText).filter(Boolean).join('\n');
  }
  return '';
}

function summariseIssue(issue) {
  const fields = (issue && issue.fields) || {};
  const status = fields.status || {};
  const assignee = fields.assignee || {};
  return {
    key: String((issue && issue.key) || ''),
    id: String((issue && issue.id) || ''),
    summary: String(fields.summary || ''),
    status: String(status.name || ''),
    statusCategory: String((status.statusCategory && status.statusCategory.name) || ''),
    issueType: String((fields.issuetype && fields.issuetype.name) || ''),
    priority: String((fields.priority && fields.priority.name) || ''),
    assignee: String(assignee.displayName || assignee.emailAddress || ''),
    labels: Array.isArray(fields.labels) ? fields.labels.map(function (x) { return String(x); }) : [],
    updated: String(fields.updated || ''),
    created: String(fields.created || '')
  };
}

function lastComments(fields, limit) {
  const comments = fields && fields.comment && Array.isArray(fields.comment.comments)
    ? fields.comment.comments
    : [];
  const sliced = comments.slice(Math.max(0, comments.length - (limit || 10)));
  return sliced.map(function (c) {
    return {
      id: String((c && c.id) || ''),
      author: String((c && c.author && (c.author.displayName || c.author.emailAddress)) || ''),
      created: String((c && c.created) || ''),
      body: adfToPlainText(c && c.body)
    };
  });
}

function createJiraBridge(opts) {
  const o = opts || {};
  const fetchFn = typeof o.fetchFn === 'function' ? o.fetchFn : fetch;
  const nowFn = typeof o.nowFn === 'function' ? o.nowFn : Date.now;
  const timeoutMs = clampInt(o.timeoutMs, 15000, 1000, 60000);
  const allowedProjects = parseAllowedProjects(
    Array.isArray(o.allowedProjects) ? o.allowedProjects.join(',') : o.allowedProjects
  );
  const baseCheck = validateJiraBaseUrl(o.baseUrl);
  const baseUrl = baseCheck.ok ? baseCheck.url : '';
  const email = String(o.email || '');
  const apiToken = String(o.apiToken || '');
  const configured = Boolean(baseUrl && email && apiToken && baseCheck.ok);

  function assertConfigured() {
    if (!baseCheck.ok) throw JiraBridgeError(400, 'jira_base_url_invalid', baseCheck.reason);
    if (!configured) throw JiraBridgeError(503, 'jira_unconfigured');
  }

  function assertIssueKey(rawKey) {
    const parsed = canonicalIssueKey(rawKey);
    if (!parsed.ok) throw JiraBridgeError(400, parsed.error);
    if (!projectIsAllowed(parsed.projectKey, allowedProjects)) {
      throw JiraBridgeError(403, 'jira_project_forbidden');
    }
    return parsed;
  }

  function assertProjectKey(rawProject) {
    const key = canonicalProjectKey(rawProject || allowedProjects[0] || 'AR');
    if (!PROJECT_KEY_RE.test(key)) throw JiraBridgeError(400, 'jira_project_invalid');
    if (!projectIsAllowed(key, allowedProjects)) throw JiraBridgeError(403, 'jira_project_forbidden');
    return key;
  }

  function authHeader() {
    return 'Basic ' + Buffer.from(email + ':' + apiToken, 'utf8').toString('base64');
  }

  async function jiraRequest(method, path, body) {
    assertConfigured();
    const url = baseUrl + path;
    if (url.indexOf('/rest/api/3/search?') !== -1 || /\/rest\/api\/3\/search$/.test(path)) {
      throw JiraBridgeError(500, 'jira_legacy_search_forbidden');
    }
    const headers = {
      'Authorization': authHeader(),
      'Accept': 'application/json'
    };
    const init = {
      method: method,
      headers: headers,
      signal: AbortSignal.timeout(timeoutMs)
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetchFn(url, init);
    } catch (e) {
      const isTo = Boolean(e && (e.name === 'TimeoutError' || e.name === 'AbortError'));
      throw JiraBridgeError(isTo ? 504 : 502, isTo ? 'jira_timeout' : 'jira_unreachable');
    }
    const rawText = await res.text();
    let parsed = null;
    if (rawText) {
      try { parsed = JSON.parse(rawText); } catch (e) { parsed = null; }
    }
    if (!res.ok) {
      const code = res.status === 404 ? 'jira_issue_not_found' : 'jira_upstream_error';
      throw JiraBridgeError(res.status >= 400 && res.status < 600 ? res.status : 502, code);
    }
    return parsed;
  }

  function buildBoundedJql(projectKey, statusCategory) {
    let jql = 'project = "' + projectKey + '"';
    if (statusCategory) jql += ' AND statusCategory = "' + statusCategory + '"';
    jql += ' ORDER BY updated DESC';
    return jql;
  }

  function normaliseStatusCategory(raw) {
    const s = String(raw || '').trim();
    if (!s || /^all$/i.test(s)) return '';
    const mapped = STATUS_CATEGORIES[s.toLowerCase()];
    if (!mapped) throw JiraBridgeError(400, 'jira_status_category_invalid');
    return mapped;
  }

  async function listIssues(query) {
    const q = query || {};
    const projectKey = assertProjectKey(q.projectKey || q.project);
    const statusCategory = normaliseStatusCategory(q.statusCategory || q.category);
    const maxResults = clampInt(q.limit != null ? q.limit : q.maxResults, 25, 1, 50);
    const payload = {
      jql: buildBoundedJql(projectKey, statusCategory),
      fields: LIST_FIELDS.slice(),
      maxResults: maxResults
    };
    if (q.nextPageToken) payload.nextPageToken = String(q.nextPageToken).slice(0, 512);
    const data = await jiraRequest('POST', '/rest/api/3/search/jql', payload);
    const issues = Array.isArray(data && data.issues) ? data.issues.map(summariseIssue) : [];
    return {
      ok: true,
      projectKey: projectKey,
      jql: payload.jql,
      maxResults: maxResults,
      issues: issues,
      nextPageToken: (data && data.nextPageToken) ? String(data.nextPageToken) : '',
      isLast: data && data.isLast !== undefined ? Boolean(data.isLast) : !((data && data.nextPageToken))
    };
  }

  async function getTransitions(issueKey) {
    const parsed = assertIssueKey(issueKey);
    const data = await jiraRequest('GET', '/rest/api/3/issue/' + encodeURIComponent(parsed.issueKey) + '/transitions');
    const transitions = Array.isArray(data && data.transitions) ? data.transitions.map(function (t) {
      return {
        id: String((t && t.id) || ''),
        name: String((t && t.name) || ''),
        to: String((t && t.to && t.to.name) || '')
      };
    }) : [];
    return { issueKey: parsed.issueKey, transitions: transitions };
  }

  async function getIssue(issueKey, commentLimit) {
    const parsed = assertIssueKey(issueKey);
    const fieldsQs = ISSUE_FIELDS.join(',');
    const issuePath = '/rest/api/3/issue/' + encodeURIComponent(parsed.issueKey) + '?fields=' + encodeURIComponent(fieldsQs);
    const transPath = '/rest/api/3/issue/' + encodeURIComponent(parsed.issueKey) + '/transitions';
    const pair = await Promise.all([
      jiraRequest('GET', issuePath),
      jiraRequest('GET', transPath)
    ]);
    const issue = pair[0] || {};
    const trans = pair[1] || {};
    const fields = issue.fields || {};
    const summary = summariseIssue(issue);
    return Object.assign({}, summary, {
      ok: true,
      description: adfToPlainText(fields.description),
      comments: lastComments(fields, commentLimit || 10),
      transitions: Array.isArray(trans.transitions) ? trans.transitions.map(function (t) {
        return {
          id: String((t && t.id) || ''),
          name: String((t && t.name) || ''),
          to: String((t && t.to && t.to.name) || '')
        };
      }) : []
    });
  }

  async function createIssue(spec) {
    const s = spec || {};
    const projectKey = assertProjectKey(s.projectKey || 'AR');
    const summary = String(s.summary || '').trim();
    if (!summary || summary.length > 255) throw JiraBridgeError(400, 'jira_summary_invalid');
    const issueType = String(s.issueType || 'Task').trim() || 'Task';
    const labels = Array.isArray(s.labels)
      ? s.labels.map(function (x) { return String(x).trim(); }).filter(Boolean).slice(0, 12)
      : [];
    const description = textToAdfDoc(s.description || '');
    const created = await jiraRequest('POST', '/rest/api/3/issue', {
      fields: {
        project: { key: projectKey },
        summary: summary,
        description: description,
        issuetype: { name: issueType },
        labels: labels
      }
    });
    return {
      ok: true,
      key: String((created && created.key) || ''),
      id: String((created && created.id) || ''),
      self: String((created && created.self) || ''),
      projectKey: projectKey,
      summary: summary
    };
  }

  async function addComment(issueKey, text) {
    const parsed = assertIssueKey(issueKey);
    const bodyText = String(text || '').trim();
    if (!bodyText) throw JiraBridgeError(400, 'jira_comment_invalid');
    const adf = textToAdfDoc(bodyText);
    const created = await jiraRequest(
      'POST',
      '/rest/api/3/issue/' + encodeURIComponent(parsed.issueKey) + '/comment',
      { body: adf }
    );
    return {
      ok: true,
      issueKey: parsed.issueKey,
      commentId: String((created && created.id) || ''),
      body: bodyText
    };
  }

  function resolveTransitionId(transitions, raw) {
    const want = String(raw || '').trim();
    if (!want) throw JiraBridgeError(400, 'jira_transition_invalid');
    const list = Array.isArray(transitions) ? transitions : [];
    const exactId = list.find(function (t) { return String(t.id) === want; });
    if (exactId) return exactId;
    const lower = want.toLowerCase();
    const byName = list.find(function (t) {
      return String(t.name || '').toLowerCase() === lower || String(t.to || '').toLowerCase() === lower;
    });
    if (!byName) throw JiraBridgeError(400, 'jira_transition_not_found');
    return byName;
  }

  async function transitionIssue(issueKey, spec) {
    const parsed = assertIssueKey(issueKey);
    const s = spec || {};
    const commentText = typeof s.comment === 'string' ? s.comment.trim() : '';
    let commentResult = null;
    if (commentText) {
      commentResult = await addComment(parsed.issueKey, commentText);
    }
    const live = await getTransitions(parsed.issueKey);
    const resolved = resolveTransitionId(live.transitions, s.transitionId || s.transition || s.transitionTo || s.name);
    await jiraRequest(
      'POST',
      '/rest/api/3/issue/' + encodeURIComponent(parsed.issueKey) + '/transitions',
      { transition: { id: resolved.id } }
    );
    return {
      ok: true,
      issueKey: parsed.issueKey,
      transitionId: resolved.id,
      transitionName: resolved.name,
      to: resolved.to,
      comment: commentResult
    };
  }

  return {
    configured: configured,
    allowedProjects: allowedProjects.slice(),
    baseUrl: baseUrl,
    timeoutMs: timeoutMs,
    nowFn: nowFn,
    isConfigured: function () { return configured; },
    listIssues: listIssues,
    getIssue: getIssue,
    getTransitions: getTransitions,
    createIssue: createIssue,
    addComment: addComment,
    transitionIssue: transitionIssue,
    assertIssueKey: assertIssueKey,
    assertProjectKey: assertProjectKey
  };
}

module.exports = {
  ISSUE_KEY_RE: ISSUE_KEY_RE,
  PROJECT_KEY_RE: PROJECT_KEY_RE,
  LIST_FIELDS: LIST_FIELDS,
  JiraBridgeError: JiraBridgeError,
  validateJiraBaseUrl: validateJiraBaseUrl,
  parseAllowedProjects: parseAllowedProjects,
  parseIssueKey: parseIssueKey,
  canonicalProjectKey: canonicalProjectKey,
  canonicalIssueKey: canonicalIssueKey,
  projectIsAllowed: projectIsAllowed,
  adfContainsTable: adfContainsTable,
  textToAdfDoc: textToAdfDoc,
  adfToPlainText: adfToPlainText,
  createJiraBridge: createJiraBridge,
  clampInt: clampInt
};
