const pool = require('../config/db');

const ALLOWED_SORT_FIELDS = new Set(['title', 'uploaded_at', 'size_bytes', 'mime_type']);

const findGalleryItems = async ({ page = 1, pageSize, limit = 50, offset, folderId, search, sortBy = 'uploaded_at', order = 'desc' }) => {
  const queryParts = [];
  const values = [];
  const resolvedPage = Math.max(1, parseInt(page, 10) || 1);
  const resolvedPageSize = Math.max(1, parseInt(pageSize, 10) || parseInt(limit, 10) || 50);
  const resolvedOffset = Number.isFinite(parseInt(offset, 10))
    ? Math.max(0, parseInt(offset, 10))
    : (resolvedPage - 1) * resolvedPageSize;

  if (folderId) {
    values.push(folderId);
    values.push(`${folderId}/%`);
    queryParts.push(`(folder_id = $${values.length - 1} OR folder_id LIKE $${values.length})`);
  }

  if (search) {
    values.push(`%${search}%`);
    queryParts.push(`(title ILIKE $${values.length} OR description ILIKE $${values.length} OR original_filename ILIKE $${values.length})`);
  }

  const whereClause = queryParts.length ? `WHERE ${queryParts.join(' AND ')}` : '';
  const safeSortBy = ALLOWED_SORT_FIELDS.has(sortBy) ? sortBy : 'uploaded_at';
  const safeOrder = order.toLowerCase() === 'asc' ? 'ASC' : 'DESC';

  values.push(resolvedPageSize);
  values.push(resolvedOffset);

  const query = `
    SELECT g.*, TO_CHAR(COALESCE(g.event_date::date, f.event_date::date), 'YYYY-MM-DD') AS event_date, u.full_name AS uploaded_by_name, u.username AS uploaded_by_username
    FROM gallery_photos g
    LEFT JOIN gallery_folders f ON f.folder_key = g.folder_id
    LEFT JOIN users u ON u.id = g.uploaded_by
    ${whereClause}
    ORDER BY g.${safeSortBy} ${safeOrder}, g.id ASC
    LIMIT $${values.length - 1}
    OFFSET $${values.length}
  `;

  const countValues = values.slice(0, -2);
  const countQuery = `SELECT COUNT(*) AS total_count FROM gallery_photos ${whereClause}`;

  const [itemsResult, countResult] = await Promise.all([
    pool.query(query, values),
    pool.query(countQuery, countValues),
  ]);

  return {
    items: itemsResult.rows,
    totalCount: parseInt(countResult.rows[0]?.total_count || '0', 10),
  };
};

const findGalleryItemById = async (id) => {
  const result = await pool.query(
    `SELECT g.*, TO_CHAR(COALESCE(g.event_date::date, f.event_date::date), 'YYYY-MM-DD') AS event_date, u.full_name AS uploaded_by_name, u.username AS uploaded_by_username
     FROM gallery_photos g
     LEFT JOIN gallery_folders f ON f.folder_key = g.folder_id
     LEFT JOIN users u ON u.id = g.uploaded_by
     WHERE g.id = $1`,
    [id]
  );
  return result.rows[0] || null;
};

const updateGalleryItem = async (id, { title, description, author, folder_id, event_date }) => {
  const result = await pool.query(
    `UPDATE gallery_photos
    SET title = COALESCE($1, title), description = COALESCE($2, description),
      author = COALESCE($3, author), folder_id = CASE WHEN $4 THEN $5 ELSE folder_id END,
      event_date = COALESCE($6, event_date),
      updated_at = NOW(), edited_at = NOW()
     WHERE id = $7
     RETURNING *`,
    [title ?? null, description ?? null, author ?? null, folder_id !== undefined, folder_id ?? null, event_date ?? null, id]
  );
  return result.rows[0] || null;
};

const findDistinctFolders = async () => {
  const result = await pool.query(
    `SELECT folder_id, COUNT(*) AS photo_count
     FROM gallery_photos
     WHERE folder_id IS NOT NULL
     GROUP BY folder_id
     ORDER BY photo_count DESC`
  );
  return result.rows.map((row) => ({ folderId: row.folder_id, count: parseInt(row.photo_count, 10) }));
};

