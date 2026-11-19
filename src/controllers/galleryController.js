const crypto = require('crypto');
const { can } = require('../config/accessPolicy');
const { findRolePermissions } = require('../models/userModel');
const sharp = require('sharp');
const storage = require('../storage');
const {
  findGalleryItems,
  findGalleryItemById,
  updateGalleryItem,
  findAllGalleryFolders,
  createGalleryFolder,
  ensureGalleryFolder,
  findGalleryFolderByKey,
  assignGalleryFolderStorageDir,
  getFolderSequenceState,
  updateGalleryFolder,
  updateGalleryFolderEventDate,
  updateGalleryFolderMetadata,
  deleteGalleryFolder,
  createGalleryItem,
  setGalleryItemDimensions,
  deleteGalleryItemById,
  findGalleryComments,
  createGalleryComment,
  deleteGalleryComment,
} = require('../models/galleryModel');
const { recordDownload } = require('../models/dashboardModel');
const {
  slugify,
  resolveExtension,
  sequenceWidth,
  buildSequenceName,
  naturalCompare,
  withFolderLock,
} = require('../services/galleryNaming');
const { warmRenditions, removeRenditions, readDimensions } = require('../services/galleryRenditions');

const UNSORTED_DIR = '_unsorted';
const UNSORTED_PREFIX = 'photo';

const withUploaderName = (item) => {
  if (!item) return item;
  return {
    ...item,
    uploaded_by_id: item.uploaded_by,
    uploaded_by: item.uploaded_by_name || item.uploaded_by_username || item.uploaded_by || null,
  };
};

const calculateChecksum = (buffer) => {
  return crypto.createHash('sha256').update(buffer).digest('hex');
};

const isImageMimeType = (mimeType) => {
  return typeof mimeType === 'string' && mimeType.startsWith('image/');
};

const isValidEventDate = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

const buildThumbnail = (buffer) =>
  sharp(buffer)
    .resize(300, 300, {
      fit: 'cover',
      position: sharp.strategy.entropy,
    })
    .webp({ quality: 80 })
    .toBuffer();

// The folder's directory on disk (gallery/<dir>/). Assigned once, the first time a folder receives
// an upload, so renaming the folder later never moves files that are already stored.
const ensureFolderStorageDir = async (folderKey) => {
  const folder = await findGalleryFolderByKey(folderKey);
  if (!folder) return null;
  if (folder.storage_dir) return folder;

  let desiredDir = slugify(folder.name);
  if (folder.parent_folder_key) {
    const parent = await ensureFolderStorageDir(folder.parent_folder_key);
    if (parent?.storage_dir) desiredDir = `${parent.storage_dir}/${desiredDir}`;
  }
  const storageDir = await assignGalleryFolderStorageDir(folder.folder_key, desiredDir);
  return { ...folder, storage_dir: storageDir };
};

const resolveUploadTarget = async (folderKey) => {
  if (!folderKey) return { storageDir: UNSORTED_DIR, prefix: UNSORTED_PREFIX };
  const folder = await ensureFolderStorageDir(folderKey);
  if (!folder) return { storageDir: UNSORTED_DIR, prefix: UNSORTED_PREFIX };
  return { storageDir: folder.storage_dir, prefix: slugify(folder.name) };
};

