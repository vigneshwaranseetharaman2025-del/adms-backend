# Gallery performance: what was slow and what changed

## What was actually slow

| Area | Finding | Effect on the server |
| --- | --- | --- |
| Lightbox image | Every photo opened the **untouched original** (`/files/gallery/...jpg`, typically 3–12 MB, 12–48 MP). The lightbox also preloads 2 photos on each side, so one click started **5 full originals** downloading at once. | On the LAN, 15–60 MB arrive in a second or two. Through the public server and Apache proxy, they take many seconds, and the open photo competes with the four preloads for bandwidth. **This was the main cause.** |
| Lightbox preview | The slides had no size information, so the lightbox could not choose a smaller image and showed an empty screen until the original finished. | Slow photos looked like a frozen screen. |
| Full-screen loader | Every gallery API call (`GET /gallery`, `GET /gallery/folders`, page 2/3… on scroll, the next page while browsing the lightbox, comments, details) went through the global axios interceptor, which opens the blurred Lottie modal. | On a server with higher latency, the modal stayed up long enough to notice and blocked the whole screen, even over the open lightbox. |
| Duplicate requests | `GET /gallery/folders` was requested by the folder panel, the photo grid **and** the upload dialog on every open or refresh. | 2–3 identical requests, each one triggering the loader. |
| Cache busting | Image URLs had no version. A new photo saved under a reused name (e.g. after deleting `holi_07`) could show the old cached picture for up to 30 days. | Correctness issue, now fixed. |
| `GET /gallery/:id` | Queried the database twice for the same row. | Minor; now one query. |

Things checked and found OK: there are no redirects for local storage (images are served directly by `express.static` under `/files`). Thumbnails are 300 px WebP (~10–25 KB) with `max-age=30d`. Pagination is 50 photos per request, and `idx_gallery_photos_folder` covers the folder filter.

## What changed

### Backend
* **`src/services/galleryRenditions.js`** (new). `GET /files/_renditions/w{640|1280|1920|2560}/<storage_key>.webp` returns a display-sized WebP copy that has been auto-rotated using EXIF data. For a typical camera photo, a copy is a few hundred KB instead of several MB.
  * Each copy is built **once** with sharp, the first time it is requested. It is stored under `uploads/_renditions/…` and served from disk after that.
  * It is sent with `Cache-Control: public, max-age=31536000, immutable`. URLs carry `?v=<checksum>`.
  * Concurrent first requests for the same copy share one build. At most 3 builds run at a time, so a burst cannot use every CPU.
  * Writes are atomic (a temp file, then a rename). Paths are validated (only `gallery/…`, no `..`).
  * Formats sharp cannot resize (GIF, SVG, unreadable files) are answered with the original, so the lightbox always shows something.
  * The originals, `gallery/` and `thumbnails/` are never changed. `_renditions/` is a disposable cache that you can delete at any time.
* **Upload**: records `image_width` / `image_height` (new nullable columns, added idempotently by `initDb`). It then builds the 1280 and 1920 copies in the background, without delaying the upload response.
* **List** (`GET /gallery`): photos uploaded earlier get their size filled the first time they are listed. Only the file header is read.
* **Delete** (single, bulk, folder): also removes the photo's cached copies.
* `server.js`: mounts the renditions route before the `/files` static handler.

### Frontend
* Gallery read calls (photo lists, folders, details, comments) no longer show the full-screen loader. The grid shows its own skeletons, and each card has its own placeholder until its thumbnail arrives. Create, edit, move, delete and download still use the loader as before.
* Simultaneous folder-list requests now share a single request.
* Lightbox slides now carry a `srcSet`. The lightbox loads the smallest copy that is sharp on the user's screen. It only fetches a bigger copy when the user zooms in, keeping the current one visible meanwhile. The original remains the top entry, so full zoom still shows every pixel.
* While a copy is loading, the grid thumbnail (already cached) is shown blurred in the photo's exact frame.
* The previous and next 2 photos are preloaded. Because they are now small, that is fast and does not slow down the open photo.
* Download still fetches the **original** file.

## Deploying

1. Deploy the backend and restart it. `initDb` adds the two columns.
2. Optionally, warm the cache for existing photos so that nobody waits for the first build:
   ```bash
   npm run gallery:warm            # every photo
   npm run gallery:warm -- holi    # only folders whose key starts with "holi"
   ```
   You can run it while the server is up, and run it again at any time.
3. Make sure the Node process can write to `uploads/_renditions/`.
4. Deploy the frontend build.

## Apache reverse proxy: settings to check

The Apache config is not in this repository, so check the live vhost against the following:

```apache
# 1. HTTP/2 to the browser: many images load in parallel over one connection.
#    Requires mod_http2 (and the event or worker MPM).
Protocols h2 http/1.1

# 2. Reuse connections to Node instead of a new TLS handshake for every image.
#    The backend listens on HTTPS (server.js), so the proxy needs SSLProxyEngine.
SSLProxyEngine on
ProxyPass        /files  https://127.0.0.1:5000/files  keepalive=On retry=0
ProxyPassReverse /files  https://127.0.0.1:5000/files
ProxyPass        /api    https://127.0.0.1:5000/api    keepalive=On retry=0
ProxyPassReverse /api    https://127.0.0.1:5000/api

# 3. Do NOT override the caching headers Node sends for images. Look for and remove anything
#    like the following that applies to /files:
#      Header set Cache-Control "no-cache"   /  Header unset ETag  /  ExpiresActive On + ExpiresDefault
#    Check it with:
#      curl -sI "https://adms.aithent.com/files/_renditions/w1280/<storage_key>.webp?v=x" | grep -i cache-control
#    which should print:  cache-control: public, max-age=31536000, immutable

# 4. Compress JSON, but never images (already compressed; gzip only costs CPU there).
AddOutputFilterByType DEFLATE application/json text/html text/css application/javascript
SetEnvIfNoCase Request_URI "\.(?:jpe?g|png|gif|webp|avif)$" no-gzip dont-vary
```

Optional, for the fastest possible image delivery: let Apache serve existing files straight from disk, and fall back to Node only for copies not yet built:

```apache
Alias /files /path/to/backend/uploads
<Directory /path/to/backend/uploads>
    Require all granted
    Options -Indexes
</Directory>
<Location /files>
    ExpiresActive On
    ExpiresDefault "access plus 30 days"
</Location>
<LocationMatch "^/files/_renditions/">
    Header set Cache-Control "public, max-age=31536000, immutable"
</LocationMatch>
RewriteEngine On
RewriteCond %{REQUEST_URI} ^/files/_renditions/
RewriteCond /path/to/backend/uploads%{REQUEST_URI} !-f
RewriteRule ^/files/(.*)$ https://127.0.0.1:5000/files/$1 [P,L]
```
(If you use this, remove the `ProxyPass /files` lines above, and adjust the path in the `RewriteCond` to match the `Alias`.)

## Quick checks after deploying

* In DevTools → Network, filtered to *Img*, opening a photo should request `/_renditions/w1280/…` or `/_renditions/w1920/…` (tens or hundreds of KB), not the multi-MB original. Opening it a second time should show *(memory cache)* or *(disk cache)*.
* No blurred full-screen loader should appear when opening the Gallery, switching folders, scrolling, or arrowing through the lightbox.
