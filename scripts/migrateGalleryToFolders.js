/*
 * OPTIONAL: copies gallery images that were stored by upload date (gallery/2026-07-30/<uuid>.jpg)
 * into their folder's directory and renames them <folder>_01.jpg, <folder>_02.jpg ...
 *
 * Nothing here is required for the new gallery features: existing images keep working exactly
 * where they are, and only NEW uploads use the folder layout. Run this only if you also want the
 * old images tidied up.
 *
 *   node scripts/migrateGalleryToFolders.js                  dry run - prints the plan, changes nothing
 *   node scripts/migrateGalleryToFolders.js --apply          copy files + update the database
 *   node scripts/migrateGalleryToFolders.js --apply --folder=Holi      only one folder
 *   node scripts/migrateGalleryToFolders.js --apply --delete-old       also remove the old copies
 *
 * Default is COPY, not move: the old files stay until you check the result and re-run with
 * --delete-old (or delete them by hand). Files already shared in chat refer to the old path, so keep
 * the old copies if you rely on those links. Local storage only. Back up the database first.
 */
require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const fs = require('fs');
const path = require('path');
const pool = require('../src/config/db');
const {
  findGalleryFolderByKey,
  assignGalleryFolderStorageDir,
  getFolderSequenceState,
} = require('../src/models/galleryModel');
const { slugify, resolveExtension, sequenceWidth, buildSequenceName } = require('../src/services/galleryNaming');

const UPLOADS = path.resolve(__dirname, '../uploads');
const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const DELETE_OLD = args.includes('--delete-old');
const ONLY_FOLDER = (args.find((a) => a.startsWith('--folder=')) || '').slice('--folder='.length) || null;

const ensureStorageDir = async (folderKey) => {
  const folder = await findGalleryFolderByKey(folderKey);
  if (!folder) return null;
  if (folder.storage_dir) return folder.storage_dir;
  let desired = slugify(folder.name);
  if (folder.parent_folder_key) {
    const parentDir = await ensureStorageDir(folder.parent_folder_key);
    if (parentDir) desired = `${parentDir}/${desired}`;
  }
  return assignGalleryFolderStorageDir(folder.folder_key, desired);
};

const copyInto = (fromKey, toKey) => {
  const from = path.join(UPLOADS, fromKey);
  const to = path.join(UPLOADS, toKey);
  if (!fs.existsSync(from)) throw new Error(`source file missing: ${fromKey}`);
  if (fs.existsSync(to)) throw new Error(`target already exists: ${toKey}`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
};

const run = async () => {
  if ((process.env.STORAGE_PROVIDER || 'local').toLowerCase() !== 'local') {
    throw new Error('This script supports local storage only.');
  }
  console.log(APPLY ? 'APPLY mode' : 'DRY RUN (nothing will be changed; add --apply to migrate)');

  const folders = (await pool.query(
    `SELECT DISTINCT f.folder_key FROM gallery_folders f
     JOIN gallery_photos g ON g.folder_id = f.folder_key
     ${ONLY_FOLDER ? 'WHERE f.folder_key = $1' : ''}
     ORDER BY f.folder_key`,
    ONLY_FOLDER ? [ONLY_FOLDER] : []
  )).rows;

  let moved = 0;
  let failed = 0;
  for (const { folder_key: folderKey } of folders) {
    const folder = await findGalleryFolderByKey(folderKey);
    const dir = await ensureStorageDir(folderKey);
    const prefix = slugify(folder.name);
    const photos = (await pool.query(
      `SELECT id, title, original_filename, mime_type, storage_key, thumbnail_key
       FROM gallery_photos WHERE folder_id = $1 ORDER BY uploaded_at ASC NULLS LAST, id ASC`,
      [folderKey]
    )).rows;
    const legacy = photos.filter((p) => p.storage_key && !p.storage_key.startsWith(`gallery/${dir}/`));
    if (!legacy.length) continue;

    const state = await getFolderSequenceState(folderKey, `gallery/${dir}/`);
    let next = state.maxSequence + 1;
    const width = sequenceWidth(next + legacy.length - 1);
    console.log(`\n${folderKey}  ->  gallery/${dir}/   (${legacy.length} image(s))`);

    for (const photo of legacy) {
      const ext = resolveExtension(photo.storage_key, photo.mime_type);
      let name;
      let newKey;
      do {
        name = buildSequenceName(prefix, next, width, ext);
        newKey = `gallery/${dir}/${name}`;
        next += 1;
      } while (fs.existsSync(path.join(UPLOADS, newKey)));
      const base = name.slice(0, name.length - ext.length);
      const newThumb = photo.thumbnail_key ? `thumbnails/gallery/${dir}/${base}.webp` : null;

      if (moved + failed < 5 || !APPLY) console.log(`  #${photo.id}  ${photo.storage_key}  ->  ${newKey}`);
      if (!APPLY) { moved += 1; continue; }

      try {
        copyInto(photo.storage_key, newKey);
        if (newThumb) copyInto(photo.thumbnail_key, newThumb);
        await pool.query(
          `UPDATE gallery_photos
           SET storage_key = $1, thumbnail_key = $2, original_filename = $3,
               source_filename = COALESCE(source_filename, $4),
               title = CASE WHEN title = original_filename THEN $3 ELSE title END
           WHERE id = $5`,
          [newKey, newThumb, name, photo.original_filename, photo.id]
        );
        if (DELETE_OLD) {
          fs.rmSync(path.join(UPLOADS, photo.storage_key), { force: true });
          if (photo.thumbnail_key) fs.rmSync(path.join(UPLOADS, photo.thumbnail_key), { force: true });
        }
        moved += 1;
      } catch (error) {
        failed += 1;
        console.error(`  FAILED #${photo.id}: ${error.message}`);
      }
    }
  }

  console.log(`\n${APPLY ? 'Migrated' : 'Would migrate'} ${moved} image(s)${failed ? `, ${failed} failed (left untouched)` : ''}.`);
};

run()
  .catch((error) => { console.error(error.message); process.exitCode = 1; })
  .finally(() => pool.end());
