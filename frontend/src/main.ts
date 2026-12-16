import './styles.css';
import {
  createPuzzle,
  fetchChannelChallenges,
  fetchPuzzle,
  fetchTrendingGifs,
  getPlayableMediaUrl,
  searchKlipyGifs,
  submitScore,
} from './api';
import { createDemoAnimator } from './demoGifs';
import { initDiscord, sharePuzzleToChat, shareScoreCardImage } from './discord';
import { ClassicGifJigsaw } from './jigsaw';
import type {
  ChannelChallengeItem,
  GifItem,
  PuzzlePayload,
  ScoreEntry,
  UserInfo,
} from './types';

const appEl = document.getElementById('app')!;

let currentUser: UserInfo = {
  id: 'guest',
  username: 'Guest',
  avatarUrl: null,
  isDiscord: false,
};
let currentChannelId: string | null = null;

let activeEngine: ClassicGifJigsaw | null = null;
let timerInterval: number | null = null;
let demoPreviewRaf = 0;
let searchDebounceTimer: number | null = null;

function formatTime(ms: number): string {
  const totalSec = ms / 1000;
  const mins = Math.floor(totalSec / 60);
  const secs = (totalSec % 60).toFixed(1).padStart(4, '0');
  return mins > 0 ? `${mins}:${secs}` : `${secs}s`;
}

function showToast(text: string): void {
  const existing = document.querySelector('.toast');
  if (existing) existing.remove();
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  document.body.appendChild(el);
  window.setTimeout(() => el.remove(), 2600);
}

function cleanupGame(): void {
  if (timerInterval !== null) {
    window.clearInterval(timerInterval);
    timerInterval = null;
  }
  if (activeEngine) {
    activeEngine.destroy();
    activeEngine = null;
  }
}

function cleanupDemoPreviews(): void {
  if (demoPreviewRaf) {
    cancelAnimationFrame(demoPreviewRaf);
    demoPreviewRaf = 0;
  }
  if (searchDebounceTimer !== null) {
    window.clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
  }
}

