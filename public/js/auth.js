/* =============================================
   NextDrop — Authentication Module (auth.js)
   =============================================
   Handles login, registration, tab switching,
   and logout. Communicates with /api/auth/*.
   ============================================= */

// ── Constants ──────────────────────────────────
const MIN_USERNAME_LENGTH = 3;
const MAX_USERNAME_LENGTH = 20;
const MIN_PASSWORD_LENGTH = 8;
const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;

// ── Wired-in callbacks ─────────────────────────
let onLoginCallback = null;
let onLogoutCallback = null;
let showNotification = (msg) => console.log('[notify]', msg);

// ── Public API ─────────────────────────────────

/**
 * Initialise the auth UI.
 *
 * @param {{
 *   onLogin: (token: string, username: string) => void,
 *   onLogout: () => void,
 *   showNotification: (msg: string, type?: string) => void
 * }} opts
 */
export function initAuth(opts = {}) {
  onLoginCallback = opts.onLogin || null;
  onLogoutCallback = opts.onLogout || null;
  if (typeof opts.showNotification === 'function') {
    showNotification = opts.showNotification;
  }

  // ── Tabs ──
  const loginTab = document.getElementById('login-tab');
  const registerTab = document.getElementById('register-tab');
  const loginForm = document.getElementById('login-form');
  const registerForm = document.getElementById('register-form');

  loginTab?.addEventListener('click', () => {
    loginTab.classList.add('active');
    registerTab?.classList.remove('active');
    loginForm?.classList.add('active');
    registerForm?.classList.remove('active');
    clearAuthError();
  });

  registerTab?.addEventListener('click', () => {
    registerTab.classList.add('active');
    loginTab?.classList.remove('active');
    registerForm?.classList.add('active');
    loginForm?.classList.remove('active');
    clearAuthError();
  });

  // ── Form submissions ──
  loginForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    handleLogin();
  });

  registerForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    handleRegister();
  });

  // ── Logout ──
  document.getElementById('logout-btn')?.addEventListener('click', () => handleLogout());
}

export function getToken() {
  return localStorage.getItem('token');
}

export function getUsername() {
  return localStorage.getItem('username');
}

export function logout() {
  handleLogout();
}

// ── Internal Handlers ──────────────────────────

async function handleLogin() {
  const usernameInput = document.getElementById('login-username');
  const passwordInput = document.getElementById('login-password');
  const btn = document.getElementById('login-btn');
  const username = usernameInput.value.trim();
  const password = passwordInput.value;

  if (!username || !password) {
    showAuthError('Please enter both username and password.');
    return;
  }

  setButtonLoading(btn, true, 'Signing in…');

  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });

    let data = {};
    try { data = await res.json(); } catch (_) { /* non-JSON */ }

    if (!res.ok) {
      showAuthError(data.message || 'Sign-in failed. Please try again.');
      return;
    }

    localStorage.setItem('username', username);
    if (onLoginCallback) onLoginCallback(data.token, username);

    usernameInput.value = '';
    passwordInput.value = '';
    clearAuthError();
  } catch (err) {
    console.error('[Auth] login error:', err);
    showAuthError('Network error. Is the server running?');
  } finally {
    setButtonLoading(btn, false, 'Sign In');
  }
}

async function handleRegister() {
  const usernameInput = document.getElementById('register-username');
  const passwordInput = document.getElementById('register-password');
  const confirmInput = document.getElementById('register-confirm');
  const btn = document.getElementById('register-btn');

  const username = usernameInput.value.trim();
  const password = passwordInput.value;
  const confirm = confirmInput.value;

  // ── Client-side validation ──
  if (!username || !password || !confirm) {
    showAuthError('All fields are required.');
    return;
  }
  if (username.length < MIN_USERNAME_LENGTH || username.length > MAX_USERNAME_LENGTH) {
    showAuthError(`Username must be ${MIN_USERNAME_LENGTH}–${MAX_USERNAME_LENGTH} characters.`);
    return;
  }
  if (!USERNAME_RE.test(username)) {
    showAuthError('Username may contain only letters, numbers, and underscores.');
    return;
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    showAuthError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    return;
  }
  if (password !== confirm) {
    showAuthError('Passwords do not match.');
    return;
  }

  setButtonLoading(btn, true, 'Creating account…');

  try {
    const res = await fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });

    let data = {};
    try { data = await res.json(); } catch (_) { /* non-JSON */ }

    if (!res.ok) {
      // Surface server's retryAfter on rate-limit
      if (res.status === 429 && data.retryAfter) {
        showAuthError(`${data.message} (retry in ${data.retryAfter}s)`);
      } else {
        showAuthError(data.message || 'Registration failed.');
      }
      return;
    }

    clearAuthError();
    usernameInput.value = '';
    passwordInput.value = '';
    confirmInput.value = '';

    // Switch to Sign In tab
    document.getElementById('login-tab')?.click();

    showNotification('Account created — you can now sign in.', 'success');
  } catch (err) {
    console.error('[Auth] register error:', err);
    showAuthError('Network error. Is the server running?');
  } finally {
    setButtonLoading(btn, false, 'Create Account');
  }
}

function handleLogout() {
  if (onLogoutCallback) onLogoutCallback();
}

// ── UI Helpers ─────────────────────────────────

function showAuthError(message) {
  const el = document.getElementById('auth-error');
  if (!el) return;
  el.textContent = message;
  // Force re-trigger of the fade animation
  el.style.animation = 'none';
  // eslint-disable-next-line no-unused-expressions
  el.offsetHeight;
  el.style.animation = '';
}

function clearAuthError() {
  const el = document.getElementById('auth-error');
  if (el) el.textContent = '';
}

function setButtonLoading(btn, loading, text) {
  if (!btn) return;
  btn.disabled = loading;
  btn.textContent = text;
}
