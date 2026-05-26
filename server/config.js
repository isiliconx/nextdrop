// ============================================================================
// server/config.js — NextDrop Shared Configuration
// ----------------------------------------------------------------------------
// Single source of truth for environment-driven settings. Imported by every
// other server module to guarantee consistency (e.g. one JWT secret, not two).
//
//   • In production, missing critical secrets are a hard error (fail-fast).
//   • In development, an ephemeral random secret is generated each boot
//     and a loud warning is printed so devs know to set one in .env.
// ============================================================================

import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env from project root (one level above /server)
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const NODE_ENV = process.env.NODE_ENV || 'development';
const IS_PROD = NODE_ENV === 'production';

// ── JWT secret (the most critical knob) ──────────────────────────────────────
function resolveJwtSecret() {
  const fromEnv = process.env.JWT_SECRET;

  // Reject the example value so a forgotten .env doesn't ship to production
  const isPlaceholder =
    !fromEnv ||
    fromEnv === 'change-me-to-a-random-secret-key' ||
    fromEnv === 'nextdrop-dev-secret-change-me';

  if (IS_PROD && isPlaceholder) {
    console.error(
      '\n[FATAL] JWT_SECRET is missing or set to a placeholder.\n' +
        '        Generate one with:\n' +
        '          node -e "console.log(require(\'crypto\').randomBytes(64).toString(\'hex\'))"\n' +
        '        Then set it in your environment before starting the server.\n',
    );
    process.exit(1);
  }

  if (isPlaceholder) {
    const ephemeral = crypto.randomBytes(64).toString('hex');
    console.warn(
      '\n[warn] JWT_SECRET is not set — generated a random secret for this run.\n' +
        '       All sessions will be invalidated when the server restarts.\n' +
        '       Set JWT_SECRET in .env to persist sessions across restarts.\n',
    );
    return ephemeral;
  }

  return fromEnv;
}

// ── CORS allowlist ───────────────────────────────────────────────────────────
function resolveCorsOrigins() {
  // Comma-separated list, e.g. CORS_ORIGINS="http://localhost:3000,http://192.168.1.10:3000"
  const raw = process.env.CORS_ORIGINS;
  if (!raw || raw.trim() === '') return null; // null → "same origin only"
  if (raw.trim() === '*') return '*';
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// ── Final exported config ────────────────────────────────────────────────────
export const config = Object.freeze({
  env: NODE_ENV,
  isProd: IS_PROD,

  port: parseInt(process.env.PORT, 10) || 3000,

  jwt: Object.freeze({
    secret: resolveJwtSecret(),
    expiry: process.env.JWT_EXPIRY || '24h',
  }),

  cors: Object.freeze({
    // null = same-origin only (recommended for LAN)
    // '*'  = allow any (legacy, opt-in)
    // [...] = explicit allowlist
    origins: resolveCorsOrigins(),
  }),

  auth: Object.freeze({
    saltRounds: 12,
    minPasswordLength: 8,
    maxPasswordLength: 128,
    usernameRegex: /^[a-zA-Z0-9_]{3,20}$/,
    // Login rate limit: per IP
    loginMaxAttempts: 5,
    loginWindowMs: 15 * 60 * 1000, // 15 minutes
    // Register rate limit: per IP
    registerMaxAttempts: 5,
    registerWindowMs: 60 * 60 * 1000, // 1 hour
  }),

  transfer: Object.freeze({
    // Sender chunks at 2 MiB, so 3 MiB on the wire is the realistic ceiling.
    chunkSize: 2 * 1024 * 1024,
    maxChunkSize: 3 * 1024 * 1024,
    // Socket.IO max payload — slightly larger than maxChunkSize to allow framing.
    maxHttpBufferSize: 4 * 1024 * 1024,
    // Idle sweep: a transfer with no activity for this long is auto-cancelled.
    idleTimeoutMs: 60 * 1000,
    // How often the sweep runs.
    sweepIntervalMs: 15 * 1000,
  }),

  chat: Object.freeze({
    maxMessageLength: 2000,
    // Per-socket rate limit: max messages per window
    maxMessagesPerWindow: 30,
    rateWindowMs: 10 * 1000, // 10 seconds
  }),
});

export default config;
