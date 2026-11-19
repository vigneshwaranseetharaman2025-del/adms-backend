const chatModel = require('../../models/chatModel');
const callModel = require('../../models/callModel');

/**
 * Lifecycle of audio / video calls, shared by every socket connection.
 *
 * The database (calls, call_participants) is the record; this module keeps who is connected to
 * which call right now, so a call is closed for everyone when its people go away, whatever the way
 * they leave: End / Leave, closing the browser, losing the network, a reload, the server restarting.
 *
 *  - Each live call has members (users) with the sockets they are on it from.
 *  - A member whose sockets all disconnect gets a short grace period (network blip, reload) to come
 *    back with 'call:rejoin'. After that they have left: a one-to-one call ends for the other person
 *    too, a group call continues until its last member leaves.
 *  - Members send a heartbeat every 15 s; one that stops for 60 s is treated the same way (a frozen
 *    tab, a laptop that went to sleep).
 *  - Unanswered rings stop after 45 s (missed).
 *  - When a call ends, one entry is added to the chat ("Audio call · 12 minutes 35 seconds") for
 *    everyone in the conversation, and every participant gets the final status.
 */

const RING_TIMEOUT_MS = 45 * 1000;
const RECONNECT_GRACE_MS = 20 * 1000;
const HEARTBEAT_STALE_MS = 60 * 1000;
const SWEEP_EVERY_MS = 15 * 1000;
const STARTUP_GRACE_MS = 30 * 1000;

const userRoom = (userId) => `user:${userId}`;
const callRoom = (callId) => `call:${callId}`;

/** callId -> { callId, conversationId, callType, isGroup, callerId, members: Map(userId -> member), ringTimers: Map(userId -> timer) } */
const live = new Map();
let ioRef = null;

const key = (id) => String(id);

const getLive = (callId) => live.get(key(callId)) || null;

const ensureLive = (call) => {
  let entry = live.get(key(call.id));
  if (!entry) {
    entry = {
      callId: call.id,
      conversationId: call.conversation_id,
      callType: call.call_type,
      isGroup: Boolean(call.is_group),
      callerId: call.caller_id,
      members: new Map(),
      ringTimers: new Map(),
    };
    live.set(key(call.id), entry);
  } else {
    entry.isGroup = Boolean(call.is_group) || entry.isGroup;
  }
  return entry;
};

/** Calls (live) this user is a connected member of. */
const callsOfUser = (userId) => [...live.values()].filter((entry) => entry.members.has(key(userId)));

const isBusy = (userId) => callsOfUser(userId).length > 0;

const emitToUsers = (userIds, event, payload) => {
  if (!ioRef) return;
  new Set(userIds.map(key)).forEach((id) => ioRef.to(userRoom(id)).emit(event, payload));
};

// "busy" (red dot) while someone is on a call; back to "online" afterwards.
const broadcastPresence = (userId) => {
  if (!ioRef) return;
  const online = Boolean(ioRef.sockets.adapter.rooms.get(userRoom(userId))?.size);
  if (!online) return;
  ioRef.emit('presence:update', { userId: Number(userId), status: isBusy(userId) ? 'busy' : 'online' });
};

const busyUserIds = () => {
  const ids = new Set();
  live.forEach((entry) => entry.members.forEach((_, userId) => ids.add(Number(userId))));
  return [...ids];
};

const displayName = (row) => String(row?.full_name || '').trim() || row?.username || 'Someone';

/** In-call list: everyone invited, with joined / ringing / declined / missed / left. */
const participantList = async (callId) => {
  const rows = await callModel.listParticipants(callId);
  const entry = getLive(callId);
  return rows.map((row) => ({
    userId: row.user_id,
    name: displayName(row),
    role: row.role,
    status: entry?.members.has(key(row.user_id)) ? 'joined' : row.status === 'joined' ? 'left' : row.status,
  }));
};

const broadcastParticipants = async (callId) => {
  if (!ioRef) return;
  try {
    const participants = await participantList(callId);
    ioRef.to(callRoom(callId)).emit('call:participants', { callId: Number(callId), participants });
    // The 1:1 members are not in the call room yet; tell them directly too.
    const entry = getLive(callId);
    if (entry && !entry.isGroup) emitToUsers([...entry.members.keys()], 'call:participants', { callId: Number(callId), participants });
  } catch (error) {
    console.error('call participants broadcast failed:', error.message);
  }
};

const serializeCall = (call) => ({
  callId: call.id,
  conversationId: call.conversation_id,
  callerId: call.caller_id,
  callType: call.call_type,
  isGroup: call.is_group,
  status: call.status,
  endReason: call.end_reason || null,
  startedAt: call.started_at,
  answeredAt: call.answered_at,
  endedAt: call.ended_at,
  durationSeconds: call.duration_seconds,
});

