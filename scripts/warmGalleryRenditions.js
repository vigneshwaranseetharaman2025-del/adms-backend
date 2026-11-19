// One-off: prepares every existing gallery photo for the fast lightbox.
//   - fills image_width / image_height where they are missing
//   - builds the 1280 px and 1920 px display copies (uploads/_renditions/...)
// Safe to run while the server is up and safe to re-run: finished photos are skipped.
//
//   npm run gallery:warm              (all photos)
//   npm run gallery:warm -- holi      (only folders whose key starts with "holi")
require('dotenv').config();
const pool = require('../src/config/db');
const storage = require('../src/storage');
const { warmRenditions, readDimensions } = require('../src/services/galleryRenditions');

const folderPrefix = process.argv[2] || null;

(async () => {
  if ((process.env.STORAGE_PROVIDER || 'local').toLowerCase() !== 'local') {
    console.log('STORAGE_PROVIDER is not local: nothing to do.');
    process.exit(0);
  }
  const { rows } = await pool.query(
    `SELECT id, storage_key, mime_type, image_width, image_height
       FROM gallery_photos
      WHERE storage_key IS NOT NULL AND mime_type LIKE 'image/%'
        AND ($1::text IS NULL OR folder_id LIKE $1 || '%')
      ORDER BY id`,
    [folderPrefix]
  );
  console.log(`Preparing ${rows.length} photo(s)...`);
  let done = 0;
  const started = Date.now();
  for (const row of rows) {
    if (row.image_width == null || row.image_height == null) {
      const { width, height } = await readDimensions(storage.getPath(row.storage_key));
      await pool.query('UPDATE gallery_photos SET image_width = $1, image_height = $2 WHERE id = $3', [width, height, row.id]);
    }
    await warmRenditions(row.storage_key);
    done += 1;
    if (done % 25 === 0 || done === rows.length) {
      console.log(`  ${done}/${rows.length} (${Math.round((Date.now() - started) / 1000)}s)`);
    }
  }
  await pool.end();
  console.log('Done.');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
