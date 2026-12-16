# GifPuzzle — 24-Piece Discord GIF Jigsaw Activity

A classic **24-piece** animated GIF jigsaw puzzle built as a **Discord Activity** (Embedded App SDK), powered by **Klipy** for GIF search and hosted on **Cloudflare Pages + Workers + D1**.

## Features
- **Classic 24-piece jigsaw:** `6×4` for landscape/square GIFs and `4×6` for portrait GIFs.
- **No rotation, no flipping:** Pure drag-and-drop with classic free-form group snapping anywhere on the board.
- **Synchronized animated pieces:** Slices the playing MP4/WebM loop live at 60 FPS on HTML5 Canvas so every piece stays in sync.
- **Klipy GIF Search:** Search and browse trending GIFs via Klipy's API (includes built-in animated demo puzzles if no API key is configured yet).
- **Shared Puzzles & Leaderboards:** Every puzzle gets a unique ID + deterministic shuffle seed so friends solve the exact same cut and compete on solve time.
- **Works in Discord & Browser:** Uses `@discord/embedded-app-sdk` inside Discord and automatically falls back to a local guest user when opened directly in a normal browser.

---

## Project Structure
```text
GifPuzzle/
├── frontend/          # Vite + TypeScript + HTML5 Canvas + Discord Embedded App SDK
└── worker/            # Cloudflare Worker + D1 (Discord OAuth, Klipy proxy, puzzles & scores)
```

---

## Prerequisites
- **Node.js 20+** (includes `npm`)
- A **Klipy** account & App Key
- A **Discord Application** (from the [Discord Developer Portal](https://discord.com/developers/applications))
- A free **Cloudflare** account (for hosting on Pages + Workers + D1)

---

## 1. Local Setup

### Backend (`worker/`)
```powershell
cd worker
npm install
Copy-Item .dev.vars.example .dev.vars
```
Edit `worker/.dev.vars` and fill in your `KLIPY_APP_KEY`, `DISCORD_CLIENT_ID`, and `DISCORD_CLIENT_SECRET`.

Initialize the local D1 SQLite database and start the worker:
```powershell
npm run db:init:local
npm run dev
```
The worker runs on `http://127.0.0.1:8787`.

### Frontend (`frontend/`)
In a second terminal:
```powershell
cd frontend
npm install
Copy-Item .env.example .env
```
Edit `frontend/.env` and set `VITE_DISCORD_CLIENT_ID`.

Start the Vite dev server:
```powershell
npm run dev
```
Open `http://localhost:5173` in your browser to play immediately (even without Discord).

---

## 2. Testing Inside Discord (Local Tunnel)
1. Install `cloudflared` and expose the Vite dev server:
   ```powershell
   cloudflared tunnel --url http://localhost:5173
   ```
2. In the **Discord Developer Portal** → your App → **Activities**:
   - Enable **Activities**.
   - Under **URL Mappings**, map `/` to your `trycloudflare.com` tunnel URL (without `https://`).
   - Under **OAuth2**, add a redirect URL (`https://127.0.0.1` is fine for Activities).
3. Enable **Developer Mode** in Discord (`User Settings → Advanced`), join a voice channel or text channel in your test server, click the **Activities (Rocket)** icon, and launch your app!

---

## 3. Deploying to Cloudflare (Free Tier)

### Create & Initialize Production D1 Database
```powershell
cd worker
npx wrangler d1 create gifpuzzle-db
```
Copy the printed `database_id` into `worker/wrangler.toml`, then run:
```powershell
npm run db:init:remote
npx wrangler secret put DISCORD_CLIENT_ID
npx wrangler secret put DISCORD_CLIENT_SECRET
npx wrangler secret put KLIPY_APP_KEY
npm run deploy
```

### Deploy Frontend to Cloudflare Pages
1. Build `frontend/`:
   ```powershell
   cd frontend
   npm run build
   ```
2. Deploy `frontend/dist` to **Cloudflare Pages** (either via Git integration or `npx wrangler pages deploy dist`).
3. In the **Discord Developer Portal → Activities → URL Mappings**:
   - Map `/` → your Cloudflare Pages domain (`your-app.pages.dev`)
   - Map `/api` → your Cloudflare Worker domain (`gifpuzzle-worker.<your-subdomain>.workers.dev`)