/** Everyone who should hear about a call's status: the conversation's members and everyone invited. */
const audienceOf = async (call) => {
  const [conversationIds, participants] = await Promise.all([
    chatModel.findParticipantIds(call.conversation_id),
    callModel.listParticipants(call.id),
  ]);
  return [...new Set([...conversationIds, ...participants.map((p) => p.user_id)].map(Number))];
};

const emitCallState = async (call) => {
  try {
    emitToUsers(await audienceOf(call), 'call:state', serializeCall(call));
  } catch (error) {
    console.error('call:state broadcast failed:', error.message);
  }
};

/** The call entry in the chat, created once when the call ends. */
const postCallEntry = async (call) => {
  const participants = await callModel.listParticipants(call.id);
  const metadata = {
    callId: call.id,
    callType: call.call_type,
    isGroup: Boolean(call.is_group),
    status: call.status,
    endReason: call.end_reason,
    durationSeconds: call.duration_seconds || 0,
    startedAt: call.started_at,
    answeredAt: call.answered_at,
    endedAt: call.ended_at,
    callerId: call.caller_id,
    participants: participants.map((p) => ({ userId: p.user_id, name: displayName(p), status: p.status, joined: Boolean(p.joined_at) })),
  };
  let message;
  try {
    message = await chatModel.createMessage({
      conversation_id: call.conversation_id,
      sender_id: call.caller_id,
      content: null,
      message_type: 'call',
      call_id: call.id,
      metadata,
      // A completed call needs no "unread" badge; a missed one does (for the people who missed it).
      status: call.end_reason === 'completed' ? 'read' : 'sent',
    });
  } catch (error) {
    if (error.code === '23505') return null; // entry already exists (unique call_id)
    throw error;
  }
  const memberIds = await chatModel.findParticipantIds(call.conversation_id);
  emitToUsers(memberIds, 'message:new', message);
  return message;
};

/**
 * Ends a call for everyone (idempotent). reason: 'rejected' | 'failed' | undefined.
 * notify: { event, payload, exceptUserId } sent to the members still connected (call:ended).
 */
const endCall = async (callId, { reason, endedAgoMs = 0, atLastActivity = false, endedBy = null, cause = 'ended' } = {}) => {
  const entry = getLive(callId);
  if (entry) {
    entry.ringTimers.forEach((timer) => clearTimeout(timer));
    live.delete(key(callId));
  }
  let result = null;
  try {
    result = await callModel.finalizeCall(callId, { reason, endedAgoMs, atLastActivity });
  } catch (error) {
    console.error('finalizeCall failed:', error.message);
  }
  const call = result?.call;
  if (entry) {
    // Tell whoever is still on it (and still-ringing invitees) that it is over.
    const targets = new Set([...entry.members.keys()]);
    if (call) (await callModel.listParticipants(callId)).forEach((p) => targets.add(key(p.user_id)));
    if (endedBy != null) targets.delete(key(endedBy));
    emitToUsers([...targets], 'call:ended', { callId: Number(callId), fromUserId: endedBy, reason: cause, status: call?.status, endReason: call?.end_reason });
    entry.members.forEach((_, userId) => broadcastPresence(userId));
    ioRef?.in(callRoom(callId)).socketsLeave(callRoom(callId));
  }
  if (call && result.finalized) {
    try { await postCallEntry(call); } catch (error) { console.error('call entry failed:', error.message); }
    await emitCallState(call);
  }
  return call;
};

/** Adds a socket of a user to a live call. */
const addMember = (call, userId, socketId) => {
  const entry = ensureLive(call);
  const id = key(userId);
  const wasBusy = isBusy(userId);
  let member = entry.members.get(id);
  if (!member) {
    member = { sockets: new Set(), lastBeat: null, graceTimer: null };
    entry.members.set(id, member);
  }
  if (socketId) member.sockets.add(socketId);
  if (member.graceTimer) { clearTimeout(member.graceTimer); member.graceTimer = null; }
  const ring = entry.ringTimers.get(id);
  if (ring) { clearTimeout(ring); entry.ringTimers.delete(id); }
  if (!wasBusy) broadcastPresence(userId);
  return entry;
};

/**
 * A member is gone (left, or their connection did not come back). One-to-one: the call ends for the
 * other person. Group: the call continues while anyone is still on it.
 */
