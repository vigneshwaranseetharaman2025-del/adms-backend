const pool = require('../config/db');

// Creates a call row plus a call_participants row for the caller (already
// 'joined') and one per callee (starting 'ringing'). Works for both a 1:1
// call (one calleeId) and a group call (many calleeIds).
const createCall = async ({ conversationId, callerId, calleeIds = [], callType = 'audio', isGroup = false }) => {
  const callResult = await pool.query(
    `INSERT INTO calls (conversation_id, caller_id, call_type, is_group, status, started_at, last_activity_at)
     VALUES ($1, $2, $3, $4, 'ringing', NOW(), NOW())
     RETURNING *`,
    [conversationId, callerId, callType, isGroup]
  );
  const call = callResult.rows[0];

  await pool.query(
    `INSERT INTO call_participants (call_id, user_id, role, status, joined_at)
     VALUES ($1, $2, 'caller', 'joined', NOW())`,
    [call.id, callerId]
  );

  for (const calleeId of calleeIds) {
    await pool.query(
      `INSERT INTO call_participants (call_id, user_id, role, status)
       VALUES ($1, $2, 'callee', 'ringing')
       ON CONFLICT (call_id, user_id) DO NOTHING`,
      [call.id, calleeId]
    );
  }

  return call;
};

const getCallById = async (callId) => {
  const result = await pool.query('SELECT * FROM calls WHERE id = $1', [callId]);
  return result.rows[0] || null;
};

// Finds the most recent still-ringing/ongoing call for a 1:1 conversation —
// used to correlate a bare 'call:answer'/'call:reject'/'call:end' socket
// event (which only carries the other user's id) back to its DB row.
const getActiveCallForConversation = async (conversationId) => {
  const result = await pool.query(
    `SELECT * FROM calls
     WHERE conversation_id = $1 AND status IN ('ringing', 'ongoing')
     ORDER BY started_at DESC LIMIT 1`,
    [conversationId]
  );
  return result.rows[0] || null;
};

// The first person other than the caller who joins makes the call 'ongoing' (answered_at = start of
// the talk time). The caller's own join (group calls) does not count as an answer, otherwise a group
// call nobody picked up would be logged as "completed".
const markParticipantJoined = async (callId, userId) => {
  await pool.query(
    `UPDATE call_participants SET status = 'joined', joined_at = COALESCE(joined_at, NOW()), left_at = NULL
     WHERE call_id = $1 AND user_id = $2`,
    [callId, userId]
  );
  await pool.query(
    `UPDATE calls SET status = 'ongoing', answered_at = NOW(), last_activity_at = NOW()
     WHERE id = $1 AND answered_at IS NULL AND status IN ('ringing', 'ongoing') AND caller_id IS DISTINCT FROM $2`,
    [callId, userId]
  );
  return getCallById(callId);
};

// Adds people to a call (Add people / conference). Someone who declined, missed or left before is
// rung again. Returns the user ids that are now ringing.
const inviteParticipants = async (callId, userIds, invitedBy) => {
  const ringing = [];
  for (const userId of userIds) {
    const result = await pool.query(
      `INSERT INTO call_participants (call_id, user_id, role, status, invited_by)
       VALUES ($1, $2, 'callee', 'ringing', $3)
       ON CONFLICT (call_id, user_id) DO UPDATE SET status = 'ringing', invited_by = EXCLUDED.invited_by
         WHERE call_participants.status IN ('rejected', 'missed', 'left')
       RETURNING user_id`,
      [callId, userId, invitedBy]
    );
    if (result.rows.length) ringing.push(result.rows[0].user_id);
  }
  return ringing;
};

const markParticipantMissed = async (callId, userId) => {
  const result = await pool.query(
    `UPDATE call_participants SET status = 'missed' WHERE call_id = $1 AND user_id = $2 AND status = 'ringing' RETURNING user_id`,
    [callId, userId]
  );
  return result.rows.length > 0;
};

const isCallParticipant = async (callId, userId) => {
  const result = await pool.query('SELECT 1 FROM call_participants WHERE call_id = $1 AND user_id = $2', [callId, userId]);
  return result.rows.length > 0;
};