// Stores files in uploads/gallery/<folder>/ named <folder>_01.jpg, <folder>_02.jpg ... continuing
// after whatever the folder already holds. Runs one request at a time per folder so numbers are
// never handed out twice.
//   totalFiles / batchOffset describe the whole upload when the browser sends it in batches, so
//   every batch of a 120-photo upload uses the same number width (holi_001 ... holi_120).
const storeFilesInFolder = (folderKey, files, context) =>
  withFolderLock(folderKey, async () => {
    const { title, description, author, event_date, uploaded_by, totalFiles = files.length, batchOffset = 0 } = context;
    const { storageDir, prefix } = await resolveUploadTarget(folderKey);
    const state = await getFolderSequenceState(folderKey || null, `gallery/${storageDir}/`);
    let nextNumber = Math.max(state.maxSequence, state.total) + 1;
    const remaining = Math.max(totalFiles - batchOffset, files.length);
    const width = sequenceWidth(nextNumber + remaining - 1);
    const hasExists = typeof storage.exists === 'function';

    const created = [];
    for (const file of files) {
      const extension = resolveExtension(file.originalname, file.mimetype);
      let fileName;
      let storageKey;
      do {
        fileName = buildSequenceName(prefix, nextNumber, width, extension);
        storageKey = `gallery/${storageDir}/${fileName}`;
        nextNumber += 1;
      } while (hasExists && storage.exists(storageKey));

      const mimeType = file.mimetype;
      let thumbnailKey = null;
      let thumbnailBuffer = null;
      let dimensions = { width: null, height: null };
      if (isImageMimeType(mimeType)) {
        // Built before anything is written, so an unreadable image leaves no stray file behind.
        thumbnailBuffer = await buildThumbnail(file.buffer);
        thumbnailKey = `thumbnails/gallery/${storageDir}/${fileName.slice(0, fileName.length - extension.length)}.webp`;
        dimensions = await readDimensions(file.buffer);
      }

      await storage.upload(storageKey, file.buffer, mimeType);
      try {
        if (thumbnailBuffer) await storage.upload(thumbnailKey, thumbnailBuffer, 'image/webp');
        created.push(await createGalleryItem({
          title: title || fileName,
          description: description || null,
          author: author || null,
          event_date: event_date || null,
          original_filename: fileName,
          source_filename: file.originalname ? String(file.originalname).slice(0, 255) : null,
          mime_type: mimeType,
          size_bytes: file.size,
          storage_key: storageKey,
          thumbnail_key: thumbnailKey,
          folder_id: folderKey || null,
          checksum: calculateChecksum(file.buffer),
          uploaded_by,
          image_width: dimensions.width,
          image_height: dimensions.height,
        }));
        // Lightbox-sized copies are made in the background; the upload response does not wait for them.
        if (thumbnailBuffer) void warmRenditions(storageKey);
      } catch (error) {
        await storage.delete(storageKey).catch(() => {});
        if (thumbnailKey) await storage.delete(thumbnailKey).catch(() => {});
        throw error;
      }
    }
    return created;
  });

const ensureFolderPathExists = async (folderKey) => {
  if (!folderKey) {
    return null;
  }

  const segments = folderKey.split('/').filter(Boolean);
  let currentKey = '';
  let parentFolderKey = null;

  for (const segment of segments) {
    currentKey = currentKey ? `${currentKey}/${segment}` : segment;
    // Only creates what is missing. Existing folders keep their name, description, date and category.
    await ensureGalleryFolder({
      folder_key: currentKey,
      name: segment,
      parent_folder_key: parentFolderKey,
    });
    parentFolderKey = currentKey;
  }

  return currentKey;
};

// Photos uploaded before image_width / image_height existed get their size filled in the first time
// they are listed. Only the file header is read, so this costs a few milliseconds per photo, once.
const fillMissingDimensions = async (items) => {
  if ((process.env.STORAGE_PROVIDER || 'local').toLowerCase() !== 'local') return;
  const missing = items.filter(
    (item) => item.storage_key && isImageMimeType(item.mime_type) && (item.image_width == null || item.image_height == null)
  );
  await Promise.all(
    missing.map(async (item) => {
      const { width, height } = await readDimensions(storage.getPath(item.storage_key));
      item.image_width = width;
      item.image_height = height;
      await setGalleryItemDimensions(item.id, width, height).catch(() => {});
    })
  );
};

