const pool = require('./db');

/**
 * Base tables that other schema files only ALTER (campaignSchema, automationSchema, emailAssetSchema,
 * rbacSchema all skip silently when these tables are missing).
 *
 * Until now they were created by hand on the original database, so a brand-new database (a new
 * entity / customer installing this project) was missing them and every campaign and dashboard
 * query failed with:  relation "newsletters" does not exist.
 *
 * Everything here is CREATE TABLE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS, so it is safe to run on
 * every start and never touches an existing database's data.
 *
 * Must run BEFORE initAutomationSchema / initEmailAssetSchema / initCampaignSchema / initRbacSchema.
 * Columns added later by those files (visibility, from_name, design_json, send_id, status ...) are
 * intentionally NOT repeated here; they stay where they are.
 */
const initBaseSchema = async () => {
  // ---------- Dashboard calendar ("Upcoming events") ----------
  await pool.query(`
    CREATE TABLE IF NOT EXISTS events (
      id SERIAL PRIMARY KEY,
      title VARCHAR(255) NOT NULL,
      event_date DATE NOT NULL,
      start_time TIME NOT NULL,
      end_time TIME NOT NULL,
      color VARCHAR(50) NOT NULL DEFAULT 'primary.main',
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_events_date ON events(event_date, start_time);`);

  // ---------- Campaigns (newsletters + blogs) ----------
  await pool.query(`
    CREATE TABLE IF NOT EXISTS newsletters (
      id SERIAL PRIMARY KEY,
      title VARCHAR(255) NOT NULL,
      subject VARCHAR(255),
      description TEXT,
      category VARCHAR(100),
      image_url TEXT,
      image_key TEXT,
      image_mime_type VARCHAR(100),
      html_content TEXT,
      is_blog BOOLEAN NOT NULL DEFAULT FALSE,
      status VARCHAR(20) NOT NULL DEFAULT 'draft',
      recipient_count INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      sent_at TIMESTAMPTZ
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_newsletters_status ON newsletters(status, updated_at DESC);`);

  // One row per recipient per send. send_id, status, attempt_count, ... are added by campaignSchema.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS newsletter_tracking (
      id SERIAL PRIMARY KEY,
      newsletter_id INTEGER NOT NULL REFERENCES newsletters(id) ON DELETE CASCADE,
      email VARCHAR(320) NOT NULL,
      tracking_token UUID NOT NULL UNIQUE,
      sent_at TIMESTAMPTZ,
      opened_at TIMESTAMPTZ,
      open_count INTEGER NOT NULL DEFAULT 0,
      clicked_at TIMESTAMPTZ,
      click_count INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (newsletter_id, email)
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS newsletter_templates (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      description TEXT,
      category VARCHAR(100),
      html_content TEXT,
      is_builtin BOOLEAN NOT NULL DEFAULT FALSE,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS newsletter_contacts (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255),
      email VARCHAR(320) NOT NULL UNIQUE,
      source VARCHAR(30) NOT NULL DEFAULT 'manual',
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS newsletter_groups (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      color VARCHAR(30),
      member_emails JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  // Legacy per-campaign images (new images live in email_assets, but the campaign model still uses this).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS newsletter_images (
      id SERIAL PRIMARY KEY,
      newsletter_id INTEGER NOT NULL REFERENCES newsletters(id) ON DELETE CASCADE,
      storage_key TEXT,
      image_url TEXT,
      mime_type VARCHAR(100),
      original_name VARCHAR(255),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_newsletter_images_newsletter ON newsletter_images(newsletter_id);`);
};

module.exports = initBaseSchema;
