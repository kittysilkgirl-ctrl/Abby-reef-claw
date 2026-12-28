'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { createEdgeApp, validateJiraBaseUrl } = require('./server.js');
const {
  textToAdfDoc,
  adfToPlainText,
  adfContainsTable,
  createJiraBridge,
  parseIssueKey
} = require('./jira_bridge.js');

function listenEphemeral(srv) {
  return new Promise(function (resolve, reject) {
    srv.listen(0, '127.0.0.1', function () {
      resolve(srv.address().port);
    });
    srv.once('error', reject);
  });
}

function closeServer(srv) {
  return new Promise(function (resolve) {
    try { srv.close(function () { resolve(); }); } catch (e) { resolve(); }
  });
}

function cookieValue(setCookie) {
  const m = String(setCookie || '').match(/abby_session=([^;]*)/);
  return m ? m[1] : '';
}

function adfIssue(key, summary) {
  return {
    key: key,
    id: '10001',
    fields: {
      summary: summary,
      status: { name: 'To Do', statusCategory: { name: 'To Do' } },
      issuetype: { name: 'Task' },
      priority: { name: 'Medium' },
      assignee: { displayName: 'SK' },
      labels: ['gw'],
      updated: '2026-12-27T12:00:00.000Z',
      created: '2026-12-27T11:00:00.000Z',
      description: textToAdfDoc('### Scope\nLive GW panel.\n- Keep tokens on claw-vm'),
      comment: {
        comments: [
          { id: '1', author: { displayName: 'SK' }, created: '2026-12-27T11:10:00.000Z', body: textToAdfDoc('First note') },
          { id: '2', author: { displayName: 'Gem' }, created: '2026-12-27T11:20:00.000Z', body: textToAdfDoc('Second note') }
        ]
      }
    }
  };
}