const getGalleryItems = async (req, res, next) => {
  try {
    const { page, pageSize, limit, offset, folderId, search, sortBy, order } = req.query;
    const resolvedPage = Math.max(1, parseInt(page, 10) || 1);
    const resolvedPageSize = Math.max(1, parseInt(pageSize, 10) || parseInt(limit, 10) || 50);
    const resolvedOffset = Number.isFinite(parseInt(offset, 10))
      ? Math.max(0, parseInt(offset, 10))
      : (resolvedPage - 1) * resolvedPageSize;

    const { items, totalCount } = await findGalleryItems({
      page: resolvedPage,
      pageSize: resolvedPageSize,
      offset: resolvedOffset,
      folderId,
      search,
      sortBy,
      order,
    });

    await fillMissingDimensions(items);
    res.json({ items: items.map(withUploaderName), totalCount, page: resolvedPage, pageSize: resolvedPageSize });
  } catch (error) {
    next(error);
  }
};

const getGalleryItemById = async (req, res, next) => {
  try {
    const item = await findGalleryItemById(req.params.id);
    if (!item) {
      return res.status(404).json({ message: 'Gallery item not found.' });
    }
    res.json(withUploaderName(item));
  } catch (error) {
    next(error);
  }
};

const getGalleryItemComments = async (req, res, next) => {
  try {
    const item = await findGalleryItemById(req.params.id);
    if (!item) return res.status(404).json({ message: 'Gallery item not found.' });
    res.json(await findGalleryComments(req.params.id));
  } catch (error) {
    next(error);
  }
};

const addGalleryItemComment = async (req, res, next) => {
  try {
    const item = await findGalleryItemById(req.params.id);
    const comment = String(req.body?.comment || '').trim();
    if (!item) return res.status(404).json({ message: 'Gallery item not found.' });
    if (!comment) return res.status(400).json({ message: 'Comment cannot be empty.' });
    if (comment.length > 2000) return res.status(400).json({ message: 'Comment is too long.' });
    const created = await createGalleryComment(req.params.id, req.user.id, comment);
    const comments = await findGalleryComments(req.params.id);
    res.status(201).json(comments.find((entry) => String(entry.id) === String(created.id)) || created);
  } catch (error) {
    next(error);
  }
};

const removeGalleryItemComment = async (req, res, next) => {
  try {
    const deleted = await deleteGalleryComment(req.params.commentId, req.params.id, req.user.id);
    if (!deleted) return res.status(404).json({ message: 'Comment not found.' });
    res.json({ id: deleted.id });
  } catch (error) {
    next(error);
  }
};

const updateGalleryItemDetails = async (req, res, next) => {
  try {
    const existing = await findGalleryItemById(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Gallery item not found.' });

    const { title, description, author, folder_id } = req.body || {};
    if (title !== undefined && !String(title || '').trim()) return res.status(400).json({ message: 'Title cannot be empty.' });

    const item = await updateGalleryItem(req.params.id, {
      title: title === undefined ? undefined : String(title).trim(),
      description: description === undefined ? undefined : String(description),
      author: author === undefined ? undefined : String(author).trim(),
      folder_id: folder_id === undefined ? undefined : folder_id || null,
    });
    res.json(withUploaderName(item));
  } catch (error) {
    next(error);
  }
};

const updateGalleryItemsDetails = async (req, res, next) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(Boolean) : [];
    const { title, description, author, folder_id } = req.body || {};
    if (!ids.length) return res.status(400).json({ message: 'At least one gallery item id is required.' });
    if (title === undefined && description === undefined && author === undefined && folder_id === undefined) {
      return res.status(400).json({ message: 'At least one field is required.' });
    }
    if (folder_id) await ensureFolderPathExists(folder_id);
    const updated = [];
    for (const id of ids) {
      const item = await findGalleryItemById(id);
      if (!item) continue;
      updated.push(withUploaderName(await updateGalleryItem(id, {
        title: title === undefined ? undefined : String(title).trim(),
        description: description === undefined ? undefined : String(description),
        author: author === undefined ? undefined : String(author).trim(),
        folder_id: folder_id === undefined ? undefined : folder_id || null,
      })));
    }
    res.json({ count: updated.length, items: updated });
  } catch (error) {
    next(error);
  }
};

