const pool = require('../config/db');

// ---------- Conversations ----------

// Finds an existing 1:1 conversation between two users, or null.
const findDirectConversation = async (userIdA, userIdB) => {
  const result = await pool.query(
    `SELECT c.*
     FROM conversations c
     JOIN conversation_participants p1 ON p1.conversation_id = c.id AND p1.user_id = $1
     JOIN conversation_participants p2 ON p2.conversation_id = c.id AND p2.user_id = $2
     WHERE c.type = 'direct'
     LIMIT 1`,
    [userIdA, userIdB]
  );
  return result.rows[0] || null;
};

const createConversation = async ({ type = 'direct', name = null, created_by }) => {
  const result = await pool.query(
    `INSERT INTO conversations (type, name, created_by) VALUES ($1, $2, $3) RETURNING *`,
    [type, name, created_by]
  );
  return result.rows[0];
};

const addParticipant = async (conversationId, userId) => {
  await pool.query(
    `INSERT INTO conversation_participants (conversation_id, user_id)
     VALUES ($1, $2)
     ON CONFLICT (conversation_id, user_id) DO NOTHING`,
    [conversationId, userId]
  );
};

// Gets or creates the 1:1 conversation between two users.
const getOrCreateDirectConversation = async (userIdA, userIdB) => {
  const existing = await findDirectConversation(userIdA, userIdB);
  if (existing) return existing;

  const conversation = await createConversation({ type: 'direct', created_by: userIdA });
  await addParticipant(conversation.id, userIdA);
  await addParticipant(conversation.id, userIdB);
  return conversation;
};