async function runTests() {
  const jiraCalls = [];
  const rpcCalls = [];
  const historyDocs = [];
  const geminiCalls = [];

  assert.strictEqual(validateJiraBaseUrl('http://abbyreef.atlassian.net').ok, false);
  assert.strictEqual(validateJiraBaseUrl('https://evil.example').ok, false);
  assert.strictEqual(validateJiraBaseUrl('https://abbyreef.atlassian.net/').url, 'https://abbyreef.atlassian.net');
  assert.strictEqual(parseIssueKey('GW-7').ok, true);
  assert.strictEqual(parseIssueKey('gw-7').issueKey, 'GW-7');

  const sample = [
    '### Heading',
    'A paragraph about the GW panel.',
    '- first bolt',
    '* second bolt',
    '```js',
    'const ok = true;',
    '```'
  ].join('\n');
  const adf = textToAdfDoc(sample);
  assert.strictEqual(adf.version, 1);
  assert.strictEqual(adf.type, 'doc');
  assert.strictEqual(adfContainsTable(adf), false);
  const flat = adfToPlainText(adf);
  assert.ok(flat.indexOf('Heading') !== -1);
  assert.ok(flat.indexOf('first bolt') !== -1);
  assert.ok(flat.indexOf('const ok = true;') !== -1);
  const tableAttempt = textToAdfDoc('| col | val |\n| --- | --- |\n| a | b |');
  assert.strictEqual(adfContainsTable(tableAttempt), false);
  assert.ok(JSON.stringify(tableAttempt).indexOf('"type":"table"') === -1);

  const mockJira = http.createServer(function (req, res) {
    const chunks = [];
    req.on('data', function (c) { chunks.push(c); });
    req.on('end', function () {
      const raw = Buffer.concat(chunks).toString('utf8');
      const parsedUrl = new URL(req.url, 'http://127.0.0.1');
      const body = raw ? JSON.parse(raw) : {};
      jiraCalls.push({
        method: req.method,
        path: parsedUrl.pathname,
        search: parsedUrl.search,
        body: body,
        auth: String(req.headers.authorization || '')
      });

      if (parsedUrl.pathname === '/rest/api/3/search') {
        res.writeHead(410, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'gone' }));
        return;
      }
      if (parsedUrl.pathname === '/rest/api/3/search/jql' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          issues: [adfIssue('GW-7', 'Live Jira panel')],
          nextPageToken: body.nextPageToken ? '' : 'page-2',
          isLast: Boolean(body.nextPageToken)
        }));
        return;
      }
      if (/^\/rest\/api\/3\/issue\/GW-7$/.test(parsedUrl.pathname) && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(adfIssue('GW-7', 'Live Jira panel')));
        return;
      }
      if (parsedUrl.pathname === '/rest/api/3/issue/GW-7/transitions' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          transitions: [
            { id: '21', name: 'Start Progress', to: { name: 'In Progress' } },
            { id: '31', name: 'Done', to: { name: 'Done' } }
          ]
        }));
        return;
      }
      if (parsedUrl.pathname === '/rest/api/3/issue' && req.method === 'POST') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: '10007', key: 'GW-8', self: 'https://abbyreef.atlassian.net/rest/api/3/issue/10007' }));
        return;
      }
      if (parsedUrl.pathname === '/rest/api/3/issue/GW-7/comment' && req.method === 'POST') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'c-' + jiraCalls.length }));
        return;
      }
      if (parsedUrl.pathname === '/rest/api/3/issue/GW-7/transitions' && req.method === 'POST') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'missing' }));
    });
  });

  const mockUpstream = http.createServer(function (req, res) {
    const chunks = [];
    req.on('data', function (c) { chunks.push(c); });
    req.on('end', function () {
      const raw = Buffer.concat(chunks).toString('utf8');
      const parsedUrl = new URL(req.url, 'http://127.0.0.1');
      if (parsedUrl.pathname.indexOf(':generateContent') !== -1) {
        const body = raw ? JSON.parse(raw) : {};
        geminiCalls.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          candidates: [{
            finishReason: 'STOP',
            content: {
              parts: [{
                text: JSON.stringify({
                  verdict: 'NEEDS_WORK',
                  tldr: 'CSRF coverage is incomplete.\nCookie POSTs still need a regression bolt.',
                  findings: ['Cookie POST without X-Abby-Csrf must return 403'],
                  missingCriteria: ['Add a live GW CSRF assertion'],
                  recommendedStatus: 'In Review'
                })
              }]
            }
          }]
        }));
        return;
      }
      if (parsedUrl.pathname === '/rpc') {
        const body = raw ? JSON.parse(raw) : {};
        rpcCalls.push(body);
        const vars = (body.params && body.params[1]) || {};
        if (vars.doc && vars.doc.facet === 'history') {
          historyDocs.push(vars.doc);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 1,
            result: [
              { status: 'OK', result: null },
              { status: 'OK', result: [{ id: 'adhesive_token:hist_jira_' + historyDocs.length }] }
            ]
          }));
          return;
        }
        const sql = (body.params && body.params[0]) || '';
        const stmtCount = sql.split(';').map(function (st) { return st.trim(); }).filter(Boolean).length;
        const results = [];
        for (let i = 0; i < Math.max(1, stmtCount); i += 1) {
          results.push({ status: 'OK', result: [{ id: 'adhesive_token:item_' + i }] });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 1, result: results }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  const jiraPort = await listenEphemeral(mockJira);
  const upPort = await listenEphemeral(mockUpstream);
  const TOKEN = 'edge-tok-d061-jira';
  const JIRA_TOKEN = 'jira-test-token-d061';

  const app = createEdgeApp({
    port: 0,
    clientToken: TOKEN,
    geminiBaseUrl: 'http://127.0.0.1:' + upPort + '/models',
    geminiKey: 'gem-secret',
    surrealRpcUrl: 'http://127.0.0.1:' + upPort + '/rpc',
    surrealPass: 'surreal-pass',
    quietLogs: true,
    jiraBaseUrl: 'https://abbyreef.atlassian.net',
    jiraEmail: 'sk@example.com',
    jiraApiToken: JIRA_TOKEN,
    jiraAllowedProjects: 'GW',
    jiraFetch: function (url, init) {
      const rewritten = String(url).replace('https://abbyreef.atlassian.net', 'http://127.0.0.1:' + jiraPort);
      return fetch(rewritten, init);
    }
  });

  const edgePort = await listenEphemeral(app.server);
  const baseUrl = 'http://127.0.0.1:' + edgePort;
  const loopOrigin = 'http://127.0.0.1:' + edgePort;
  const bearer = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };

  try {
    const health = await fetch(baseUrl + '/health', { headers: { Authorization: 'Bearer ' + TOKEN } });
    assert.strictEqual(health.status, 200);
    const healthJson = await health.json();
    assert.strictEqual(healthJson.version, 'd071');
    assert.strictEqual(healthJson.jira.configured, true);
    assert.deepStrictEqual(healthJson.jira.allowedProjects, ['GW']);
    assert.ok(JSON.stringify(healthJson).indexOf(JIRA_TOKEN) === -1);

    const secrets = app.driveSink ? null : null;
    const sinkSrc = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
    assert.ok(sinkSrc.indexOf('cfg.jiraApiToken') !== -1);

    const listed = await fetch(baseUrl + '/v1/jira/issues?project=GW&limit=25', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(listed.status, 200);
    const listedJson = await listed.json();
    assert.strictEqual(listedJson.issues[0].key, 'GW-7');
    const searchCall = jiraCalls.find(function (c) { return c.path === '/rest/api/3/search/jql'; });
    assert.ok(searchCall, 'list must call /rest/api/3/search/jql');
    assert.strictEqual(searchCall.body.jql, 'project = "GW" ORDER BY updated DESC');
    assert.deepStrictEqual(searchCall.body.fields, ['summary', 'status', 'issuetype', 'priority', 'assignee', 'labels', 'updated', 'created']);
    assert.strictEqual(searchCall.body.maxResults, 25);
    assert.ok(!jiraCalls.some(function (c) { return c.path === '/rest/api/3/search'; }), 'legacy /rest/api/3/search must never be called');
    assert.ok(searchCall.auth.indexOf('Basic ') === 0);
    assert.ok(searchCall.auth.indexOf(JIRA_TOKEN) === -1, 'raw token must not appear unencoded in a logged header assertion surface');

    const paged = await fetch(baseUrl + '/v1/jira/issues?project=GW&nextPageToken=page-2', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(paged.status, 200);
    const pageCall = jiraCalls.filter(function (c) { return c.path === '/rest/api/3/search/jql'; }).pop();
    assert.strictEqual(pageCall.body.nextPageToken, 'page-2');

    const filtered = await fetch(baseUrl + '/v1/jira/issues?project=GW&statusCategory=' + encodeURIComponent('To Do'), {
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.strictEqual(filtered.status, 200);
    const filterCall = jiraCalls.filter(function (c) { return c.path === '/rest/api/3/search/jql'; }).pop();
    assert.ok(filterCall.body.jql.indexOf('statusCategory = "To Do"') !== -1);

    const got = await fetch(baseUrl + '/v1/jira/issues/GW-7', { headers: { Authorization: 'Bearer ' + TOKEN } });
    assert.strictEqual(got.status, 200);
    const gotJson = await got.json();
    assert.ok(gotJson.description.indexOf('Live GW panel') !== -1);
    assert.ok(gotJson.comments.length >= 2);
    assert.ok(gotJson.transitions.length >= 2);

    const forbidden = await fetch(baseUrl + '/v1/jira/issues/ABC-1', { headers: { Authorization: 'Bearer ' + TOKEN } });
    assert.strictEqual(forbidden.status, 403);
    const forbiddenJson = await forbidden.json();
    assert.strictEqual(forbiddenJson.error, 'jira_project_forbidden');

    const badKey = await fetch(baseUrl + '/v1/jira/issues/not-a-key', { headers: { Authorization: 'Bearer ' + TOKEN } });
    assert.strictEqual(badKey.status, 400);

    const created = await fetch(baseUrl + '/v1/jira/issues', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'jira-create-1',
        projectKey: 'GW',
        summary: 'New GW ticket',
        description: '### Why\nNeed a panel.\n- stacked cards'
      })
    });
    assert.strictEqual(created.status, 200);
    const createdJson = await created.json();
    assert.strictEqual(createdJson.key, 'GW-8');
    const createCall = jiraCalls.find(function (c) { return c.path === '/rest/api/3/issue' && c.method === 'POST'; });
    assert.strictEqual(createCall.body.fields.description.type, 'doc');
    assert.strictEqual(createCall.body.fields.description.version, 1);
    assert.strictEqual(adfContainsTable(createCall.body.fields.description), false);

    const beforeTransition = jiraCalls.length;
    const moved = await fetch(baseUrl + '/v1/jira/issues/GW-7/transition', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'jira-trans-1',
        transitionTo: 'In Progress',
        comment: 'Starting work from /ARC01'
      })
    });
    assert.strictEqual(moved.status, 200);
    const transCalls = jiraCalls.slice(beforeTransition);
    const commentIdx = transCalls.findIndex(function (c) { return c.path === '/rest/api/3/issue/GW-7/comment' && c.method === 'POST'; });
    const transIdx = transCalls.findIndex(function (c) { return c.path === '/rest/api/3/issue/GW-7/transitions' && c.method === 'POST'; });
    assert.ok(commentIdx !== -1 && transIdx !== -1 && commentIdx < transIdx, 'comment must post before transition');
    assert.deepStrictEqual(transCalls[transIdx].body, { transition: { id: '21' } });
    assert.ok(!transCalls[transIdx].body.update, 'transition payload must not embed update.comment');

    const mint = await fetch(baseUrl + '/v1/console/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN })
    });
    const sessionCookie = 'abby_session=' + cookieValue(mint.headers.get('set-cookie'));
    const csrfMissing = await fetch(baseUrl + '/v1/jira/issues/GW-7/comment', {
      method: 'POST',
      headers: {
        Cookie: sessionCookie,
        'Content-Type': 'application/json',
        Origin: loopOrigin
      },
      body: JSON.stringify({ correlationId: 'jira-csrf-miss', comment: 'no csrf' })
    });
    assert.strictEqual(csrfMissing.status, 403);

    const rpcBeforeGem = rpcCalls.length;
    const preview = await fetch(baseUrl + '/v1/jira/issues/GW-7/gem-review', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'jira-gem-preview',
        postToJira: false,
        supplementaryContext: 'PR notes'
      })
    });
    assert.strictEqual(preview.status, 200);
    const previewJson = await preview.json();
    assert.strictEqual(previewJson.verdict, 'NEEDS_WORK');
    assert.strictEqual(previewJson.posted, false);
    assert.ok(previewJson.commentText.indexOf('[Gem • Abby Reef Architect Review | Verdict: NEEDS_WORK | Corr: jira-gem-preview]') !== -1);
    const gemCfg = geminiCalls[geminiCalls.length - 1].generationConfig;
    assert.strictEqual(gemCfg.maxOutputTokens, 8192);
    assert.strictEqual(gemCfg.temperature, 0.1);
    assert.strictEqual(gemCfg.responseMimeType, 'application/json');

    const posted = await fetch(baseUrl + '/v1/jira/issues/GW-7/gem-review', {
      method: 'POST',
      headers: bearer,
      body: JSON.stringify({
        correlationId: 'jira-gem-post',
        postToJira: true
      })
    });
    assert.strictEqual(posted.status, 200);
    const postedJson = await posted.json();
    assert.strictEqual(postedJson.posted, true);
    assert.ok(rpcCalls.length > rpcBeforeGem);
    const gemHistory = historyDocs.filter(function (d) { return d.route === 'jira_gem_review'; });
    assert.ok(gemHistory.length >= 1);
    assert.strictEqual(gemHistory[gemHistory.length - 1].portRole, 8812);
    assert.strictEqual(gemHistory[gemHistory.length - 1].sequence, 1);
    const gemRpc = rpcCalls.slice(rpcBeforeGem);
    const histPos = gemRpc.findIndex(function (c) {
      const vars = (c.params && c.params[1]) || {};
      return vars.doc && vars.doc.facet === 'history' && vars.doc.route === 'jira_gem_review';
    });
    const cachePos = gemRpc.findIndex(function (c) {
      const sql = (c.params && c.params[0]) || '';
      return sql.indexOf('CREATE adhesive_token CONTENT $doc0') !== -1;
    });
    assert.ok(histPos !== -1 && cachePos !== -1 && histPos < cachePos, 'D-028 must commit 8812 before 8811');

    const html = await (await fetch(baseUrl + '/ARC01')).text();
    assert.ok(html.indexOf('JIRA (GW)') !== -1);
    assert.ok(html.indexOf('<table') === -1);
    assert.ok(html.indexOf('display:grid') === -1 && html.indexOf('display: grid') === -1);
    assert.ok(html.indexOf(JIRA_TOKEN) === -1);
    assert.ok(html.indexOf('Gem Audit Ticket') !== -1);
    assert.ok(html.indexOf('Load into CR Gate') !== -1);

    const ssrfApp = createEdgeApp({
      port: 0,
      clientToken: TOKEN,
      quietLogs: true,
      jiraBaseUrl: 'http://abbyreef.atlassian.net',
      jiraEmail: 'sk@example.com',
      jiraApiToken: JIRA_TOKEN
    });
    const ssrfPort = await listenEphemeral(ssrfApp.server);
    try {
      const ssrfHealth = await fetch('http://127.0.0.1:' + ssrfPort + '/health', {
        headers: { Authorization: 'Bearer ' + TOKEN }
      });
      const ssrfJson = await ssrfHealth.json();
      assert.strictEqual(ssrfJson.jira.configured, false);
      const ssrfList = await fetch('http://127.0.0.1:' + ssrfPort + '/v1/jira/issues?project=GW', {
        headers: { Authorization: 'Bearer ' + TOKEN }
      });
      assert.strictEqual(ssrfList.status, 400);
      const ssrfBody = await ssrfList.json();
      assert.strictEqual(ssrfBody.error, 'jira_base_url_invalid');
    } finally {
      await closeServer(ssrfApp.server);
    }

    const bridge = createJiraBridge({
      baseUrl: 'https://abbyreef.atlassian.net',
      email: 'sk@example.com',
      apiToken: JIRA_TOKEN,
      allowedProjects: ['GW'],
      fetchFn: function (url, init) {
        const rewritten = String(url).replace('https://abbyreef.atlassian.net', 'http://127.0.0.1:' + jiraPort);
        return fetch(rewritten, init);
      }
    });
    const direct = await bridge.listIssues({ projectKey: 'GW', limit: 99 });
    assert.strictEqual(direct.maxResults, 50);

    console.log('PASS: Jira bridge scenarios passed (search/jql, ADF round-trip, comment-then-transition, project jail, SSRF, CSRF, D-028).');
  } finally {
    await closeServer(app.server);
    await closeServer(mockJira);
    await closeServer(mockUpstream);
  }
}

runTests().catch(function (err) {
  console.error('FAIL: Jira bridge test suite failed:', err);
  process.exit(1);
});