// A one-to-one call that someone added people to continues as a group call.
const markCallGroup = async (callId) => {
  const result = await pool.query('UPDATE calls SET is_group = TRUE WHERE id = $1 RETURNING *', [callId]);
  return result.rows[0] || null;
};

const touchCall = async (callId) => {
  await pool.query(`UPDATE calls SET last_activity_at = NOW() WHERE id = $1 AND status IN ('ringing', 'ongoing')`, [callId]);
};

// Everyone on the call with their state, for the in-call participant list and the chat entry.
const listParticipants = async (callId) => {
  const result = await pool.query(
    `SELECT cp.user_id, cp.role, cp.status, cp.joined_at, cp.left_at, u.full_name, u.username
       FROM call_participants cp LEFT JOIN users u ON u.id = cp.user_id
      WHERE cp.call_id = $1 ORDER BY cp.id`,
    [callId]
  );
  return result.rows;
};

// Calls still marked ringing / ongoing (used at start-up: after a restart nobody is connected).
const listOpenCalls = async () => {
  const result = await pool.query(`SELECT * FROM calls WHERE status IN ('ringing', 'ongoing')`);
  return result.rows;
};

const markParticipantRejected = async (callId, userId) => {
  await pool.query(
    `UPDATE call_participants SET status = 'rejected' WHERE call_id = $1 AND user_id = $2`,
    [callId, userId]
  );
};

const markParticipantLeft = async (callId, userId) => {
  await pool.query(
    `UPDATE call_participants SET status = 'left', left_at = NOW()
     WHERE call_id = $1 AND user_id = $2 AND status = 'joined'`,
    [callId, userId]
  );
};

const countActiveParticipants = async (callId) => {
  const result = await pool.query(
    `SELECT COUNT(*)::int AS count FROM call_participants WHERE call_id = $1 AND status = 'joined'`,
    [callId]
  );
  return result.rows[0]?.count || 0;
};

const listActiveParticipantIds = async (callId) => {
  const result = await pool.query(
    `SELECT user_id FROM call_participants WHERE call_id = $1 AND status = 'joined'`,
    [callId]
  );
  return result.rows.map((r) => r.user_id);
};

// Ends a call exactly once (atomic, so two people hanging up at the same moment cannot log it twice).
//  answered            -> status 'ended',    end_reason 'completed', duration = talk time
//  declined (1:1)      -> status 'rejected', end_reason 'declined'
//  could not connect   -> status 'missed',   end_reason 'failed'
//  nobody answered     -> status 'missed',   end_reason 'missed'
// endedAgoMs: the call really ended that long ago (someone's connection died and the server only
// noticed now). atLastActivity: close it at the moment it was last seen alive (after a restart).
// Times are computed in SQL so the database's own clock / time zone is used throughout.
// Returns { call, finalized } (finalized = false when it had already ended), or null.
const finalizeCall = async (callId, { reason, endedAgoMs = 0, atLastActivity = false } = {}) => {
  const ago = Math.max(0, Math.round(Number(endedAgoMs) || 0));
  const result = await pool.query(
    `WITH t AS (
       SELECT GREATEST(
         CASE WHEN $4::boolean THEN COALESCE(last_activity_at, answered_at, started_at) ELSE NOW() - ($3::int * INTERVAL '1 millisecond') END,
         started_at, COALESCE(answered_at, started_at)) AS at
       FROM calls WHERE id = $1
     )
     UPDATE calls SET
        status = CASE WHEN answered_at IS NOT NULL THEN 'ended' WHEN $2 = 'rejected' THEN 'rejected' ELSE 'missed' END,
        end_reason = CASE WHEN answered_at IS NOT NULL THEN 'completed' WHEN $2 = 'rejected' THEN 'declined'
                          WHEN $2 = 'failed' THEN 'failed' ELSE 'missed' END,
        ended_at = t.at,
        duration_seconds = CASE WHEN answered_at IS NOT NULL
          THEN GREATEST(0, ROUND(EXTRACT(EPOCH FROM (t.at - answered_at))))::int ELSE 0 END
      FROM t
      WHERE calls.id = $1 AND calls.status IN ('ringing', 'ongoing')
      RETURNING calls.*`,
    [callId, reason || null, ago, Boolean(atLastActivity)]
  );
  if (result.rows[0]) {
    await pool.query(
      `UPDATE call_participants SET
          status = CASE WHEN status = 'ringing' THEN 'missed' WHEN status = 'joined' THEN 'left' ELSE status END,
          left_at = CASE WHEN status = 'joined' THEN (SELECT ended_at FROM calls WHERE id = $1) ELSE left_at END
        WHERE call_id = $1`,
      [callId]
    );
    return { call: result.rows[0], finalized: true };
  }
  const call = await getCallById(callId);
  return call ? { call, finalized: false } : null;
};

