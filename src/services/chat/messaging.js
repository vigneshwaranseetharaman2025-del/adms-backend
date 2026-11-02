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
    case 'audio': return '🎤 Voice message';
    case 'document': return `📄 ${message.original_filename || 'Document'}`;
    default: return 'New message';
  }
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
  originalFilename = null, mimeType = null, sizeBytes = null, tempId = null,
}) => {
  const allowedTypes = ['text', 'image', 'video', 'audio', 'document'];
  if (!allowedTypes.includes(messageType)) throw new ChatError('Unsupported message type.');
  if (messageType === 'text' && !String(content || '').trim()) throw new ChatError('Type a message first.');
  if (messageType !== 'text' && !storageKey) throw new ChatError('The attachment is missing.');

  if (!(await chatModel.isParticipant(conversationId, senderId))) throw new ChatError('Not a participant of this conversation.', 403);
  if (await chatModel.isDirectWithDeletedUser(conversationId)) {
    throw new ChatError('This person\'s account was deleted. Messages can no longer be sent here.', 409);
  }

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
  });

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

module.exports = { postMessage, markRead, notifyRecipients, previewText, displayName, ChatError, isOnline };
