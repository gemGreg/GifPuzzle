# GifPuzzle — TODO

## Your Tasks
- [ ] 

## Main
- [x] Finish PC vs mobile GIF search preview quality split (`quality=desktop|mobile` in `frontend/src/api.ts` + `handleKlipyGifs` / `normalizeKlipyItem` in `worker/src/index.ts` — currently `worker/src/index.ts` has the uncommitted `sm.webp` bump). Check what was already implemented in this regards.
- [x] When you enter the game via the Solve this GIF link but the puzzle challange is actually finished, you can actually click improve the solve time. Hide this button if puccle challange is already closed. Cause currently you can improve the score but you will still not be able to update it in leaderboard.
- [ ] After solving GIF, don't resize the final GIF that is displayed. Currently it is scrathed to fill the window. Show it in normal size, just like puzzle size. Some GIFs are glitching for some reason, flickering. Maybe it is due to resizing? Check it.
- [ ] Remove all the buttons instead of "Open New Challenge" button at the end of puzzle solving screen, so player has to Exit the game after solving. This will prevent of having his token timeout next solve. If player click on "Solve This GIF" on the same gif again, and if he already solved this gif challenge, move him to main search window instead. If he clicks on the Active challenge he already solved, just run the puzzle so he can improve the score. Simpler.
- [ ] Trending button is not visible in Vertical Mobile view, and half of a button is vicible in Horisontal view (covered by discors side bar.

## Optional Pre-Launch Backlog
- [ ] Configure Cloudflare Rate Limiting rules on `/api/*` endpoints
- [ ] Restrict CORS `Access-Control-Allow-Origin` from `*` to Discord Activity / app origins
- [ ] Require `/start` record for score anti-cheat validation
- [ ] Clean up duplicate `worker/wrangler.toml` if unused
