const pool = require('../config/db');
const push = require('../services/push');
const { postMessage, markRead, ChatError } = require('../services/chat/messaging');

// GET /api/push/public-key — the VAPID key browsers need to subscribe.
const publicKey = async (req, res, next) => {
  try { res.json({ publicKey: await push.getPublicKey() }); } catch (error) { next(error); }
};

// POST /api/push/subscribe { subscription } — this device gets notifications until it signs out.
const subscribe = async (req, res, next) => {
  try {
    await push.saveSubscription(req.user.id, req.body?.subscription, req.get('user-agent'));
    res.status(201).json({ ok: true });
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ message: error.message });
    next(error);
  }
};

// POST /api/push/unsubscribe { endpoint } — called on sign-out and when notifications are turned off.
// Works without a valid login on purpose: an expired session must still be able to stop its device's
// notifications. Knowing the endpoint (a long random URL only that browser has) is the proof.
const unsubscribe = async (req, res, next) => {
  try {
    const endpoint = String(req.body?.endpoint || '');
    if (!endpoint) return res.status(400).json({ message: 'endpoint is required.' });
    const removed = await push.removeSubscription(endpoint);
    res.json({ ok: true, removed });
  } catch (error) { next(error); }
};

// POST /api/push/renew { oldEndpoint, subscription } — from the service worker, no login needed:
// only a device that already had a subscription can move it.
const renew = async (req, res, next) => {
  try {
    const ok = await push.renewSubscription(String(req.body?.oldEndpoint || ''), req.body?.subscription, req.get('user-agent'));
    if (!ok) return res.status(404).json({ message: 'Unknown subscription. Sign in again to turn notifications on.' });
    res.json({ ok: true });
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ message: error.message });
    next(error);
  }
};

// GET /api/push/devices — devices of the signed-in user that receive notifications.
const devices = async (req, res, next) => {
  try { res.json({ devices: await push.listDevices(req.user.id) }); } catch (error) { next(error); }
};

// POST /api/push/test — sends a test notification to the signed-in user's devices.
const test = async (req, res, next) => {
  try {
    const result = await push.sendToUsers([req.user.id], {
      type: 'test',
      title: 'Notifications are on',
      body: 'You will be told about new chat messages on this device, even with ADMS closed, until you sign out.',
      createdAt: new Date().toISOString(),
    });
    res.json(result);
  } catch (error) { next(error); }
};

/** Token from the notification + the device's own endpoint, which must still be subscribed. */
const authoriseNotificationAction = async (body) => {
  let claims;
  try {
    claims = push.verifyReplyToken(body?.token);
  } catch {
    throw new ChatError('This notification has expired. Open ADMS to reply.', 401);
  }
  const endpoint = String(body?.endpoint || '');
  if (!endpoint || !(await push.hasSubscription(claims.userId, endpoint))) {
    throw new ChatError('This device is signed out of ADMS. Sign in to reply.', 401);
  }
  const { rows: [user] } = await pool.query('SELECT id FROM users WHERE id = $1', [claims.userId]);
  if (!user) throw new ChatError('This account no longer exists.', 401);
  return claims;
};

// POST /api/push/reply { token, endpoint, text } — the Reply field of a system notification.
const reply = async (req, res, next) => {
  try {
    const claims = await authoriseNotificationAction(req.body);
    const text = String(req.body?.text || '').trim();
    if (!text) return res.status(400).json({ message: 'Type a reply first.' });
    const io = req.app.get('io');
    await markRead(io, claims.conversationId, claims.userId);
    const message = await postMessage(io, {
      conversationId: claims.conversationId, senderId: claims.userId, content: text.slice(0, 4000), messageType: 'text',
    });
    res.status(201).json({ ok: true, messageId: message.id });
  } catch (error) {
    if (error instanceof ChatError) return res.status(error.status).json({ message: error.message });
    next(error);
  }
};

// POST /api/push/read { token, endpoint } — "Mark as read" on a system notification.
const read = async (req, res, next) => {
  try {
    const claims = await authoriseNotificationAction(req.body);
    const ids = await markRead(req.app.get('io'), claims.conversationId, claims.userId);
    res.json({ ok: true, read: ids.length });
  } catch (error) {
    if (error instanceof ChatError) return res.status(error.status).json({ message: error.message });
    next(error);
  }
};

// POST /api/push/ack { token, endpoint } — the service worker showed the notification for this message.
// Turns the sender's tick from "Sent" into "Notified". Never fails loudly: it is only a status update.
const ack = async (req, res, next) => {
  try {
    const claims = await authoriseNotificationAction(req.body);
    if (!claims.messageId) return res.json({ ok: true });
    const chatModel = require('../models/chatModel');
    const row = await chatModel.markMessageNotified(claims.messageId);
    if (row) {
      const io = req.app.get('io');
      const participantIds = await chatModel.findParticipantIds(row.conversation_id);
      participantIds.forEach((id) => io.to(`user:${id}`).emit('message:status', {
        messageId: row.id, conversationId: row.conversation_id, status: 'notified', notifiedAt: row.notified_at,
      }));
    }
    res.json({ ok: true, notified: Boolean(row) });
  } catch (error) {
    if (error instanceof ChatError) return res.status(error.status).json({ message: error.message });
    next(error);
  }
};

module.exports = { ack, publicKey, subscribe, unsubscribe, renew, devices, test, reply, read };
