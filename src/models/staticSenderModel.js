const pool = require('../config/db');

const FIELDS = 'id, email, label, created_at AS "createdAt"';

const list = async () => (await pool.query(
  `SELECT ${FIELDS} FROM newsletter_static_senders ORDER BY email`
)).rows;

const create = async ({ email, label }) => (await pool.query(
  `INSERT INTO newsletter_static_senders (email, label) VALUES ($1, $2)
   ON CONFLICT (email) DO NOTHING RETURNING ${FIELDS}`,
  [email, label || null]
)).rows[0] || null;

const remove = async (id) => (await pool.query(
  'DELETE FROM newsletter_static_senders WHERE id = $1 RETURNING id', [id]
)).rowCount > 0;

module.exports = { list, create, remove };
