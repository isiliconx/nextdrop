// ============================================================================
// server/socketHandlers.js — NextDrop WebSocket Event Handlers
// The heart of the application: zero-storage file relay, presence tracking,
// real-time chat, and aggregate transfer statistics.
//
// IMPORTANT: The server NEVER writes file data to disk. Binary chunks are
// received from the sender and immediately forwarded to the recipient via
// Socket.IO's native binary serialization.
// ============================================================================

import { v4 as uuidv4 } from 'uuid';

// ── Module-Level State ──────────────────────────────────────────────────────

/** socketId → { username, socketId, joinedAt, deviceInfo } */
const onlineUsers = new Map();

/** transferId → { from, to, fileName, fileSize, fileType, startedAt, chunksReceived } */
const activeTransfers = new Map();

/** Aggregate stats (survives individual transfer cleanup, resets on restart) */
const transferStats = { totalTransfers: 0, totalBytes: 0 };

// ── Utilities ───────────────────────────────────────────────────────────────

/**
 * Prefixed console logger with ISO timestamp for easy grepping.
 */
function log(event, message) {
  console.log(`[${new Date().toISOString()}] [socket:${event}] ${message}`);
}

/**
 * Build a de-duplicated user list for broadcasting.
 * A single user may have multiple tabs (sockets); we collapse them into one
 * entry and expose the list of associated socket IDs internally.
 */
function buildUserList() {
  const byUsername = new Map();
  for (const [, info] of onlineUsers) {
    if (!byUsername.has(info.username)) {
      byUsername.set(info.username, {
        username: info.username,
        joinedAt: info.joinedAt,
        deviceInfo: info.deviceInfo,
      });
    }
  }
  return Array.from(byUsername.values());
}

/**
 * Find ALL sockets belonging to a given username.
 * Returns an array of socket IDs (may be empty).
 */
function findSocketsByUsername(username) {
  const sockets = [];
  for (const [socketId, info] of onlineUsers) {
    if (info.username === username) {
      sockets.push(socketId);
    }
  }
  return sockets;
}

/**
 * Emit an event to every socket owned by `username`.
 */
function emitToUser(io, username, event, payload) {
  const socketIds = findSocketsByUsername(username);
  for (const sid of socketIds) {
    io.to(sid).emit(event, payload);
  }
}

/**
 * Cancel every active transfer that involves the given username (as sender
 * or recipient) and notify the other party.
 */
function cancelTransfersForUser(io, username) {
  for (const [transferId, transfer] of activeTransfers) {
    if (transfer.from === username || transfer.to === username) {
      const otherParty =
        transfer.from === username ? transfer.to : transfer.from;
      emitToUser(io, otherParty, 'transfer:cancelled', { transferId });
      activeTransfers.delete(transferId);
      log('transfer:cancel', `Auto-cancelled ${transferId} (user ${username} disconnected)`);
    }
  }
}

// ── Main Setup ──────────────────────────────────────────────────────────────

/**
 * Register all Socket.IO event handlers on the given `io` instance.
 * Called once during server bootstrap.
 *
 * @param {import('socket.io').Server} io
 */
