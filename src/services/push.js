const jwt = require('jsonwebtoken');
const webpush = require('web-push');
const pool = require('../config/db');

/**
 * Web Push for chat: lets a signed-in device show "new message" notifications even when no ADMS tab is
 * open (the browser or installed app receives them through its push service). Each device's
 * subscription lives until that device signs out.
 *
 * VAPID keys come from VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY, or are generated once and kept in
 * app_settings, so nothing has to be configured to get started. VAPID_SUBJECT should be a mailto: or
 * https: contact for the push services (defaults to mailto:admin@<SMTP domain>).
 */

let vapidPromise = null;

const readSetting = async (key) => (await pool.query('SELECT value FROM app_settings WHERE key = $1', [key])).rows[0]?.value || null;
const writeSetting = (key, value) => pool.query(
  `INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`, [key, value]
);

const vapidSubject = () => {
  const configured = String(process.env.VAPID_SUBJECT || '').trim();
  if (configured) return configured;
  const from = String(process.env.SMTP_FROM || process.env.SMTP_USERNAME || '').replace(/.*</, '').replace(/>.*/, '');
  const domain = from.includes('@') ? from.split('@')[1] : 'example.com';
  return `mailto:admin@${domain}`;
};

const loadVapid = async () => {
  let publicKey = String(process.env.VAPID_PUBLIC_KEY || '').trim();
  let privateKey = String(process.env.VAPID_PRIVATE_KEY || '').trim();
  if (!publicKey || !privateKey) {
    publicKey = await readSetting('vapid_public_key');
    privateKey = await readSetting('vapid_private_key');
    if (!publicKey || !privateKey) {
      const keys = webpush.generateVAPIDKeys();
      await writeSetting('vapid_public_key', keys.publicKey);
      await writeSetting('vapid_private_key', keys.privateKey);
      // Another instance may have written first: always use what is stored.
      publicKey = await readSetting('vapid_public_key');
      privateKey = await readSetting('vapid_private_key');
    }
  }
  webpush.setVapidDetails(vapidSubject(), publicKey, privateKey);
  return { publicKey };
};

const ensureVapid = () => {
  if (!vapidPromise) vapidPromise = loadVapid().catch((error) => { vapidPromise = null; throw error; });
  return vapidPromise;
};

const getPublicKey = async () => (await ensureVapid()).publicKey;

/* ------------------------------ subscriptions ------------------------------ */

const isPushEndpoint = (value) => {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && String(value).length <= 2000;
  } catch { return false; }
};

const describeDevice = (userAgent = '') => {
  const ua = String(userAgent);
  const os = /iPhone|iPad|iPod/i.test(ua) ? 'iOS' : /Android/i.test(ua) ? 'Android' : /Windows/i.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/i.test(ua) ? 'macOS' : /Linux/i.test(ua) ? 'Linux' : 'Device';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return `${browser} on ${os}`;
};