const uploadGalleryItem = async (req, res, next) => {
  try {
    const { title, description, author, folder_id } = req.body;
    const file = req.file;

    if (!file) {
      return res.status(400).json({ message: 'File is required.' });
    }

    if (folder_id) {
      await ensureFolderPathExists(folder_id);
    }

    const [item] = await storeFilesInFolder(folder_id || null, [file], {
      title,
      description,
      author,
      event_date: null,
      uploaded_by: req.user?.id || null,
    });
    res.status(201).json(withUploaderName(await findGalleryItemById(item.id)));
  } catch (error) {
    next(error);
  }
};

const uploadMultipleGalleryItems = async (req, res, next) => {
  try {
    const { folder_id, title, description, author } = req.body;
    const files = req.files;
    const relativePaths = Array.isArray(req.body.relativePaths)
      ? req.body.relativePaths
      : req.body.relativePaths
      ? [req.body.relativePaths]
      : [];

    if (!Array.isArray(files) || files.length === 0) {
      return res.status(400).json({ message: 'At least one file is required.' });
    }
    if (folder_id) {
      await ensureFolderPathExists(folder_id);
    }

    // Whole-upload size and this batch's position, sent by the browser when it uploads 100+ photos
    // in several requests. Optional: a single request just describes itself.
    const totalFiles = Math.max(files.length, parseInt(req.body.total_files, 10) || files.length);
    const batchOffset = Math.max(0, parseInt(req.body.batch_offset, 10) || 0);

    // Group by destination folder (normally one), keeping a natural filename order inside it so
    // camera sequences (IMG_2, IMG_10) are numbered in the order they were taken.
    const groups = new Map();
    files.forEach((file, index) => {
      const relativePath = relativePaths[index] || file.name || '';
      const inferredFolderId =
        folder_id || (relativePath.includes('/') ? relativePath.substring(0, relativePath.lastIndexOf('/')) : null);
      const groupKey = inferredFolderId || '';
      if (!groups.has(groupKey)) groups.set(groupKey, []);
      groups.get(groupKey).push(file);
    });

    const uploadedItems = [];
    for (const [groupKey, groupFiles] of groups) {
      if (groupKey) await ensureFolderPathExists(groupKey);
      groupFiles.sort((a, b) => naturalCompare(a.originalname, b.originalname));
      const created = await storeFilesInFolder(groupKey || null, groupFiles, {
        title,
        description,
        author,
        event_date: null,
        uploaded_by: req.user?.id || null,
        totalFiles,
        batchOffset,
      });
      for (const item of created) {
        uploadedItems.push(withUploaderName(await findGalleryItemById(item.id)));
      }
    }

    res.status(201).json({ count: uploadedItems.length, items: uploadedItems });
  } catch (error) {
    next(error);
  }
};

const getGalleryItemThumbnail = async (req, res, next) => {
  try {
    const item = await findGalleryItemById(req.params.id);
    if (!item || !item.thumbnail_key) {
      return res.status(404).json({ message: 'Thumbnail not found.' });
    }

    if ((process.env.STORAGE_PROVIDER || 'local').toLowerCase() === 'local') {
      const stream = storage.getStream(item.thumbnail_key);
      res.setHeader('Content-Type', 'image/webp');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      stream.pipe(res);
      return;
    }

    const url = await storage.getUrl(item.thumbnail_key);
    res.redirect(url);
  } catch (error) {
    next(error);
  }
};