// Lists all conversations for a user, with the other participant(s), last message, and unread count.
// The last-message/unread calculations respect this user's own clear-chat
// timestamp (cleared_before) — a cleared conversation shows no preview and
// no stale unread count until a new message arrives after the clear.
//
// Direct and group conversations are fetched with separate queries and
// merged in JS. A single query using "the other participant" (as the old
// direct-only version did) produces one duplicated row per member for a
// group — this keeps each shape correct instead of trying to force both
// into one JOIN.
const findConversationsForUser = async (userId) => {
  const directResult = await pool.query(
    `SELECT
        c.id AS conversation_id,
        c.type,
        c.name,
        me.cleared_before,
        other.id AS other_user_id,
        other.username AS other_username,
        other.full_name AS other_full_name,
        other.profile_photo_url AS other_profile_photo_url,
        other.last_seen AS other_last_seen,
        NULL::int AS member_count,
        lm.id AS last_message_id,
        lm.content AS last_message_content,
        lm.message_type AS last_message_type,
        lm.sender_id AS last_message_sender_id,
        lm.status AS last_message_status,
        lm.deleted_at AS last_message_deleted_at,
        lm.created_at AS last_message_at,
        lm.duration_ms AS last_message_duration_ms,
        lm.metadata AS last_message_metadata,
        me.is_favorite,
        me.folder_id,
        me.is_pinned,
        me.pinned_at,
        COALESCE(unread.unread_count, 0) AS unread_count
     FROM conversation_participants me
     JOIN conversations c ON c.id = me.conversation_id AND c.type = 'direct'
     LEFT JOIN conversation_participants op ON op.conversation_id = c.id AND op.user_id != me.user_id
     LEFT JOIN users other ON other.id = op.user_id
     LEFT JOIN LATERAL (
        SELECT m.id, m.content, m.message_type, m.sender_id, m.status, m.deleted_at, m.created_at, m.duration_ms,
               m.metadata
        FROM messages m
        WHERE m.conversation_id = c.id
          AND m.created_at > COALESCE(me.cleared_before, '-infinity'::timestamp)
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT 1
     ) lm ON true
     LEFT JOIN LATERAL (
        SELECT COUNT(*) AS unread_count
        FROM messages m
        WHERE m.conversation_id = c.id
          AND m.sender_id != me.user_id
          AND m.status != 'read'
          AND m.created_at > COALESCE(me.cleared_before, '-infinity'::timestamp)
     ) unread ON true
     WHERE me.user_id = $1
       AND lm.id IS NOT NULL`,
    [userId]
  );

  const groupResult = await pool.query(
    `SELECT
        c.id AS conversation_id,
        c.type,
        c.name,
        c.avatar_url AS group_avatar_url,
        me.cleared_before,
        NULL::int AS other_user_id,
        NULL AS other_username,
        NULL AS other_full_name,
        NULL AS other_profile_photo_url,
        NULL::timestamp AS other_last_seen,
        (SELECT COUNT(*) FROM conversation_participants cp WHERE cp.conversation_id = c.id) AS member_count,
        lm.id AS last_message_id,
        lm.content AS last_message_content,
        lm.message_type AS last_message_type,
        lm.sender_id AS last_message_sender_id,
        lm.status AS last_message_status,
        lm.deleted_at AS last_message_deleted_at,
        lm.created_at AS last_message_at,
        lm.duration_ms AS last_message_duration_ms,
        lm.metadata AS last_message_metadata,
        me.is_favorite,
        me.folder_id,
        me.is_pinned,
        me.pinned_at,
        COALESCE(unread.unread_count, 0) AS unread_count
     FROM conversation_participants me
     JOIN conversations c ON c.id = me.conversation_id AND c.type = 'group'
     LEFT JOIN LATERAL (
        SELECT m.id, m.content, m.message_type, m.sender_id, m.status, m.deleted_at, m.created_at, m.duration_ms,
               m.metadata
        FROM messages m
        WHERE m.conversation_id = c.id
          AND m.created_at > COALESCE(me.cleared_before, '-infinity'::timestamp)
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT 1
     ) lm ON true
     LEFT JOIN LATERAL (
        SELECT COUNT(*) AS unread_count
        FROM messages m
        WHERE m.conversation_id = c.id
          AND m.sender_id != me.user_id
          AND m.status != 'read'
          AND m.created_at > COALESCE(me.cleared_before, '-infinity'::timestamp)
     ) unread ON true
     WHERE me.user_id = $1`,
    [userId]
  );

  // "Message yourself": listed even before the first note, with the person as the "other user".
  const selfResult = await pool.query(
    `SELECT
        c.id AS conversation_id,
        c.type,
        c.name,
        me.cleared_before,
        u.id AS other_user_id,
        u.username AS other_username,
        u.full_name AS other_full_name,
        u.profile_photo_url AS other_profile_photo_url,
        u.last_seen AS other_last_seen,
        NULL::int AS member_count,
        lm.id AS last_message_id,
        lm.content AS last_message_content,
        lm.message_type AS last_message_type,
        lm.sender_id AS last_message_sender_id,
        lm.status AS last_message_status,
        lm.deleted_at AS last_message_deleted_at,
        lm.created_at AS last_message_at,
        lm.duration_ms AS last_message_duration_ms,
        lm.metadata AS last_message_metadata,
        me.is_favorite,
        me.folder_id,
        me.is_pinned,
        me.pinned_at,
        0 AS unread_count
     FROM conversation_participants me
     JOIN conversations c ON c.id = me.conversation_id AND c.type = 'self'
     JOIN users u ON u.id = me.user_id
     LEFT JOIN LATERAL (
        SELECT m.id, m.content, m.message_type, m.sender_id, m.status, m.deleted_at, m.created_at, m.duration_ms, m.metadata
        FROM messages m
        WHERE m.conversation_id = c.id
          AND m.created_at > COALESCE(me.cleared_before, '-infinity'::timestamp)
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT 1
     ) lm ON true
     WHERE me.user_id = $1`,
    [userId]
  );

  return [...directResult.rows, ...groupResult.rows, ...selfResult.rows].sort((a, b) => {
    const at = a.last_message_at ? new Date(a.last_message_at).getTime() : 0;
    const bt = b.last_message_at ? new Date(b.last_message_at).getTime() : 0;
    return bt - at || (b.last_message_id || 0) - (a.last_message_id || 0);
  });
};

const findConversationById = async (conversationId) => {
  const result = await pool.query('SELECT * FROM conversations WHERE id = $1', [conversationId]);
  return result.rows[0] || null;
};

const findParticipantIds = async (conversationId) => {
  const result = await pool.query(
    'SELECT user_id FROM conversation_participants WHERE conversation_id = $1',
    [conversationId]
  );
  return result.rows.map((row) => row.user_id);
};

