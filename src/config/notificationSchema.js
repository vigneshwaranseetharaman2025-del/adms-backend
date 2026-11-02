const pool = require('./db');

/**
 * Device notifications (Web Push) and external sharing targets. Safe to run on every boot.
 *
 *  - app_settings: small key/value store. Holds the VAPID key pair when it is not set in the
 *    environment, so push works without any manual setup and the keys survive restarts.
 *  - push_subscriptions: one row per signed-in browser / installed app. A row is removed when that
 *    device signs out, so notifications keep arriving (even with every tab closed) until logout.
 *  - chat_share_targets: Microsoft Teams channels (incoming webhook / Workflows URLs) that chat
 *    photos and documents can be posted to. Managed by administrators.
 */
const initNotificationSchema = async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key VARCHAR(100) PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent VARCHAR(400),
      device_label VARCHAR(120),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_push_at TIMESTAMPTZ,
      failure_count INTEGER NOT NULL DEFAULT 0
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id);`);

  // When a recipient's device showed a notification for a message (tick: "Notified").
  await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS notified_at TIMESTAMP;`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS chat_share_targets (
      id SERIAL PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      kind VARCHAR(20) NOT NULL DEFAULT 'teams' CHECK (kind IN ('teams')),
      webhook_url TEXT NOT NULL,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_used_at TIMESTAMPTZ
    );
  `);
};

module.exports = initNotificationSchema;
