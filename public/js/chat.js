/* =============================================
   NextDrop — Real-time Chat Module (chat.js)
   =============================================
   Peer-to-peer messaging via Socket.IO with
   typing indicators and per-user history.
   ============================================= */

import { showNotification, formatTime, escapeHtml } from './app.js';
import { getUsername } from './auth.js';

// ── State ──────────────────────────────────────
let socket = null;
let chatTarget = null;

/**
 * Per-user message history.
 * @type {Object<string, Array<{from: string, message: string, timestamp: number, isSent: boolean}>>}
 */
const chatHistories = {};

/** Debounce handle for typing emission */
let typingEmitTimeout = null;

/** Timer to hide the typing indicator */
let typingDisplayTimeout = null;

// ── Public API ─────────────────────────────────

/**
 * Initialise socket listeners and form handlers.
 */
export function initChat(sock) {
  socket = sock;

  // ── Form submit ──
  const form = document.getElementById('chat-form');
  const input = document.getElementById('chat-input');

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = input.value;
    if (text.trim()) {
      sendMessage(text);
      input.value = '';
    }
  });

  // ── Typing indicator (emit debounced) ──
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') return; // handled by submit
    if (!chatTarget) return;

    if (!typingEmitTimeout) {
      socket.emit('chat:typing', { to: chatTarget });
    }
    clearTimeout(typingEmitTimeout);
    typingEmitTimeout = setTimeout(() => {
      typingEmitTimeout = null;
    }, 1000);
  });

  // ── Socket events ──
  socket.on('chat:message', handleIncomingMessage);
  socket.on('chat:message:sent', handleSentConfirmation);
  socket.on('chat:typing', handleTypingIndicator);
}

/**
 * Switch the active chat peer. Called from
 * dashboard.js when a user is selected.
 */
export function setChatTarget(username) {
  chatTarget = username;

  const badge = document.getElementById('chat-target');
  const input = document.getElementById('chat-input');
  const sendBtn = document.getElementById('chat-send-btn');

  if (badge) badge.textContent = username || 'Select a user';
  if (input) input.disabled = !username;
  if (sendBtn) sendBtn.disabled = !username;

  if (username) {
    renderChatHistory(username);
  }
}

// ── Message Handling ───────────────────────────

/**
 * Process an incoming message from another user.
 */
function handleIncomingMessage({ from, message, timestamp }) {
  const ts = timestamp || Date.now();

  // Ensure history array exists
  if (!chatHistories[from]) chatHistories[from] = [];
  chatHistories[from].push({ from, message, timestamp: ts, isSent: false });

  // If this chat is currently open, render the bubble
  if (from === chatTarget) {
    appendBubble(message, false, ts);
    scrollChatToBottom();
  } else {
    // Notify about message from another user
    showNotification(`💬 ${from}: ${message.slice(0, 80)}`, 'info');
  }
}

/**
 * Server confirms our message was delivered.
 */
function handleSentConfirmation({ to, message, timestamp }) {
  const ts = timestamp || Date.now();

  if (!chatHistories[to]) chatHistories[to] = [];
  chatHistories[to].push({ from: getUsername(), message, timestamp: ts, isSent: true });

  if (to === chatTarget) {
    appendBubble(message, true, ts);
    scrollChatToBottom();
  }
}

/**
 * Emit a chat message to the server.
 */
function sendMessage(message) {
  if (!chatTarget || !message.trim()) return;
  socket.emit('chat:message', { to: chatTarget, message: message.trim() });
}

// ── Typing Indicator ───────────────────────────

/**
 * Show "user is typing…" when the peer is typing.
 */
function handleTypingIndicator({ from }) {
  if (from !== chatTarget) return;

  const indicator = document.getElementById('typing-indicator');
  if (!indicator) return;

  indicator.classList.remove('hidden');
  indicator.innerHTML = `
    ${escapeHtml(from)} is typing<span class="typing-dots"><span></span><span></span><span></span></span>
  `;

  clearTimeout(typingDisplayTimeout);
  typingDisplayTimeout = setTimeout(() => {
    indicator.classList.add('hidden');
    indicator.innerHTML = '';
  }, 2500);
}

// ── Rendering ──────────────────────────────────

/**
 * Re-render the entire chat history for a user.
 */
function renderChatHistory(username) {
  const container = document.getElementById('chat-messages');
  if (!container) return;
  container.innerHTML = '';

  const history = chatHistories[username];
  if (!history || history.length === 0) {
    container.innerHTML = `
      <div class="empty-state" id="chat-empty">
        <span>Start a conversation with ${escapeHtml(username)}</span>
      </div>
    `;
    return;
  }

  for (const msg of history) {
    const bubble = createChatBubble(msg.message, msg.isSent, msg.timestamp);
    container.appendChild(bubble);
  }

  scrollChatToBottom();
}

/**
 * Create a single chat bubble DOM element.
 */
function createChatBubble(message, isSent, timestamp) {
  const el = document.createElement('div');
  el.className = `chat-bubble ${isSent ? 'sent' : 'received'}`;
  el.innerHTML = `
    <p>${escapeHtml(message)}</p>
    <span class="chat-time">${formatTime(timestamp)}</span>
  `;
  return el;
}

/**
 * Append a single bubble to the open chat.
 */
function appendBubble(message, isSent, timestamp) {
  const container = document.getElementById('chat-messages');
  if (!container) return;

  // Remove the empty state if present
  const empty = document.getElementById('chat-empty');
  if (empty) empty.remove();

  const bubble = createChatBubble(message, isSent, timestamp);
  container.appendChild(bubble);
}

/**
 * Scroll the chat container to the bottom.
 */
function scrollChatToBottom() {
  const container = document.getElementById('chat-messages');
  if (container) {
    requestAnimationFrame(() => {
      container.scrollTop = container.scrollHeight;
    });
  }
}