// True for a one-to-one conversation whose other person's account was deleted.
const isDirectWithDeletedUser = async (conversationId) => {
  const result = await pool.query(
    `SELECT c.type, (SELECT COUNT(*)::int FROM conversation_participants cp WHERE cp.conversation_id = c.id) AS members
       FROM conversations c WHERE c.id = $1`,
    [conversationId]
  );
  const row = result.rows[0];
  return Boolean(row && row.type === 'direct' && row.members < 2);
};

const isParticipant = async (conversationId, userId) => {
  const result = await pool.query(
    'SELECT 1 FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2',
    [conversationId, userId]
  );
  return result.rows.length > 0;
};

// "Message yourself": the person's own conversation (created on first use, one per user).
const getOrCreateSelfConversation = async (userId) => {
  const existing = await pool.query(`SELECT * FROM conversations WHERE type = 'self' AND created_by = $1`, [userId]);
  if (existing.rows[0]) {
    await addParticipant(existing.rows[0].id, userId);
    return existing.rows[0];
  }
  try {
    const conversation = await createConversation({ type: 'self', name: null, created_by: userId });
    await addParticipant(conversation.id, userId);
    return conversation;
  } catch (error) {
    if (error.code !== '23505') throw error; // created at the same moment by another tab
    const again = await pool.query(`SELECT * FROM conversations WHERE type = 'self' AND created_by = $1`, [userId]);
    return again.rows[0];
  }
};

const setConversationPinned = async (conversationId, userId, pinned) => {
  const result = await pool.query(
    `UPDATE conversation_participants SET is_pinned = $3, pinned_at = CASE WHEN $3 THEN NOW() ELSE NULL END
     WHERE conversation_id = $1 AND user_id = $2 RETURNING conversation_id, is_pinned, pinned_at`,
    [conversationId, userId, Boolean(pinned)]
  );
  return result.rows[0] || null;
};

// ---------- Pinned messages (per user) ----------

const pinMessage = async (userId, message) => {
  await pool.query(
    `INSERT INTO message_pins (user_id, message_id, conversation_id) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, message_id) DO NOTHING`,
    [userId, message.id, message.conversation_id]
  );
};

const unpinMessage = async (userId, messageId) => {
  await pool.query('DELETE FROM message_pins WHERE user_id = $1 AND message_id = $2', [userId, messageId]);
};

// This person's pinned messages in one conversation, newest pin first (deleted messages drop out).
const listPinnedMessages = async (userId, conversationId) => {
  const result = await pool.query(
    `SELECT m.*, mp.pinned_at, u.full_name AS sender_full_name, u.username AS sender_username
       FROM message_pins mp
       JOIN messages m ON m.id = mp.message_id AND m.deleted_at IS NULL
       LEFT JOIN users u ON u.id = m.sender_id
      WHERE mp.user_id = $1 AND mp.conversation_id = $2
      ORDER BY mp.pinned_at DESC`,
    [userId, conversationId]
  );
  return result.rows;
};

// ---------- Groups ----------

// Creates a group conversation and adds the creator (as admin) plus every
// given member id. Returns the conversation row.
const createGroupConversation = async ({ name, createdBy, memberIds = [] }) => {
  const conversation = await createConversation({ type: 'group', name, created_by: createdBy });

  const uniqueMemberIds = Array.from(new Set([createdBy, ...memberIds.map((id) => parseInt(id, 10))]));
  for (const memberId of uniqueMemberIds) {
    await pool.query(
      `INSERT INTO conversation_participants (conversation_id, user_id, is_admin)
       VALUES ($1, $2, $3)
       ON CONFLICT (conversation_id, user_id) DO NOTHING`,
      [conversation.id, memberId, memberId === createdBy]
    );
  }
  return conversation;
};

const isGroupAdmin = async (conversationId, userId) => {
  const result = await pool.query(
    `SELECT 1 FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2 AND is_admin = TRUE`,
    [conversationId, userId]
  );
  return result.rows.length > 0;
};

// Full roster for the group-info screen: every member with their profile
// fields and admin flag.
const getGroupParticipants = async (conversationId) => {
  const result = await pool.query(
    `SELECT u.id, u.username, u.full_name, u.profile_photo_url, u.last_seen, cp.is_admin, cp.joined_at
     FROM conversation_participants cp
     JOIN users u ON u.id = cp.user_id
     WHERE cp.conversation_id = $1
     ORDER BY cp.is_admin DESC, u.full_name NULLS LAST, u.username`,
    [conversationId]
  );
  return result.rows;
};

