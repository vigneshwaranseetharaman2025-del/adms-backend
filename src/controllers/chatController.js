const crypto = require('crypto');
const sharp = require('sharp');
const storage = require('../storage');
const chatModel = require('../models/chatModel');
const pool = require('../config/db');
const { findUserById, findAllUsersExcept } = require('../models/userModel');
const { rememberUpload, isOwnPendingUpload } = require('../services/chat/messaging');

const buildKey = (prefix, originalName) => {
  const ext = originalName.includes('.') ? originalName.slice(originalName.lastIndexOf('.')) : '';
  const hash = crypto.randomUUID();
  const dateSegment = new Date().toISOString().slice(0, 10);
  return `chat/${prefix}/${dateSegment}/${hash}${ext}`;
};

const isImageMimeType = (mimeType) => typeof mimeType === 'string' && mimeType.startsWith('image/');
const isVideoMimeType = (mimeType) => typeof mimeType === 'string' && mimeType.startsWith('video/');

const AUDIO_TYPES = { webm: 'audio/webm', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav' };

const mediaTypeFromKey = (key) => {
  const extension = key.split('?')[0].split('.').pop()?.toLowerCase();
  // Voice messages are stored under chat/audio/ (a .webm there is audio, not video).
  if (key.startsWith('chat/audio/') && AUDIO_TYPES[extension]) return AUDIO_TYPES[extension];
  const types = {
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    ogg: 'audio/ogg',
    wav: 'audio/wav',
  };
  return types[extension] || 'application/octet-stream';
};

// Group participant rows come back from the DB in snake_case; the rest of
// this API is camelCase, so normalize before sending to the client.
const mapParticipant = (p) => ({
  id: p.id,
  username: p.username,
  fullName: p.full_name,
  profilePhotoUrl: p.profile_photo_url,
  lastSeen: p.last_seen,
  isAdmin: p.is_admin,
  joinedAt: p.joined_at,
});

// GET /api/chat/conversations
const getConversations = async (req, res, next) => {
  try {
    const rows = await chatModel.findConversationsForUser(req.user.id);
    const conversations = rows.map((row) => ({
      conversationId: row.conversation_id,
      type: row.type,
      name: row.name,
      avatarUrl: row.group_avatar_url || null,
      memberCount: row.member_count != null ? parseInt(row.member_count, 10) : null,
      otherUser: row.other_user_id
        ? {
            id: row.other_user_id,
            username: row.other_username,
            fullName: row.other_full_name,
            profilePhotoUrl: row.other_profile_photo_url,
            lastSeen: row.other_last_seen,
          }
        : row.type === 'direct'
          ? { id: null, username: null, fullName: 'Deleted user', profilePhotoUrl: null, lastSeen: null, deleted: true }
          : null,
      lastMessage: row.last_message_id
        ? {
            id: row.last_message_id,
            content: row.last_message_content,
            type: row.last_message_type,
            senderId: row.last_message_sender_id,
            status: row.last_message_status,
            createdAt: row.last_message_at,
            durationMs: row.last_message_duration_ms ?? null,
            call: row.last_message_metadata || null,
          }
        : null,
      unreadCount: parseInt(row.unread_count, 10) || 0,
      isFavorite: Boolean(row.is_favorite),
      folderId: row.folder_id ?? null,
      isPinned: Boolean(row.is_pinned),
      pinnedAt: row.pinned_at || null,
    }));
    // The person's own sidebar sections (Favorites is a flag on each conversation).
    const folders = await chatModel.listFolders(req.user.id);
    res.json({ conversations, folders });
  } catch (error) {
    next(error);
  }
};

// ---------- Sidebar sections (Teams-style), stored per user ----------
const FOLDER_NAME_MAX = 60;
const cleanFolderName = (value) => String(value || '').replace(/\s+/g, ' ').trim();

// GET /api/chat/folders
const getFolders = async (req, res, next) => {
  try {
    res.json({ folders: await chatModel.listFolders(req.user.id) });
  } catch (error) {
    next(error);
  }
};

// POST /api/chat/folders { name }
const createFolder = async (req, res, next) => {
  try {
    const name = cleanFolderName(req.body?.name);
    if (!name) return res.status(400).json({ message: 'Give the section a name.' });
    if (name.length > FOLDER_NAME_MAX) return res.status(400).json({ message: `Section names can be at most ${FOLDER_NAME_MAX} characters.` });
    if (['favorites', 'favourites', 'recent', 'groups', 'chats'].includes(name.toLowerCase())) {
      return res.status(400).json({ message: `"${name}" is a built-in section. Choose another name.` });
    }
    const folder = await chatModel.createFolder(req.user.id, name);
    res.status(201).json({ folder });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ message: 'You already have a section with that name.' });
    next(error);
  }
};

