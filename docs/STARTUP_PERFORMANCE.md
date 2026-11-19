# ADMS start-up performance (adms.aithent.com takes ~10 s to show the UI)

## What was making the first screen slow

| # | Cause | Where |
| --- | --- | --- |
| 1 | **3.8 MB of JavaScript had to download before anything showed.** In `vite.config.js`, the `manualChunks` rule ended with `return 'vendor'`. That put every library not listed into one 2.5 MB chunk loaded at start-up: echarts (1.5 MB), CodeMirror, TipTap / ProseMirror, the emoji picker, js-beautify, react-grid-layout, all of lodash and others. These are only used by the newsletter, chat and admin screens. The Lottie animation library (300 KB) and every date-picker module (240 KB) were also forced into start-up chunks. | frontend `vite.config.js` |
| 2 | The blurred full-screen loader opened on every app start, because the background profile refresh (`GET /auth/profile`) did not suppress it. Its Lottie animation also needed the 300 KB library first. | `services/auth/index.js`, `components/loader/main.jsx` |
| 3 | The Google Fonts stylesheet blocked the first paint. | `index.html` |
| 4 | The interceptor that runs on every request imported all of lodash just for `_.get`. | `services/network/Index.js` |
| 5 | The dashboard's start-up queries match chat attachments to documents and photos by `storage_key`, and none of those columns had an index. | backend `initDb.js` |

## What changed

Measured on the production build (JS and CSS the browser must fetch before the first screen):

| | Files | Uncompressed | gzip |
| --- | --- | --- | --- |
| Before | 12 | 3,809 KB | 1,152 KB |
| After | 9 | 1,072 KB | 329 KB |

* `vite.config.js`: only libraries that draw the first screen are grouped: React and the router, MUI and Emotion, axios and socket.io, Redux, and crypto-js. Every other library now loads with the page that uses it. All 117 chunks of the new build were imported in Chrome without errors.
* `components/loader/main.jsx`: the Lottie animation loads separately, fetched in the background once the browser is idle. A spinner shows if the loader opens before the animation has arrived. The look is unchanged after that.
* `services/auth/index.js`: the profile refresh runs quietly. The saved permissions already let the page render, and the profile page has its own skeletons.
* `services/network/Index.js`: lodash `_.get` is replaced with optional chaining, with the same behaviour.
* `index.html`: the Google Fonts stylesheet no longer blocks the first paint. Text shows at once and then swaps to Poppins. The font families and weights are unchanged.
* Backend `initDb.js`: four indexes are added, idempotently, at start-up: `documents(storage_key)`, `gallery_photos(storage_key)`, `messages(storage_key)` and `messages(sender_id, created_at)`.

## Apache: check these on the server (they matter as much as the code)

The built frontend (`dist/`) is served by Apache. Verify the following three things.

**1. Compression is on.** Without it, the browser downloads 1,072 KB instead of about 330 KB. Check with:
```bash
curl -sI -H 'Accept-Encoding: gzip, br' https://adms.aithent.com/assets/<any>.js | grep -i content-encoding
# expected: content-encoding: br   (or gzip)
```
If nothing prints, enable it:
```apache
# mod_brotli (Apache 2.4.26+) and/or mod_deflate
AddOutputFilterByType BROTLI_COMPRESS text/html text/css application/javascript text/javascript application/json image/svg+xml application/manifest+json
AddOutputFilterByType DEFLATE        text/html text/css application/javascript text/javascript application/json image/svg+xml application/manifest+json
```

**2. Hashed files are cached for a year, and `index.html` / `sw.js` are always revalidated.** Files in `/assets/` have a content hash in their names (`vendor-react-ClPfH0t0.js`), so they never change. A returning user should download nothing but `index.html`.
```apache
<LocationMatch "^/assets/">
    Header set Cache-Control "public, max-age=31536000, immutable"
</LocationMatch>
<FilesMatch "^(index\.html|sw\.js|manifest\.webmanifest)$">
    Header set Cache-Control "no-cache"
</FilesMatch>
```

**3. HTTP/2 is on** (`Protocols h2 http/1.1`, which needs mod_http2). The 9 start-up files then load in parallel over one connection. To check: open DevTools → Network, right-click the column header and enable *Protocol*; it should show `h2`.

Also make sure the frontend vhost serves `index.html` for unknown paths (SPA fallback) without a redirect.

## How to verify after deploying

Open Chrome DevTools → Network, tick *Disable cache*, choose *Fast 4G* throttling and reload `https://adms.aithent.com/`.
* The JS transferred before the login screen appears should be about 330 KB (with compression on).
* There should be no `vendor-<hash>.js` of about 2.5 MB, and no `echarts`, `codemirror` or `tiptap` on the login page or dashboard.
* Reload without *Disable cache*: the assets should come from *(disk cache)* or the service worker.
* If the screen is still slow while the JS is small, look at the API rows (`/api/auth/profile`, `/api/dashboard/summary`). The *Waiting for server response* time there is backend or database time.