const addGroupParticipants = async (conversationId, userIds = []) => {
  for (const userId of userIds) {
    await addParticipant(conversationId, parseInt(userId, 10));
  }
  return getGroupParticipants(conversationId);
};

const removeGroupParticipant = async (conversationId, userId) => {
  await pool.query(
    `DELETE FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2`,
    [conversationId, userId]
  );
};

const setGroupParticipantAdmin = async (conversationId, userId, isAdmin) => {
  const result = await pool.query(
    `UPDATE conversation_participants SET is_admin = $3
     WHERE conversation_id = $1 AND user_id = $2
     RETURNING *`,
    [conversationId, userId, isAdmin]
  );
  return result.rows[0] || null;
};

// Guards against leaving zero admins behind (a group always needs at least
// one, otherwise nobody could manage it going forward).
const countGroupAdmins = async (conversationId) => {
  const result = await pool.query(
    `SELECT COUNT(*)::int AS count FROM conversation_participants WHERE conversation_id = $1 AND is_admin = TRUE`,
    [conversationId]
  );
  return result.rows[0]?.count || 0;
};

const countGroupMembers = async (conversationId) => {
  const result = await pool.query(
    `SELECT COUNT(*)::int AS count FROM conversation_participants WHERE conversation_id = $1`,
    [conversationId]
  );
  return result.rows[0]?.count || 0;
};

const updateGroupDetails = async (conversationId, { name, description, avatarUrl }) => {
  const result = await pool.query(
    `UPDATE conversations
     SET name = COALESCE($2, name),
         description = COALESCE($3, description),
         avatar_url = COALESCE($4, avatar_url)
     WHERE id = $1
     RETURNING *`,
    [conversationId, name ?? null, description ?? null, avatarUrl ?? null]
  );
  return result.rows[0] || null;
};

// ---------- Messages ----------

const createMessage = async ({
  conversation_id,
  sender_id,
  content,
  message_type = 'text',
  storage_key = null,
  thumbnail_key = null,
  original_filename = null,
  mime_type = null,
  size_bytes = null,
  duration_ms = null,
  call_id = null,
  metadata = null,
  forwarded = null,
  status = 'sent',
}, db = pool) => {
  const result = await db.query(
    `INSERT INTO messages (
        conversation_id, sender_id, content, message_type,
        storage_key, thumbnail_key, original_filename, mime_type, size_bytes, status, duration_ms, call_id, metadata, forwarded
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     RETURNING *`,
    [conversation_id, sender_id, content, message_type, storage_key, thumbnail_key, original_filename, mime_type, size_bytes, status, duration_ms, call_id, metadata ? JSON.stringify(metadata) : null, forwarded ? JSON.stringify(forwarded) : null]
  );
  return result.rows[0];
};

// Cursor-based pagination: pass beforeId (a message id already rendered) to
// fetch the next-older page. Omit it to get the most recent page. Also
// respects the user's own clear-chat cutoff, so cleared history never
// resurfaces via "load more" either.
const findMessages = async ({ conversationId, userId, beforeId = null, pageSize = 30 }) => {
  const resolvedPageSize = Math.max(1, Math.min(100, parseInt(pageSize, 10) || 30));

  const clearedBeforeResult = await pool.query(
    'SELECT cleared_before FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2',
    [conversationId, userId]
  );
  const clearedBefore = clearedBeforeResult.rows[0]?.cleared_before || null;

  const params = [conversationId, resolvedPageSize];
  let cursorClause = '';
  let clearedClause = '';

  if (beforeId) {
    params.push(beforeId);
    // (created_at, id) so messages sent in the same instant are never skipped or repeated between pages.
    cursorClause = `AND (m.created_at, m.id) < (SELECT created_at, id FROM messages WHERE id = $${params.length})`;
  }
  if (clearedBefore) {
    params.push(clearedBefore);
    clearedClause = `AND m.created_at > $${params.length}`;
  }

  // pinned: whether *this* person pinned the message (pins are per user).
  params.push(userId);
  const result = await pool.query(
    `SELECT m.*, (mp.message_id IS NOT NULL) AS pinned FROM messages m
     LEFT JOIN message_pins mp ON mp.message_id = m.id AND mp.user_id = $${params.length}
     WHERE m.conversation_id = $1
     ${cursorClause}
     ${clearedClause}
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT $2`,
    params
  );

  const messages = result.rows.reverse(); // oldest-first for rendering
  return { messages, hasMore: result.rows.length === resolvedPageSize };
};

