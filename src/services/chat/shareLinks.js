const jwt = require('jsonwebtoken');

/**
 * Signed, expiring links to one chat file, for places that cannot send the ADMS login: a Microsoft
 * Teams card, another app the file is shared to, the image shown inside a system notification.
 * Anyone holding the link can open that one file until it expires, and nothing else.
 */
const PURPOSE = 'chat-shared-file';
const MEDIA_KEY = /^(chat|documents|gallery)\//;

const createFileToken = ({ storageKey, filename, mimeType }, expiresIn = process.env.CHAT_SHARE_LINK_TTL || '7d') => {
  if (!MEDIA_KEY.test(String(storageKey || ''))) throw new Error('This file cannot be shared.');
  return jwt.sign(
    { purpose: PURPOSE, k: storageKey, n: String(filename || '').slice(0, 200) || null, m: mimeType || null },
    process.env.JWT_SECRET,
    { expiresIn }
  );
};

const readFileToken = (token) => {
  const decoded = jwt.verify(String(token || ''), process.env.JWT_SECRET);
  if (decoded?.purpose !== PURPOSE || !MEDIA_KEY.test(String(decoded.k || ''))) throw new Error('Wrong token type.');
  return { storageKey: decoded.k, filename: decoded.n, mimeType: decoded.m, expiresAt: new Date(decoded.exp * 1000) };
};

/**
 * Public address of the API for links that leave ADMS. PUBLIC_API_URL wins (set it to the HTTPS
 * address people outside the office network can reach, e.g. https://adms.aithent.com/adms); otherwise
 * the API base the browser itself uses is accepted.
 */
const publicApiBase = (clientBase) => {
  const configured = String(process.env.PUBLIC_API_URL || '').trim().replace(/\/+$/, '');
  if (configured) return `${configured.replace(/\/api$/, '')}/api`;
  try {
    const url = new URL(String(clientBase || ''));
    if (!['https:', 'http:'].includes(url.protocol)) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`.replace(/\/api$/, '') + '/api';
  } catch {
    return null;
  }
};

const sharedFileUrl = (apiBase, token) => (apiBase ? `${apiBase}/chat/shared/${encodeURIComponent(token)}` : null);

module.exports = { createFileToken, readFileToken, publicApiBase, sharedFileUrl };
