// ============================================================================
// server/auth.js — NextDrop Authentication Module
// Handles user registration, login, JWT issuance, and token verification.
// Users are persisted to data/users.json (auto-created on first run).
// ============================================================================

import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ── Config ──────────────────────────────────────────────────────────────────
const DATA_DIR = path.join(__dirname, '..', 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SALT_ROUNDS = 10;
const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;
const MIN_PASSWORD_LENGTH = 4;

// ── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Ensures the data/ directory exists. Called before any read/write to the
 * users file so the server can self-bootstrap on a fresh checkout.
 */
function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

/**
 * Reads and parses data/users.json.
 * Returns an empty array when the file doesn't exist yet.
 */
function getUsers() {
  ensureDataDir();
  try {
    const raw = fs.readFileSync(USERS_FILE, 'utf-8');
    return JSON.parse(raw);
  } catch {
    // File missing or corrupt — start fresh
    return [];
  }
}

/**
 * Atomically writes the users array to data/users.json.
 */
function saveUsers(users) {
  ensureDataDir();
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), 'utf-8');
}

// ── JWT Secret & Expiry (read once at module load) ──────────────────────────
const JWT_SECRET = process.env.JWT_SECRET || 'nextdrop-dev-secret-change-me';
const JWT_EXPIRY = process.env.JWT_EXPIRY || '24h';

// ── Router ──────────────────────────────────────────────────────────────────
const router = Router();

// --------------------------------------------------------------------------
// POST /register — Create a new user account
// Body: { username: string, password: string }
// --------------------------------------------------------------------------
router.post('/register', async (req, res) => {
  try {
    const { username, password } = req.body;

    // --- Validate username ---
    if (!username || !USERNAME_RE.test(username)) {
      return res.status(400).json({
        success: false,
        message:
          'Username must be 3-20 characters and contain only letters, numbers, or underscores.',
      });
    }

    // --- Validate password ---
    if (!password || password.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({
        success: false,
        message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
      });
    }

    // --- Check uniqueness (case-insensitive) ---
    const users = getUsers();
    const taken = users.some(
      (u) => u.username.toLowerCase() === username.toLowerCase(),
    );
    if (taken) {
      return res.status(409).json({
        success: false,
        message: 'Username is already taken.',
      });
    }

    // --- Hash & persist ---
    const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
    users.push({
      username,
      passwordHash,
      createdAt: new Date().toISOString(),
    });
    saveUsers(users);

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
// Body: { username: string, password: string }
// --------------------------------------------------------------------------
router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;

    if (!username || !password) {
      return res
        .status(400)
        .json({ success: false, message: 'Username and password are required.' });
    }

    // --- Find user (case-insensitive match) ---
    const users = getUsers();
    const user = users.find(
      (u) => u.username.toLowerCase() === username.toLowerCase(),
    );
    if (!user) {
      return res
        .status(401)
        .json({ success: false, message: 'Invalid credentials.' });
    }

    // --- Verify password ---
    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) {
      return res
        .status(401)
        .json({ success: false, message: 'Invalid credentials.' });
    }

    // --- Issue JWT ---
    const token = jwt.sign({ username: user.username }, JWT_SECRET, {
      expiresIn: JWT_EXPIRY,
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
// GET /me — Return the currently authenticated user (protected route)
// --------------------------------------------------------------------------
router.get('/me', verifyToken, (req, res) => {
  return res.json({ username: req.user.username });
});

// ── Middleware ───────────────────────────────────────────────────────────────

/**
 * Express middleware that validates a JWT from the Authorization header.
 *   Authorization: Bearer <token>
 *
 * On success, attaches the decoded payload to `req.user` and calls `next()`.
 * On failure, responds with 401 or 403.
 */
function verifyToken(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res
        .status(401)
        .json({ success: false, message: 'Authentication required.' });
    }

    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded; // { username, iat, exp }
    return next();
  } catch (err) {
    // Differentiate expired tokens from other errors for better UX
    if (err.name === 'TokenExpiredError') {
      return res
        .status(401)
        .json({ success: false, message: 'Token expired. Please log in again.' });
    }
    return res
      .status(403)
      .json({ success: false, message: 'Invalid or malformed token.' });
  }
}

// ── Exports ─────────────────────────────────────────────────────────────────
export { router as authRouter, verifyToken };
