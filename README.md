# GIF Puzzle — Discord Animated Jigsaw Activity

A classic **24-piece**, **48-piece**, or Tetris-style **blocks** animated GIF jigsaw puzzle built as a **Discord Activity** + companion **Discord Bot**, powered by **Klipy** for live GIF search and hosted as a single unified **Cloudflare Worker (with Static Assets + D1)**.

## Features
- **Classic organic jigsaw shapes:** Irregular jittered contours, smooth Catmull-Rom interlocking tabs, and rounded outer corners — **24 pcs** (`6×4` / `4×6`) or **48 pcs** (`8×6` / `6×8`), no rotation and no flipping.
- **`blocks` mode (Tetris-style):**
  - 24 organic pieces (`6×4` landscape / `4×6` portrait) spawned one by one at the top with a random 90° rotation (`0°`, `90°`, `180°`, `270°`).
  - Smart spawning picks bottom-edge pieces for empty columns or the next piece above any valid, unbroken column stack.
  - Smooth step-by-step horizontal movement (`◀` / `▶`) and 90° rotation (`↻`) via a compact control bar below the board (plus keyboard controls), with tap/click on the active piece or the blue `↓` landing slot to drop.
  - Matching adjacent pieces merge seamlessly; completed rows are evaluated as a whole — misplaced pieces (along with any connected group) return to the pool, remaining pieces above drop down with gravity, and if no matching pieces remain in the pool, all incorrect pieces on the board are cleared automatically.
  - Fixed, non-zoomable playfield with continuous solve-time tracking and `(blocks)` labeling on `@silent` Discord challenge cards.
- **Live synchronized animation & crisp static images:** Slices playing MP4/WebM/GIF/WebP loops at 60 FPS (including a pure-JS GIF89a frame decoder fallback for iOS WebViews) as well as static photos/images on HTML5 Canvas with high-DPI touch & mouse dragging and classic free-form group snapping.
- **3–2–1–GO countdown:** Full-screen countdown before pieces unlock and the timer starts.
- **Klipy live GIF search:** Search-as-you-type with relevance filtering, pagination, and a 2-column mobile grid.
- **"Create puzzle from this GIF" Message Action:** Right-click (or long-press) any Discord message → **Apps → Create puzzle from this GIF** to turn an uploaded image or GIF (`.jpg`, `.jpeg`, `.png`, `.webp`, `.avif`, `.bmp`, `.gif`), sticker, or link (Tenor, Giphy, Klipy, Imgur, direct image/GIF URL) into a `24 pcs`, `48 pcs`, or `blocks` channel challenge (or receive a private ephemeral notice if the message contains no image or GIF).
- **24-hour Channel Challenges & Wordle-style Silent Scoreboard:**
  - **Silent launch (`APP_HANDLER`):** Opening GIF Puzzle launches the Activity silently (`LAUNCH_ACTIVITY`, callback type `12`) without spamming chat.
  - **On-demand `@silent` challenge card:** Nothing is posted to chat until a player solves a puzzle and clicks **🏆 Open Challenge in Chat**, which posts a single `@silent` (`SUPPRESS_NOTIFICATIONS`) embed with the image/GIF thumbnail, Top 5 leaderboard, and a clickable **Play now!** button — working both with the Bot installed and in User-Installed servers/DMs via 15-minute Interaction Webhooks.
  - When new players solve or improve their score, the scoreboard message updates in place (or reposts `@silent` at the bottom if ≥10 newer messages have appeared in bot-enabled channels).
  - Returning players jump straight to their completed puzzle + ranking.
  - Challenge authors can end their own challenge early (with a confirmation dialog).
- **Security:** HMAC-SHA256 signed Discord session tokens, Ed25519 signature verification on Discord interactions, server-side solve-time verification, and SSRF-safe HTTPS media proxy with Discord CDN attachment URL refresh.

---

## Project Structure
```text
GifPuzzle/
├── wrangler.toml           # Unified Cloudflare Worker + Static Assets + D1 config
├── assets/logo.jpg         # App icon for Discord Developer Portal
├── frontend/               # Vite + TypeScript + HTML5 Canvas + Discord Embedded App SDK
│   └── public/
│       ├── terms.html      # Hosted at /terms.html
│       └── privacy.html    # Hosted at /privacy.html
└── worker/                 # Cloudflare Worker API, D1 persistence, Klipy proxy & Bot interactions
```

---

## Deployment (Cloudflare Workers Git Builds)
1. **Build settings** (`Settings → Builds`):
   - **Root directory:** `/`
   - **Build command:** `npm --prefix frontend ci && npm --prefix frontend run build`
   - **Deploy command:** `npx wrangler deploy`
   - **Build variable:** `VITE_DISCORD_CLIENT_ID`
2. **Runtime Secrets** (`Settings → Runtime variables and secrets`):
   - `DISCORD_CLIENT_ID`
   - `DISCORD_CLIENT_SECRET`
   - `DISCORD_BOT_TOKEN`
   - `DISCORD_PUBLIC_KEY`
   - `KLIPY_APP_KEY`
3. **Database Binding:** Attach your D1 database (`gifpuzzle-db`) as `DB` (tables auto-initialize on first request).
4. **Discord Developer Portal:**
   - **General Information:** Set `Interactions Endpoint URL` to `https://<your-worker>.workers.dev/api/interactions`, `Terms of Service URL` to `/terms.html`, and `Privacy Policy URL` to `/privacy.html`.
   - **Activities → Settings:** Enable Activities (Web, iOS, Android).
   - **Activities → URL Mappings:** Map `/` → `<your-worker>.workers.dev` (without `https://`).
   - **OAuth2 → Redirects:** Add `https://127.0.0.1`.
   - **Installation:**
     - Check **User Install** (scope `applications.commands`) so players can launch GIF Puzzle silently and post `@silent` challenges even in servers/DMs without the bot installed.
     - Check **Guild Install** (scopes `applications.commands` + `bot`; Permissions `Send Messages`, `Embed Links`, `Read Message History`) for 24-hour persistent scoreboard edits.
   - **Entry Point Sync:** Automatically switches the global `PRIMARY_ENTRY_POINT` command to `APP_HANDLER` (`handler: 1`) on first login, or immediately by visiting `https://<your-worker>.workers.dev/api/health?sync=1`.