const findMessageById = async (id) => {
  const result = await pool.query('SELECT * FROM messages WHERE id = $1', [id]);
  return result.rows[0] || null;
};

// Called when a user connects (or reconnects): flips every message that was
// sent to them while they were offline from 'sent' -> 'delivered'. Returns
// rows grouped enough for the socket layer to notify each original sender.
const markAllPendingDeliveredForUser = async (userId) => {
  const result = await pool.query(
    `UPDATE messages m
     SET status = 'delivered', delivered_at = NOW()
     FROM conversation_participants me
     WHERE me.conversation_id = m.conversation_id
       AND me.user_id = $1
       AND m.sender_id != $1
       AND m.status IN ('sent', 'notified')
     RETURNING m.id, m.conversation_id, m.sender_id`,
    [userId]
  );
  return result.rows;
};

const editMessage = async (messageId, senderId, newContent) => {
  const result = await pool.query(
    `UPDATE messages SET content = $1, edited_at = NOW()
     WHERE id = $2 AND sender_id = $3 AND deleted_at IS NULL AND message_type = 'text'
     RETURNING *`,
    [newContent, messageId, senderId]
  );
  return result.rows[0] || null;
};

// Soft delete ("delete for everyone", WhatsApp-style) — keeps the row as a
// tombstone so the thread still shows "This message was deleted" in place,
// rather than leaving a confusing gap.
const deleteMessage = async (messageId, senderId) => {
  const result = await pool.query(
    `UPDATE messages
     SET deleted_at = NOW(), content = NULL, storage_key = NULL, thumbnail_key = NULL
     WHERE id = $1 AND sender_id = $2 AND deleted_at IS NULL
     RETURNING *`,
    [messageId, senderId]
  );
  return result.rows[0] || null;
};

// "Clear chat" only affects the requesting user's own view — the other
// participant's history is untouched, matching WhatsApp behaviour.
const clearConversationForUser = async (conversationId, userId) => {
  await pool.query(
    `UPDATE conversation_participants SET cleared_before = NOW()
     WHERE conversation_id = $1 AND user_id = $2`,
    [conversationId, userId]
  );
};

const markMessageDelivered = async (messageId) => {
  const result = await pool.query(
    `UPDATE messages SET status = 'delivered', delivered_at = NOW()
     WHERE id = $1 AND status IN ('sent', 'notified')
     RETURNING *`,
    [messageId]
  );
  return result.rows[0] || null;
};

// The recipient's device showed a notification for this message (their app was closed).
// Only moves 'sent' forward: a message already delivered or read stays as it is.
const markMessageNotified = async (messageId) => {
  const result = await pool.query(
    `UPDATE messages SET status = 'notified', notified_at = NOW()
     WHERE id = $1 AND status = 'sent'
     RETURNING id, conversation_id, sender_id, notified_at`,
    [messageId]
  );
  return result.rows[0] || null;
};

// Marks every unread message sent by someone else in this conversation as read.
const markConversationRead = async (conversationId, readerUserId) => {
  const result = await pool.query(
    `UPDATE messages
     SET status = 'read', read_at = NOW()
     WHERE conversation_id = $1 AND sender_id != $2 AND status != 'read'
     RETURNING id`,
    [conversationId, readerUserId]
  );
  return result.rows.map((row) => row.id);
};

// ---------- Sidebar: Favorites and custom sections (per user) ----------

const listFolders = async (userId) => {
  const result = await pool.query(
    'SELECT id, name, position FROM chat_folders WHERE user_id = $1 ORDER BY position, id',
    [userId]
  );
  return result.rows;
};

const createFolder = async (userId, name) => {
  const result = await pool.query(
    `INSERT INTO chat_folders (user_id, name, position)
     VALUES ($1, $2, COALESCE((SELECT MAX(position) + 1 FROM chat_folders WHERE user_id = $1), 0))
     RETURNING id, name, position`,
    [userId, name]
  );
  return result.rows[0];
};