/** Saves (or moves to this user) a browser's subscription. */
const saveSubscription = async (userId, subscription, userAgent) => {
  const endpoint = subscription?.endpoint;
  const p256dh = subscription?.keys?.p256dh;
  const auth = subscription?.keys?.auth;
  if (!isPushEndpoint(endpoint) || !p256dh || !auth) {
    const error = new Error('This browser sent an invalid push subscription.');
    error.status = 400;
    throw error;
  }
  const ua = String(userAgent || '').slice(0, 400);
  await pool.query(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, device_label)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth,
       user_agent = EXCLUDED.user_agent, device_label = EXCLUDED.device_label, last_seen_at = NOW(), failure_count = 0`,
    [userId, endpoint, String(p256dh).slice(0, 200), String(auth).slice(0, 100), ua, describeDevice(ua)]
  );
};

/** Removes one device's subscription. With a userId, only that user's row can be removed. */
const removeSubscription = async (endpoint, userId = null) => {
  if (!endpoint) return 0;
  const result = userId
    ? await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2', [endpoint, userId])
    : await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
  return result.rowCount;
};

/** The browser replaced a subscription (pushsubscriptionchange): keep it for the same user. */
const renewSubscription = async (oldEndpoint, subscription, userAgent) => {
  const { rows: [row] } = await pool.query('SELECT user_id AS "userId" FROM push_subscriptions WHERE endpoint = $1', [oldEndpoint]);
  if (!row) return false;
  await saveSubscription(row.userId, subscription, userAgent);
  if (subscription?.endpoint !== oldEndpoint) await removeSubscription(oldEndpoint);
  return true;
};

const hasSubscription = async (userId, endpoint) => Boolean(
  (await pool.query('SELECT 1 FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2', [userId, endpoint])).rows[0]
);

const listDevices = async (userId) => (await pool.query(
  `SELECT id, device_label AS "deviceLabel", created_at AS "createdAt", last_seen_at AS "lastSeenAt", last_push_at AS "lastPushAt"
   FROM push_subscriptions WHERE user_id = $1 ORDER BY last_seen_at DESC`, [userId]
)).rows;

/* --------------------------------- sending --------------------------------- */

/**
 * Sends a JSON payload to every device of the given users. Expired subscriptions (404/410) are
 * deleted. Never throws: chat delivery must not depend on push.
 */
const sendToUsers = async (userIds, payload, { ttl = 60 * 60 * 24, urgency = 'high', topic } = {}) => {
  const ids = [...new Set((userIds || []).map(Number).filter(Number.isFinite))];
  if (!ids.length) return { sent: 0 };
  try {
    await ensureVapid();
  } catch (error) {
    console.error('[push] VAPID keys unavailable:', error.message);
    return { sent: 0 };
  }
  const { rows } = await pool.query(
    'SELECT id, user_id AS "userId", endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ANY($1::int[])', [ids]
  );
  let sent = 0;
  await Promise.all(rows.map(async (row) => {
    const body = typeof payload === 'function' ? payload(row.userId) : payload;
    if (!body) return;
    try {
      await webpush.sendNotification(
        { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
        JSON.stringify(body),
        { TTL: ttl, urgency, ...(topic ? { topic: String(topic).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) } : {}) }
      );
      sent += 1;
      await pool.query('UPDATE push_subscriptions SET last_push_at = NOW(), failure_count = 0 WHERE id = $1', [row.id]);
    } catch (error) {
      if (error.statusCode === 404 || error.statusCode === 410) {
        await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [row.id]).catch(() => {});
      } else {
        // A device that keeps failing (uninstalled browser, revoked permission) is dropped after 20 attempts.
        await pool.query('DELETE FROM push_subscriptions WHERE id = $1 AND failure_count >= 19', [row.id]).catch(() => {});
        await pool.query('UPDATE push_subscriptions SET failure_count = failure_count + 1 WHERE id = $1', [row.id]).catch(() => {});
        console.warn(`[push] delivery to subscription ${row.id} failed: ${error.statusCode || ''} ${error.body || error.message}`);
      }
    }
  }));
  return { sent };
};

/* ------------------------------- reply tokens ------------------------------- */

/**
 * A notification carries a short-lived token that only allows replying to (or marking as read) that one
 * conversation as that one user. The service worker cannot read the app's login, so this is how the
 * "Reply" field in a system notification works. The server also checks the device is still subscribed:
 * once a device signs out, its tokens stop working.
 */
const REPLY_PURPOSE = 'chat-notification-reply';
const createReplyToken = (userId, conversationId, messageId) => jwt.sign(
  { purpose: REPLY_PURPOSE, uid: Number(userId), cid: Number(conversationId), mid: Number(messageId) || null },
  process.env.JWT_SECRET,
  { expiresIn: process.env.PUSH_REPLY_TOKEN_TTL || '3d' }
);

const verifyReplyToken = (token) => {
  const decoded = jwt.verify(String(token || ''), process.env.JWT_SECRET);
  if (decoded?.purpose !== REPLY_PURPOSE || !decoded.uid || !decoded.cid) throw new Error('Wrong token type.');
  return { userId: decoded.uid, conversationId: decoded.cid, messageId: decoded.mid };
};

module.exports = {
  getPublicKey, ensureVapid, saveSubscription, removeSubscription, renewSubscription, hasSubscription, listDevices, sendToUsers,
  createReplyToken, verifyReplyToken, describeDevice,
};
