# Device notifications, PWA and sharing to Teams

## What it does

- **Chat notifications on every device until sign-out.** When someone signs in and allows notifications, the
  device is registered for Web Push. New chat messages and missed calls then show as system notifications even
  when no ADMS tab is open. Signing out on that device removes it; other devices keep theirs.
- **Reply from the notification.** System notifications have *Reply* and *Mark as read*. Where the platform
  has no text field in notifications (most), *Reply* opens the chat with the cursor in the message box.
  While ADMS is open, a toast with a reply field shows instead, and the bell panel has *Reply* on each message.
- **Installable app (PWA).** After the first sign-in on a device, ADMS offers to install itself (Android,
  Windows/macOS/ChromeOS Chrome and Edge) or explains *Share → Add to Home Screen* (iPhone/iPad). "Not now"
  is saved in that browser's localStorage (`adms.pwa.install.declined`) and it never asks again.
- **Share photos and documents outside ADMS.** Every photo, video, voice note and document in chat has
  *Share…*: the device share sheet (Teams, Outlook, WhatsApp…), *post to a Teams channel*, *Open in Teams*,
  copy link, email, download. Links are signed, need no login, and expire after 7 days.
- **Automation sender.** Starting or continuing an automation asks for From name, From email and Reply-to.
  The same rules as campaigns apply (configured address or a verified sender domain). The choice is saved on the
  automation and used for all its emails.

## Configuration (all optional)

| Variable | Purpose |
| --- | --- |
| `PUBLIC_API_URL` | Public HTTPS address of ADMS, e.g. `https://adms.aithent.com/adms`. Used in share links and Teams cards. **Set it in production** so links work outside the office network. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Web Push keys. If unset, a pair is generated on first use and stored in `app_settings`. Keep them stable: changing them makes every device re-subscribe on its next start. |
| `VAPID_SUBJECT` | Contact for push services, e.g. `mailto:it@aithent.com`. |
| `CHAT_SHARE_LINK_TTL` | Share link lifetime, default `7d`. |
| `PUSH_REPLY_TOKEN_TTL` | How long a notification's Reply works, default `3d`. |
| `CHAT_SHARE_WEBHOOK_ANY_HOST` | `true` allows webhook URLs outside Microsoft hosts (testing only). |

New tables (created on boot): `app_settings`, `push_subscriptions`, `chat_share_targets`; new columns
`automations.from_name / from_email / reply_to`. New dependency: `web-push`.

## Adding a Teams channel (administrators)

1. In Teams, open the channel → **⋯ → Workflows → "Post to a channel when a webhook request is received"**.
2. Finish the wizard and copy the URL it shows.
3. In ADMS, open *Share…* on any chat file → **Teams channel → Add a Teams channel**, give it a name, paste the URL.

## Platform notes

- HTTPS is required (already the case). The service worker is served from `/adms/sw.js`; make sure the web
  server does not cache `sw.js` for long (`Cache-Control: no-cache` is ideal).
- **iPhone / iPad:** notifications only work after *Add to Home Screen* (iOS 16.4+), opened from the Home Screen.
- **Desktop:** the browser must be running (Chrome/Edge keep running in the background by default on Windows).
  macOS needs notifications allowed for the browser in System Settings.
- Inline typing inside the system notification is not offered by current browsers; *Reply* opens the quick
  reply screen instead. The in-app toast and bell panel reply in place.
