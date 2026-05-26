/* =============================================
   NextDrop — Real-time Chat Module (chat.js)
   =============================================
   Per-user message history, typing indicators,
   and routed delivery via Socket.IO.
   ============================================= */

import { showNotification, formatTime, escapeHtml } from './app.js';
import { getUsername } from './auth.js';

// ── State ──────────────────────────────────────
let socket = null;
let chatTarget = null;

/**
 * @type {Object<string, Array<{from: string, message: string, timestamp: number, isSent: boolean}>>}
 */
const chatHistories = {};

let typingEmitTimeout = null;
let typingDisplayTimeout = null;

// ── Public API ─────────────────────────────────

export function initChat(sock) {
  socket = sock;

  const form = document.getElementById('chat-form');
  const input = document.getElementById('chat-input');

  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = input.value;
    if (text.trim()) {
      sendMessage(text);
      input.value = '';
    }
  });

  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') return;
    if (!chatTarget) return;
    if (!typingEmitTimeout) {
      socket.emit('chat:typing', { to: chatTarget });
    }
    clearTimeout(typingEmitTimeout);
    typingEmitTimeout = setTimeout(() => {
      typingEmitTimeout = null;
    }, 1000);
  });

  socket.on('chat:message', handleIncomingMessage);
  socket.on('chat:message:sent', handleSentConfirmation);
  socket.on('chat:typing', handleTypingIndicator);
  socket.on('chat:error', ({ message }) => showNotification(message || 'Chat error', 'error'));
}

/**
 * Switch the active chat peer (called from dashboard.js).
 */
export function setChatTarget(username) {
  chatTarget = username;

  const badge = document.getElementById('chat-target');
  const input = document.getElementById('chat-input');
  const sendBtn = document.getElementById('chat-send-btn');

  if (badge) badge.textContent = username || 'Select a recipient';
  if (input) input.disabled = !username;
  if (sendBtn) sendBtn.disabled = !username;

  if (username) renderChatHistory(username);
}

/**
 * Used by app.js to decide whether an inbound chat should pop a toast.
 */
export function getActiveChatTarget() {
  return chatTarget;
}

// ── Message Handling ───────────────────────────

function handleIncomingMessage({ from, message, timestamp }) {
  const ts = timestamp || Date.now();

  if (!chatHistories[from]) chatHistories[from] = [];
  chatHistories[from].push({ from, message, timestamp: ts, isSent: false });

  if (from === chatTarget) {
    appendBubble(message, false, ts);
    scrollChatToBottom();
  } else {
    const preview = message.length > 80 ? message.slice(0, 80) + '…' : message;
    showNotification(`${from}: ${preview}`, 'info', 4000, { desktop: true });
  }
}

function handleSentConfirmation({ to, message, timestamp }) {
  const ts = timestamp || Date.now();
  if (!chatHistories[to]) chatHistories[to] = [];
  chatHistories[to].push({ from: getUsername(), message, timestamp: ts, isSent: true });

  if (to === chatTarget) {
    appendBubble(message, true, ts);
    scrollChatToBottom();
  }
}

function sendMessage(message) {
  if (!chatTarget || !message.trim()) return;
  socket.emit('chat:message', { to: chatTarget, message: message.trim() });
}

// ── Typing Indicator ───────────────────────────

function handleTypingIndicator({ from }) {
  if (from !== chatTarget) return;
  const indicator = document.getElementById('typing-indicator');
  if (!indicator) return;

  indicator.classList.remove('hidden');
  indicator.innerHTML = `
    <span class="typing-name"></span>
    <span class="typing-suffix"> is typing</span>
    <span class="typing-dots"><span></span><span></span><span></span></span>
  `;
  indicator.querySelector('.typing-name').textContent = from;

  clearTimeout(typingDisplayTimeout);
  typingDisplayTimeout = setTimeout(() => {
    indicator.classList.add('hidden');
    indicator.innerHTML = '';
  }, 2500);
}

// ── Rendering ──────────────────────────────────

function renderChatHistory(username) {
  const container = document.getElementById('chat-messages');
  if (!container) return;
  container.innerHTML = '';

  const history = chatHistories[username];
  if (!history || history.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.id = 'chat-empty';
    empty.innerHTML = `<span>Start a conversation with </span><strong></strong>`;
    empty.querySelector('strong').textContent = username;
    container.appendChild(empty);
    return;
  }

  for (const msg of history) {
    container.appendChild(createChatBubble(msg.message, msg.isSent, msg.timestamp));
  }
  scrollChatToBottom();
}

function createChatBubble(message, isSent, timestamp) {
  const el = document.createElement('div');
  el.className = `chat-bubble ${isSent ? 'sent' : 'received'}`;
  // Build with safe text insertion
  el.innerHTML = `<p></p><span class="chat-time"></span>`;
  el.querySelector('p').textContent = message;
  el.querySelector('.chat-time').textContent = formatTime(timestamp);
  return el;
}

function appendBubble(message, isSent, timestamp) {
  const container = document.getElementById('chat-messages');
  if (!container) return;
  const empty = document.getElementById('chat-empty');
  if (empty) empty.remove();
  container.appendChild(createChatBubble(message, isSent, timestamp));
}

function scrollChatToBottom() {
  const container = document.getElementById('chat-messages');
  if (container) {
    requestAnimationFrame(() => {
      container.scrollTop = container.scrollHeight;
    });
  }
}
