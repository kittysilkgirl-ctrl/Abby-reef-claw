'use strict';

const {
  normalizeSubjectKey,
  resolveActiveFactLimit,
  DEFAULT_ACTIVE_FACT_LIMIT
} = require('./reef_slicer.js');

function lastSurrealRows(stmts) {
  const last = stmts && stmts.length ? stmts[stmts.length - 1] : null;
  if (last && Array.isArray(last.result)) return last.result;
  if (Array.isArray(last)) return last;
  return [];
}

function recordId(row) {
  if (!row) return '';
  if (typeof row === 'string') return row;
  if (row.id) return String(row.id);
  return '';
}

const QUERY_STOPWORDS = {
  a: true, an: true, the: true, is: true, it: true, its: true, what: true, who: true,
  why: true, how: true, when: true, where: true, which: true, day: true, today: true,
  are: true, was: true, were: true, be: true, been: true, do: true, does: true, did: true,
  to: true, of: true, in: true, on: true, for: true, and: true, or: true, my: true,
  me: true, you: true, your: true, this: true, that: true, with: true, from: true,
  at: true, by: true, as: true, if: true, not: true, can: true, will: true, just: true
};

function deriveSubjectKeysFromQuery(queryText) {
  const tokens = String(queryText || '').toLowerCase().match(/[a-z0-9][a-z0-9._-]{2,}/g) || [];
  const keys = [];
  const seen = {};
  tokens.forEach(function (tok) {
    if (QUERY_STOPWORDS[tok]) return;
    const key = normalizeSubjectKey(tok);
    if (!key || QUERY_STOPWORDS[key] || seen[key]) return;
    seen[key] = true;
    keys.push(key);
  });
  return keys.slice(0, 12);
}

function rowMatchesSubjectKeys(row, subjectKeys) {
  if (!subjectKeys.length) return false;
  const hay = [
    row && row.subject,
    row && row.subjectKey,
    row && row.searchText,
    Array.isArray(row && row.facts) ? row.facts.join(' ') : '',
    Array.isArray(row && row.keywords) ? row.keywords.join(' ') : '',
    Array.isArray(row && row.canonicalKeywords) ? row.canonicalKeywords.join(' ') : ''
  ].join(' ').toLowerCase();
  return subjectKeys.some(function (key) {
    const token = String(key || '').replace(/_/g, ' ');
    return hay.indexOf(String(key || '').toLowerCase()) !== -1 || (token && hay.indexOf(token) !== -1);
  });
}

function dedupeFactLines(list) {
  const out = [];
  const seen = {};
  (Array.isArray(list) ? list : []).forEach(function (item) {
    const line = String(item || '').trim();
    const key = line.toLowerCase();
    if (!line || seen[key]) return;
    seen[key] = true;
    out.push(line);
  });
  return out;
}

function isActiveDisplayedFact(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.facet && row.facet !== 'subject_fact') return false;
  if (row.superseded === true) return false;
  if (row.quarantined === true) return false;
  return true;
}

async function loadSupersedeTargetIds(surrealQuery) {
  const ids = {};
  if (typeof surrealQuery !== 'function') return ids;
  try {
    const stmts = await surrealQuery('SELECT in, out FROM supersedes;', {});
    lastSurrealRows(stmts).forEach(function (edge) {
      const outId = recordId(edge && (edge.out || edge.outId));
      if (outId) ids[outId] = true;
    });
  } catch (e) {}
  return ids;
}

function buildActiveFactSql(scoped, limit) {
  let sql = 'SELECT id, subject, subjectKey, canonicalKeywords, keywords, facts, gravity, status, superseded, quarantined, sessionId, historyId, searchText, facet, committedAt, createdAt, updatedAt, tier, portRole FROM adhesive_token WHERE facet = $facet AND (superseded IS NONE OR superseded = false) AND (quarantined IS NONE OR quarantined = false)';
  if (scoped) sql += ' AND subjectKey IN $subjectKeys';
  sql += ' AND id NOT IN (SELECT VALUE out FROM supersedes)';
  sql += ' ORDER BY updatedAt DESC, committedAt DESC, createdAt DESC';
  sql += ' LIMIT ' + String(limit) + ';';
  return sql;
}

async function queryActiveRows(surrealQuery, vars, scoped) {
  const sql = buildActiveFactSql(scoped, vars.limit);
  try {
    const stmts = await surrealQuery(sql, vars);
    return lastSurrealRows(stmts);
  } catch (e) {
    const fallbackSql = sql.replace(' AND id NOT IN (SELECT VALUE out FROM supersedes)', '');
    const stmts = await surrealQuery(fallbackSql, vars);
    return lastSurrealRows(stmts);
  }
}

async function loadDisplayedSubjectFactRows(opts) {
  const o = opts || {};
  const cfg = o.cfg || {};
  const surrealQuery = o.surrealQuery;
  const loadActiveSubjectFacts = typeof o.loadActiveSubjectFacts === 'function' ? o.loadActiveSubjectFacts : null;
  const queryText = o.queryText || '';
  const limit = resolveActiveFactLimit(o.limit, cfg.slicerActiveFactLimit || DEFAULT_ACTIVE_FACT_LIMIT);
  const subjectKeys = Array.isArray(o.subjectKeys) && o.subjectKeys.length
    ? o.subjectKeys
    : deriveSubjectKeysFromQuery(queryText);
  if (!subjectKeys.length) return [];

  if (loadActiveSubjectFacts) {
    let rows = await loadActiveSubjectFacts({ subjectKeys: subjectKeys, limit: limit });
    if (!rows.length) {
      rows = await loadActiveSubjectFacts({ limit: limit });
    }
    return (Array.isArray(rows) ? rows : []).filter(function (row) {
      return isActiveDisplayedFact(row) && rowMatchesSubjectKeys(row, subjectKeys);
    }).slice(0, limit);
  }

  if (typeof surrealQuery !== 'function') return [];
  const vars = { facet: 'subject_fact', limit: limit, subjectKeys: subjectKeys };
  let rows = await queryActiveRows(surrealQuery, vars, true);
  if (!rows.length) {
    rows = await queryActiveRows(surrealQuery, { facet: 'subject_fact', limit: limit }, false);
  }
  const supersededTargets = await loadSupersedeTargetIds(surrealQuery);
  return rows.filter(function (row) {
    if (!isActiveDisplayedFact(row)) return false;
    if (!rowMatchesSubjectKeys(row, subjectKeys)) return false;
    const id = recordId(row);
    if (id && supersededTargets[id]) return false;
    return true;
  }).slice(0, limit);
}

module.exports = {
  deriveSubjectKeysFromQuery: deriveSubjectKeysFromQuery,
  loadDisplayedSubjectFactRows: loadDisplayedSubjectFactRows,
  isActiveDisplayedFact: isActiveDisplayedFact,
  rowMatchesSubjectKeys: rowMatchesSubjectKeys,
  dedupeFactLines: dedupeFactLines
};
