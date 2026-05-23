/* =============================================
   NextDrop — Authentication Module (auth.js)
   =============================================
   Handles login, registration, tab switching,
   and logout. Communicates with /api/auth/*.
   ============================================= */

// ── State ──────────────────────────────────────
let onLoginCallback = null;
let onLogoutCallback = null;

// ── Public API ─────────────────────────────────

/**
 * Initialise the auth UI: tab switching, form
 * submissions, and logout button.
 *
 * @param {Function} onLogin  (token, username) => void
 * @param {Function} onLogout () => void
 */
export function initAuth(onLogin, onLogout) {
  onLoginCallback = onLogin;
  onLogoutCallback = onLogout;

  // ── Tab switching ──
  const loginTab = document.getElementById('login-tab');
  const registerTab = document.getElementById('register-tab');
  const loginForm = document.getElementById('login-form');
  const registerForm = document.getElementById('register-form');

  loginTab.addEventListener('click', () => {
    loginTab.classList.add('active');
    registerTab.classList.remove('active');
    loginForm.classList.add('active');
    registerForm.classList.remove('active');
    clearAuthError();
  });

  registerTab.addEventListener('click', () => {
    registerTab.classList.add('active');
    loginTab.classList.remove('active');
    registerForm.classList.add('active');
    loginForm.classList.remove('active');
    clearAuthError();
  });

  // ── Form submissions ──
  loginForm.addEventListener('submit', (e) => {
    e.preventDefault();
    handleLogin();
  });

  registerForm.addEventListener('submit', (e) => {
    e.preventDefault();
    handleRegister();
  });

  // ── Logout button ──
  const logoutBtn = document.getElementById('logout-btn');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', () => handleLogout());
  }
}

/**
 * Return the stored JWT (or null).
 */
export function getToken() {
  return localStorage.getItem('token');
}

/**
 * Return the stored username (or null).
 */
export function getUsername() {
  return localStorage.getItem('username');
}

/**
 * Programmatic logout.
 */
export function logout() {
  handleLogout();
}

// ── Internal Handlers ──────────────────────────

/**
 * Attempt login via POST /api/auth/login.
 */
async function handleLogin() {
  const usernameInput = document.getElementById('login-username');
  const passwordInput = document.getElementById('login-password');
  const btn = document.getElementById('login-btn');
  const username = usernameInput.value.trim();
  const password = passwordInput.value;

  // Basic validation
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

    const data = await res.json();

    if (!res.ok) {
      showAuthError(data.message || 'Login failed. Please try again.');
      return;
    }

    // Success — persist and notify app
    localStorage.setItem('username', username);
    if (onLoginCallback) onLoginCallback(data.token, username);

    // Reset form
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

/**
 * Attempt registration via POST /api/auth/register.
 */
async function handleRegister() {
  const usernameInput = document.getElementById('register-username');
  const passwordInput = document.getElementById('register-password');
  const confirmInput = document.getElementById('register-confirm');
  const btn = document.getElementById('register-btn');

  const username = usernameInput.value.trim();
  const password = passwordInput.value;
  const confirm = confirmInput.value;

  // Validate
  if (!username || !password || !confirm) {
    showAuthError('All fields are required.');
    return;
  }
  if (username.length < 3) {
    showAuthError('Username must be at least 3 characters.');
    return;
  }
  if (password.length < 4) {
    showAuthError('Password must be at least 4 characters.');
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

    const data = await res.json();

    if (!res.ok) {
      showAuthError(data.message || 'Registration failed.');
      return;
    }

    // Success — switch to login tab
    clearAuthError();
    usernameInput.value = '';
    passwordInput.value = '';
    confirmInput.value = '';

    // Auto-switch to Sign In tab
    document.getElementById('login-tab').click();

    // Import showNotification dynamically to avoid circular deps
    const { showNotification } = await import('./app.js');
    showNotification('Account created! You can now sign in.', 'success');
  } catch (err) {
    console.error('[Auth] register error:', err);
    showAuthError('Network error. Is the server running?');
  } finally {
    setButtonLoading(btn, false, 'Create Account');
  }
}

/**
 * Handle logout action.
 */
function handleLogout() {
  if (onLogoutCallback) onLogoutCallback();
}

// ── UI Helpers ─────────────────────────────────

/**
 * Display an error inside the auth card.
 */
function showAuthError(message) {
  const el = document.getElementById('auth-error');
  if (el) {
    el.textContent = message;
    // Re-trigger fade animation
    el.style.animation = 'none';
    // eslint-disable-next-line no-unused-expressions
    el.offsetHeight; // force reflow
    el.style.animation = '';
  }
}

/**
 * Clear the auth error display.
 */
function clearAuthError() {
  const el = document.getElementById('auth-error');
  if (el) el.textContent = '';
}

/**
 * Toggle a button between normal and loading state.
 */
function setButtonLoading(btn, loading, text) {
  if (!btn) return;
  btn.disabled = loading;
  btn.textContent = text;
}
