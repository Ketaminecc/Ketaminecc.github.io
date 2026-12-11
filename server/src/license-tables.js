'use strict';

// Licensed keys live in one physical table per game. The `licenses` name in
// SQLite is a read-only UNION view over these two tables, so existing reports
// can still read one combined list while every write goes to the table that
// owns the key's game.

const { normalizeGame } = require('./games');

const LICENSE_COLUMNS = [
  'id',
  'order_id',
  'user_id',
  'product_id',
  'email',
  'key_enc',
  'key_hash',
  'key_preview',
  'status',
  'issued_at',
  'expires_at',
  'duration_days',
  'revoked_at',
  'note',
  'game',
];

const LICENSE_TABLES = Object.freeze({
  cs2: 'cs2_licenses',
  rust: 'rust_licenses',
});

const LICENSE_TABLE_LIST = Object.freeze(Object.values(LICENSE_TABLES));
const LICENSE_COLUMN_SQL = LICENSE_COLUMNS.join(', ');

function licenseTable(game) {
  return LICENSE_TABLES[normalizeGame(game)];
}

function licenseTableForRow(row) {
  return licenseTable(row && row.game);
}

module.exports = {
  LICENSE_COLUMNS,
  LICENSE_COLUMN_SQL,
  LICENSE_TABLES,
  LICENSE_TABLE_LIST,
  licenseTable,
  licenseTableForRow,
};
