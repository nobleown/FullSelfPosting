'use strict';
const db = require('../db');
const { scrub } = require('../errors');

function logError(ownerId, area, err, detail) {
  try {
    db.run('INSERT INTO error_logs (owner_id, area, code, message, detail) VALUES (?,?,?,?,?)',
      ownerId ?? null, area, err?.code || 'UNKNOWN', scrub(err?.message || String(err)),
      scrub(JSON.stringify({ provider: err?.provider, detail: err?.detail, ...(detail || {}) })));
  } catch { /* noop */ }
}

module.exports = { logError };
