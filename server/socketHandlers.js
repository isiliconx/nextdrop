// ============================================================================
// server/socketHandlers.js — NextDrop WebSocket Event Handlers
// ----------------------------------------------------------------------------
// Zero-storage file relay, presence tracking, real-time chat, and aggregate
// transfer statistics.
//
// IMPORTANT: The server NEVER writes file data to disk. Binary chunks are
// received from the sender and immediately forwarded to the recipient via
// Socket.IO's native binary serialization.
//
// Security model:
//   • Every transfer event verifies that the calling socket is an actual
//     party to the transfer (sender for chunk/complete/cancel, recipient
//     for accept/reject). UUID transferIds alone aren't sufficient.
//   • Chunk payloads are size-bounded and shape-validated.
//   • Stale transfers are auto-cancelled after an idle period.
//   • Chat is rate-limited per-socket.
// ============================================================================

import { v4 as uuidv4 } from 'uuid';
import { config } from './config.js';

// ── Module-Level State ──────────────────────────────────────────────────────

/** socketId → { username, socketId, joinedAt, deviceInfo } */
const onlineUsers = new Map();

/**
 * transferId → {
 *   from, to, fileName, fileSize, fileType,
 *   startedAt, lastActivityAt, chunksReceived, expectedChunks
 * }
 */
const activeTransfers = new Map();

/** Aggregate stats (reset on restart) */
const transferStats = { totalTransfers: 0, totalBytes: 0 };

// ── Logging ─────────────────────────────────────────────────────────────────
function log(event, message) {
  console.log(`[${new Date().toISOString()}] [socket:${event}] ${message}`);
}

// ── Presence helpers ────────────────────────────────────────────────────────

