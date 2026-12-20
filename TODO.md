# GifPuzzle — TODO

## Your Tasks
- [ ] 

## In Progress (Interrupted)
- [ ] Finish PC vs mobile GIF search preview quality split (`quality=desktop|mobile` in `frontend/src/api.ts` + `handleKlipyGifs` / `normalizeKlipyItem` in `worker/src/index.ts` — currently `worker/src/index.ts` has the uncommitted `sm.webp` bump). Check what was already implemented in this regards.
- [ ] When you enter the game via the Solve this GIF link but the puzzle challange is actually finished, you can actually click improve the solve time. Hide this button if puccle challange is already closed. Cause currently you can improve the score but you will still not be able to update it in leaderboard.

## Optional Pre-Launch Backlog
- [ ] Configure Cloudflare Rate Limiting rules on `/api/*` endpoints
- [ ] Restrict CORS `Access-Control-Allow-Origin` from `*` to Discord Activity / app origins
- [ ] Require `/start` record for score anti-cheat validation
- [ ] Clean up duplicate `worker/wrangler.toml` if unused
