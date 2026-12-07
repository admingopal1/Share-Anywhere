# Share Anywhere

**Share Files. Anywhere. Anytime.**

A browser-based peer-to-peer file transfer project.

## Architecture

- Frontend: static HTML, CSS and JavaScript hosted on Vercel.
- File transport: WebRTC DataChannel. File bytes travel directly between browsers when the network allows it; they are not stored on this app's server.
- Signaling: Cloudflare Worker + SQLite-backed Durable Object. It relays temporary WebRTC offer/answer/ICE messages only.
- Pairing rooms expire after 10 minutes.

## Implemented in this repository

- Responsive desktop/mobile UI
- Select or drag-and-drop multiple files
- Six-digit one-time pairing code
- WebSocket signaling through a room Durable Object
- WebRTC offer/answer and ICE exchange
- Chunked file transfer (64 KiB chunks)
- Receiver-side download links and progress indicators

## Important limitations

- The signaling URL is intentionally blank in `config.js` until the Worker is deployed.
- A STUN server is configured. Some strict networks or symmetric NATs may still need a TURN relay; direct connection can fail on those networks.
- The receiver currently buffers each incoming file in browser memory before offering its download. Very large files may exceed available memory.
- This version has not yet been end-to-end tested on two physical devices. Test with small files first.
- Do not share sensitive files until the connection and privacy behavior have been independently tested.

## Deploy the signaling backend (free tier)

1. Create or sign in to a Cloudflare account.
2. Open **Workers & Pages** and choose **Create**.
3. Choose the Git repository deployment option and connect `admingopal1/Share-Anywhere`.
4. Set the project root / working directory to `cloudflare`.
5. If asked for build/deploy commands, use `npm install` and `npm run deploy`. Ensure the `wrangler.toml` in that folder is detected.
6. Keep the account on **Workers Free**. Do not upgrade to Workers Paid or add a paid subscription.
7. Copy the deployed Worker URL and append `/signal` to it.

Then edit `config.js` on GitHub and set:

```js
window.SHARE_SIGNALING_URL = "wss://YOUR-WORKER.workers.dev/signal";
```

Commit the change. Vercel should automatically redeploy the frontend.

## Cost notes

Cloudflare Workers Free currently includes daily usage allowances for Workers and SQLite-backed Durable Objects. If a free allowance is exceeded, free-plan operations are rejected rather than automatically billed as overage. Do not switch to a paid plan. Check current provider limits before public launch.

Vercel Hobby is a separate free hosting plan. Avoid paid add-ons, paid plans, and paid custom domains.

## Test plan

1. Open the Vercel site on a PC and a phone.
2. On the sending device, choose a small test file and create a code.
3. On the receiving device, enter that code.
4. Wait for both devices to show connected.
5. Send a small test file and save it on the receiver.
6. Repeat in the opposite direction.

Project repository: https://github.com/admingopal1/Share-Anywhere