function buildUserList() {
  const byUsername = new Map();
  for (const info of onlineUsers.values()) {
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

function findSocketsByUsername(username) {
  const ids = [];
  for (const [sid, info] of onlineUsers) {
    if (info.username === username) ids.push(sid);
  }
  return ids;
}

function emitToUser(io, username, event, payload) {
  for (const sid of findSocketsByUsername(username)) {
    io.to(sid).emit(event, payload);
  }
}

function isUserOnline(username) {
  for (const info of onlineUsers.values()) {
    if (info.username === username) return true;
  }
  return false;
}

// ── Transfer helpers ────────────────────────────────────────────────────────

function cancelTransfer(io, transferId, reason) {
  const tr = activeTransfers.get(transferId);
  if (!tr) return;
  emitToUser(io, tr.from, 'transfer:cancelled', { transferId, reason });
  emitToUser(io, tr.to, 'transfer:cancelled', { transferId, reason });
  activeTransfers.delete(transferId);
  log('transfer:cancel', `${transferId} cancelled (${reason || 'no reason'})`);
}

function cancelTransfersForUser(io, username) {
  for (const [tid, tr] of activeTransfers) {
    if (tr.from === username || tr.to === username) {
      const otherParty = tr.from === username ? tr.to : tr.from;
      emitToUser(io, otherParty, 'transfer:cancelled', {
        transferId: tid,
        reason: 'peer_disconnected',
      });
      activeTransfers.delete(tid);
      log('transfer:cancel', `${tid} auto-cancelled (${username} disconnected)`);
    }
  }
}

/**
 * Validate that an incoming binary chunk is well-formed and within size limit.
 * Returns true on success, false if the socket should be rejected.
 */
function isValidChunk(chunk) {
  if (!chunk) return false;
  // Socket.IO delivers binary as Buffer (Node) — accept Buffer/ArrayBuffer/TypedArray
  let byteLength = 0;
  if (Buffer.isBuffer(chunk)) byteLength = chunk.length;
  else if (chunk instanceof ArrayBuffer) byteLength = chunk.byteLength;
  else if (ArrayBuffer.isView(chunk)) byteLength = chunk.byteLength;
  else return false;
  return byteLength > 0 && byteLength <= config.transfer.maxChunkSize;
}

// ── Idle transfer sweep ─────────────────────────────────────────────────────
// Periodically clean up transfers with no chunk activity for too long. This
// prevents memory leaks if a sender abandons a transfer without disconnecting.
function startIdleSweep(io) {
  const interval = setInterval(() => {
    const now = Date.now();
    for (const [tid, tr] of activeTransfers) {
      if (now - tr.lastActivityAt > config.transfer.idleTimeoutMs) {
        cancelTransfer(io, tid, 'idle_timeout');
      }
    }
  }, config.transfer.sweepIntervalMs);
  // Don't keep the event loop alive just for this
  interval.unref();
  return interval;
}

// ── Chat rate limiting (per-socket) ─────────────────────────────────────────
function makeChatRateLimiter() {
  const buckets = new WeakMap(); // socket → number[]
  return function isRateLimited(socket) {
    const now = Date.now();
    const cutoff = now - config.chat.rateWindowMs;
    const recent = (buckets.get(socket) || []).filter((t) => t > cutoff);
    if (recent.length >= config.chat.maxMessagesPerWindow) {
      buckets.set(socket, recent);
      return true;
    }
    recent.push(now);
    buckets.set(socket, recent);
    return false;
  };
}

// ============================================================================
//  Main setup
// ============================================================================

export default function setupSocketHandlers(io) {
  startIdleSweep(io);
  const isChatRateLimited = makeChatRateLimiter();

  io.on('connection', (socket) => {
    try {
      const { username } = socket.user;
      const deviceInfo = socket.handshake.auth.deviceInfo || null;

      // ── Register user ──────────────────────────────────────────────
      onlineUsers.set(socket.id, {
        username,
        socketId: socket.id,
        joinedAt: new Date().toISOString(),
        deviceInfo,
      });

      log('connection', `${username} connected (${socket.id})`);

      io.emit('users:update', buildUserList());
      socket.emit('stats:update', { ...transferStats });

      // ================================================================
      //  PRESENCE
      // ================================================================

      socket.on('disconnect', () => {
        try {
          log('disconnect', `${username} disconnected (${socket.id})`);
          onlineUsers.delete(socket.id);
          // Only cancel transfers if the user has NO remaining sockets
          if (!isUserOnline(username)) {
            cancelTransfersForUser(io, username);
          }
          io.emit('users:update', buildUserList());
        } catch (err) {
          console.error('[socket:disconnect] Error:', err);
        }
      });

      // ================================================================
      //  FILE TRANSFER — Zero-Storage Relay
      // ================================================================

      // ── Request a transfer (sender) ────────────────────────────────
      socket.on('transfer:request', (data) => {
        try {
          const { to, fileName, fileSize, fileType } = data || {};

          if (
            !to ||
            typeof to !== 'string' ||
            !fileName ||
            typeof fileName !== 'string' ||
            typeof fileSize !== 'number' ||
            !Number.isFinite(fileSize) ||
            fileSize < 0
          ) {
            return socket.emit('transfer:error', {
              message: 'Invalid transfer request.',
            });
          }

          // Refuse self-transfers
          if (to === username) {
            return socket.emit('transfer:error', {
              message: 'You cannot send a file to yourself.',
            });
          }

          if (!isUserOnline(to)) {
            return socket.emit('transfer:error', {
              message: `User "${to}" is not online.`,
            });
          }

          const transferId = uuidv4();
          const expectedChunks = Math.max(
            1,
            Math.ceil(fileSize / config.transfer.chunkSize),
          );

          activeTransfers.set(transferId, {
            from: username,
            to,
            fileName: String(fileName).slice(0, 512),
            fileSize,
            fileType:
              typeof fileType === 'string'
                ? fileType.slice(0, 128)
                : 'application/octet-stream',
            startedAt: Date.now(),
            lastActivityAt: Date.now(),
            chunksReceived: 0,
            expectedChunks,
          });

          emitToUser(io, to, 'transfer:incoming', {
            transferId,
            from: username,
            fileName,
            fileSize,
            fileType,
          });

          socket.emit('transfer:initiated', { transferId });

          log(
            'transfer:request',
            `${username} → ${to} | ${fileName} (${fileSize} bytes) [${transferId}]`,
          );
        } catch (err) {
          console.error('[socket:transfer:request] Error:', err);
          socket.emit('transfer:error', {
            message: 'Failed to initiate transfer.',
          });
        }
      });

      // ── Accept (recipient only) ────────────────────────────────────
      socket.on('transfer:accept', (data) => {
        try {
          const { transferId } = data || {};
          const tr = activeTransfers.get(transferId);

          if (!tr) {
            return socket.emit('transfer:error', {
              message: 'Transfer not found or already expired.',
            });
          }
          if (tr.to !== username) {
            return socket.emit('transfer:error', {
              message: 'You are not the recipient of this transfer.',
            });
          }

          tr.lastActivityAt = Date.now();
          emitToUser(io, tr.from, 'transfer:accepted', { transferId });
          log('transfer:accept', `${username} accepted ${transferId}`);
        } catch (err) {
          console.error('[socket:transfer:accept] Error:', err);
          socket.emit('transfer:error', { message: 'Failed to accept transfer.' });
        }
      });

      // ── Reject (recipient only) ────────────────────────────────────
      socket.on('transfer:reject', (data) => {
        try {
          const { transferId } = data || {};
          const tr = activeTransfers.get(transferId);

          if (!tr) {
            return socket.emit('transfer:error', {
              message: 'Transfer not found or already expired.',
            });
          }
          if (tr.to !== username) {
            return socket.emit('transfer:error', {
              message: 'You are not the recipient of this transfer.',
            });
          }

          emitToUser(io, tr.from, 'transfer:rejected', {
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

      // ── Relay a binary chunk (sender only) ─────────────────────────
      socket.on('transfer:chunk', (data) => {
        try {
          const { transferId, chunkIndex, totalChunks, chunk } = data || {};
          const tr = activeTransfers.get(transferId);

          if (!tr) {
            return socket.emit('transfer:error', {
              message: 'Transfer not found. It may have been cancelled.',
            });
          }

          // AUTHORIZATION: only the original sender may push chunks
          if (tr.from !== username) {
            return socket.emit('transfer:error', {
              message: 'Not authorized to send chunks for this transfer.',
            });
          }

          // Shape & size validation
          if (
            typeof chunkIndex !== 'number' ||
            typeof totalChunks !== 'number' ||
            chunkIndex < 0 ||
            totalChunks <= 0 ||
            chunkIndex >= totalChunks
          ) {
            return socket.emit('transfer:error', {
              message: 'Invalid chunk metadata.',
            });
          }
          if (!isValidChunk(chunk)) {
            return socket.emit('transfer:error', {
              message: `Chunk too large or malformed (max ${config.transfer.maxChunkSize} bytes).`,
            });
          }

          tr.chunksReceived += 1;
          tr.lastActivityAt = Date.now();

          // Forward to recipient
          emitToUser(io, tr.to, 'transfer:chunk', {
            transferId,
            chunkIndex,
            totalChunks,
            chunk,
          });

          // Progress to both sides
          const progress = Math.round(((chunkIndex + 1) / totalChunks) * 100);
          const payload = { transferId, progress, chunkIndex, totalChunks };
          socket.emit('transfer:progress', payload);
          emitToUser(io, tr.to, 'transfer:progress', payload);
        } catch (err) {
          console.error('[socket:transfer:chunk] Error:', err);
          socket.emit('transfer:error', { message: 'Chunk relay failed.' });
        }
      });

      // ── Mark complete (sender only) ────────────────────────────────
      socket.on('transfer:complete', (data) => {
        try {
          const { transferId } = data || {};
          const tr = activeTransfers.get(transferId);

          if (!tr) {
            return socket.emit('transfer:error', {
              message: 'Transfer not found.',
            });
          }
          if (tr.from !== username) {
            return socket.emit('transfer:error', {
              message: 'Not authorized to complete this transfer.',
            });
          }

          transferStats.totalTransfers += 1;
          transferStats.totalBytes += tr.fileSize;

          emitToUser(io, tr.to, 'transfer:complete', {
            transferId,
            fileName: tr.fileName,
            fileSize: tr.fileSize,
          });
          socket.emit('transfer:complete', { transferId });

          io.emit('stats:update', { ...transferStats });

          log(
            'transfer:complete',
            `${tr.from} → ${tr.to} | ${tr.fileName} (${tr.fileSize} bytes)`,
          );

          activeTransfers.delete(transferId);
        } catch (err) {
          console.error('[socket:transfer:complete] Error:', err);
          socket.emit('transfer:error', {
            message: 'Failed to finalize transfer.',
          });
        }
      });

      // ── Cancel (either party) ──────────────────────────────────────
      socket.on('transfer:cancel', (data) => {
        try {
          const { transferId } = data || {};
          const tr = activeTransfers.get(transferId);

          if (!tr) {
            return socket.emit('transfer:error', {
              message: 'Transfer not found.',
            });
          }
          // AUTHORIZATION: must be a party to the transfer
          if (tr.from !== username && tr.to !== username) {
            return socket.emit('transfer:error', {
              message: 'Not authorized to cancel this transfer.',
            });
          }

          const otherParty = tr.from === username ? tr.to : tr.from;
          emitToUser(io, otherParty, 'transfer:cancelled', {
            transferId,
            reason: 'cancelled_by_peer',
          });
          activeTransfers.delete(transferId);
          log('transfer:cancel', `${username} cancelled ${transferId}`);
        } catch (err) {
          console.error('[socket:transfer:cancel] Error:', err);
          socket.emit('transfer:error', {
            message: 'Failed to cancel transfer.',
          });
        }
      });

      // ================================================================
      //  CHAT
      // ================================================================

      socket.on('chat:message', (data) => {
        try {
          const { to, message } = data || {};

          if (
            !to ||
            typeof to !== 'string' ||
            typeof message !== 'string' ||
            message.trim().length === 0
          ) {
            return socket.emit('chat:error', {
              message: '"to" and a non-empty "message" are required.',
            });
          }
          if (to === username) {
            return socket.emit('chat:error', {
              message: 'You cannot send messages to yourself.',
            });
          }

          if (isChatRateLimited(socket)) {
            return socket.emit('chat:error', {
              message: 'You are sending messages too quickly. Slow down.',
            });
          }

          const sanitized = message.slice(0, config.chat.maxMessageLength);
          const timestamp = new Date().toISOString();

          if (isUserOnline(to)) {
            emitToUser(io, to, 'chat:message', {
              from: username,
              message: sanitized,
              timestamp,
            });
          }

          // Always confirm to the sender so their UI can render the bubble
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
          if (!to || typeof to !== 'string') return;
          if (to === username) return;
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
      console.error('[socket:connection] Critical error during setup:', err);
    }
  });
}
