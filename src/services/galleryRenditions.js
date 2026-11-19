// Display-sized copies of gallery photos for the lightbox.
//
// Why: the lightbox used to load the untouched upload (often a 4-12 MB camera JPEG) for every photo it
// shows, plus the two photos on each side that it preloads. On the LAN that is quick; through the
// production server and its reverse proxy it is the reason photos take seconds to open. A 1280 px or
// 1920 px WebP of the same photo is typically 150-400 KB.
//
// How: GET /files/_renditions/w<width>/<storage_key>.webp
//   - the first request for a size builds it from the original with sharp and saves it under
//     uploads/_renditions/w<width>/<storage_key>.webp (a cache folder next to the existing ones; the
//     gallery/ and thumbnails/ folders and the stored originals are never touched);
//   - every later request is served straight from that file;
//   - the response is cacheable for a year: the browser URL carries ?v=<checksum>, so a different photo
//     stored under the same name gets a different URL.
// Only local storage is handled; anything that cannot be resized (animated GIF, SVG, a format sharp
// cannot read) is answered with the original file, so the lightbox always shows something.

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const storage = require('../storage');

const RENDITION_WIDTHS = [640, 1280, 1920, 2560];
// Sizes built straight after an upload, so the first person to open a new photo does not wait for them.
const WARM_WIDTHS = [1280, 1920];
const RESIZABLE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.tif', '.tiff', '.avif', '.heic', '.heif']);
const CACHE_DIR = '_renditions';
const MAX_PARALLEL = Math.max(1, Math.min(3, (os.cpus()?.length || 2) - 1));
const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

const isLocal = () => (process.env.STORAGE_PROVIDER || 'local').toLowerCase() === 'local';
const basePath = () => storage.basePath || path.resolve(__dirname, '../../uploads');

// ---------- small concurrency gate so a burst of first-time requests cannot pin every CPU ----------
let running = 0;
const queue = [];
const runLimited = (task) =>
  new Promise((resolve, reject) => {
    const start = () => {
      running += 1;
      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => {
          running -= 1;
          const next = queue.shift();
          if (next) next();
        });
    };
    if (running < MAX_PARALLEL) start();
    else queue.push(start);
  });

const inFlight = new Map(); // renditionPath -> Promise, so ten requests for one new size build it once

const isSafeKey = (key) =>
  typeof key === 'string' &&
  key.startsWith('gallery/') &&
  !key.includes('\0') &&
  !key.includes('\\') &&
  key.split('/').every((segment) => segment && segment !== '.' && segment !== '..');

const renditionPathFor = (key, width) => path.join(basePath(), CACHE_DIR, `w${width}`, `${key}.webp`);

const isInside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative);
};

const isResizable = (key) => RESIZABLE_EXTENSIONS.has(path.extname(key).toLowerCase());

const fileExists = async (filePath) => {
  try {
    const info = await fs.promises.stat(filePath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
};

const buildRendition = (sourcePath, targetPath, width) => {
  if (inFlight.has(targetPath)) return inFlight.get(targetPath);
  const job = runLimited(async () => {
    if (await fileExists(targetPath)) return targetPath;
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
    const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await sharp(sourcePath, { failOn: 'none' })
        .rotate() // apply the camera's EXIF orientation, so the copy is upright like the original shows
        .resize({ width, withoutEnlargement: true })
        .webp({ quality: 80, effort: 3 })
        .toFile(tempPath);
      await fs.promises.rename(tempPath, targetPath); // atomic: nobody is ever served a half-written file
      return targetPath;
    } catch (error) {
      await fs.promises.unlink(tempPath).catch(() => {});
      throw error;
    }
  }).finally(() => inFlight.delete(targetPath));
  inFlight.set(targetPath, job);
  return job;
};

const sendOriginal = (res, sourcePath) =>
  res.sendFile(sourcePath, { maxAge: '30d', dotfiles: 'deny' });

// Express middleware, mounted at /files/_renditions (before the /files static handler).
const renditionMiddleware = async (req, res, next) => {
  if (!isLocal() || (req.method !== 'GET' && req.method !== 'HEAD')) return next();
  try {
    const match = /^\/w(\d+)\/(.+)\.webp$/.exec(req.path || '');
    if (!match) return res.status(404).end();
    const width = parseInt(match[1], 10);
    if (!RENDITION_WIDTHS.includes(width)) return res.status(404).end();

    let key;
    try {
      key = match[2].split('/').map(decodeURIComponent).join('/');
    } catch {
      return res.status(400).end();
    }
    if (!isSafeKey(key)) return res.status(404).end();

    const sourcePath = storage.getPath(key);
    if (!(await fileExists(sourcePath))) return res.status(404).end();

    if (!isResizable(key)) return sendOriginal(res, sourcePath);

    const targetPath = renditionPathFor(key, width);
    if (!isInside(path.join(basePath(), CACHE_DIR), targetPath)) return res.status(404).end();

    if (!(await fileExists(targetPath))) {
      try {
        await buildRendition(sourcePath, targetPath, width);
      } catch (error) {
        console.warn(`[gallery] could not resize ${key}: ${error.message}. Serving the original.`);
        return sendOriginal(res, sourcePath);
      }
    }

    return res.sendFile(targetPath, {
      maxAge: ONE_YEAR_MS,
      immutable: true,
      headers: { 'Content-Type': 'image/webp' },
    });
  } catch (error) {
    return next(error);
  }
};

// Builds the common sizes of a freshly uploaded photo in the background. Never throws.
const warmRenditions = (key, widths = WARM_WIDTHS) => {
  if (!isLocal() || !isSafeKey(key) || !isResizable(key)) return Promise.resolve();
  const sourcePath = storage.getPath(key);
  return Promise.all(
    widths.map((width) => buildRendition(sourcePath, renditionPathFor(key, width), width).catch(() => null))
  ).then(() => undefined);
};

// Removes every cached size of a photo (called when the photo is deleted).
const removeRenditions = async (key) => {
  if (!isLocal() || !isSafeKey(key)) return;
  await Promise.all(
    RENDITION_WIDTHS.map((width) => fs.promises.unlink(renditionPathFor(key, width)).catch(() => {}))
  );
};

// Upright pixel size of an image, from its header only (fast: the image is not decoded).
// Returns { width: 0, height: 0 } when it cannot be read, so callers do not retry forever.
const readDimensions = async (input) => {
  try {
    const meta = await sharp(input, { failOn: 'none' }).metadata();
    let width = meta.width || 0;
    let height = meta.height || 0;
    if (meta.orientation && meta.orientation >= 5) [width, height] = [height, width];
    return { width, height };
  } catch {
    return { width: 0, height: 0 };
  }
};

module.exports = {
  RENDITION_WIDTHS,
  renditionMiddleware,
  warmRenditions,
  removeRenditions,
  readDimensions,
  isResizable,
};
