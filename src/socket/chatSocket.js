const chatModel = require('../models/chatModel');
const callModel = require('../models/callModel');
const { postMessage, markRead, ChatError, displayName, forwardMessages, isOwnPendingUpload } = require('../services/chat/messaging');
const { mayAttachStorageKey } = require('../controllers/chatShareController');
const calls = require('../services/chat/calls');
const push = require('../services/push');

// In-memory presence registry: userId -> Set of socket ids (a user can have
// multiple tabs/devices open at once, all counted as "online").
// See the scaling note in config/socket.js for swapping this for Redis.
const onlineUsers = new Map();

const userRoom = (userId) => `user:${userId}`;
const callRoom = (callId) => `call:${callId}`;

const isUserOnline = (userId) => onlineUsers.has(String(userId));

const registerChatSocket = (io) => {
  calls.init(io);

  // Lets REST controllers (group participant add/remove/admin changes)
  // push a live update to everyone currently in that conversation, the
  // same way socket-originated changes do.
  io.emitToConversation = async (conversationId, event, payload) => {
    try {
      const participantIds = await chatModel.findParticipantIds(conversationId);
      participantIds.forEach((id) => io.to(userRoom(id)).emit(event, payload));
    } catch (err) {
      console.error(`emitToConversation failed for ${event}:`, err);
    }
  };

  io.on('connection', (socket) => {
    const userId = String(socket.user.id);

    // --- presence: mark online, join a personal room for direct addressing ---
    // Everything below (including every other listener this handler
    // registers) runs synchronously against THIS connection before the
    // event loop yields, so there is no window where the socket is
    // connected but not yet listening for calls/messages — the previous
    // "first call after login is missed" bug lived in the *frontend*
    // hook re-subscribing to a socket instance that didn't exist yet, not
    // here; see useWebRTCCall's useSocket() usage for the fix.
    if (!onlineUsers.has(userId)) {
      onlineUsers.set(userId, new Set());
    }
    onlineUsers.get(userId).add(socket.id);
    socket.join(userRoom(userId));

    const wasAlreadyOnline = onlineUsers.get(userId).size > 1;
    if (!wasAlreadyOnline) {
      socket.broadcast.emit('presence:update', { userId: socket.user.id, status: 'online' });
    }

    // Tell this client who else is currently online, so it can render
    // presence dots immediately instead of waiting for individual updates.
    socket.emit('presence:online-list', { userIds: Array.from(onlineUsers.keys()).map(Number), busyUserIds: calls.busyUserIds() });

    // Anything sent to this user while they were offline flips 'sent' -> 'delivered' now that
    // they're back; notify each original sender so their ticks update. Not awaited: every listener
    // below must be registered before this handler yields, or events a client sends right after
    // connecting (e.g. 'call:rejoin' after a network drop) would be lost.
    chatModel.markAllPendingDeliveredForUser(socket.user.id).then((nowDelivered) => {
      nowDelivered.forEach((row) => {
        io.to(userRoom(row.sender_id)).emit('message:status', {
          messageId: row.id,
          conversationId: row.conversation_id,
          status: 'delivered',
        });
      });
    }).catch((err) => console.error('Failed to flush pending deliveries on connect:', err));

    // --- typing indicators (ephemeral — never persisted) ---
    socket.on('typing:start', ({ conversationId, toUserId }) => {
      if (!toUserId) return;
      socket.to(userRoom(toUserId)).emit('typing:update', {
        conversationId,
        userId: socket.user.id,
        isTyping: true,
      });
    });

    socket.on('typing:stop', ({ conversationId, toUserId }) => {
      if (!toUserId) return;
      socket.to(userRoom(toUserId)).emit('typing:update', {
        conversationId,
        userId: socket.user.id,
        isTyping: false,
      });
    });

    // --- messaging ---
    // Text is sent inline. For media, the client first POSTs the file to
    // /api/chat/conversations/:id/media (see chatController.uploadChatMedia)
    // and then sends this event with the returned storageKey/thumbnailKey —
    // large binary payloads never travel over the socket itself.
    // Works identically for group conversations: findParticipantIds simply
    // returns every member instead of just two people.
    socket.on('message:send', async (data, ack) => {
      try {
        const {
          conversationId,
          tempId,
          content = null,
          messageType = 'text',
          storageKey = null,
          thumbnailKey = null,
          originalFilename = null,
          mimeType = null,
          sizeBytes = null,
          durationMs = null,
        } = data || {};

        // An attachment must be a file this person just uploaded, or one they are allowed to use
        // (a document / photo they can open, a file from their own chats) — never a guessed key,
        // which would otherwise give the recipients (and them) access to someone else's file.
        if (storageKey && !isOwnPendingUpload(storageKey, socket.user.id) && !(await mayAttachStorageKey(storageKey, socket.user))) {
          if (typeof ack === 'function') ack({ error: 'This file is not available to you. Upload it again.' });
          return;
        }
        const safeThumbnailKey = thumbnailKey && (isOwnPendingUpload(thumbnailKey, socket.user.id) || thumbnailKey === storageKey || (await mayAttachStorageKey(thumbnailKey, socket.user)))
          ? thumbnailKey
          : null;

        const payload = await postMessage(io, {
          conversationId, senderId: socket.user.id, content, messageType, storageKey, thumbnailKey: safeThumbnailKey,
          originalFilename, mimeType, sizeBytes, tempId, durationMs,
        });

        if (typeof ack === 'function') ack({ message: payload });
      } catch (err) {
        if (err instanceof ChatError) {
          if (typeof ack === 'function') ack({ error: err.message });
          return;
        }
        console.error('message:send failed:', err);
        if (typeof ack === 'function') ack({ error: 'Failed to send message.' });
      }
    });

    // --- forward (WhatsApp style): { messageIds, conversationIds, userIds } ---
    socket.on('message:forward', async (data, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      try {
        const result = await forwardMessages(io, {
          userId: socket.user.id,
          messageIds: data?.messageIds,
          conversationIds: data?.conversationIds,
          userIds: data?.userIds,
        });
        reply(result);
      } catch (err) {
        if (err instanceof ChatError) { reply({ error: err.message }); return; }
        console.error('message:forward failed:', err);
        reply({ error: 'The messages could not be forwarded.' });
      }
    });

    // Recipient's client calls this the moment it opens/focuses the
    // conversation thread — flips 'sent'/'delivered' -> 'read' (blue ticks)
    // for every inbound message in that thread.
    socket.on('conversation:read', async ({ conversationId }) => {
      try {
        await markRead(io, conversationId, socket.user.id);
      } catch (err) {
        console.error('conversation:read failed:', err);
      }
    });

    // --- edit / delete (mirrors WhatsApp's "edit"/"delete for everyone") ---
    socket.on('message:edit', async ({ messageId, content }) => {
      try {
        const trimmed = (content || '').trim();
        if (!trimmed) return;
        const updated = await chatModel.editMessage(messageId, socket.user.id, trimmed);
        if (!updated) return; // not the sender, already deleted, or not a text message

        const participantIds = await chatModel.findParticipantIds(updated.conversation_id);
        participantIds.forEach((id) => io.to(userRoom(id)).emit('message:updated', updated));
      } catch (err) {
        console.error('message:edit failed:', err);
      }
    });

    socket.on('message:delete', async ({ messageId }) => {
      try {
        const deleted = await chatModel.deleteMessage(messageId, socket.user.id);
        if (!deleted) return; // not the sender or already deleted

        const participantIds = await chatModel.findParticipantIds(deleted.conversation_id);
        participantIds.forEach((id) =>
          io.to(userRoom(id)).emit('message:deleted', {
            messageId: deleted.id,
            conversationId: deleted.conversation_id,
          })
        );
      } catch (err) {
        console.error('message:delete failed:', err);
      }
    });

    // ==================== CALLS ====================
    // The server relays SDP/ICE (media is peer-to-peer) and owns the call's lifecycle (see
    // services/chat/calls.js): who is on it, when it ends for everyone, the call entry in the chat.
    // A call is NOT tied to the chat that is open on screen: switching chats or pages never ends it.

    const ackOf = (ack) => (typeof ack === 'function' ? ack : () => {});

    // ---------- one-to-one ----------
    socket.on('call:offer', async ({ toUserId, sdp, callType, conversationId }, ack) => {
      const reply = ackOf(ack);
      // Signaling and history are separate: a history (database) problem must never stop the
      // callee from ringing.
      try {
        const allowed = await chatModel.isParticipant(conversationId, socket.user.id)
          && await chatModel.isParticipant(conversationId, toUserId);
        if (!allowed) { reply({ error: 'You can only call people in this conversation.' }); return; }
      } catch (err) {
        console.error('call:offer permission check failed:', err);
      }

      const offline = !isUserOnline(toUserId);
      const busy = !offline && calls.isBusy(toUserId);
      let call = null;
      try {
        call = await callModel.createCall({ conversationId, callerId: socket.user.id, calleeIds: [toUserId], callType, isGroup: false });
      } catch (err) {
        console.error('call:offer persistence failed (relaying the offer anyway):', err);
      }

      if (offline || busy) {
        socket.emit(offline ? 'call:unavailable' : 'call:busy', { toUserId });
        reply({ error: offline ? 'unavailable' : 'busy', callId: call?.id ?? null });
        if (call) {
          calls.ensureLive(call);
          await calls.endCall(call.id, { cause: offline ? 'unavailable' : 'busy' });
        }
        if (offline) {
          // The callee has no ADMS open: tell their devices about the missed call.
          try {
            const { rows: [caller] } = await require('../config/db').query('SELECT username, full_name FROM users WHERE id = $1', [socket.user.id]);
            await push.sendToUsers([toUserId], {
              type: 'missed-call',
              title: `Missed ${callType === 'video' ? 'video' : 'voice'} call`,
              body: `${displayName(caller)} tried to call you`,
              conversationId,
              senderId: socket.user.id,
              senderName: displayName(caller),
              createdAt: new Date().toISOString(),
            }, { topic: `call${socket.user.id}` });
          } catch (err) {
            console.error('[push] missed-call notification failed:', err.message);
          }
        }
        return;
      }

      if (call) {
        calls.addMember(call, socket.user.id, socket.id);
        // Nobody answered within 45 s: missed, for both sides.
        calls.startRingTimer(call, toUserId, () => calls.endCall(call.id, { cause: 'no-answer' }));
      }

      io.to(userRoom(toUserId)).emit('call:offer', {
        fromUserId: socket.user.id,
        sdp,
        callType, // 'audio' | 'video'
        conversationId,
        callId: call?.id ?? null,
      });
      reply({ callId: call?.id ?? null });
    });

    socket.on('call:answer', async ({ toUserId, sdp, callId }) => {
      io.to(userRoom(toUserId)).emit('call:answer', { fromUserId: socket.user.id, sdp, callId });
      if (!callId) return;
      try {
        if (!(await callModel.isCallParticipant(callId, socket.user.id))) return;
        const call = await callModel.markParticipantJoined(callId, socket.user.id);
        calls.addMember(call, socket.user.id, socket.id);
        await calls.emitCallState(call);
        await calls.broadcastParticipants(callId);
      } catch (err) {
        console.error('call:answer persistence failed:', err);
      }
    });

    // Mid-call renegotiation (camera / screen share added to an audio call, or an ICE restart after
    // the connection dropped). Same offer/answer exchange on the existing connection.
    socket.on('call:renegotiate-offer', ({ toUserId, sdp }) => {
      io.to(userRoom(toUserId)).emit('call:renegotiate-offer', { fromUserId: socket.user.id, sdp });
    });

    socket.on('call:renegotiate-answer', ({ toUserId, sdp }) => {
      io.to(userRoom(toUserId)).emit('call:renegotiate-answer', { fromUserId: socket.user.id, sdp });
    });

    socket.on('call:ice-candidate', ({ toUserId, candidate }) => {
      io.to(userRoom(toUserId)).emit('call:ice-candidate', { fromUserId: socket.user.id, candidate });
    });

    socket.on('call:reject', async ({ toUserId, callId }) => {
      io.to(userRoom(toUserId)).emit('call:rejected', { fromUserId: socket.user.id, callId });
      if (!callId) return;
      try {
        if (!(await callModel.isCallParticipant(callId, socket.user.id))) return;
        await callModel.markParticipantRejected(callId, socket.user.id);
        calls.clearRingTimer(callId, socket.user.id);
        await calls.endCall(callId, { reason: 'rejected', endedBy: socket.user.id, cause: 'declined' });
      } catch (err) {
        console.error('call:reject persistence failed:', err);
      }
    });

    // End for both (1:1). reason 'failed' = the connection could not be set up.
    socket.on('call:end', async ({ toUserId, callId, reason }) => {
      if (toUserId) io.to(userRoom(toUserId)).emit('call:ended', { fromUserId: socket.user.id, callId: callId ?? null, reason: reason === 'failed' ? 'failed' : 'ended' });
      if (!callId) return;
      try {
        if (!(await callModel.isCallParticipant(callId, socket.user.id))) return;
        const live = calls.getLive(callId);
        if (live?.isGroup) { await calls.removeMember(callId, socket.user.id, { cause: 'left' }); return; }
        if (!live) calls.ensureLive((await callModel.getCallById(callId)) || { id: callId });
        await calls.endCall(callId, { reason: reason === 'failed' ? 'failed' : undefined, endedBy: socket.user.id, cause: reason === 'failed' ? 'failed' : 'ended' });
      } catch (err) {
        console.error('call:end persistence failed:', err);
      }
    });

    // Every 15 s from each client on a call (1:1 or group). A member whose heartbeats stop is removed.
    socket.on('call:heartbeat', ({ callId }, ack) => {
      const known = callId ? calls.heartbeat(callId, socket.user.id, socket.id) : false;
      ackOf(ack)({ ok: known });
    });

    // After a reconnect (network blip, server restart) the client says which call it is still on.
    socket.on('call:rejoin', async ({ callId }, ack) => {
      const reply = ackOf(ack);
      try {
        const call = callId ? await callModel.getCallById(callId) : null;
        if (!call || !['ringing', 'ongoing'].includes(call.status) || !(await callModel.isCallParticipant(callId, socket.user.id))) {
          reply({ ended: true, status: call?.status || null, endReason: call?.end_reason || null });
          return;
        }
        calls.addMember(call, socket.user.id, socket.id);
        if (call.is_group) socket.join(callRoom(callId));
        calls.heartbeat(callId, socket.user.id, socket.id);
        reply({ ok: true, isGroup: call.is_group });
      } catch (err) {
        console.error('call:rejoin failed:', err);
        reply({ error: 'Could not reconnect to the call.' });
      }
    });

    // ---------- Add people (conference) ----------
    // Anyone on the call can invite more people. A one-to-one call becomes a group call: both
    // people move onto the group (mesh) connection with the same call id, the call keeps going.
    socket.on('call:invite', async ({ callId, userIds }, ack) => {
      const reply = ackOf(ack);
      try {
        const live = calls.getLive(callId);
        if (!live || !live.members.has(String(socket.user.id))) { reply({ error: 'You are not on this call.' }); return; }
        const call = await callModel.getCallById(callId);
        if (!call || !['ringing', 'ongoing'].includes(call.status)) { reply({ error: 'The call has ended.' }); return; }
        const ids = [...new Set((Array.isArray(userIds) ? userIds : []).map((id) => parseInt(id, 10)).filter(Number.isFinite))]
          .filter((id) => !live.members.has(String(id)));
        if (!ids.length) { reply({ error: 'Choose at least one person who is not on the call.' }); return; }
        const { rows: existing } = await require('../config/db').query('SELECT id FROM users WHERE id = ANY($1)', [ids]);
        const validIds = existing.map((row) => row.id);
        if (!validIds.length) { reply({ error: 'Those people were not found.' }); return; }

        let upgraded = false;
        if (!live.isGroup) {
          await callModel.markCallGroup(callId);
          live.isGroup = true;
          upgraded = true;
        }
        const ringing = await callModel.inviteParticipants(callId, validIds, socket.user.id);
        const { rows: [inviter] } = await require('../config/db').query('SELECT username, full_name FROM users WHERE id = $1', [socket.user.id]);
        const conversation = await chatModel.findConversationById(call.conversation_id);
        const memberIds = [...live.members.keys()].map(Number);

        if (upgraded) {
          // Both people switch from the one-to-one connection to the group connection.
          calls.emitToUsers(memberIds, 'call:upgrade', {
            callId: call.id, conversationId: call.conversation_id, callType: call.call_type, participantIds: memberIds,
          });
        }
        const offline = [];
        ringing.forEach((userId) => {
          if (!isUserOnline(userId)) { offline.push(userId); }
          io.to(userRoom(userId)).emit('group-call:incoming', {
            callId: call.id,
            conversationId: call.conversation_id,
            callType: call.call_type,
            fromUserId: socket.user.id,
            groupName: conversation?.type === 'group' ? conversation.name : null,
            invitedBy: displayName(inviter),
            invited: true,
          });
          calls.startRingTimer(call, userId, async () => {
            if (await callModel.markParticipantMissed(call.id, userId)) {
              calls.emitToUsers([userId], 'call:invite-expired', { callId: call.id });
              await calls.broadcastParticipants(call.id);
            }
          });
        });
        await calls.broadcastParticipants(callId);
        reply({ ok: true, invited: ringing, offline, upgraded });
      } catch (err) {
        console.error('call:invite failed:', err);
        reply({ error: 'Could not add people to the call.' });
      }
    });

    socket.on('call:participants', async ({ callId }, ack) => {
      try {
        if (!(await callModel.isCallParticipant(callId, socket.user.id))) { ackOf(ack)({ error: 'Not on this call.' }); return; }
        ackOf(ack)({ participants: await calls.participantList(callId) });
      } catch (err) {
        ackOf(ack)({ error: 'Could not load participants.' });
      }
    });

    // ---------- group calls ----------
    // Mesh topology: every participant opens a direct RTCPeerConnection to every other participant.
    // Fine for small groups (a handful of people); a large call would need an SFU.

    // Who is on the group (mesh) connection right now, from the call room's sockets.
    const meshMembers = (callId) => {
      const ids = new Set();
      (io.sockets.adapter.rooms.get(callRoom(callId)) || new Set()).forEach((sid) => {
        const other = io.sockets.sockets.get(sid);
        if (other?.user?.id != null) ids.add(Number(other.user.id));
      });
      ids.delete(Number(socket.user.id));
      return [...ids];
    };

    // Starts a group call for a group conversation (or joins the one already going) and rings
    // every other member.
    socket.on('group-call:start', async ({ conversationId, callType }, ack) => {
      const reply = ackOf(ack);
      try {
        const allowed = await chatModel.isParticipant(conversationId, socket.user.id);
        if (!allowed) { reply({ error: 'Not a participant of this conversation.' }); return; }

        let call = await callModel.getActiveCallForConversation(conversationId);
        const participantIds = await chatModel.findParticipantIds(conversationId);

        if (!call) {
          call = await callModel.createCall({
            conversationId,
            callerId: socket.user.id,
            calleeIds: participantIds.filter((id) => String(id) !== userId),
            callType,
            isGroup: true,
          });
          const conversation = await chatModel.findConversationById(conversationId);
          participantIds
            .filter((id) => String(id) !== userId)
            .forEach((id) => {
              io.to(userRoom(id)).emit('group-call:incoming', {
                callId: call.id,
                conversationId,
                callType,
                fromUserId: socket.user.id,
                groupName: conversation?.name,
              });
              calls.startRingTimer(call, id, async () => {
                if (await callModel.markParticipantMissed(call.id, id)) {
                  calls.emitToUsers([id], 'call:invite-expired', { callId: call.id });
                  await calls.broadcastParticipants(call.id);
                }
              });
            });
        } else {
          await callModel.inviteParticipants(call.id, [socket.user.id], null).catch(() => {});
        }

        socket.join(callRoom(call.id));
        const updatedCall = await callModel.markParticipantJoined(call.id, socket.user.id);
        calls.addMember(updatedCall, socket.user.id, socket.id);
        const activeParticipantIds = meshMembers(call.id);

        socket.to(callRoom(call.id)).emit('group-call:participant-joined', { callId: call.id, userId: socket.user.id });
        await calls.emitCallState(updatedCall);
        await calls.broadcastParticipants(call.id);

        reply({ callId: call.id, callType: updatedCall.call_type, participantIds: activeParticipantIds });
      } catch (err) {
        console.error('group-call:start failed:', err);
        reply({ error: 'Failed to start group call.' });
      }
    });

    // Joins a ringing / ongoing group call: after accepting the ring, dropping into a call that is
    // already going (Teams-style "Join"), being added to a call, or a one-to-one call that became a
    // group call.
    socket.on('group-call:join', async ({ conversationId, callId }, ack) => {
      const reply = ackOf(ack);
      try {
        const call = await callModel.getCallById(callId);
        if (!call || !['ringing', 'ongoing'].includes(call.status)) { reply({ error: 'This call has already ended.' }); return; }
        const allowed = (await callModel.isCallParticipant(callId, socket.user.id))
          || (await chatModel.isParticipant(call.conversation_id, socket.user.id));
        if (!allowed) { reply({ error: 'You were not invited to this call.' }); return; }
        if (!(await callModel.isCallParticipant(callId, socket.user.id))) {
          await callModel.inviteParticipants(callId, [socket.user.id], null);
        }

        const activeParticipantIds = meshMembers(callId);
        socket.join(callRoom(callId));
        const updatedCall = await callModel.markParticipantJoined(callId, socket.user.id);
        calls.addMember(updatedCall, socket.user.id, socket.id);

        socket.to(callRoom(callId)).emit('group-call:participant-joined', { callId: Number(callId), userId: socket.user.id });
        await calls.emitCallState(updatedCall);
        await calls.broadcastParticipants(callId);

        reply({ callId: Number(callId), conversationId: call.conversation_id, callType: updatedCall.call_type, participantIds: activeParticipantIds });
      } catch (err) {
        console.error('group-call:join failed:', err);
        reply({ error: 'Failed to join group call.' });
      }
    });

    // Declined the ring without ever joining.
    socket.on('group-call:decline', async ({ callId }) => {
      try {
        if (!(await callModel.isCallParticipant(callId, socket.user.id))) return;
        await callModel.markParticipantRejected(callId, socket.user.id);
        calls.clearRingTimer(callId, socket.user.id);
        io.to(callRoom(callId)).emit('group-call:participant-declined', { callId, userId: socket.user.id });
        await calls.broadcastParticipants(callId);
        // Everyone the starter rang declined and the starter is alone: still the starter's call to end.
      } catch (err) {
        console.error('group-call:decline failed:', err);
      }
    });

    // Per-peer WebRTC signaling within a group call — only between people on that call.
    const inSameCall = (callId, toUserId) => {
      const live = calls.getLive(callId);
      return Boolean(live && live.members.has(String(socket.user.id)) && live.members.has(String(toUserId)));
    };

    socket.on('group-call:offer', ({ toUserId, sdp, callId }) => {
      if (!inSameCall(callId, toUserId)) return;
      io.to(userRoom(toUserId)).emit('group-call:offer', { fromUserId: socket.user.id, sdp, callId });
    });

    socket.on('group-call:answer', ({ toUserId, sdp, callId }) => {
      if (!inSameCall(callId, toUserId)) return;
      io.to(userRoom(toUserId)).emit('group-call:answer', { fromUserId: socket.user.id, sdp, callId });
    });

    socket.on('group-call:ice-candidate', ({ toUserId, candidate, callId }) => {
      if (!inSameCall(callId, toUserId)) return;
      io.to(userRoom(toUserId)).emit('group-call:ice-candidate', { fromUserId: socket.user.id, candidate, callId });
    });

    // Mute/camera indicators shown on every participant's tile.
    socket.on('group-call:media-state', ({ callId, muted, videoOff }) => {
      socket.to(callRoom(callId)).emit('group-call:media-state', {
        callId,
        userId: socket.user.id,
        muted: Boolean(muted),
        videoOff: Boolean(videoOff),
      });
    });

    socket.on('group-call:leave', async ({ callId }) => {
      socket.leave(callRoom(callId));
      await calls.removeMember(callId, socket.user.id, { cause: 'left' });
    });

    // --- disconnect ---
    // Calls are not ended at once: the user gets a short grace period to reconnect (network blip,
    // reload). If they do not come back, a one-to-one call ends for the other person too and a
    // group call continues without them (services/chat/calls.js).
    socket.on('disconnect', async () => {
      calls.socketGone(userId, socket.id);
      const sockets = onlineUsers.get(userId);
      if (sockets) {
        sockets.delete(socket.id);
        if (sockets.size === 0) {
          onlineUsers.delete(userId);
          try {
            await chatModel.setUserLastSeen(socket.user.id);
            const lastSeen = await chatModel.getUserLastSeen(socket.user.id);
            socket.broadcast.emit('presence:update', {
              userId: socket.user.id,
              status: 'offline',
              lastSeen,
            });
          } catch (err) {
            console.error('Failed to record last_seen on disconnect:', err);
          }
        }
      }
    });
  });
};

module.exports = { registerChatSocket, isUserOnline };