const removeMember = async (callId, userId, { cause = 'left' } = {}) => {
  const entry = getLive(callId);
  if (!entry || !entry.members.has(key(userId))) return;
  // Someone whose connection died is counted until they were last heard from, not until the
  // server noticed (that can be close to a minute later).
  const gone = entry.members.get(key(userId));
  const lastAlive = cause === 'disconnected' ? Math.max(gone?.lastBeat || 0, gone?.lastSocketAt || 0) : 0;
  const endedAgoMs = lastAlive ? Date.now() - lastAlive : 0;
  if (!entry.isGroup) {
    await endCall(callId, { endedBy: userId, cause, endedAgoMs });
    return;
  }
  const member = entry.members.get(key(userId));
  if (member?.graceTimer) clearTimeout(member.graceTimer);
  entry.members.delete(key(userId));
  broadcastPresence(userId);
  try { await callModel.markParticipantLeft(callId, userId); } catch (error) { console.error('markParticipantLeft failed:', error.message); }
  ioRef?.to(callRoom(callId)).emit('group-call:participant-left', { callId: Number(callId), userId: Number(userId) });
  ioRef?.in(userRoom(userId)).socketsLeave(callRoom(callId));
  if (entry.members.size === 0) {
    await endCall(callId, { cause: 'everyone-left' });
    return;
  }
  await broadcastParticipants(callId);
};

/** Rings a user for at most RING_TIMEOUT_MS; afterwards they count as missed. */
const startRingTimer = (call, userId, onTimeout) => {
  const entry = ensureLive(call);
  const id = key(userId);
  const previous = entry.ringTimers.get(id);
  if (previous) clearTimeout(previous);
  entry.ringTimers.set(id, setTimeout(async () => {
    entry.ringTimers.delete(id);
    try { await onTimeout(); } catch (error) { console.error('ring timeout failed:', error.message); }
  }, RING_TIMEOUT_MS));
};

const clearRingTimer = (callId, userId) => {
  const entry = getLive(callId);
  const timer = entry?.ringTimers.get(key(userId));
  if (timer) { clearTimeout(timer); entry.ringTimers.delete(key(userId)); }
};

const heartbeat = (callId, userId, socketId) => {
  const entry = getLive(callId);
  const member = entry?.members.get(key(userId));
  if (!member) return false;
  member.lastBeat = Date.now();
  if (socketId) member.sockets.add(socketId);
  if (!member.lastTouch || Date.now() - member.lastTouch > 30000) {
    member.lastTouch = Date.now();
    callModel.touchCall(callId).catch(() => {});
  }
  return true;
};

/** A socket disconnected: every call it was on gets the grace period for that user. */
const socketGone = (userId, socketId) => {
  callsOfUser(userId).forEach((entry) => {
    const member = entry.members.get(key(userId));
    if (!member) return;
    member.sockets.delete(socketId);
    if (member.sockets.size > 0 || member.graceTimer) return;
    member.lastSocketAt = member.lastBeat ? null : Date.now();
    member.graceTimer = setTimeout(() => {
      member.graceTimer = null;
      if (member.sockets.size === 0) removeMember(entry.callId, userId, { cause: 'disconnected' });
    }, RECONNECT_GRACE_MS);
  });
};

const sweep = () => {
  const now = Date.now();
  live.forEach((entry) => {
    entry.members.forEach((member, userId) => {
      // Only clients that send heartbeats are judged by them (a tab of an older ADMS version never does).
      if (member.lastBeat && now - member.lastBeat > HEARTBEAT_STALE_MS) {
        removeMember(entry.callId, userId, { cause: 'disconnected' });
        member.lastBeat = null;
      }
    });
  });
};

/**
 * After a server restart nobody is connected to any call. Calls whose people reconnect within
 * STARTUP_GRACE_MS (media between browsers keeps flowing) are picked up again by 'call:rejoin';
 * the rest are closed at the moment they were last seen alive.
 */
const closeStaleCallsAfterRestart = () => {
  setTimeout(async () => {
    try {
      const open = await callModel.listOpenCalls();
      for (const call of open) {
        if (getLive(call.id)) continue;
        await endCall(call.id, { atLastActivity: true, cause: 'disconnected' });
      }
    } catch (error) {
      console.error('stale call cleanup failed:', error.message);
    }
  }, STARTUP_GRACE_MS);
};

const init = (io) => {
  ioRef = io;
  setInterval(sweep, SWEEP_EVERY_MS).unref?.();
  closeStaleCallsAfterRestart();
};

module.exports = {
  init,
  getLive,
  ensureLive,
  addMember,
  removeMember,
  endCall,
  heartbeat,
  socketGone,
  startRingTimer,
  clearRingTimer,
  isBusy,
  busyUserIds,
  broadcastParticipants,
  participantList,
  emitCallState,
  emitToUsers,
  serializeCall,
  callRoom,
  userRoom,
  displayName,
  RING_TIMEOUT_MS,
};