const downloadGalleryItem = async (req, res, next) => {
  try {
    const item = await findGalleryItemById(req.params.id);
    if (!item || !item.storage_key) {
      return res.status(404).json({ message: 'Gallery item not found.' });
    }
    // Regular users download only when their role allows it (Administration → role permissions).
    if (!can(req.user?.access_level, 'gallery.manage')) {
      const rolePermissions = await findRolePermissions(String(req.user?.role || '').trim() || 'user');
      if (rolePermissions.download === false) {
        return res.status(403).json({ message: 'Downloads are turned off for your role.', code: 'FORBIDDEN' });
      }
    }
    await recordDownload(req.user.id, 'gallery', item.id);

    if ((process.env.STORAGE_PROVIDER || 'local').toLowerCase() === 'local') {
      const stream = storage.getStream(item.storage_key);
      res.setHeader('Content-Type', item.mime_type || 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${item.original_filename}"`);
      stream.pipe(res);
      return;
    }

    const url = await storage.getUrl(item.storage_key);
    res.redirect(url);
  } catch (error) {
    next(error);
  }
};

const createGalleryFolderHandler = async (req, res, next) => {
  try {
    let { folder_key, name, description, parent_folder_key, event_date, category } = req.body;
    if (!folder_key && !name) {
      return res.status(400).json({ message: 'folder_key or name is required.' });
    }

    const folderName = String(name || folder_key).trim();
    if (!folderName || /[\\/:*?"<>|]/.test(folderName)) {
      return res.status(400).json({ message: 'A valid folder name is required.' });
    }
    if (!folder_key) {
      folder_key = parent_folder_key ? `${parent_folder_key}/${folderName}` : folderName;
    }

    const parentKey =
      parent_folder_key || (folder_key.includes('/') ? folder_key.slice(0, folder_key.lastIndexOf('/')) : null);
    if (parentKey) {
      await ensureFolderPathExists(parentKey);
    }

    const folder = await createGalleryFolder({
      folder_key,
      name: folderName,
      description,
      parent_folder_key: parentKey,
      event_date: event_date || null,
      category: category || null,
      rejectDuplicate: true,
    });
    res.status(201).json(folder);
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ message: 'A folder with that name already exists.' });
    }
    next(error);
  }
};

const updateGalleryFolderEventDateHandler = async (req, res, next) => {
  try {
    const eventDate = String(req.body?.event_date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) {
      return res.status(400).json({ message: 'A valid event date is required.' });
    }
    const folder = await updateGalleryFolderEventDate(req.params.folderKey, eventDate);
    if (!folder) return res.status(404).json({ message: 'Folder not found.' });
    res.json(folder);
  } catch (error) {
    next(error);
  }
};

const updateGalleryFolderMetadataHandler = async (req, res, next) => {
  try {
    const eventDate = String(req.body?.event_date || '');
    const category = String(req.body?.category || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate) || !category) {
      return res.status(400).json({ message: 'A valid event date and category are required.' });
    }
    const folder = await updateGalleryFolderMetadata(req.params.folderKey, eventDate, category);
    if (!folder) return res.status(404).json({ message: 'Folder not found.' });
    res.json(folder);
  } catch (error) {
    next(error);
  }
};

const getGalleryFolders = async (req, res, next) => {
  try {
    const folders = await findAllGalleryFolders();
    res.json(folders);
  } catch (error) {
    next(error);
  }
};