export default function setupSocketHandlers(io) {
  io.on('connection', (socket) => {
    try {
      const { username } = socket.user;
      const deviceInfo = socket.handshake.auth.deviceInfo || null;

      // ── Register user ───────────────────────────────────────────────
      onlineUsers.set(socket.id, {
        username,
        socketId: socket.id,
        joinedAt: new Date().toISOString(),
        deviceInfo,
      });

      log('connection', `${username} connected (${socket.id})`);

      // Broadcast updated presence to everyone
      io.emit('users:update', buildUserList());

      // Send current stats to the newly connected client
      socket.emit('stats:update', { ...transferStats });

      // ================================================================
      //  PRESENCE
      // ================================================================

      socket.on('disconnect', () => {
        try {
          log('disconnect', `${username} disconnected (${socket.id})`);
          onlineUsers.delete(socket.id);
          cancelTransfersForUser(io, username);
          io.emit('users:update', buildUserList());
        } catch (err) {
          console.error('[socket:disconnect] Error:', err);
        }
      });

      // ================================================================
      //  FILE TRANSFER — Zero-Storage Relay
      // ================================================================

      // ── Request a transfer ──────────────────────────────────────────
      socket.on('transfer:request', (data) => {
        try {
          const { to, fileName, fileSize, fileType } = data || {};

          if (!to || !fileName || fileSize == null) {
            return socket.emit('transfer:error', {
              message: 'Missing required fields: to, fileName, fileSize.',
            });
          }

          // Validate target is online
          const targetSockets = findSocketsByUsername(to);
          if (targetSockets.length === 0) {
            return socket.emit('transfer:error', {
              message: `User "${to}" is not online.`,
            });
          }

          const transferId = uuidv4();

          // Persist transfer metadata
          activeTransfers.set(transferId, {
            from: username,
            to,
            fileName,
            fileSize,
            fileType: fileType || 'application/octet-stream',
            startedAt: Date.now(),
            chunksReceived: 0,
          });

          // Notify recipient(s)
          emitToUser(io, to, 'transfer:incoming', {
            transferId,
            from: username,
            fileName,
            fileSize,
            fileType,
          });

          // Acknowledge to sender
          socket.emit('transfer:initiated', { transferId });

          log(
            'transfer:request',
            `${username} → ${to} | ${fileName} (${fileSize} bytes) [${transferId}]`,
          );
        } catch (err) {
          console.error('[socket:transfer:request] Error:', err);
          socket.emit('transfer:error', { message: 'Failed to initiate transfer.' });
        }
      });

      // ── Accept an incoming transfer ────────────────────────────────
      socket.on('transfer:accept', (data) => {
        try {
          const { transferId } = data || {};
          const transfer = activeTransfers.get(transferId);

          if (!transfer) {
            return socket.emit('transfer:error', {
              message: 'Transfer not found or already expired.',
            });
          }

          // Only the intended recipient may accept
          if (transfer.to !== username) {
            return socket.emit('transfer:error', {
              message: 'You are not the recipient of this transfer.',
            });
          }

          emitToUser(io, transfer.from, 'transfer:accepted', { transferId });
          log('transfer:accept', `${username} accepted ${transferId}`);
        } catch (err) {
          console.error('[socket:transfer:accept] Error:', err);
          socket.emit('transfer:error', { message: 'Failed to accept transfer.' });
        }
      });

      // ── Reject an incoming transfer ────────────────────────────────
      socket.on('transfer:reject', (data) => {
        try {
          const { transferId } = data || {};
          const transfer = activeTransfers.get(transferId);

          if (!transfer) {
            return socket.emit('transfer:error', {
              message: 'Transfer not found or already expired.',
            });
          }

          emitToUser(io, transfer.from, 'transfer:rejected', {
            transferId,
            by: username,
          });

          activeTransfers.delete(transferId);
          log('transfer:reject', `${username} rejected ${transferId}`);
        } catch (err) {
          console.error('[socket:transfer:reject] Error:', err);
          socket.emit('transfer:error', { message: 'Failed to reject transfer.' });
        }
      });

      // ── Relay a binary chunk (THE CORE) ─────────────────────────────
      // Chunks flow:  Sender  →  Server (no disk)  →  Recipient
      // Socket.IO handles ArrayBuffer / Buffer serialization natively.
      socket.on('transfer:chunk', (data) => {
        try {
          const { transferId, chunkIndex, totalChunks, chunk } = data || {};
          const transfer = activeTransfers.get(transferId);

          if (!transfer) {
            return socket.emit('transfer:error', {
              message: 'Transfer not found. It may have been cancelled.',
            });
          }

          // Increment chunk counter
          transfer.chunksReceived += 1;

          // Forward the binary chunk to the recipient — zero copy intent
          emitToUser(io, transfer.to, 'transfer:chunk', {
            transferId,
            chunkIndex,
            totalChunks,
            chunk, // ArrayBuffer/Buffer — passed through as-is
          });

          // Calculate and broadcast progress to both parties
          const progress = Math.round(((chunkIndex + 1) / totalChunks) * 100);
          const progressPayload = { transferId, progress, chunkIndex, totalChunks };

          socket.emit('transfer:progress', progressPayload);
          emitToUser(io, transfer.to, 'transfer:progress', progressPayload);
        } catch (err) {
          console.error('[socket:transfer:chunk] Error:', err);
          socket.emit('transfer:error', { message: 'Chunk relay failed.' });
        }
      });

      // ── Transfer complete ──────────────────────────────────────────
      socket.on('transfer:complete', (data) => {
        try {
          const { transferId } = data || {};
          const transfer = activeTransfers.get(transferId);

          if (!transfer) {
            return socket.emit('transfer:error', {
              message: 'Transfer not found.',
            });
          }

          // Update aggregate stats
          transferStats.totalTransfers += 1;
          transferStats.totalBytes += transfer.fileSize;

          // Notify both parties
          emitToUser(io, transfer.to, 'transfer:complete', {
            transferId,
            fileName: transfer.fileName,
            fileSize: transfer.fileSize,
          });
          socket.emit('transfer:complete', { transferId });

          // Broadcast updated stats to all connected clients
          io.emit('stats:update', { ...transferStats });

          log(
            'transfer:complete',
            `${transfer.from} → ${transfer.to} | ${transfer.fileName} (${transfer.fileSize} bytes) completed`,
          );

          activeTransfers.delete(transferId);
        } catch (err) {
          console.error('[socket:transfer:complete] Error:', err);
          socket.emit('transfer:error', { message: 'Failed to finalize transfer.' });
        }
      });

      // ── Cancel an in-progress transfer ─────────────────────────────
      socket.on('transfer:cancel', (data) => {
        try {
          const { transferId } = data || {};
          const transfer = activeTransfers.get(transferId);

          if (!transfer) {
            return socket.emit('transfer:error', {
              message: 'Transfer not found.',
            });
          }

          // Figure out who the "other party" is and notify them
          const otherParty =
            transfer.from === username ? transfer.to : transfer.from;
          emitToUser(io, otherParty, 'transfer:cancelled', { transferId });

          activeTransfers.delete(transferId);
          log('transfer:cancel', `${username} cancelled ${transferId}`);
        } catch (err) {
          console.error('[socket:transfer:cancel] Error:', err);
          socket.emit('transfer:error', { message: 'Failed to cancel transfer.' });
        }
      });

      // ================================================================
      //  CHAT
      // ================================================================

      socket.on('chat:message', (data) => {
        try {
          const { to, message } = data || {};

          if (!to || typeof message !== 'string' || message.trim().length === 0) {
            return socket.emit('chat:error', {
              message: 'Invalid chat message. "to" and "message" are required.',
            });
          }

          // Enforce a sensible max length to prevent abuse
          const sanitized = message.slice(0, 2000);
          const timestamp = new Date().toISOString();

          // Deliver to recipient
          emitToUser(io, to, 'chat:message', {
            from: username,
            message: sanitized,
            timestamp,
          });

          // Confirm delivery back to sender
          socket.emit('chat:message:sent', {
            to,
            message: sanitized,
            timestamp,
          });
        } catch (err) {
          console.error('[socket:chat:message] Error:', err);
          socket.emit('chat:error', { message: 'Failed to send message.' });
        }
      });

      socket.on('chat:typing', (data) => {
        try {
          const { to } = data || {};
          if (!to) return;
          emitToUser(io, to, 'chat:typing', { from: username });
        } catch (err) {
          console.error('[socket:chat:typing] Error:', err);
        }
      });

      // ================================================================
      //  STATS
      // ================================================================

      socket.on('stats:request', () => {
        try {
          socket.emit('stats:update', { ...transferStats });
        } catch (err) {
          console.error('[socket:stats:request] Error:', err);
        }
      });
    } catch (err) {
      // Catch-all for the connection handler itself
      console.error('[socket:connection] Critical error during setup:', err);
    }
  });
}
