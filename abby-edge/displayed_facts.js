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

function deriveSubjectKeysFromQuery(queryText) {
  const tokens = String(queryText || '').toLowerCase().match(/[a-z0-9][a-z0-9._-]{2,}/g) || [];
  const keys = [];
  const seen = {};
  tokens.forEach(function (tok) {
    const key = normalizeSubjectKey(tok);
    if (!key || seen[key]) return;
    seen[key] = true;
    keys.push(key);
  });
  return keys.slice(0, 12);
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

  if (loadActiveSubjectFacts) {
    let rows = [];
    if (subjectKeys.length) {
      rows = await loadActiveSubjectFacts({ subjectKeys: subjectKeys, limit: limit });
    }
    if (!rows.length) {
      rows = await loadActiveSubjectFacts({ limit: limit });
    }
    return Array.isArray(rows) ? rows.filter(isActiveDisplayedFact).slice(0, limit) : [];
  }

  if (typeof surrealQuery !== 'function') return [];
  const vars = { facet: 'subject_fact', limit: limit };
  let rows = [];
  if (subjectKeys.length) {
    vars.subjectKeys = subjectKeys;
    rows = await queryActiveRows(surrealQuery, vars, true);
  }
  if (!rows.length) {
    rows = await queryActiveRows(surrealQuery, { facet: 'subject_fact', limit: limit }, false);
  }
  const supersededTargets = await loadSupersedeTargetIds(surrealQuery);
  return rows.filter(function (row) {
    if (!isActiveDisplayedFact(row)) return false;
    const id = recordId(row);
    if (id && supersededTargets[id]) return false;
    return true;
  }).slice(0, limit);
}

module.exports = {
  deriveSubjectKeysFromQuery: deriveSubjectKeysFromQuery,
  loadDisplayedSubjectFactRows: loadDisplayedSubjectFactRows,
  isActiveDisplayedFact: isActiveDisplayedFact
};