const FOLDER_NAME_PATTERN = /[\\/:*?"<>|]/;

// PATCH /gallery/folders/:folderKey - edit any of: name, category, event_date, description.
// Send only what changed; a body with just { name } behaves exactly like the old rename.
const updateGalleryFolderHandler = async (req, res, next) => {
  try {
    const folderKey = String(req.params.folderKey || '').trim();
    const body = req.body || {};
    const changes = {};

    if (body.name !== undefined) {
      const name = String(body.name || '').trim();
      if (!name || name.length > 100 || FOLDER_NAME_PATTERN.test(name)) {
        return res.status(400).json({ message: 'A valid folder name is required.' });
      }
      changes.name = name;
    }
    if (body.event_date !== undefined) {
      const eventDate = String(body.event_date || '').trim();
      if (!isValidEventDate(eventDate)) {
        return res.status(400).json({ message: 'A valid event date is required.' });
      }
      changes.event_date = eventDate;
    }
    if (body.category !== undefined) {
      const category = String(body.category || '').trim();
      if (!category || category.length > 100) {
        return res.status(400).json({ message: 'A valid event category is required.' });
      }
      changes.category = category;
    }
    if (body.description !== undefined) {
      const description = String(body.description || '').trim();
      if (description.length > 1000) {
        return res.status(400).json({ message: 'Description must be at most 1000 characters.' });
      }
      changes.description = description || null;
    }

    if (!folderKey || !Object.keys(changes).length) {
      return res.status(400).json({ message: 'At least one folder detail is required.' });
    }

    const folder = await updateGalleryFolder(folderKey, changes);
    if (!folder) return res.status(404).json({ message: 'Folder not found.' });
    res.json(folder);
  } catch (error) {
    next(error);
  }
};

const deleteGalleryFolderHandler = async (req, res, next) => {
  try {
    const folderKey = String(req.params.folderKey || '').trim();
    const folderItems = await findGalleryItems({ page: 1, pageSize: 100000, folderId: folderKey });
    for (const item of folderItems.items || []) {
      if (item.storage_key) await storage.delete(item.storage_key);
      if (item.thumbnail_key) await storage.delete(item.thumbnail_key);
      if (item.storage_key) await removeRenditions(item.storage_key);
    }
    const folderRecord = await findGalleryFolderByKey(folderKey);
    const deleted = await deleteGalleryFolder(folderKey);
    if (!deleted) return res.status(404).json({ message: 'Folder not found.' });
    if (folderRecord?.storage_dir && typeof storage.removeDirIfEmpty === 'function') {
      await storage.removeDirIfEmpty(`gallery/${folderRecord.storage_dir}`);
      await storage.removeDirIfEmpty(`thumbnails/gallery/${folderRecord.storage_dir}`);
    }
    res.json({ message: 'Folder deleted successfully.' });
  } catch (error) {
    next(error);
  }
};

const deleteGalleryItem = async (req, res, next) => {
  try {
    const item = await findGalleryItemById(req.params.id);
    if (!item) {
      return res.status(404).json({ message: 'Gallery item not found.' });
    }

    if (item.storage_key) {
      await storage.delete(item.storage_key);
      await removeRenditions(item.storage_key);
    }
    if (item.thumbnail_key) {
      await storage.delete(item.thumbnail_key);
    }
    await deleteGalleryItemById(req.params.id);
    res.json({ message: 'Gallery item deleted successfully.' });
  } catch (error) {
    next(error);
  }
};

const deleteGalleryItems = async (req, res, next) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const normalizedIds = ids.filter(Boolean);

    if (!normalizedIds.length) {
      return res.status(400).json({ message: 'At least one gallery item id is required.' });
    }

    const deletedIds = [];
    const missingIds = [];

    for (const id of normalizedIds) {
      const item = await findGalleryItemById(id);
      if (!item) {
        missingIds.push(id);
        continue;
      }

      if (item.storage_key) {
        await storage.delete(item.storage_key);
        await removeRenditions(item.storage_key);
      }
      if (item.thumbnail_key) {
        await storage.delete(item.thumbnail_key);
      }
      await deleteGalleryItemById(id);
      deletedIds.push(id);
    }

    res.json({
      deletedIds,
      missingIds,
      message: deletedIds.length ? 'Gallery items deleted successfully.' : 'No gallery items deleted.',
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  uploadGalleryItem,
  getGalleryItems,
  getGalleryFolders,
  updateGalleryFolderEventDateHandler,
  updateGalleryFolderMetadataHandler,
  createGalleryFolderHandler,
  renameGalleryFolderHandler: updateGalleryFolderHandler,
  updateGalleryFolderHandler,
  deleteGalleryFolderHandler,
  uploadMultipleGalleryItems,
  getGalleryItemById,
  getGalleryItemComments,
  addGalleryItemComment,
  removeGalleryItemComment,
  updateGalleryItemDetails,
  updateGalleryItemsDetails,
  getGalleryItemThumbnail,
  downloadGalleryItem,
  deleteGalleryItem,
  deleteGalleryItems,
};
