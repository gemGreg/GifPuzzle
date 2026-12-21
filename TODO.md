# GifPuzzle — TODO

## Your Tasks
- [ ] 

## Main
- [x] Finish PC vs mobile GIF search preview quality split (`quality=desktop|mobile` in `frontend/src/api.ts` + `handleKlipyGifs` / `normalizeKlipyItem` in `worker/src/index.ts` — currently `worker/src/index.ts` has the uncommitted `sm.webp` bump). Check what was already implemented in this regards.
- [x] When you enter the game via the Solve this GIF link but the puzzle challange is actually finished, you can actually click improve the solve time. Hide this button if puccle challange is already closed. Cause currently you can improve the score but you will still not be able to update it in leaderboard.
- [ ] After solving GIF, don't resize the final GIF that is displayed. Currently it is scrathed to fill the window. Show it in normal size, just like puzzle size. Some GIFs are glitching for some reason, flickering. Maybe it is due to resizing? Check it.
- [ ] After I finish solving puzzle and Open challange, then Clicking to improve the score, I have another Open Challange button for some reason. The challange was opened at the first time.
- [ ] I can see that after 3rd time solving the same challenge, Share results button sppears. Change the logic of this button to Do the same message like Open Challenge but of couse without opening new challenge again. All the messages now will look and work the same. Of course if this will be a new token it will probably have to create another czat message.

## Optional Pre-Launch Backlog
- [ ] Configure Cloudflare Rate Limiting rules on `/api/*` endpoints
- [ ] Restrict CORS `Access-Control-Allow-Origin` from `*` to Discord Activity / app origins
- [ ] Require `/start` record for score anti-cheat validation
- [ ] Clean up duplicate `worker/wrangler.toml` if unused