const renameFolder = async (userId, folderId, name) => {
  const result = await pool.query(
    'UPDATE chat_folders SET name = $3 WHERE id = $2 AND user_id = $1 RETURNING id, name, position',
    [userId, folderId, name]
  );
  return result.rows[0] || null;
};

// Deleting a section moves its chats back to Recent / Groups (folder_id is set to NULL by the FK).
const deleteFolder = async (userId, folderId) => {
  const result = await pool.query('DELETE FROM chat_folders WHERE id = $2 AND user_id = $1', [userId, folderId]);
  return result.rowCount > 0;
};

const folderBelongsToUser = async (userId, folderId) => {
  const result = await pool.query('SELECT 1 FROM chat_folders WHERE id = $2 AND user_id = $1', [userId, folderId]);
  return result.rows.length > 0;
};

const setConversationFolder = async (conversationId, userId, folderId) => {
  const result = await pool.query(
    `UPDATE conversation_participants SET folder_id = $3
     WHERE conversation_id = $1 AND user_id = $2 RETURNING conversation_id, folder_id, is_favorite`,
    [conversationId, userId, folderId]
  );
  return result.rows[0] || null;
};

const setConversationFavorite = async (conversationId, userId, favorite) => {
  const result = await pool.query(
    `UPDATE conversation_participants SET is_favorite = $3
     WHERE conversation_id = $1 AND user_id = $2 RETURNING conversation_id, folder_id, is_favorite`,
    [conversationId, userId, favorite]
  );
  return result.rows[0] || null;
};

// May this person open this stored file? Only when it belongs to a (not deleted) message in a
// conversation they are part of — forwarded copies count, a guessed or old key does not.
const canAccessMedia = async (userId, key) => {
  const result = await pool.query(
    `SELECT 1 FROM messages m
       JOIN conversation_participants cp ON cp.conversation_id = m.conversation_id AND cp.user_id = $1
      WHERE (m.storage_key = $2 OR m.thumbnail_key = $2) AND m.deleted_at IS NULL
      LIMIT 1`,
    [userId, key]
  );
  return result.rows.length > 0;
};

// Profile card in chat: groups both people are in.
const findCommonGroups = async (userIdA, userIdB) => {
  const result = await pool.query(
    `SELECT c.id, c.name FROM conversations c
       JOIN conversation_participants a ON a.conversation_id = c.id AND a.user_id = $1
       JOIN conversation_participants b ON b.conversation_id = c.id AND b.user_id = $2
      WHERE c.type = 'group' ORDER BY c.name`,
    [userIdA, userIdB]
  );
  return result.rows;
};

// ---------- Presence ----------

const setUserLastSeen = async (userId) => {
  await pool.query('UPDATE users SET last_seen = NOW() WHERE id = $1', [userId]);
};

const getUserLastSeen = async (userId) => {
  const result = await pool.query('SELECT last_seen FROM users WHERE id = $1', [userId]);
  return result.rows[0]?.last_seen || null;
};

module.exports = {
  getOrCreateSelfConversation,
  setConversationPinned,
  pinMessage,
  unpinMessage,
  listPinnedMessages,
  canAccessMedia,
  findCommonGroups,
  findDirectConversation,
  listFolders,
  createFolder,
  renameFolder,
  deleteFolder,
  folderBelongsToUser,
  setConversationFolder,
  setConversationFavorite,
  markMessageNotified,
  isDirectWithDeletedUser,
  getOrCreateDirectConversation,
  findConversationsForUser,
  findConversationById,
  findParticipantIds,
  isParticipant,
  createGroupConversation,
  isGroupAdmin,
  getGroupParticipants,
  addGroupParticipants,
  removeGroupParticipant,
  setGroupParticipantAdmin,
  countGroupAdmins,
  countGroupMembers,
  updateGroupDetails,
  createMessage,
  findMessages,
  findMessageById,
  editMessage,
  deleteMessage,
  clearConversationForUser,
  markAllPendingDeliveredForUser,
  markMessageDelivered,
  markConversationRead,
  setUserLastSeen,
  getUserLastSeen,
};