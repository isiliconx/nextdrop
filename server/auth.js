// ============================================================================
// server/auth.js — NextDrop Authentication Module
// ----------------------------------------------------------------------------
// Handles user registration, login, JWT issuance, and token verification.
// Users are persisted to data/users.json — written atomically and serialized
// through a single-writer queue to prevent corruption under concurrent load.
// ============================================================================

import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { config } from './config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ── Paths ───────────────────────────────────────────────────────────────────
const DATA_DIR = path.join(__dirname, '..', 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');

// ============================================================================
//  Persistence — atomic writes, serialized via a single-writer queue
// ============================================================================

/**
 * Ensure the data/ directory exists. Cheap, idempotent, called once at boot.
 */
function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}
ensureDataDir();

/**
 * In-memory cache of the users array. Loaded once at boot and kept in sync
 * with disk via the write queue. Reads are O(1) memory; writes are serialized.
 */
let usersCache = loadUsersFromDisk();

function loadUsersFromDisk() {
  try {
    const raw = fs.readFileSync(USERS_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Single-writer queue. Every mutation must go through `enqueueWrite()`,
 * which guarantees ordering and atomicity (write to temp, then rename).
 */
let writeChain = Promise.resolve();

function enqueueWrite(mutator) {
  // mutator: (currentUsers) => newUsers
  // Returns the new users array (a copy) once the write has been flushed.
  const next = writeChain.then(async () => {
    const updated = mutator(usersCache);
    if (!Array.isArray(updated)) {
      throw new Error('mutator must return an array');
    }
    const tmp = `${USERS_FILE}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(updated, null, 2), 'utf-8');
    await fsp.rename(tmp, USERS_FILE);
    usersCache = updated;
    return updated;
  });
  // Prevent unhandled rejections from breaking the chain
  writeChain = next.catch(() => {});
  return next;
}

function getUsers() {
  return usersCache;
}

// ============================================================================
//  Rate limiting — small in-memory sliding window, per IP
// ============================================================================

/**
 * Build an Express middleware that enforces `max` attempts per `windowMs`
 * for any given client IP, scoped by `bucketKey`.
 */
function makeRateLimiter({ bucketKey, max, windowMs, message }) {
  /** @type {Map<string, number[]>} ip → array of attempt timestamps */
  const buckets = new Map();

  // Periodically prune empty buckets so the map doesn't grow unboundedly
  setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [ip, hits] of buckets) {
      const live = hits.filter((t) => t > cutoff);
      if (live.length === 0) buckets.delete(ip);
      else buckets.set(ip, live);
    }
  }, windowMs).unref();

  return function rateLimit(req, res, next) {
    const ip =
      (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
      req.socket.remoteAddress ||
      'unknown';
    const key = `${bucketKey}:${ip}`;
    const now = Date.now();
    const cutoff = now - windowMs;

    const hits = (buckets.get(key) || []).filter((t) => t > cutoff);
    if (hits.length >= max) {
      const retryAfter = Math.ceil((hits[0] + windowMs - now) / 1000);
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({
        success: false,
        message: message || 'Too many attempts. Please try again later.',
        retryAfter,
      });
    }

    hits.push(now);
    buckets.set(key, hits);
    return next();
  };
}

const loginLimiter = makeRateLimiter({
  bucketKey: 'login',
  max: config.auth.loginMaxAttempts,
  windowMs: config.auth.loginWindowMs,
  message: 'Too many login attempts. Please wait a few minutes and try again.',
});

const registerLimiter = makeRateLimiter({
  bucketKey: 'register',
  max: config.auth.registerMaxAttempts,
  windowMs: config.auth.registerWindowMs,
  message: 'Too many accounts created from this address. Please try again later.',
});

// ============================================================================
//  Router
// ============================================================================
const router = Router();

// --------------------------------------------------------------------------
// POST /register — Create a new user account
// --------------------------------------------------------------------------
router.post('/register', registerLimiter, async (req, res) => {
  try {
    const { username, password } = req.body || {};

    // --- Validate username ---
    if (!username || !config.auth.usernameRegex.test(username)) {
      return res.status(400).json({
        success: false,
        message:
          'Username must be 3–20 characters and contain only letters, numbers, or underscores.',
      });
    }

    // --- Validate password ---
    if (
      !password ||
      typeof password !== 'string' ||
      password.length < config.auth.minPasswordLength
    ) {
      return res.status(400).json({
        success: false,
        message: `Password must be at least ${config.auth.minPasswordLength} characters.`,
      });
    }
    if (password.length > config.auth.maxPasswordLength) {
      return res.status(400).json({
        success: false,
        message: `Password must be at most ${config.auth.maxPasswordLength} characters.`,
      });
    }

    // --- Hash up front (slow op) so we don't hold the write queue ---
    const passwordHash = await bcrypt.hash(password, config.auth.saltRounds);

    // --- Atomic check-and-insert ---
    let conflict = false;
    await enqueueWrite((users) => {
      const taken = users.some(
        (u) => u.username.toLowerCase() === username.toLowerCase(),
      );
      if (taken) {
        conflict = true;
        return users; // no-op write
      }
      return [
        ...users,
        {
          username,
          passwordHash,
          createdAt: new Date().toISOString(),
        },
      ];
    });

    if (conflict) {
      return res
        .status(409)
        .json({ success: false, message: 'Username is already taken.' });
    }

    console.log(`[auth] New user registered: ${username}`);
    return res.status(201).json({ success: true, message: 'Account created' });
  } catch (err) {
    console.error('[auth] Registration error:', err);
    return res
      .status(500)
      .json({ success: false, message: 'Internal server error.' });
  }
});

// --------------------------------------------------------------------------
// POST /login — Authenticate and receive a JWT
// --------------------------------------------------------------------------
router.post('/login', loginLimiter, async (req, res) => {
  try {
    const { username, password } = req.body || {};

    if (!username || !password) {
      return res
        .status(400)
        .json({ success: false, message: 'Username and password are required.' });
    }

    const user = getUsers().find(
      (u) => u.username.toLowerCase() === username.toLowerCase(),
    );

    // Constant-ish time: still hash even if user isn't found, to mitigate
    // user-enumeration via response-time differences.
    const valid = user
      ? await bcrypt.compare(password, user.passwordHash)
      : await bcrypt.compare(password, '$2a$12$invalidinvalidinvalidinvali.uOJOJOJOJOJOJOJOJOJOJOJOJOJO');

    if (!user || !valid) {
      return res
        .status(401)
        .json({ success: false, message: 'Invalid credentials.' });
    }

    const token = jwt.sign({ username: user.username }, config.jwt.secret, {
      expiresIn: config.jwt.expiry,
    });

    console.log(`[auth] User logged in: ${user.username}`);
    return res.json({ success: true, token, username: user.username });
  } catch (err) {
    console.error('[auth] Login error:', err);
    return res
      .status(500)
      .json({ success: false, message: 'Internal server error.' });
  }
});

// --------------------------------------------------------------------------
// GET /me — Return the currently authenticated user
// --------------------------------------------------------------------------
router.get('/me', verifyToken, (req, res) => {
  // Defensive: if the user was deleted but still has a valid JWT, reject.
  const exists = getUsers().some((u) => u.username === req.user.username);
  if (!exists) {
    return res
      .status(401)
      .json({ success: false, message: 'Account no longer exists.' });
  }
  return res.json({ username: req.user.username });
});

// ============================================================================
//  Middleware
// ============================================================================

/**
 * Validate a JWT from the Authorization header.
 *   Authorization: Bearer <token>
 */
function verifyToken(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res
        .status(401)
        .json({ success: false, message: 'Authentication required.' });
    }

    const token = authHeader.slice('Bearer '.length).trim();
    const decoded = jwt.verify(token, config.jwt.secret);
    req.user = decoded;
    return next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res
        .status(401)
        .json({ success: false, message: 'Token expired. Please sign in again.' });
    }
    return res
      .status(403)
      .json({ success: false, message: 'Invalid or malformed token.' });
  }
}

// ============================================================================
//  Exports
// ============================================================================
export { router as authRouter, verifyToken };