// Call history for a user: every call (direct or group) they were a
// participant in, newest first, with enough info to render a Teams-style
// call-history row (who/what group, direction, status, duration).
const getCallHistoryForUser = async (userId, { limit = 50, beforeId = null } = {}) => {
  const params = [userId, limit];
  let cursorClause = '';
  if (beforeId) {
    params.push(beforeId);
    cursorClause = `AND c.id < $${params.length}`;
  }

  const result = await pool.query(
    `SELECT
        c.id AS call_id,
        c.conversation_id,
        c.caller_id,
        c.call_type,
        c.is_group,
        c.status,
        c.started_at,
        c.answered_at,
        c.ended_at,
        c.duration_seconds,
        c.end_reason,
        conv.type AS conversation_type,
        conv.name AS conversation_name,
        me.status AS my_status,
        other.id AS other_user_id,
        other.username AS other_username,
        other.full_name AS other_full_name,
        other.profile_photo_url AS other_profile_photo_url
     FROM call_participants me
     JOIN calls c ON c.id = me.call_id
     JOIN conversations conv ON conv.id = c.conversation_id
     LEFT JOIN LATERAL (
        SELECT u.id, u.username, u.full_name, u.profile_photo_url
        FROM call_participants cp
        JOIN users u ON u.id = cp.user_id
        WHERE cp.call_id = c.id AND cp.user_id != me.user_id AND c.is_group = FALSE
        LIMIT 1
     ) other ON true
     WHERE me.user_id = $1
     ${cursorClause}
     ORDER BY c.id DESC
     LIMIT $2`,
    params
  );
  return result.rows;
};

const deleteCallForUser = async (userId, callId) => {
  const { rowCount } = await pool.query(
    `DELETE FROM call_participants
     WHERE user_id = $1 AND call_id = $2`,
    [userId, callId]
  );

  if (rowCount === 0) {
    return 0;
  }

  await pool.query(
    `DELETE FROM calls c
     WHERE c.id = $1
       AND NOT EXISTS (
         SELECT 1 FROM call_participants cp WHERE cp.call_id = c.id
       )`,
    [callId]
  );

  return rowCount;
};

const clearCallHistoryForUser = async (userId) => {
  const callIdsResult = await pool.query(
    `SELECT DISTINCT call_id FROM call_participants WHERE user_id = $1`,
    [userId]
  );

  const callIds = callIdsResult.rows.map((row) => row.call_id);
  if (!callIds.length) {
    return 0;
  }

  await pool.query(`DELETE FROM call_participants WHERE user_id = $1`, [userId]);

  await pool.query(
    `DELETE FROM calls c
     WHERE c.id = ANY($1)
       AND NOT EXISTS (
         SELECT 1 FROM call_participants cp WHERE cp.call_id = c.id
       )`,
    [callIds]
  );

  return callIds.length;
};

module.exports = {
  inviteParticipants,
  markParticipantMissed,
  isCallParticipant,
  markCallGroup,
  touchCall,
  listParticipants,
  listOpenCalls,
  createCall,
  getCallById,
  getActiveCallForConversation,
  markParticipantJoined,
  markParticipantRejected,
  markParticipantLeft,
  countActiveParticipants,
  listActiveParticipantIds,
  finalizeCall,
  getCallHistoryForUser,
  deleteCallForUser,
  clearCallHistoryForUser,
};