const createGalleryItem = async ({ title, description, author, event_date, original_filename, source_filename = null, mime_type, size_bytes, storage_key, thumbnail_key, folder_id, checksum, uploaded_by, image_width = null, image_height = null }) => {
  const result = await pool.query(
    `INSERT INTO gallery_photos (
      title,
      description,
      author,
      event_date,
      original_filename,
      source_filename,
      mime_type,
      size_bytes,
      storage_key,
      thumbnail_key,
      folder_id,
      checksum,
      uploaded_by,
      image_width,
      image_height
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
    [title, description, author, event_date, original_filename, source_filename, mime_type, size_bytes, storage_key, thumbnail_key, folder_id, checksum, uploaded_by, image_width, image_height]
  );
  return result.rows[0];
};

// Stores the upright pixel size of a photo (0 x 0 when it could not be read).
const setGalleryItemDimensions = async (id, width, height) => {
  await pool.query('UPDATE gallery_photos SET image_width = $1, image_height = $2 WHERE id = $3', [width, height, id]);
};

const deleteGalleryItemById = async (id) => {
  const result = await pool.query('DELETE FROM gallery_photos WHERE id = $1 RETURNING *', [id]);
  return result.rows[0] || null;
};

const findGalleryComments = async (galleryItemId) => {
  const result = await pool.query(
    `SELECT c.id, c.comment, c.user_id, c.created_at,
            u.full_name AS user_name, u.username, u.profile_photo_url
     FROM gallery_comments c
     JOIN users u ON u.id = c.user_id
     WHERE c.gallery_item_id = $1
     ORDER BY c.created_at ASC, c.id ASC`,
    [galleryItemId]
  );
  return result.rows;
};

const createGalleryComment = async (galleryItemId, userId, comment) => {
  const result = await pool.query(
    `INSERT INTO gallery_comments (gallery_item_id, user_id, comment)
     VALUES ($1, $2, $3)
     RETURNING id, comment, user_id, created_at`,
    [galleryItemId, userId, comment]
  );
  return result.rows[0];
};

const deleteGalleryComment = async (commentId, galleryItemId, userId) => {
  const result = await pool.query(
    `DELETE FROM gallery_comments
     WHERE id = $1 AND gallery_item_id = $2 AND user_id = $3
     RETURNING id`,
    [commentId, galleryItemId, userId]
  );
  return result.rows[0] || null;
};

const createGalleryFolder = async ({ folder_key, name, description, parent_folder_key = null, event_date = null, category = null, rejectDuplicate = false }) => {
  const result = await pool.query(
    `INSERT INTO gallery_folders (folder_key, name, description, parent_folder_key, event_date, category)
     VALUES ($1, $2, $3, $4, $5, $6)
    ${rejectDuplicate ? '' : 'ON CONFLICT (folder_key) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, parent_folder_key = EXCLUDED.parent_folder_key, event_date = COALESCE(EXCLUDED.event_date, gallery_folders.event_date), category = COALESCE(EXCLUDED.category, gallery_folders.category)'}
     RETURNING *`,
    [folder_key, name, description, parent_folder_key, event_date, category]
  );
  return result.rows[0];
};

const findAllGalleryFolders = async () => {
  const result = await pool.query(
    `SELECT f.folder_key, f.name, f.description, f.parent_folder_key, TO_CHAR(f.event_date::date, 'YYYY-MM-DD') AS event_date, f.category, COUNT(g.id) AS gallery_count
     FROM gallery_folders f
     LEFT JOIN gallery_photos g ON g.folder_id = f.folder_key
    GROUP BY f.folder_key, f.name, f.description, f.parent_folder_key, f.event_date, f.category
     ORDER BY f.folder_key ASC`
  );
  return result.rows.map((row) => ({
    folderId: row.folder_key,
    name: row.name,
    description: row.description,
    eventDate: row.event_date,
    category: row.category,
    parentFolderId: row.parent_folder_key,
    path: row.folder_key,
    count: parseInt(row.gallery_count, 10),
  }));
};

const updateGalleryFolderEventDate = async (folderKey, eventDate) => {
  const result = await pool.query(
    'UPDATE gallery_folders SET event_date = $1 WHERE folder_key = $2 RETURNING *',
    [eventDate, folderKey]
  );
  return result.rows[0] || null;
};

const updateGalleryFolderMetadata = async (folderKey, eventDate, category) => {
  const result = await pool.query(
    'UPDATE gallery_folders SET event_date = $1, category = $2 WHERE folder_key = $3 RETURNING *',
    [eventDate, category || null, folderKey]
  );
  return result.rows[0] || null;
};

// Edits a folder in one transaction: name (which re-keys the folder, its sub-folders and every photo
// inside), event category, event date and description. Fields left undefined are not touched.
// Files already on disk keep their storage keys, so existing images, shares and links keep working.
const updateGalleryFolder = async (folderKey, { name, description, event_date, category } = {}) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const folderResult = await client.query(
      'SELECT folder_key, name, parent_folder_key FROM gallery_folders WHERE folder_key = $1 FOR UPDATE',
      [folderKey]
    );
    if (!folderResult.rows[0]) {
      await client.query('ROLLBACK');
      return null;
    }

    const folder = folderResult.rows[0];
    let currentKey = folderKey;

    if (name !== undefined && name !== folder.name) {
      const renamedKey = folder.parent_folder_key ? `${folder.parent_folder_key}/${name}` : name;
      if (renamedKey !== folderKey) {
        const conflict = await client.query('SELECT 1 FROM gallery_folders WHERE folder_key = $1', [renamedKey]);
        if (conflict.rows[0]) {
          const error = new Error('A folder with that name already exists.');
          error.status = 409;
          throw error;
        }
      }

      const descendants = await client.query(
        'SELECT folder_key FROM gallery_folders WHERE folder_key = $1 OR folder_key LIKE $2 ORDER BY LENGTH(folder_key) DESC',
        [folderKey, `${folderKey}/%`]
      );
      for (const descendant of descendants.rows) {
        const nextKey = descendant.folder_key === folderKey
          ? renamedKey
          : `${renamedKey}${descendant.folder_key.slice(folderKey.length)}`;
        await client.query(
          `UPDATE gallery_folders
           SET folder_key = $1::varchar,
               name = CASE WHEN folder_key = $2::varchar THEN $3::varchar ELSE name END,
               parent_folder_key = CASE
                 WHEN parent_folder_key = $2::varchar THEN $1::varchar
                 WHEN parent_folder_key LIKE $4::varchar THEN ($1::varchar || SUBSTRING(parent_folder_key FROM $5::integer))::varchar
                 ELSE parent_folder_key
               END
           WHERE folder_key = $2::varchar`,
          [nextKey, descendant.folder_key, name, `${folderKey}/%`, folderKey.length + 1]
        );
      }

      await client.query(
        'UPDATE gallery_photos SET folder_id = ($1::varchar || SUBSTRING(folder_id FROM $2::integer))::varchar WHERE folder_id = $3::varchar OR folder_id LIKE $4::varchar',
        [renamedKey, folderKey.length + 1, folderKey, `${folderKey}/%`]
      );
      currentKey = renamedKey;
    }

    // Only the supplied fields are written. Plain untyped parameters, as the original folder updates
    // used, so this works whatever column type event_date already has in your database.
    const assignments = [];
    const values = [];
    if (description !== undefined) { values.push(description); assignments.push(`description = $${values.length}`); }
    if (event_date !== undefined) { values.push(event_date); assignments.push(`event_date = $${values.length}`); }
    if (category !== undefined) { values.push(category); assignments.push(`category = $${values.length}`); }
    if (assignments.length) {
      values.push(currentKey);
      await client.query(
        `UPDATE gallery_folders SET ${assignments.join(', ')} WHERE folder_key = $${values.length}`,
        values
      );
    }

    // A photo that carries its own event date would otherwise keep showing the old folder date.
    if (event_date !== undefined) {
      await client.query(
        'UPDATE gallery_photos SET event_date = $1 WHERE event_date IS NOT NULL AND (folder_id = $2 OR folder_id LIKE $3)',
        [event_date, currentKey, `${currentKey}/%`]
      );
    }

    const updated = await client.query(
      `SELECT folder_key, name, description, category, parent_folder_key,
              TO_CHAR(event_date::date, 'YYYY-MM-DD') AS event_date
       FROM gallery_folders WHERE folder_key = $1`,
      [currentKey]
    );
    await client.query('COMMIT');
    const row = updated.rows[0];
    return {
      folderId: row.folder_key,
      name: row.name,
      description: row.description,
      category: row.category,
      eventDate: row.event_date,
      parentFolderId: row.parent_folder_key,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

// Kept for existing callers: a rename is just a folder update that only changes the name.
const renameGalleryFolder = async (folderKey, newName) => updateGalleryFolder(folderKey, { name: newName });

const findGalleryFolderByKey = async (folderKey) => {
  const result = await pool.query(
    `SELECT folder_key, name, description, parent_folder_key, category, storage_dir,
            TO_CHAR(event_date::date, 'YYYY-MM-DD') AS event_date
     FROM gallery_folders WHERE folder_key = $1`,
    [folderKey]
  );
  return result.rows[0] || null;
};

// Creates the folder row only when it does not exist yet. Unlike createGalleryFolder this never
// rewrites the name, description, date or category of a folder that is already there.
const ensureGalleryFolder = async ({ folder_key, name, parent_folder_key = null }) => {
  await pool.query(
    `INSERT INTO gallery_folders (folder_key, name, description, parent_folder_key)
     VALUES ($1, $2, NULL, $3)
     ON CONFLICT (folder_key) DO NOTHING`,
    [folder_key, name, parent_folder_key]
  );
};

// A folder's on-disk directory is fixed the first time it is needed, so renaming the folder later
// never moves (or breaks) files that are already stored.
const assignGalleryFolderStorageDir = async (folderKey, desiredDir) => {
  let candidate = desiredDir;
  for (let attempt = 1; attempt <= 500; attempt += 1) {
    const taken = await pool.query(
      'SELECT 1 FROM gallery_folders WHERE storage_dir = $1 AND folder_key <> $2',
      [candidate, folderKey]
    );
    if (!taken.rows[0]) {
      try {
        const updated = await pool.query(
          'UPDATE gallery_folders SET storage_dir = $1 WHERE folder_key = $2 AND storage_dir IS NULL RETURNING storage_dir',
          [candidate, folderKey]
        );
        if (updated.rows[0]) return updated.rows[0].storage_dir;
        const current = await pool.query('SELECT storage_dir FROM gallery_folders WHERE folder_key = $1', [folderKey]);
        return current.rows[0]?.storage_dir || null;
      } catch (error) {
        if (error.code !== '23505') throw error;
      }
    }
    candidate = `${desiredDir}_${attempt + 1}`;
  }
  throw new Error('Unable to allocate a storage directory for this folder.');
};

// Numbers already used in this folder's own directory (holi_07.jpg -> 7) and how many photos it
// holds. The next upload continues after the larger of the two, so numbers never repeat.
const getFolderSequenceState = async (folderKey, dirPrefix) => {
  // Photos with no folder (folderKey null) are matched with IS NULL; real folders use the plain,
  // indexed equality.
  const result = await pool.query(
    `SELECT COUNT(*)::int AS total,
            COALESCE(MAX(substring(storage_key from '_([0-9]{1,9})\\.[A-Za-z0-9]+$')::bigint)
              FILTER (WHERE LEFT(storage_key, LENGTH($2::text)) = $2::text), 0)::bigint AS max_seq
     FROM gallery_photos
     WHERE ${folderKey ? 'folder_id = $1::varchar' : '$1::varchar IS NULL AND folder_id IS NULL'}`,
    [folderKey || null, dirPrefix]
  );
  const row = result.rows[0] || {};
  return { total: parseInt(row.total || '0', 10), maxSequence: parseInt(row.max_seq || '0', 10) };
};

const deleteGalleryFolder = async (folderKey) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      'SELECT folder_key FROM gallery_folders WHERE folder_key = $1 OR folder_key LIKE $2',
      [folderKey, `${folderKey}/%`]
    );
    if (!result.rows.length) {
      await client.query('ROLLBACK');
      return null;
    }
    await client.query('DELETE FROM gallery_photos WHERE folder_id = $1 OR folder_id LIKE $2', [folderKey, `${folderKey}/%`]);
    await client.query('DELETE FROM gallery_folders WHERE folder_key = $1 OR folder_key LIKE $2', [folderKey, `${folderKey}/%`]);
    await client.query('COMMIT');
    return { folderId: folderKey };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

module.exports = {
  findGalleryItems,
  findGalleryItemById,
  updateGalleryItem,
  findDistinctFolders,
  findAllGalleryFolders,
  createGalleryFolder,
  ensureGalleryFolder,
  findGalleryFolderByKey,
  assignGalleryFolderStorageDir,
  getFolderSequenceState,
  updateGalleryFolder,
  renameGalleryFolder,
  updateGalleryFolderEventDate,
  updateGalleryFolderMetadata,
  deleteGalleryFolder,
  createGalleryItem,
  setGalleryItemDimensions,
  deleteGalleryItemById,
  findGalleryComments,
  createGalleryComment,
  deleteGalleryComment,
};
