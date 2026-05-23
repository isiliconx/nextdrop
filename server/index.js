// ============================================================================
// server/index.js — NextDrop Main Entry Point
// Bootstraps Express + Socket.IO, wires auth middleware for both HTTP and WS,
// serves static assets, and prints a LAN-friendly startup banner.
// ============================================================================

import dotenv from 'dotenv';
import express from 'express';
import http from 'node:http';
import { Server as SocketIOServer } from 'socket.io';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { authRouter } from './auth.js';
import setupSocketHandlers from './socketHandlers.js';

// ── Resolve __dirname for ESM ───────────────────────────────────────────────
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ── Environment ─────────────────────────────────────────────────────────────
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const PORT = parseInt(process.env.PORT, 10) || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'nextdrop-dev-secret-change-me';
// JWT_EXPIRY is used only in auth.js; we read JWT_SECRET here for the
// Socket.IO auth middleware.

// ── Express App ─────────────────────────────────────────────────────────────
const app = express();
const server = http.createServer(app);

// ── Socket.IO ───────────────────────────────────────────────────────────────
const io = new SocketIOServer(server, {
  cors: { origin: '*' },
  // 100 MB max buffer — allows large binary chunks to flow through the relay
  maxHttpBufferSize: 100 * 1024 * 1024,
});

// ── Global Middleware ───────────────────────────────────────────────────────
app.use(cors());
app.use(express.json());

// Serve frontend static assets from ../public
const publicDir = path.join(__dirname, '..', 'public');
app.use(express.static(publicDir));

// ── HTTP Routes ─────────────────────────────────────────────────────────────
app.use('/api/auth', authRouter);

// Catch-all: serve index.html for SPA-style client routing
app.get('*', (_req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

// ── Socket.IO Authentication Middleware ─────────────────────────────────────
// Validates the JWT token supplied via socket.handshake.auth.token before
// allowing any WebSocket connection through.
io.use((socket, next) => {
  try {
    const token = socket.handshake.auth?.token;

    if (!token) {
      return next(new Error('Authentication required'));
    }

    const decoded = jwt.verify(token, JWT_SECRET);
    // Attach user info so every handler can access socket.user.username
    socket.user = { username: decoded.username };
    return next();
  } catch (err) {
    console.error('[socket:auth] Token verification failed:', err.message);
    return next(new Error('Authentication required'));
  }
});

// ── Register Socket Event Handlers ──────────────────────────────────────────
setupSocketHandlers(io);

// ── Utilities ───────────────────────────────────────────────────────────────

/**
 * Detect the first non-internal IPv4 address so we can print a
 * LAN-accessible URL at startup.
 */
function getLanAddress() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      // Skip internal (loopback) and non-IPv4 addresses
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return '0.0.0.0';
}

// ── ASCII Art Banner ────────────────────────────────────────────────────────
function printBanner(port, lanIp) {
  const banner = `
  ╔══════════════════════════════════════════════════╗
  ║                                                  ║
  ║    ███╗   ██╗███████╗██╗  ██╗████████╗           ║
  ║    ████╗  ██║██╔════╝╚██╗██╔╝╚══██╔══╝           ║
  ║    ██╔██╗ ██║█████╗   ╚███╔╝    ██║              ║
  ║    ██║╚██╗██║██╔══╝   ██╔██╗    ██║              ║
  ║    ██║ ╚████║███████╗██╔╝ ██╗   ██║              ║
  ║    ╚═╝  ╚═══╝╚══════╝╚═╝  ╚═╝   ╚═╝              ║
  ║       ██████╗ ██████╗  ██████╗ ██████╗            ║
  ║       ██╔══██╗██╔══██╗██╔═══██╗██╔══██╗           ║
  ║       ██║  ██║██████╔╝██║   ██║██████╔╝           ║
  ║       ██║  ██║██╔══██╗██║   ██║██╔═══╝            ║
  ║       ██████╔╝██║  ██║╚██████╔╝██║                ║
  ║       ╚═════╝ ╚═╝  ╚═╝ ╚═════╝ ╚═╝                ║
  ║                                                  ║
  ║   Zero-Storage LAN File Transfer Portal          ║
  ║                                                  ║
  ╚══════════════════════════════════════════════════╝

  🚀  Server is running!

      Local:    http://localhost:${port}
      Network:  http://${lanIp}:${port}

  Share the Network URL with devices on your LAN.
  `;
  console.log(banner);
}

// ── Start Server ────────────────────────────────────────────────────────────
server.listen(PORT, '0.0.0.0', () => {
  const lanIp = getLanAddress();
  printBanner(PORT, lanIp);
});

// ── Exports ─────────────────────────────────────────────────────────────────
export { io };