// PATCH /api/chat/folders/:id { name }
const renameFolder = async (req, res, next) => {
  try {
    const name = cleanFolderName(req.body?.name);
    if (!name) return res.status(400).json({ message: 'Give the section a name.' });
    if (name.length > FOLDER_NAME_MAX) return res.status(400).json({ message: `Section names can be at most ${FOLDER_NAME_MAX} characters.` });
    const folder = await chatModel.renameFolder(req.user.id, parseInt(req.params.id, 10), name);
    if (!folder) return res.status(404).json({ message: 'Section not found.' });
    res.json({ folder });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ message: 'You already have a section with that name.' });
    next(error);
  }
};

// DELETE /api/chat/folders/:id — its chats go back to Recent / Groups
const deleteFolder = async (req, res, next) => {
  try {
    const deleted = await chatModel.deleteFolder(req.user.id, parseInt(req.params.id, 10));
    if (!deleted) return res.status(404).json({ message: 'Section not found.' });
    res.json({ deleted: true });
  } catch (error) {
    next(error);
  }
};

// PUT /api/chat/conversations/:id/folder { folderId | null }
const setConversationFolder = async (req, res, next) => {
  try {
    const conversationId = parseInt(req.params.id, 10);
    const folderId = req.body?.folderId == null ? null : parseInt(req.body.folderId, 10);
    if (!(await chatModel.isParticipant(conversationId, req.user.id))) {
      return res.status(403).json({ message: 'You are not part of this conversation.' });
    }
    if (folderId != null && !(await chatModel.folderBelongsToUser(req.user.id, folderId))) {
      return res.status(404).json({ message: 'Section not found.' });
    }
    const row = await chatModel.setConversationFolder(conversationId, req.user.id, folderId);
    res.json({ conversationId, folderId: row?.folder_id ?? null, isFavorite: Boolean(row?.is_favorite) });
  } catch (error) {
    next(error);
  }
};

// PUT /api/chat/conversations/:id/favorite { favorite: true|false }
const setConversationFavorite = async (req, res, next) => {
  try {
    const conversationId = parseInt(req.params.id, 10);
    if (!(await chatModel.isParticipant(conversationId, req.user.id))) {
      return res.status(403).json({ message: 'You are not part of this conversation.' });
    }
    const row = await chatModel.setConversationFavorite(conversationId, req.user.id, Boolean(req.body?.favorite));
    res.json({ conversationId, isFavorite: Boolean(row?.is_favorite), folderId: row?.folder_id ?? null });
  } catch (error) {
    next(error);
  }
};

// PUT /api/chat/conversations/:id/pin { pinned: true|false } — per user
const setConversationPinned = async (req, res, next) => {
  try {
    const conversationId = parseInt(req.params.id, 10);
    if (!(await chatModel.isParticipant(conversationId, req.user.id))) {
      return res.status(403).json({ message: 'You are not part of this conversation.' });
    }
    const row = await chatModel.setConversationPinned(conversationId, req.user.id, Boolean(req.body?.pinned));
    res.json({ conversationId, isPinned: Boolean(row?.is_pinned), pinnedAt: row?.pinned_at || null });
  } catch (error) {
    next(error);
  }
};

const mapPinnedMessage = (m) => ({
  id: m.id,
  conversationId: m.conversation_id,
  senderId: m.sender_id,
  senderName: String(m.sender_full_name || '').trim() || m.sender_username || 'Someone',
  type: m.message_type,
  content: m.content,
  originalFilename: m.original_filename,
  durationMs: m.duration_ms,
  createdAt: m.created_at,
  pinnedAt: m.pinned_at,
});

