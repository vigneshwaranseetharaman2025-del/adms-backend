const path = require('path');

const MAX_SLUG_LENGTH = 60;
const MIN_SEQUENCE_DIGITS = 2;
const WINDOWS_RESERVED = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

const MIME_EXTENSIONS = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/avif': '.avif',
  'image/bmp': '.bmp',
  'image/tiff': '.tif',
};

// "Christmas Celebration" -> "christmas_celebration". Letters and digits of any language are
// kept (Tamil folder names stay readable); everything else collapses to a single underscore.
// The result never contains a path separator or dots, so it is safe as a directory name.
const slugify = (value, fallback = 'folder') => {
  const slug = String(value || '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/_+$/g, '');
  if (!slug) return fallback;
  return WINDOWS_RESERVED.has(slug) ? `${slug}_` : slug;
};

const resolveExtension = (originalName, mimeType) => {
  const fromName = path.extname(String(originalName || '')).toLowerCase();
  if (/^\.[a-z0-9]{1,8}$/.test(fromName)) return fromName;
  return MIME_EXTENSIONS[String(mimeType || '').toLowerCase()] || '';
};

// Width of the running number. Always at least 2 ("01"); wider when the final number needs it, so
// a 120-photo upload is holi_001 ... holi_120 and sorts correctly as plain text.
const sequenceWidth = (lastNumber) => Math.max(MIN_SEQUENCE_DIGITS, String(lastNumber).length);

const buildSequenceName = (prefix, number, width, extension) =>
  `${prefix}_${String(number).padStart(width, '0')}${extension}`;

// Natural order, so IMG_2.jpg comes before IMG_10.jpg and camera sequences keep their order.
const naturalCompare = (a, b) =>
  String(a || '').localeCompare(String(b || ''), undefined, { numeric: true, sensitivity: 'base' });

// Sequential numbering must never hand the same number to two concurrent requests for the same
// folder, so work on one folder is run strictly one after another.
const folderLocks = new Map();
const withFolderLock = (key, task) => {
  const lockKey = key || '__no_folder__';
  const previous = folderLocks.get(lockKey) || Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.catch(() => {});
  folderLocks.set(lockKey, tail);
  tail.then(() => {
    if (folderLocks.get(lockKey) === tail) folderLocks.delete(lockKey);
  });
  return run;
};

module.exports = {
  slugify,
  resolveExtension,
  sequenceWidth,
  buildSequenceName,
  naturalCompare,
  withFolderLock,
};
