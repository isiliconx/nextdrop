// ============================================================================
// server/index.js — NextDrop Main Entry Point
// ----------------------------------------------------------------------------
// Bootstraps Express + Socket.IO, wires auth middleware for both HTTP and WS,
// applies security headers and compression, serves static assets, and shuts
// down gracefully on SIGINT/SIGTERM.
// ============================================================================

import express from 'express';
import http from 'node:http';
import { Server as SocketIOServer } from 'socket.io';
import cors from 'cors';
import compression from 'compression';
import jwt from 'jsonwebtoken';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { config } from './config.js';
import { authRouter } from './auth.js';
import setupSocketHandlers from './socketHandlers.js';

// ── Resolve __dirname for ESM ───────────────────────────────────────────────
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ── Express App ─────────────────────────────────────────────────────────────
const app = express();
const server = http.createServer(app);

// ── CORS — explicit allowlist or null (same-origin only) ────────────────────
function buildCorsOptions() {
  const { origins } = config.cors;

  if (origins === '*') {
    return { origin: '*' };
  }
  if (origins === null) {
    // Same-origin only: don't set Access-Control-Allow-Origin at all
    // (so browsers fall back to same-origin policy).
    return { origin: false };
  }
  // Explicit allowlist
  return {
    origin: (origin, cb) => {
      // Allow same-origin requests (no Origin header) and listed origins
      if (!origin || origins.includes(origin)) return cb(null, true);
      return cb(new Error(`Origin ${origin} not allowed by CORS policy`));
    },
  };
}
const corsOptions = buildCorsOptions();

// ── Security headers (lightweight, no helmet dep) ───────────────────────────
// We deliberately keep this minimal to stay dependency-free. For most LAN
// deployments these headers provide the practical protection helmet would.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=(), payment=()',
  );
  // CSP: allow self + Google Fonts + Socket.IO CDN. Inline styles are needed
  // for the dynamic gradient avatars and the per-button ripple effect.
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' https://cdn.socket.io",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' blob: data:",
      "media-src 'self' blob:",
      "connect-src 'self' ws: wss:",
      "frame-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
  );
  next();
});

// ── Standard middleware ─────────────────────────────────────────────────────
app.use(cors(corsOptions));
app.use(compression());
app.use(express.json({ limit: '64kb' })); // auth bodies are tiny

// Static assets
const publicDir = path.join(__dirname, '..', 'public');
app.use(
  express.static(publicDir, {
    maxAge: '1h',
    etag: true,
  }),
);

// ── Socket.IO ───────────────────────────────────────────────────────────────
const io = new SocketIOServer(server, {
  cors:
    corsOptions.origin === false ? { origin: false } : { origin: corsOptions.origin || '*' },
  maxHttpBufferSize: config.transfer.maxHttpBufferSize,
  // Slightly more aggressive ping to detect dead clients sooner
  pingInterval: 25_000,
  pingTimeout: 20_000,
});

// ── HTTP routes ─────────────────────────────────────────────────────────────
app.use('/api/auth', authRouter);

// 404 for unknown /api routes (don't fall through to the SPA shell)
app.use('/api', (_req, res) => {
  res.status(404).json({ success: false, message: 'Not found.' });
});

// SPA shell for everything else
app.get('*', (_req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

// ── Socket.IO authentication middleware ─────────────────────────────────────
io.use((socket, next) => {
  try {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error('Authentication required'));

    const decoded = jwt.verify(token, config.jwt.secret);
    socket.user = { username: decoded.username };
    return next();
  } catch (err) {
    console.error('[socket:auth] Token verification failed:', err.message);
    return next(new Error('Authentication required'));
  }
});

// ── Register socket event handlers ──────────────────────────────────────────
setupSocketHandlers(io);

// ── LAN address discovery ───────────────────────────────────────────────────
function getLanAddress() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return '0.0.0.0';
}

// ── Startup banner ──────────────────────────────────────────────────────────
function printBanner(port, lanIp) {
  // Refined banner — uses thin Unicode box drawing for an elegant look
  const lines = [
    '',
    '   ╭──────────────────────────────────────────────────╮',
    '   │                                                  │',
    '   │         ⬢   N E X T D R O P                      │',
    '   │             Zero-Storage LAN Transfer            │',
    '   │                                                  │',
    '   ╰──────────────────────────────────────────────────╯',
    '',
    `      Local     →  http://localhost:${port}`,
    `      Network   →  http://${lanIp}:${port}`,
    '',
    `      Mode      →  ${config.env}`,
    '',
    '      Share the Network URL with devices on your LAN.',
    '',
  ];
  console.log(lines.join('\n'));
}

// ── Graceful shutdown ───────────────────────────────────────────────────────
let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[shutdown] Received ${signal} — closing connections…`);

  // Notify all sockets so clients can show a friendly message
  io.emit('server:shutdown', { reason: signal });

  io.close(() => {
    console.log('[shutdown] Socket.IO closed.');
  });

  server.close((err) => {
    if (err) {
      console.error('[shutdown] HTTP server close error:', err);
      process.exit(1);
    }
    console.log('[shutdown] HTTP server closed. Bye.');
    process.exit(0);
  });

  // Hard exit if we hang for more than 10s
  setTimeout(() => {
    console.error('[shutdown] Forced exit after 10s timeout.');
    process.exit(1);
  }, 10_000).unref();
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
  console.error('[fatal] uncaughtException:', err);
  gracefulShutdown('uncaughtException');
});
process.on('unhandledRejection', (reason) => {
  console.error('[fatal] unhandledRejection:', reason);
});

// ── Start server ────────────────────────────────────────────────────────────
server.listen(config.port, '0.0.0.0', () => {
  const lanIp = getLanAddress();
  printBanner(config.port, lanIp);
});

export { io };