function renderUserPill(): string {
  const avatar = currentUser.avatarUrl
    ? `<img src="${currentUser.avatarUrl}" alt="" />`
    : '';
  return `<div class="user-pill">${avatar}<span>${escapeHtml(currentUser.username)}</span></div>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function createThumbElement(
  previewUrl: string,
  demoUpdaters: Array<(t: number) => void>,
  width = 300,
  height = 225
): HTMLElement {
  if (previewUrl.startsWith('demo://')) {
    const animator = createDemoAnimator(previewUrl, width, height);
    demoUpdaters.push(animator.update);
    return animator.canvas;
  }
  const video = document.createElement('video');
  video.src = getPlayableMediaUrl(previewUrl);
  video.autoplay = true;
  video.loop = true;
  video.muted = true;
  video.playsInline = true;
  return video;
}

async function renderPickerScreen(initialQuery = ''): Promise<void> {
  cleanupGame();
  cleanupDemoPreviews();

  appEl.innerHTML = `
    <div class="screen">
      <header class="topbar">
        <div class="topbar-left">
          <div class="brand">🧩 GIF Puzzle <span class="badge">24 pcs • Classic</span></div>
        </div>
        <div class="topbar-right">
          ${renderUserPill()}
        </div>
      </header>

      <div class="picker-controls">
        <form class="search-form" id="searchForm">
          <input
            class="text-input"
            id="searchInput"
            type="text"
            placeholder="Search Klipy GIFs (e.g., cat, dance, fail)..."
            value="${escapeHtml(initialQuery)}"
          />
          <button class="btn btn-primary" type="submit">Search</button>
          <button class="btn" type="button" id="trendingBtn">Trending</button>
        </form>
      </div>

      <div id="bannerSlot"></div>
      <div class="gif-grid-wrap">
        <section id="challengesSection" style="display:none;">
          <h3 class="section-heading">🏆 Active Challenges in This Channel</h3>
          <div class="challenges-strip" id="challengesStrip"></div>
        </section>

        <section>
          <h3 class="section-heading" id="gifSectionHeading">🎬 Start a New Puzzle</h3>
          <div class="gif-grid" id="gifGrid">
            <div class="empty-state">Loading GIFs...</div>
          </div>
        </section>
      </div>
    </div>
  `;

  const searchForm = document.getElementById('searchForm') as HTMLFormElement;
  const searchInput = document.getElementById('searchInput') as HTMLInputElement;
  const trendingBtn = document.getElementById('trendingBtn') as HTMLButtonElement;
  const gifSectionHeading = document.getElementById('gifSectionHeading')!;

  const demoUpdaters: Array<(t: number) => void> = [];

  const startDemoLoop = () => {
    cleanupDemoPreviews();
    if (demoUpdaters.length === 0) return;
    const animateDemos = () => {
      const t = performance.now() / 1000;
      for (const fn of demoUpdaters) fn(t);
      demoPreviewRaf = requestAnimationFrame(animateDemos);
    };
    demoPreviewRaf = requestAnimationFrame(animateDemos);
  };

  const loadChallenges = async () => {
    const challenges = await fetchChannelChallenges(currentChannelId);
    const section = document.getElementById('challengesSection');
    const strip = document.getElementById('challengesStrip');
    if (!section || !strip) return;

    if (challenges.length === 0) {
      section.style.display = 'none';
      return;
    }

    section.style.display = 'block';
    strip.innerHTML = '';
    for (const ch of challenges) {
      strip.appendChild(renderChallengeCard(ch, demoUpdaters));
    }
    startDemoLoop();
  };

  let latestSearchId = 0;

  const loadGifs = async (query: string) => {
    const requestId = ++latestSearchId;
    const grid = document.getElementById('gifGrid');
    const bannerSlot = document.getElementById('bannerSlot');
    if (!grid || !bannerSlot) return;

    grid.innerHTML = '<div class="empty-state">Searching Klipy...</div>';
    gifSectionHeading.textContent = query.trim()
      ? `🔍 Results for "${query.trim()}"`
      : '🎬 Start a New Puzzle';

    const res = query.trim()
      ? await searchKlipyGifs(query, currentUser.id)
      : await fetchTrendingGifs(currentUser.id);

    // Ignore stale responses if the user already typed something newer
    if (requestId !== latestSearchId) return;

    if (!res.configured) {
      bannerSlot.innerHTML = `
        <div class="banner">
          Klipy API key is not configured yet — showing built-in animated demo puzzles.
        </div>
      `;
    } else {
      bannerSlot.innerHTML = '';
    }

    renderGifCards(res.items, demoUpdaters);
    startDemoLoop();
  };

  searchInput.addEventListener('input', () => {
    if (searchDebounceTimer !== null) {
      window.clearTimeout(searchDebounceTimer);
    }
    const query = searchInput.value;
    searchDebounceTimer = window.setTimeout(() => {
      searchDebounceTimer = null;
      void loadGifs(query);
    }, 300);
  });

  searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (searchDebounceTimer !== null) {
      window.clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    void loadGifs(searchInput.value);
  });

  trendingBtn.addEventListener('click', () => {
    if (searchDebounceTimer !== null) {
      window.clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    searchInput.value = '';
    void loadGifs('');
  });

  await Promise.all([loadChallenges(), loadGifs(initialQuery)]);
}

function renderChallengeCard(
  ch: ChannelChallengeItem,
  demoUpdaters: Array<(t: number) => void>
): HTMLElement {
  const card = document.createElement('div');
  card.className = 'challenge-card';

  const thumb = document.createElement('div');
  thumb.className = 'challenge-thumb';
  thumb.appendChild(createThumbElement(ch.previewUrl, demoUpdaters, 136, 104));

  const bestText =
    ch.bestTimeMs !== null && ch.bestUsername
      ? `🥇 ${formatTime(ch.bestTimeMs)} • ${ch.bestUsername}`
      : 'Be the first to solve!';
  const countText =
    ch.playerCount === 1
      ? '1 player solved'
      : `${ch.playerCount} players solved`;

  const meta = document.createElement('div');
  meta.className = 'challenge-meta';
  meta.innerHTML = `
    <div class="challenge-title">${escapeHtml(ch.title)}</div>
    <div class="challenge-stat">${escapeHtml(bestText)}</div>
    <div class="challenge-sub">${escapeHtml(countText)}</div>
  `;

  card.appendChild(thumb);
  card.appendChild(meta);

  card.addEventListener('click', async () => {
    card.style.opacity = '0.6';
    const payload = await fetchPuzzle(ch.id);
    if (payload) {
      renderGameScreen(payload, true);
    } else {
      showToast('Could not load challenge.');
      card.style.opacity = '1';
    }
  });

  return card;
}

function renderGifCards(
  items: GifItem[],
  demoUpdaters: Array<(t: number) => void>
): void {
  const grid = document.getElementById('gifGrid')!;
  if (items.length === 0) {
    grid.innerHTML = '<div class="empty-state">No GIFs found. Try another search!</div>';
    return;
  }

  grid.innerHTML = '';

  for (const gif of items) {
    const card = document.createElement('div');
    card.className = 'gif-card';

    card.appendChild(createThumbElement(gif.previewUrl, demoUpdaters));

    const label = document.createElement('div');
    label.className = 'gif-card-label';
    label.textContent = gif.title;
    card.appendChild(label);

    card.addEventListener('click', async () => {
      card.style.opacity = '0.6';
      const payload = await createPuzzle(gif, currentUser, currentChannelId);
      renderGameScreen(payload, false);
    });

    grid.appendChild(card);
  }
}

function renderGameScreen(payload: PuzzlePayload, isJoinedChallenge: boolean): void {
  cleanupGame();
  cleanupDemoPreviews();

  const { puzzle, scores } = payload;
  const topScore = scores[0] ?? null;
  let ghostEnabled = false;
  let soundEnabled = true;

  const targetPillHtml = topScore
    ? `<div class="stat-pill" title="Fastest solve on this GIF">🏆 ${formatTime(
        topScore.timeMs
      )} (${escapeHtml(topScore.username)})</div>`
    : '';

  const challengeBtnHtml = isJoinedChallenge
    ? ''
    : '<button class="btn btn-primary" id="shareBtn">🏆 Challenge</button>';

  appEl.innerHTML = `
    <div class="screen">
      <header class="topbar">
        <div class="topbar-left">
          <button class="btn" id="backBtn">← New GIF</button>
          <span class="puzzle-title" title="${escapeHtml(puzzle.title)}">${escapeHtml(
    puzzle.title
  )}</span>
        </div>

        <div class="topbar-center">
          <div class="stat-pill">⏱️ <span id="timerText">00.0s</span></div>
          <div class="stat-pill">🧩 <span id="progressText">1 / 24</span></div>
          ${targetPillHtml}
        </div>

        <div class="topbar-right">
          <button class="btn" id="ghostBtn" title="Show full GIF preview">Preview</button>
          <button class="btn btn-active" id="soundBtn" title="Toggle snap sound">🔊</button>
          ${challengeBtnHtml}
        </div>
      </header>

      <div class="board-shell">
        <main class="board-stage" id="boardStage">
          <canvas class="board-canvas" id="boardCanvas"></canvas>
        </main>
      </div>
    </div>
  `;

  const canvas = document.getElementById('boardCanvas') as HTMLCanvasElement;
  const timerText = document.getElementById('timerText')!;
  const progressText = document.getElementById('progressText')!;
  const ghostBtn = document.getElementById('ghostBtn')!;
  const soundBtn = document.getElementById('soundBtn')!;
  const shareBtn = document.getElementById('shareBtn');
  const backBtn = document.getElementById('backBtn')!;

  const mediaSrc = getPlayableMediaUrl(puzzle.mediaUrl);

  activeEngine = new ClassicGifJigsaw(canvas, puzzle, mediaSrc, {
    onProgress: (largestGroup, totalPieces, groupCount) => {
      progressText.textContent = `${largestGroup} / ${totalPieces} (${groupCount} groups)`;
    },
    onPreviewChange: (showing) => {
      ghostEnabled = showing;
      ghostBtn.classList.toggle('btn-active', showing);
    },
    onSolved: async (elapsedMs) => {
      if (timerInterval !== null) {
        window.clearInterval(timerInterval);
        timerInterval = null;
      }
      timerText.textContent = formatTime(elapsedMs);
      const result = await submitScore(puzzle.id, currentUser, elapsedMs);
      showVictoryModal(
        payload,
        elapsedMs,
        result.scores,
        result.rank,
        result.isPersonalBest,
        isJoinedChallenge
      );
    },
    onError: (msg) => {
      showToast(msg);
    },
  });

  timerInterval = window.setInterval(() => {
    if (activeEngine) {
      timerText.textContent = formatTime(activeEngine.getElapsedMs());
    }
  }, 100);

  ghostBtn.addEventListener('click', () => {
    activeEngine?.setShowGhost(!ghostEnabled);
  });

  soundBtn.addEventListener('click', () => {
    soundEnabled = !soundEnabled;
    activeEngine?.setSoundEnabled(soundEnabled);
    soundBtn.textContent = soundEnabled ? '🔊' : '🔇';
    soundBtn.classList.toggle('btn-active', soundEnabled);
  });

  if (shareBtn) {
    shareBtn.addEventListener('click', async () => {
      const res = await sharePuzzleToChat({
        puzzleId: puzzle.id,
        title: puzzle.title,
        scores: payload.scores,
      });
      showToast(
        res.method === 'discord'
          ? 'Challenge link opened for Discord chat!'
          : 'Challenge link copied to clipboard!'
      );
    });
  }

  backBtn.addEventListener('click', () => {
    void renderPickerScreen();
  });
}

async function renderScoreCardPng(
  title: string,
  scores: ScoreEntry[],
  media: CanvasImageSource | null
): Promise<Blob | null> {
  const w = 640;
  const h = 360;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) return null;

  // Discord dark gradient card
  const bg = ctx.createLinearGradient(0, 0, w, h);
  bg.addColorStop(0, '#1e1f22');
  bg.addColorStop(1, '#262340');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  // Left: GIF thumbnail frame
  const thumbX = 28;
  const thumbY = 34;
  const thumbW = 246;
  const thumbH = 246;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(thumbX, thumbY, thumbW, thumbH, 16);
  ctx.clip();
  ctx.fillStyle = '#111214';
  ctx.fillRect(thumbX, thumbY, thumbW, thumbH);
  if (media) {
    ctx.drawImage(media, thumbX, thumbY, thumbW, thumbH);
  }
  ctx.restore();

  ctx.strokeStyle = '#57f287';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.roundRect(thumbX, thumbY, thumbW, thumbH, 16);
  ctx.stroke();

  // Caption under thumbnail
  ctx.fillStyle = '#b5bac1';
  ctx.font = '600 14px "Segoe UI", system-ui, sans-serif';
  const shortTitle = title.length > 26 ? `${title.slice(0, 25)}…` : title;
  ctx.fillText(shortTitle, thumbX, thumbY + thumbH + 26);

  // Right: Title & Live Ranking
  const rx = 304;
  ctx.fillStyle = '#ffffff';
  ctx.font = '800 24px "Segoe UI", system-ui, sans-serif';
  ctx.fillText('🧩 GIF Puzzle (24 pcs)', rx, 62);

  ctx.fillStyle = '#aeb7ff';
  ctx.font = '600 14px "Segoe UI", system-ui, sans-serif';
  ctx.fillText('LEADERBOARD', rx, 92);

  const medals = ['🥇', '🥈', '🥉'];
  const top = scores.slice(0, 5);
  top.forEach((s, idx) => {
    const y = 114 + idx * 42;
    ctx.fillStyle = idx === 0 ? 'rgba(88, 101, 242, 0.28)' : 'rgba(255, 255, 255, 0.06)';
    ctx.beginPath();
    ctx.roundRect(rx, y, 308, 34, 8);
    ctx.fill();

    ctx.fillStyle = '#f2f3f5';
    ctx.font = '600 15px "Segoe UI", system-ui, sans-serif';
    const label = `${medals[idx] ?? `#${idx + 1}`} ${s.username.slice(0, 16)}`;
    ctx.fillText(label, rx + 12, y + 22);

    ctx.fillStyle = '#57f287';
    ctx.font = '700 15px "Segoe UI", system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(formatTime(s.timeMs), rx + 296, y + 22);
    ctx.textAlign = 'left';
  });

  return new Promise((resolve) => c.toBlob((blob) => resolve(blob), 'image/png'));
}

function showVictoryModal(
  payload: PuzzlePayload,
  elapsedMs: number,
  scores: ScoreEntry[],
  rank: number,
  isPersonalBest: boolean,
  isJoinedChallenge: boolean
): void {
  const stage = document.getElementById('boardStage');
  if (!stage) return;

  const formatted = formatTime(elapsedMs);
  const medals = ['🥇', '🥈', '🥉'];

  const rowsHtml =
    scores.length === 0
      ? '<div class="empty-state" style="padding:12px;">You are the first to solve this GIF!</div>'
      : scores
          .map((s, idx) => {
            const medal = medals[idx] ?? `#${idx + 1}`;
            const isMe = s.userId === currentUser.id;
            return `
              <div class="leaderboard-row ${isMe ? 'me' : ''}">
                <div class="leaderboard-left">
                  <span>${medal}</span>
                  <span>${escapeHtml(s.username)}</span>
                </div>
                <span class="leaderboard-time">${formatTime(s.timeMs)}</span>
              </div>
            `;
          })
          .join('');

  const shareLabel =
    scores.length > 1 ? '🏆 Share Ranking in Chat' : '🏆 Open Challenge in Chat';

  const modal = document.createElement('div');
  modal.className = 'modal-backdrop';
  modal.innerHTML = `
    <div class="modal-card">
      <div class="modal-header">
        <div class="modal-thumb" id="victoryThumb"></div>
        <div class="modal-header-info">
          <h2>🎉 Solved!</h2>
          <div class="solve-time-big">${formatted}</div>
          <div style="font-size:12px;color:var(--text-muted);margin-top:3px;">
            ${isPersonalBest ? 'New Personal Best • ' : ''}Rank #${rank || 1} of ${
    scores.length || 1
  }
          </div>
        </div>
      </div>

      <div class="leaderboard">${rowsHtml}</div>

      <div class="modal-actions">
        <button class="btn btn-primary" id="victoryShareBtn" style="flex:1 1 100%;">${shareLabel}</button>
        <button class="btn" id="shareCardImgBtn" style="flex:1 1 100%;">🖼️ Share GIF Thumbnail + Ranking</button>
        <button class="btn" id="replayBtn">Play Again</button>
        <button class="btn" id="newGifBtn">New GIF</button>
      </div>
    </div>
  `;

  const thumbSlot = modal.querySelector('#victoryThumb')!;
  const demoUpdaters: Array<(t: number) => void> = [];
  thumbSlot.appendChild(createThumbElement(payload.puzzle.previewUrl, demoUpdaters, 192, 148));
  if (demoUpdaters.length > 0) {
    const loop = () => {
      const t = performance.now() / 1000;
      for (const fn of demoUpdaters) fn(t);
      demoPreviewRaf = requestAnimationFrame(loop);
    };
    demoPreviewRaf = requestAnimationFrame(loop);
  }

  stage.appendChild(modal);

  modal.querySelector('#victoryShareBtn')!.addEventListener('click', async () => {
    const res = await sharePuzzleToChat({
      puzzleId: payload.puzzle.id,
      title: payload.puzzle.title,
      timeFormatted: formatted,
      scores,
    });
    showToast(
      res.method === 'discord'
        ? 'Challenge & ranking sent to Discord chat!'
        : 'Challenge & ranking copied to clipboard!'
    );
  });

  modal.querySelector('#shareCardImgBtn')!.addEventListener('click', async () => {
    const btn = modal.querySelector('#shareCardImgBtn') as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = 'Generating card...';
    const media = activeEngine?.getCurrentMediaSource() ?? null;
    const blob = await renderScoreCardPng(payload.puzzle.title, scores, media);
    btn.disabled = false;
    btn.textContent = '🖼️ Share GIF Thumbnail + Ranking';
    if (!blob) {
      showToast('Could not generate score card.');
      return;
    }
    const res = await shareScoreCardImage(blob);
    if (res.shared) {
      showToast(
        res.method === 'discord'
          ? 'Score card opened in Discord share dialog!'
          : 'Score card PNG downloaded!'
      );
    } else {
      showToast('Could not upload score card to Discord.');
    }
  });

  modal.querySelector('#replayBtn')!.addEventListener('click', () => {
    renderGameScreen({ puzzle: payload.puzzle, scores }, isJoinedChallenge);
  });

  modal.querySelector('#newGifBtn')!.addEventListener('click', () => {
    void renderPickerScreen();
  });
}

async function bootstrap(): Promise<void> {
  appEl.innerHTML = '<div class="empty-state">Connecting to Discord...</div>';

  try {
    const { user, channelId, initialPuzzleId } = await initDiscord();
    currentUser = user;
    currentChannelId = channelId;

    if (initialPuzzleId) {
      const payload = await fetchPuzzle(initialPuzzleId);
      if (payload) {
        renderGameScreen(payload, true);
        return;
      }
      showToast('Shared puzzle not found — pick a GIF to start a new one!');
    }

    await renderPickerScreen();
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Initialization error';
    appEl.innerHTML = `<div class="empty-state">Failed to start: ${escapeHtml(msg)}</div>`;
  }
}

void bootstrap();