// GET /api/chat/conversations/:id/pins — this person's pinned messages in the chat
const getPinnedMessages = async (req, res, next) => {
  try {
    const conversationId = parseInt(req.params.id, 10);
    if (!(await chatModel.isParticipant(conversationId, req.user.id))) {
      return res.status(403).json({ message: 'You are not part of this conversation.' });
    }
    res.json({ pins: (await chatModel.listPinnedMessages(req.user.id, conversationId)).map(mapPinnedMessage) });
  } catch (error) {
    next(error);
  }
};

// PUT /api/chat/messages/:id/pin { pinned: true|false } — per user
const setMessagePinned = async (req, res, next) => {
  try {
    const messageId = parseInt(req.params.id, 10);
    const message = await chatModel.findMessageById(messageId);
    if (!message || !(await chatModel.isParticipant(message.conversation_id, req.user.id))) {
      return res.status(404).json({ message: 'Message not found.' });
    }
    if (req.body?.pinned) {
      if (message.deleted_at) return res.status(400).json({ message: 'A deleted message cannot be pinned.' });
      await chatModel.pinMessage(req.user.id, message);
    } else {
      await chatModel.unpinMessage(req.user.id, messageId);
    }
    const pins = (await chatModel.listPinnedMessages(req.user.id, message.conversation_id)).map(mapPinnedMessage);
    res.json({ messageId, pinned: Boolean(req.body?.pinned), pins });
  } catch (error) {
    next(error);
  }
};

