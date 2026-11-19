const path = require('path');
const pool = require('../config/db');
const storage = require('../storage');
const chatModel = require('../models/chatModel');
const { can } = require('../config/accessPolicy');
const { createFileToken, readFileToken, publicApiBase, sharedFileUrl } = require('../services/chat/shareLinks');

/**
 * Sharing chat files, documents and gallery photos outside ADMS:
 *  - a signed, expiring link to the file (for "Share to app", copy link, email, Open in Teams);
 *  - posting the file as a card to a Microsoft Teams channel through an incoming webhook /
 *    Workflows "When a Teams webhook request is received" URL that an administrator has added.
 */

const toInt = (value) => {
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
};

const SHAREABLE = ['image', 'video', 'audio', 'document'];

const TYPES_BY_EXT = {
  pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv', txt: 'text/plain', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', wav: 'audio/wav', zip: 'application/zip',
};

const formatSize = (bytes) => {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return n ? `${n} B` : '';
};

const kindOfMime = (mime) => (/^image\//.test(mime || '') ? 'image' : /^video\//.test(mime || '') ? 'video' : /^audio\//.test(mime || '') ? 'audio' : 'document');

/**
 * The file to share, checked against the requester's permissions, in one shape for every source:
 *  - chat:     a message in a conversation the requester belongs to;
 *  - document: a document the requester may download (sharing outside = handing out the file);
 *  - gallery:  a photo, for anyone allowed to view the gallery.
 * Returns { message: { storage_key, original_filename, mime_type, size_bytes, message_type } } or { error }.
 */
const loadShareable = async (source, id, user) => {
  if (!id) return { error: [400, 'Choose a file to share.'] };
  if (source === 'document') {
    const { findDocumentById } = require('../models/documentModel');
    const accessUserId = can(user.access_level, 'documents.manage') ? null : user.id;
    const doc = await findDocumentById(id, user.id, accessUserId);
    if (!doc || doc.can_view === false) return { error: [404, 'Document not found.'] };
    if (doc.can_download === false) return { error: [403, 'You are not allowed to download this document, so it cannot be shared outside ADMS.'] };
    if (!doc.storage_key) return { error: [400, 'This document has no file.'] };
    return { message: { storage_key: doc.storage_key, original_filename: doc.original_filename || doc.title, mime_type: doc.mime_type, size_bytes: doc.size_bytes, message_type: kindOfMime(doc.mime_type) } };
  }
  if (source === 'gallery') {
    if (!can(user.access_level, 'gallery.view')) return { error: [403, 'You do not have access to the gallery.'] };
    const { findGalleryItemById } = require('../models/galleryModel');
    const item = await findGalleryItemById(id);
    if (!item || !item.storage_key) return { error: [404, 'Photo not found.'] };
    return { message: { storage_key: item.storage_key, original_filename: item.original_filename || item.title, mime_type: item.mime_type, size_bytes: item.size_bytes, message_type: kindOfMime(item.mime_type) } };
  }
  const message = await chatModel.findMessageById(id);
  if (!message || message.deleted_at) return { error: [404, 'Message not found.'] };
  if (!(await chatModel.isParticipant(message.conversation_id, user.id))) return { error: [403, 'You are not part of this conversation.'] };
  // Voice messages stay inside ADMS: they can be forwarded to other chats, never shared outside.
  if (message.message_type === 'audio') return { error: [403, 'Voice messages cannot be shared outside ADMS. Use Forward to send it to another chat.'] };
  if (!SHAREABLE.includes(message.message_type) || !message.storage_key) return { error: [400, 'Only photos, videos and documents can be shared.'] };
  return { message };
};

/**
 * May this person attach this stored file to a chat message? Only a document they may download,
 * a gallery photo they may view, or a file from one of their own chats — never a guessed key.
 */
const mayAttachStorageKey = async (storageKey, user) => {
  const { source, id } = await resolveByStorageKey(storageKey, user.id);
  if (!source) return false;
  if (source === 'chat') return true;
  let accessLevel = user.access_level;
  if (!accessLevel) accessLevel = (await pool.query('SELECT access_level FROM users WHERE id = $1', [user.id])).rows[0]?.access_level;
  const result = await loadShareable(source, id, { ...user, access_level: accessLevel });
  return !result.error;
};

/**
 * Which file: /chat/messages/:id/... routes are chat messages; /share/... routes pass { source, id }, or just
 * { storageKey } (what the Documents and Gallery screens have), resolved here to the document, gallery
 * photo or chat message that owns it, so the right permission check runs.
 */
const resolveByStorageKey = async (storageKey, userId) => {
  const key = String(storageKey || '');
  if (!/^(documents|gallery|chat)\//.test(key)) return { source: null, id: null };
  const tableExists = async (name) => Boolean((await pool.query('SELECT to_regclass($1) AS t', [`public.${name}`])).rows[0]?.t);
  if (key.startsWith('documents/') && await tableExists('documents')) {
    const row = (await pool.query('SELECT id FROM documents WHERE storage_key = $1 ORDER BY id DESC LIMIT 1', [key])).rows[0];
    if (row) return { source: 'document', id: row.id };
  }
  if (key.startsWith('gallery/') && await tableExists('gallery_photos')) {
    const row = (await pool.query('SELECT id FROM gallery_photos WHERE storage_key = $1 ORDER BY id DESC LIMIT 1', [key])).rows[0];
    if (row) return { source: 'gallery', id: row.id };
  }
  // A document or photo already sent in a chat the requester is part of.
  const row = (await pool.query(
    `SELECT m.id FROM messages m JOIN conversation_participants p ON p.conversation_id = m.conversation_id AND p.user_id = $2
     WHERE m.storage_key = $1 AND m.deleted_at IS NULL ORDER BY m.id DESC LIMIT 1`, [key, userId]
  )).rows[0];
  return row ? { source: 'chat', id: row.id } : { source: null, id: null };
};

const targetOf = async (req) => {
  if (req.params.id) return { source: 'chat', id: toInt(req.params.id) };
  if (req.body?.storageKey) return resolveByStorageKey(req.body.storageKey, req.user.id);
  return { source: ['document', 'gallery', 'chat'].includes(req.body?.source) ? req.body.source : null, id: toInt(req.body?.id) };
};

const fileNameOf = (message) => message.original_filename
  || `${message.message_type === 'image' ? 'photo' : message.message_type}${path.extname(message.storage_key) || ''}`;

const linkFor = (message, apiBase) => {
  const token = createFileToken({ storageKey: message.storage_key, filename: fileNameOf(message), mimeType: message.mime_type });
  const { expiresAt } = readFileToken(token);
  return { url: sharedFileUrl(apiBase, token), expiresAt, token };
};

// POST /api/chat/messages/:id/share-link { apiBase }
const createShareLink = async (req, res, next) => {
  try {
    const { source, id } = await targetOf(req);
    if (!source) return res.status(404).json({ message: 'This file was not found, or you do not have access to it.' });
    const { message, error } = await loadShareable(source, id, req.user);
    if (error) return res.status(error[0]).json({ message: error[1] });
    const apiBase = publicApiBase(req.body?.apiBase);
    if (!apiBase) return res.status(400).json({ message: 'The public address of ADMS is not known. Ask an administrator to set PUBLIC_API_URL.' });
    const link = linkFor(message, apiBase);
    res.status(201).json({
      url: link.url, expiresAt: link.expiresAt, filename: fileNameOf(message), mimeType: message.mime_type, sizeBytes: message.size_bytes,
    });
  } catch (err) { next(err); }
};

// GET /api/chat/shared/:token — public: opens the one file the signed link points to.
const openSharedFile = async (req, res, next) => {
  let file;
  try {
    file = readFileToken(req.params.token);
  } catch {
    return res.status(410).type('html').send('<!doctype html><meta name="viewport" content="width=device-width"><title>Link expired</title><body style="font-family:system-ui;padding:40px;text-align:center"><h2>This link has expired</h2><p>Ask the person who shared it to send a new one from ADMS.</p></body>');
  }
  try {
    const ext = path.extname(file.storageKey).slice(1).toLowerCase();
    const type = file.mimeType || TYPES_BY_EXT[ext] || 'application/octet-stream';
    const name = (file.filename || path.basename(file.storageKey)).replace(/["\r\n]/g, '');
    // Anything a browser could run as a page (HTML, SVG, XML) is always downloaded, never shown inline.
    const risky = /html|svg|xml|javascript/i.test(type) || ['html', 'htm', 'svg', 'xml', 'js'].includes(ext);
    const disposition = req.query.download || risky ? 'attachment' : 'inline';
    if ((process.env.STORAGE_PROVIDER || 'local').toLowerCase() === 'local') {
      const stream = storage.getStream(file.storageKey);
      res.setHeader('Content-Type', type);
      res.setHeader('Content-Disposition', `${disposition}; filename="${name.replace(/[^\x20-\x7E]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      stream.on('error', () => { if (!res.headersSent) res.status(404).json({ message: 'File not found.' }); });
      stream.pipe(res);
      return;
    }
    res.redirect(await storage.getUrl(file.storageKey));
  } catch (err) { next(err); }
};

/* ----------------------------- Teams channels ----------------------------- */

const TEAMS_HOSTS = [/\.webhook\.office\.com$/i, /^outlook\.office(365)?\.com$/i, /\.logic\.azure\.com$/i, /\.powerplatform\.com$/i, /\.powerautomate\.com$/i];

const checkWebhookUrl = (value) => {
  let url;
  try { url = new URL(String(value || '').trim()); } catch { return 'Paste the full webhook URL from Microsoft Teams.'; }
  if (url.protocol !== 'https:') return 'The webhook URL must start with https://.';
  const anyHost = String(process.env.CHAT_SHARE_WEBHOOK_ANY_HOST || '').toLowerCase() === 'true';
  if (!anyHost && !TEAMS_HOSTS.some((re) => re.test(url.hostname))) {
    return 'That is not a Microsoft Teams webhook address (…webhook.office.com, …logic.azure.com or …powerplatform.com).';
  }
  return null;
};

const maskUrl = (value) => {
  try { const u = new URL(value); return `${u.hostname}/…${String(value).slice(-6)}`; } catch { return ''; }
};

// GET /api/chat/share-targets
const listTargets = async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, name, kind, webhook_url, created_at AS "createdAt", last_used_at AS "lastUsedAt" FROM chat_share_targets ORDER BY name`
    );
    res.json({
      canManage: Boolean(req.user.is_admin),
      targets: rows.map((r) => ({
        id: r.id, name: r.name, kind: r.kind, createdAt: r.createdAt, lastUsedAt: r.lastUsedAt,
        ...(req.user.is_admin ? { webhook: maskUrl(r.webhook_url) } : {}),
      })),
    });
  } catch (err) { next(err); }
};

// POST /api/chat/share-targets { name, webhookUrl } (administrators)
const createTarget = async (req, res, next) => {
  try {
    if (!req.user.is_admin) return res.status(403).json({ message: 'Only administrators can add Teams channels.' });
    const name = String(req.body?.name || '').trim().slice(0, 120);
    if (!name) return res.status(400).json({ message: 'Give the channel a name people will recognise, e.g. "Leadership · General".' });
    const problem = checkWebhookUrl(req.body?.webhookUrl);
    if (problem) return res.status(400).json({ message: problem });
    const { rows: [row] } = await pool.query(
      `INSERT INTO chat_share_targets (name, kind, webhook_url, created_by) VALUES ($1, 'teams', $2, $3) RETURNING id, name, kind`,
      [name, String(req.body.webhookUrl).trim(), req.user.id]
    );
    res.status(201).json(row);
  } catch (err) { next(err); }
};

// DELETE /api/chat/share-targets/:id (administrators)
const deleteTarget = async (req, res, next) => {
  try {
    if (!req.user.is_admin) return res.status(403).json({ message: 'Only administrators can remove Teams channels.' });
    const { rowCount } = await pool.query('DELETE FROM chat_share_targets WHERE id = $1', [toInt(req.params.id)]);
    if (!rowCount) return res.status(404).json({ message: 'Channel not found.' });
    res.status(204).end();
  } catch (err) { next(err); }
};

const teamsCard = ({ sharer, message, note, link }) => {
  const filename = fileNameOf(message);
  const isImage = message.message_type === 'image';
  const kind = { image: 'a photo', video: 'a video', audio: 'a voice note', document: 'a document' }[message.message_type] || 'a file';
  const body = [
    {
      type: 'ColumnSet',
      columns: [
        { type: 'Column', width: 'auto', items: [{ type: 'TextBlock', text: isImage ? '🖼️' : '📎', size: 'Large' }] },
        {
          type: 'Column', width: 'stretch',
          items: [
            { type: 'TextBlock', text: `${sharer} shared ${kind}`, weight: 'Bolder', wrap: true },
            { type: 'TextBlock', text: 'from ADMS', isSubtle: true, spacing: 'None', size: 'Small' },
          ],
        },
      ],
    },
  ];
  if (note) body.push({ type: 'TextBlock', text: note, wrap: true, spacing: 'Medium' });
  if (isImage) body.push({ type: 'Image', url: link.url, altText: filename, size: 'Stretch', spacing: 'Medium', selectAction: { type: 'Action.OpenUrl', url: link.url } });
  body.push({
    type: 'FactSet', spacing: 'Medium',
    facts: [
      { title: 'File', value: filename },
      ...(message.size_bytes ? [{ title: 'Size', value: formatSize(message.size_bytes) }] : []),
      { title: 'Link expires', value: link.expiresAt.toUTCString().replace(' GMT', ' UTC') },
    ],
  });
  return {
    type: 'message',
    attachments: [{
      contentType: 'application/vnd.microsoft.card.adaptive',
      contentUrl: null,
      content: {
        $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
        type: 'AdaptiveCard', version: '1.4', msteams: { width: 'Full' },
        body,
        actions: [
          { type: 'Action.OpenUrl', title: isImage ? 'Open photo' : 'Open file', url: link.url },
          { type: 'Action.OpenUrl', title: 'Download', url: `${link.url}?download=1` },
        ],
      },
    }],
  };
};

// POST /api/chat/messages/:id/share/teams { targetId, note, apiBase }
const shareToTeams = async (req, res, next) => {
  try {
    const { source, id } = await targetOf(req);
    if (!source) return res.status(404).json({ message: 'This file was not found, or you do not have access to it.' });
    const { message, error } = await loadShareable(source, id, req.user);
    if (error) return res.status(error[0]).json({ message: error[1] });
    const { rows: [target] } = await pool.query('SELECT id, name, webhook_url FROM chat_share_targets WHERE id = $1', [toInt(req.body?.targetId)]);
    if (!target) return res.status(404).json({ message: 'Choose a Teams channel.' });
    const apiBase = publicApiBase(req.body?.apiBase);
    if (!apiBase) return res.status(400).json({ message: 'The public address of ADMS is not known. Ask an administrator to set PUBLIC_API_URL.' });

    const { rows: [me] } = await pool.query('SELECT username, full_name FROM users WHERE id = $1', [req.user.id]);
    const sharer = String(me?.full_name || '').trim() || me?.username || 'Someone';
    const note = String(req.body?.note || '').trim().slice(0, 1000);
    const card = teamsCard({ sharer, message, note, link: linkFor(message, apiBase) });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    let response;
    try {
      response = await fetch(target.webhook_url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(card), signal: controller.signal,
      });
    } catch (err) {
      return res.status(502).json({ message: `Could not reach Microsoft Teams (${err.name === 'AbortError' ? 'timed out' : err.message}).` });
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 200);
      return res.status(502).json({ message: `Microsoft Teams refused the post (${response.status}). ${detail || 'Check the channel webhook is still active.'}` });
    }
    await pool.query('UPDATE chat_share_targets SET last_used_at = NOW() WHERE id = $1', [target.id]);
    res.json({ ok: true, target: target.name });
  } catch (err) { next(err); }
};

module.exports = { createShareLink, openSharedFile, listTargets, createTarget, deleteTarget, shareToTeams, mayAttachStorageKey };
