const chatModel = require('../../models/chatModel');
const pool = require('../../config/db');
const push = require('../push');

/**
 * Posting a chat message, used by the socket ("message:send") and by the Reply field in a system
 * notification (POST /api/push/reply). Saves the message, sends it live to every participant's
 * devices, flips it to "delivered" when someone is online, and pushes a device notification to
 * everyone else in the conversation.
 */

class ChatError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const userRoom = (userId) => `user:${userId}`;
const isOnline = (io, userId) => Boolean(io?.sockets?.adapter?.rooms?.get(userRoom(userId))?.size);

const previewText = (message) => {
  if (message.deleted_at) return 'Message deleted';
  switch (message.message_type) {
    case 'text': return String(message.content || '').slice(0, 240);
    case 'image': return message.content ? `📷 ${String(message.content).slice(0, 200)}` : '📷 Photo';
    case 'video': return '🎬 Video';
    case 'audio': return message.duration_ms ? `🎤 Voice message (${formatClock(message.duration_ms)})` : '🎤 Voice message';
    case 'call': return callSummary(message.metadata);
    case 'document': return `📄 ${message.original_filename || 'Document'}`;
    default: return 'New message';
  }
};

/** 48000 ms -> "00:48" (mm:ss, as shown on the voice message). */
const formatClock = (ms) => {
  const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

/** "Audio call · 12 minutes 35 seconds", "Video call · Missed". */
const callSummary = (meta) => {
  if (!meta) return '📞 Call';
  const kind = meta.callType === 'video' ? 'Video call' : 'Audio call';
  if (meta.endReason === 'completed') {
    const total = Number(meta.durationSeconds) || 0;
    const m = Math.floor(total / 60);
    const s = total % 60;
    const parts = [];
    if (m) parts.push(`${m} minute${m === 1 ? '' : 's'}`);
    parts.push(`${s} second${s === 1 ? '' : 's'}`);
    return `📞 ${kind} · ${parts.join(' ')}`;
  }
  const label = { declined: 'Declined', failed: 'Failed', missed: 'Missed' }[meta.endReason] || 'Missed';
  return `📞 ${kind} · ${label}`;
};

const displayName = (user) => String(user?.full_name || '').trim() || user?.username || 'Someone';

/** Device notification for everyone in the conversation except the sender. */
const notifyRecipients = async ({ message, recipientIds }) => {
  if (!recipientIds.length) return;
  const [{ rows: [sender] }, conversation] = await Promise.all([
    pool.query('SELECT id, username, full_name, profile_photo_url FROM users WHERE id = $1', [message.sender_id]),
    chatModel.findConversationById(message.conversation_id),
  ]);
  const senderName = displayName(sender);
  const isGroup = conversation?.type === 'group';
  let imageToken = null;
  if (message.message_type === 'image' && (message.thumbnail_key || message.storage_key)) {
    try {
      const { createFileToken } = require('./shareLinks');
      imageToken = createFileToken({ storageKey: message.thumbnail_key || message.storage_key, mimeType: 'image/webp' }, '2d');
    } catch { imageToken = null; }
  }
  await push.sendToUsers(recipientIds, (userId) => ({
    type: 'message',
    title: isGroup ? `${senderName} · ${conversation?.name || 'Group'}` : senderName,
    body: previewText(message),
    conversationId: message.conversation_id,
    messageId: message.id,
    senderId: message.sender_id,
    senderName,
    groupName: isGroup ? conversation?.name || 'Group' : null,
    messageType: message.message_type,
    imagePath: imageToken ? `/chat/shared/${encodeURIComponent(imageToken)}` : null,
    createdAt: message.created_at,
    replyToken: push.createReplyToken(userId, message.conversation_id, message.id),
  }), { topic: `c${message.conversation_id}` });
};

/**
 * Saves and delivers a message. Throws ChatError for anything the sender should see.
 * Returns the payload that was broadcast ({ ...message, tempId }).
 */
const postMessage = async (io, {
  conversationId, senderId, content = null, messageType = 'text', storageKey = null, thumbnailKey = null,
  originalFilename = null, mimeType = null, sizeBytes = null, tempId = null, durationMs = null, forwarded = null,
}) => {
  const allowedTypes = ['text', 'image', 'video', 'audio', 'document'];
  if (!allowedTypes.includes(messageType)) throw new ChatError('Unsupported message type.');
  if (messageType === 'text' && !String(content || '').trim()) throw new ChatError('Type a message first.');
  if (messageType !== 'text' && !storageKey) throw new ChatError('The attachment is missing.');
  // Voice messages: the length measured while recording (whole milliseconds, at most 4 hours).
  let duration = null;
  if (messageType === 'audio' && durationMs != null) {
    const value = Math.round(Number(durationMs));
    if (Number.isFinite(value) && value > 0 && value <= 4 * 60 * 60 * 1000) duration = value;
  }

  if (!(await chatModel.isParticipant(conversationId, senderId))) throw new ChatError('Not a participant of this conversation.', 403);
  if (await chatModel.isDirectWithDeletedUser(conversationId)) {
    throw new ChatError('This person\'s account was deleted. Messages can no longer be sent here.', 409);
  }

  // "Message yourself": nobody else is in it, so a note is read the moment it is written.
  const conversation = await chatModel.findConversationById(conversationId);
  const isSelf = conversation?.type === 'self';

  const message = await chatModel.createMessage({
    conversation_id: conversationId,
    sender_id: senderId,
    content: typeof content === 'string' ? content.slice(0, 10000) : content,
    message_type: messageType,
    storage_key: storageKey,
    thumbnail_key: thumbnailKey,
    original_filename: originalFilename,
    mime_type: mimeType,
    size_bytes: sizeBytes,
    duration_ms: duration,
    forwarded,
    status: isSelf ? 'read' : 'sent',
  });
  if (storageKey) forgetUpload(storageKey);

  const participantIds = await chatModel.findParticipantIds(conversationId);
  const recipientIds = participantIds.filter((id) => String(id) !== String(senderId));
  const payload = { ...message, tempId };

  // Every participant's personal room (covers the sender's other devices too).
  participantIds.forEach((id) => io.to(userRoom(id)).emit('message:new', payload));

  if (recipientIds.some((id) => isOnline(io, id))) {
    const delivered = await chatModel.markMessageDelivered(message.id);
    if (delivered) {
      participantIds.forEach((id) => io.to(userRoom(id)).emit('message:status', { messageId: message.id, conversationId, status: 'delivered' }));
    }
  }

  // Device notifications run in the background; the service worker hides them on a device where
  // ADMS is open and visible (the in-app toast shows instead).
  notifyRecipients({ message, recipientIds }).catch((error) => console.error('[push] message notification failed:', error.message));

  return payload;
};

// ---------- Uploads waiting for their message ----------
// A file is uploaded first and the message sent right after; in between, only its uploader may
// open it (the chat bubble previews it). Afterwards access comes from the message (canAccessMedia).
const pendingUploads = new Map(); // storageKey -> { userId, at }
const rememberUpload = (storageKey, userId) => {
  pendingUploads.set(storageKey, { userId: String(userId), at: Date.now() });
  if (pendingUploads.size > 5000) {
    const cutoff = Date.now() - 6 * 60 * 60 * 1000;
    pendingUploads.forEach((value, key) => { if (value.at < cutoff) pendingUploads.delete(key); });
  }
};
const forgetUpload = (storageKey) => pendingUploads.delete(storageKey);
const isOwnPendingUpload = (storageKey, userId) => {
  const entry = pendingUploads.get(storageKey);
  return Boolean(entry && entry.userId === String(userId) && Date.now() - entry.at < 6 * 60 * 60 * 1000);
};

// ---------- Forwarding ----------
const FORWARDABLE = ['text', 'image', 'video', 'audio', 'document'];
const MAX_FORWARD_MESSAGES = 30;
const MAX_FORWARD_TARGETS = 20;

const fileStillThere = (storageKey) => {
  if ((process.env.STORAGE_PROVIDER || 'local').toLowerCase() !== 'local') return true;
  try {
    const storage = require('../../storage');
    return require('fs').existsSync(storage.getPath(storageKey));
  } catch {
    return false;
  }
};

/**
 * Forwards messages (WhatsApp style) to conversations and/or people.
 *  - only messages from conversations the forwarder is in, not deleted, of a forwardable type;
 *  - attachments must still exist; the copy points at the same stored file, and the recipients can
 *    open it because the copy is now a message in their conversation (no other access is granted);
 *  - the original author is kept ({ fromUserId, fromName, ... }), also when forwarding a forward.
 * targets: { conversationIds: [], userIds: [] } (a person without a chat yet gets one).
 * Returns { forwarded: [{ conversationId, count }], skipped: [{ messageId, reason }], failedTargets: [...] }.
 */
const forwardMessages = async (io, { userId, messageIds = [], conversationIds = [], userIds = [] }) => {
  const ids = [...new Set((Array.isArray(messageIds) ? messageIds : []).map((id) => parseInt(id, 10)).filter(Number.isFinite))];
  if (!ids.length) throw new ChatError('Choose at least one message to forward.');
  if (ids.length > MAX_FORWARD_MESSAGES) throw new ChatError(`You can forward at most ${MAX_FORWARD_MESSAGES} messages at once.`);

  const targetConversations = [...new Set((Array.isArray(conversationIds) ? conversationIds : []).map((id) => parseInt(id, 10)).filter(Number.isFinite))];
  const targetUsers = [...new Set((Array.isArray(userIds) ? userIds : []).map((id) => parseInt(id, 10)).filter(Number.isFinite))];
  if (!targetConversations.length && !targetUsers.length) throw new ChatError('Choose who to forward to.');
  if (targetConversations.length + targetUsers.length > MAX_FORWARD_TARGETS) throw new ChatError(`You can forward to at most ${MAX_FORWARD_TARGETS} chats at once.`);

  // Which messages may go: checked against the forwarder's own access.
  const skipped = [];
  const sources = [];
  for (const id of ids) {
    const message = await chatModel.findMessageById(id);
    if (!message || !(await chatModel.isParticipant(message.conversation_id, userId))) { skipped.push({ messageId: id, reason: 'not-found' }); continue; }
    if (message.deleted_at) { skipped.push({ messageId: id, reason: 'deleted' }); continue; }
    if (!FORWARDABLE.includes(message.message_type)) { skipped.push({ messageId: id, reason: 'unsupported' }); continue; }
    if (message.message_type !== 'text' && (!message.storage_key || !fileStillThere(message.storage_key))) { skipped.push({ messageId: id, reason: 'attachment-missing' }); continue; }
    sources.push(message);
  }
  sources.sort((a, b) => new Date(a.created_at) - new Date(b.created_at) || a.id - b.id);
  if (!sources.length) throw new ChatError('None of the selected messages can be forwarded (deleted, a call entry, or the file is no longer available).');

  const authorIds = [...new Set(sources.map((m) => m.sender_id))];
  const { rows: authors } = await pool.query('SELECT id, username, full_name FROM users WHERE id = ANY($1)', [authorIds]);
  const authorName = new Map(authors.map((a) => [a.id, displayName(a)]));

  // Where to: conversations the forwarder is in, and people (their direct chat, created if needed).
  const destinations = [];
  const failedTargets = [];
  for (const conversationId of targetConversations) {
    if (!(await chatModel.isParticipant(conversationId, userId))) { failedTargets.push({ conversationId, reason: 'not-a-member' }); continue; }
    if (await chatModel.isDirectWithDeletedUser(conversationId)) { failedTargets.push({ conversationId, reason: 'deleted-user' }); continue; }
    destinations.push(conversationId);
  }
  for (const otherId of targetUsers) {
    if (String(otherId) === String(userId)) {
      destinations.push((await chatModel.getOrCreateSelfConversation(userId)).id);
      continue;
    }
    const { rows: [other] } = await pool.query('SELECT id FROM users WHERE id = $1', [otherId]);
    if (!other) { failedTargets.push({ userId: otherId, reason: 'not-found' }); continue; }
    destinations.push((await chatModel.getOrCreateDirectConversation(userId, otherId)).id);
  }

  const forwarded = [];
  for (const conversationId of [...new Set(destinations)]) {
    let count = 0;
    for (const source of sources) {
      const origin = source.forwarded && source.forwarded.fromUserId != null
        ? source.forwarded
        : { fromUserId: source.sender_id, fromName: authorName.get(source.sender_id) || 'Someone', originalMessageId: source.id, originalSentAt: source.created_at };
      await postMessage(io, {
        conversationId,
        senderId: userId,
        content: source.content,
        messageType: source.message_type,
        storageKey: source.storage_key,
        thumbnailKey: source.thumbnail_key,
        originalFilename: source.original_filename,
        mimeType: source.mime_type,
        sizeBytes: source.size_bytes,
        durationMs: source.duration_ms,
        forwarded: { ...origin, forwardedBy: userId, forwardedAt: new Date().toISOString() },
      });
      count += 1;
    }
    forwarded.push({ conversationId, count });
  }
  return { forwarded, skipped, failedTargets };
};

/** Marks a conversation read for one user and tells every participant (blue ticks). */
const markRead = async (io, conversationId, userId) => {
  if (!(await chatModel.isParticipant(conversationId, userId))) return [];
  const readIds = await chatModel.markConversationRead(conversationId, userId);
  if (readIds.length) {
    const participantIds = await chatModel.findParticipantIds(conversationId);
    participantIds.forEach((id) => io.to(userRoom(id)).emit('message:status:bulk', { conversationId, messageIds: readIds, status: 'read' }));
  }
  return readIds;
};

module.exports = { postMessage, markRead, notifyRecipients, previewText, displayName, ChatError, isOnline, formatClock, callSummary, forwardMessages, rememberUpload, isOwnPendingUpload };