// POST /api/chat/conversations/self — "Message yourself" (only the person is in it)
const openSelfConversation = async (req, res, next) => {
  try {
    const conversation = await chatModel.getOrCreateSelfConversation(req.user.id);
    const me = await findUserById(req.user.id);
    res.json({
      conversationId: conversation.id,
      type: 'self',
      otherUser: { id: me.id, username: me.username, fullName: me.full_name, profilePhotoUrl: me.profile_photo_url, lastSeen: me.last_seen },
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/chat/users/:id/profile — read-only profile card for chat (anyone signed in to chat)
const getChatUserProfile = async (req, res, next) => {
  try {
    const userId = parseInt(req.params.id, 10);
    if (!Number.isFinite(userId)) return res.status(400).json({ message: 'Invalid user id.' });
    const { rows: [u] } = await pool.query(
      `SELECT u.id, u.username, u.full_name, u.email, u.employee_id, u.department, u.role, u.join_date,
              u.location, u.phone_number, u.bio, u.profile_photo_url, u.last_seen, u.created_at,
              m.full_name AS manager_name, m.username AS manager_username
         FROM users u LEFT JOIN users m ON m.id = u.manager_id
        WHERE u.id = $1`,
      [userId]
    );
    if (!u) return res.status(404).json({ message: 'This person is no longer in ADMS.' });
    const isMe = userId === req.user.id;
    const [commonGroups, direct] = await Promise.all([
      isMe ? [] : chatModel.findCommonGroups(req.user.id, userId),
      isMe ? null : chatModel.findDirectConversation(req.user.id, userId),
    ]);
    const io = req.app.get('io');
    const online = Boolean(io?.sockets?.adapter?.rooms?.get(`user:${userId}`)?.size);
    res.json({
      profile: {
        id: u.id,
        username: u.username,
        fullName: u.full_name,
        email: u.email,
        employeeId: u.employee_id,
        department: u.department,
        jobTitle: u.role,
        joinDate: u.join_date ? (u.join_date instanceof Date ? `${u.join_date.getFullYear()}-${String(u.join_date.getMonth() + 1).padStart(2, '0')}-${String(u.join_date.getDate()).padStart(2, '0')}` : String(u.join_date).slice(0, 10)) : null,
        location: u.location,
        phoneNumber: u.phone_number,
        bio: u.bio,
        manager: String(u.manager_name || '').trim() || u.manager_username || null,
        profilePhotoUrl: u.profile_photo_url,
        lastSeen: u.last_seen,
        online,
        isMe,
        commonGroups: commonGroups.map((g) => ({ conversationId: g.id, name: g.name })),
        directConversationId: direct?.id || null,
      },
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/chat/users — directory for starting a new conversation
const getChatUsers = async (req, res, next) => {
  try {
    const users = await findAllUsersExcept(req.user.id);
    res.json({
      users: users.map((u) => ({
        id: u.id,
        username: u.username,
        fullName: u.full_name,
        department: u.department,
        role: u.role,
        profilePhotoUrl: u.profile_photo_url,
        lastSeen: u.last_seen,
      })),
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/chat/conversations/direct  { userId }
const openDirectConversation = async (req, res, next) => {
  try {
    const otherUserId = parseInt(req.body.userId, 10);
    if (!otherUserId || otherUserId === req.user.id) {
      return res.status(400).json({ message: 'A valid target userId is required.' });
    }

    const otherUser = await findUserById(otherUserId);
    if (!otherUser) {
      return res.status(404).json({ message: 'User not found.' });
    }

    const conversation = await chatModel.getOrCreateDirectConversation(req.user.id, otherUserId);
    res.status(200).json({ conversationId: conversation.id, type: conversation.type });
  } catch (error) {
    next(error);
  }
};

// POST /api/chat/groups  { name, memberIds: [] }
const createGroup = async (req, res, next) => {
  try {
    const { name, memberIds = [] } = req.body || {};
    if (!name || !name.trim()) {
      return res.status(400).json({ message: 'Group name is required.' });
    }
    if (!Array.isArray(memberIds) || memberIds.length === 0) {
      return res.status(400).json({ message: 'At least one member is required to create a group.' });
    }

    const conversation = await chatModel.createGroupConversation({
      name: name.trim(),
      createdBy: req.user.id,
      memberIds,
    });
    const participants = await chatModel.getGroupParticipants(conversation.id);
    res.status(201).json({
      conversationId: conversation.id,
      type: 'group',
      name: conversation.name,
      participants: participants.map(mapParticipant),
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/chat/groups/:id — group-info screen data
const getGroupInfo = async (req, res, next) => {
  try {
    const conversationId = parseInt(req.params.id, 10);
    const allowed = await chatModel.isParticipant(conversationId, req.user.id);
    if (!allowed) {
      return res.status(403).json({ message: 'You are not part of this group.' });
    }
    const conversation = await chatModel.findConversationById(conversationId);
    if (!conversation || conversation.type !== 'group') {
      return res.status(404).json({ message: 'Group not found.' });
    }
    const participants = await chatModel.getGroupParticipants(conversationId);
    res.json({
      conversationId,
      name: conversation.name,
      description: conversation.description,
      avatarUrl: conversation.avatar_url,
      memberCount: participants.length,
      participants: participants.map(mapParticipant),
      isAdmin: participants.some((p) => p.id === req.user.id && p.is_admin),
    });
  } catch (error) {
    next(error);
  }
};

// PATCH /api/chat/groups/:id  { name, description }
const updateGroup = async (req, res, next) => {
  try {
    const conversationId = parseInt(req.params.id, 10);
    const isAdmin = await chatModel.isGroupAdmin(conversationId, req.user.id);
    if (!isAdmin) {
      return res.status(403).json({ message: 'Only group admins can edit group details.' });
    }
    const { name, description } = req.body || {};
    const updated = await chatModel.updateGroupDetails(conversationId, { name, description });
    res.json({ conversationId, name: updated.name, description: updated.description });
  } catch (error) {
    next(error);
  }
};

// POST /api/chat/groups/:id/participants  { userIds: [] } — admin only
const addGroupParticipants = async (req, res, next) => {
  try {
    const conversationId = parseInt(req.params.id, 10);
    const isAdmin = await chatModel.isGroupAdmin(conversationId, req.user.id);
    if (!isAdmin) {
      return res.status(403).json({ message: 'Only group admins can add participants.' });
    }
    const { userIds = [] } = req.body || {};
    if (!Array.isArray(userIds) || userIds.length === 0) {
      return res.status(400).json({ message: 'userIds is required.' });
    }
    const participants = await chatModel.addGroupParticipants(conversationId, userIds);
    const mapped = participants.map(mapParticipant);
    req.app.get('io')?.emitToConversation?.(conversationId, 'group:participants-updated', { conversationId, participants: mapped });
    res.json({ conversationId, participants: mapped });
  } catch (error) {
    next(error);
  }
};

// DELETE /api/chat/groups/:id/participants/:userId — admin only (or self, to leave)
const removeGroupParticipant = async (req, res, next) => {
  try {
    const conversationId = parseInt(req.params.id, 10);
    const targetUserId = parseInt(req.params.userId, 10);
    const isSelf = targetUserId === req.user.id;
    const isAdmin = await chatModel.isGroupAdmin(conversationId, req.user.id);

    if (!isSelf && !isAdmin) {
      return res.status(403).json({ message: 'Only group admins can remove other participants.' });
    }

    // Don't allow the last admin to leave/be removed while other members remain —
    // the group would be left unmanageable.
    const targetIsAdmin = await chatModel.isGroupAdmin(conversationId, targetUserId);
    if (targetIsAdmin) {
      const adminCount = await chatModel.countGroupAdmins(conversationId);
      const memberCount = await chatModel.countGroupMembers(conversationId);
      if (adminCount <= 1 && memberCount > 1) {
        return res.status(400).json({
          message: 'Assign another admin before removing the last admin from a group with other members.',
        });
      }
    }

    await chatModel.removeGroupParticipant(conversationId, targetUserId);
    const participants = await chatModel.getGroupParticipants(conversationId);
    const mapped = participants.map(mapParticipant);
    req.app.get('io')?.emitToConversation?.(conversationId, 'group:participants-updated', { conversationId, participants: mapped });
    res.json({ conversationId, participants: mapped, removedUserId: targetUserId, left: isSelf });
  } catch (error) {
    next(error);
  }
};

// PATCH /api/chat/groups/:id/admins/:userId  { isAdmin: true|false } — admin only
const setGroupParticipantAdmin = async (req, res, next) => {
  try {
    const conversationId = parseInt(req.params.id, 10);
    const targetUserId = parseInt(req.params.userId, 10);
    const isAdmin = await chatModel.isGroupAdmin(conversationId, req.user.id);
    if (!isAdmin) {
      return res.status(403).json({ message: 'Only group admins can assign/remove admins.' });
    }
    const { isAdmin: makeAdmin } = req.body || {};

    if (makeAdmin === false) {
      const adminCount = await chatModel.countGroupAdmins(conversationId);
      if (adminCount <= 1) {
        return res.status(400).json({ message: 'A group must have at least one admin.' });
      }
    }

    await chatModel.setGroupParticipantAdmin(conversationId, targetUserId, Boolean(makeAdmin));
    const participants = await chatModel.getGroupParticipants(conversationId);
    const mapped = participants.map(mapParticipant);
    req.app.get('io')?.emitToConversation?.(conversationId, 'group:participants-updated', { conversationId, participants: mapped });
    res.json({ conversationId, participants: mapped });
  } catch (error) {
    next(error);
  }
};

// GET /api/chat/conversations/:id/messages?beforeId=&pageSize=
const getMessages = async (req, res, next) => {
  try {
    const conversationId = parseInt(req.params.id, 10);
    const allowed = await chatModel.isParticipant(conversationId, req.user.id);
    if (!allowed) {
      return res.status(403).json({ message: 'You are not part of this conversation.' });
    }

    const { beforeId, pageSize } = req.query;
    const { messages, hasMore } = await chatModel.findMessages({
      conversationId,
      userId: req.user.id,
      beforeId: beforeId ? parseInt(beforeId, 10) : null,
      pageSize,
    });
    res.json({ conversationId, messages, hasMore });
  } catch (error) {
    next(error);
  }
};

// POST /api/chat/conversations/:id/clear — clears history for this user only
const clearConversation = async (req, res, next) => {
  try {
    const conversationId = parseInt(req.params.id, 10);
    const allowed = await chatModel.isParticipant(conversationId, req.user.id);
    if (!allowed) {
      return res.status(403).json({ message: 'You are not part of this conversation.' });
    }
    await chatModel.clearConversationForUser(conversationId, req.user.id);
    res.json({ conversationId, cleared: true });
  } catch (error) {
    next(error);
  }
};

// POST /api/chat/conversations/:id/read
// Marks all inbound messages as read; the caller should also emit this over
// the socket (see chatSocket.js) so the sender's tick updates live. This REST
// endpoint exists so read state is correct even after a page refresh.
const markConversationRead = async (req, res, next) => {
  try {
    const conversationId = parseInt(req.params.id, 10);
    const allowed = await chatModel.isParticipant(conversationId, req.user.id);
    if (!allowed) {
      return res.status(403).json({ message: 'You are not part of this conversation.' });
    }
    const readIds = await chatModel.markConversationRead(conversationId, req.user.id);
    res.json({ conversationId, readMessageIds: readIds });
  } catch (error) {
    next(error);
  }
};

// POST /api/chat/conversations/:id/media  (multipart 'file')
// Uploads an image/video/document for a chat message and returns the keys
// to send along with the socket 'message:send' event. Mirrors
// documentController's upload + thumbnail flow so it reuses the same
// storage provider and uploads/ layout (just under a chat/ prefix).
const uploadChatMedia = async (req, res, next) => {
  try {
    const conversationId = parseInt(req.params.id, 10);
    const allowed = await chatModel.isParticipant(conversationId, req.user.id);
    if (!allowed) {
      return res.status(403).json({ message: 'You are not part of this conversation.' });
    }

    const file = req.file;
    if (!file) {
      return res.status(400).json({ message: 'File is required.' });
    }

    const mimeType = file.mimetype;
    let messageType = 'document';
    if (isImageMimeType(mimeType)) messageType = 'image';
    else if (isVideoMimeType(mimeType)) messageType = 'video';
    else if (mimeType?.startsWith('audio/')) messageType = 'audio';

    const storageKey = buildKey(
      { image: 'photos', video: 'videos', audio: 'audio' }[messageType] || 'docs',
      file.originalname
    );
    await storage.upload(storageKey, file.buffer, mimeType);

    let thumbnailKey = null;
    if (isImageMimeType(mimeType)) {
      thumbnailKey = buildKey('thumbnails', file.originalname);
      const thumbnailBuffer = await sharp(file.buffer)
        .resize(300, 300, { fit: 'cover', position: sharp.strategy.entropy })
        .webp({ quality: 80 })
        .toBuffer();
      await storage.upload(thumbnailKey, thumbnailBuffer, 'image/webp');
    }
    // Video thumbnails need ffmpeg (not currently a dependency); the client
    // falls back to a video-file icon/poster until that's added.

    // Until its message is sent, only the uploader may open (preview) the file.
    rememberUpload(storageKey, req.user.id);
    if (thumbnailKey) rememberUpload(thumbnailKey, req.user.id);

    res.status(201).json({
      messageType,
      storageKey,
      thumbnailKey,
      originalFilename: file.originalname,
      mimeType,
      sizeBytes: file.size,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/chat/media?key=chat/photos/2026-08-10/uuid.jpg
// Query param instead of a path wildcard on purpose — Express 5 (path-to-regexp v8)
// changed wildcard syntax, so a plain query string sidesteps that entirely.
const streamChatMedia = async (req, res, next) => {
  try {
    const key = req.query.key;
    if (!key || !/^(chat|documents|gallery)\//.test(key) || key.includes('..')) {
      return res.status(400).json({ message: 'Invalid media key.' });
    }
    // Only files of messages in the person's own conversations (forwarded copies included), or a
    // file they uploaded a moment ago and are about to send. Knowing a key is not enough.
    if (!isOwnPendingUpload(key, req.user.id) && !(await chatModel.canAccessMedia(req.user.id, key))) {
      return res.status(403).json({ message: 'You do not have access to this file.' });
    }

    if ((process.env.STORAGE_PROVIDER || 'local').toLowerCase() === 'local') {
      const stream = storage.getStream(key);
      res.setHeader('Content-Type', mediaTypeFromKey(key));
      res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
      stream.on('error', () => res.status(404).json({ message: 'File not found.' }));
      stream.pipe(res);
      return;
    }

    const url = await storage.getUrl(key);
    res.redirect(url);
  } catch (error) {
    next(error);
  }
};

module.exports = {
  setConversationPinned,
  getPinnedMessages,
  setMessagePinned,
  openSelfConversation,
  getChatUserProfile,
  getFolders,
  createFolder,
  renameFolder,
  deleteFolder,
  setConversationFolder,
  setConversationFavorite,
  getChatUsers,
  getConversations,
  openDirectConversation,
  createGroup,
  getGroupInfo,
  updateGroup,
  addGroupParticipants,
  removeGroupParticipant,
  setGroupParticipantAdmin,
  getMessages,
  clearConversation,
  markConversationRead,
  uploadChatMedia,
  streamChatMedia,
};