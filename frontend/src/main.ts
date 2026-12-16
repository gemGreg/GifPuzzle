import './styles.css';
import {
  createPuzzle,
  fetchPuzzle,
  fetchTrendingGifs,
  getPlayableMediaUrl,
  searchKlipyGifs,
  submitScore,
} from './api';
import { createDemoAnimator } from './demoGifs';
import { initDiscord, sharePuzzleToChat } from './discord';
import { ClassicGifJigsaw } from './jigsaw';
import type { GifItem, PuzzlePayload, ScoreEntry, UserInfo } from './types';

const appEl = document.getElementById('app')!;

let currentUser: UserInfo = {
  id: 'guest',
  username: 'Guest',
  avatarUrl: null,
  isDiscord: false,
};

let activeEngine: ClassicGifJigsaw | null = null;
let timerInterval: number | null = null;
let demoPreviewRaf = 0;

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

async function renderPickerScreen(initialQuery = ''): Promise<void> {
  cleanupGame();
  cleanupDemoPreviews();

  appEl.innerHTML = `
    <div class="screen">
      <header class="topbar">
        <div class="topbar-left">
          <div class="brand">🧩 GifPuzzle <span class="badge">24 pcs • Classic</span></div>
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

        <form style="display:flex;gap:8px;" id="joinForm">
          <input
            class="text-input"
            id="joinInput"
            type="text"
            placeholder="Puzzle code..."
            style="width:140px;"
          />
          <button class="btn" type="submit">Join</button>
        </form>
      </div>

      <div id="bannerSlot"></div>
      <div class="gif-grid-wrap">
        <div class="gif-grid" id="gifGrid">
          <div class="empty-state">Loading GIFs...</div>
        </div>
      </div>
    </div>
  `;

  const searchForm = document.getElementById('searchForm') as HTMLFormElement;
  const searchInput = document.getElementById('searchInput') as HTMLInputElement;
  const trendingBtn = document.getElementById('trendingBtn') as HTMLButtonElement;
  const joinForm = document.getElementById('joinForm') as HTMLFormElement;
  const joinInput = document.getElementById('joinInput') as HTMLInputElement;

  const loadGifs = async (query: string) => {
    cleanupDemoPreviews();
    const grid = document.getElementById('gifGrid')!;
    const bannerSlot = document.getElementById('bannerSlot')!;
    grid.innerHTML = '<div class="empty-state">Searching Klipy...</div>';

    const res = query.trim()
      ? await searchKlipyGifs(query, currentUser.id)
      : await fetchTrendingGifs(currentUser.id);

    if (!res.configured) {
      bannerSlot.innerHTML = `
        <div class="banner">
          Klipy API key is not configured yet — showing built-in animated demo puzzles.
          Add <code>KLIPY_APP_KEY</code> in <code>worker/.dev.vars</code> to enable live Klipy GIF search.
        </div>
      `;
    } else {
      bannerSlot.innerHTML = '';
    }

    renderGifCards(res.items);
  };

  searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    void loadGifs(searchInput.value);
  });

  trendingBtn.addEventListener('click', () => {
    searchInput.value = '';
    void loadGifs('');
  });

  joinForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = joinInput.value.trim();
    if (!code) return;
    const payload = await fetchPuzzle(code);
    if (!payload) {
      showToast('Puzzle not found. Check the code and try again.');
      return;
    }
    renderGameScreen(payload);
  });

  await loadGifs(initialQuery);
}

function renderGifCards(items: GifItem[]): void {
  const grid = document.getElementById('gifGrid')!;
  if (items.length === 0) {
    grid.innerHTML = '<div class="empty-state">No GIFs found. Try another search!</div>';
    return;
  }

  grid.innerHTML = '';
  const demoUpdaters: Array<(t: number) => void> = [];

  for (const gif of items) {
    const card = document.createElement('div');
    card.className = 'gif-card';

    if (gif.previewUrl.startsWith('demo://')) {
      const animator = createDemoAnimator(gif.previewUrl, 300, 225);
      card.appendChild(animator.canvas);
      demoUpdaters.push(animator.update);
    } else {
      const video = document.createElement('video');
      video.src = getPlayableMediaUrl(gif.previewUrl);
      video.autoplay = true;
      video.loop = true;
      video.muted = true;
      video.playsInline = true;
      card.appendChild(video);
    }

    const label = document.createElement('div');
    label.className = 'gif-card-label';
    label.textContent = gif.title;
    card.appendChild(label);

    card.addEventListener('click', async () => {
      card.style.opacity = '0.6';
      const payload = await createPuzzle(gif, currentUser);
      renderGameScreen(payload);
    });

    grid.appendChild(card);
  }

  if (demoUpdaters.length > 0) {
    const animateDemos = () => {
      const t = performance.now() / 1000;
      for (const fn of demoUpdaters) fn(t);
      demoPreviewRaf = requestAnimationFrame(animateDemos);
    };
    demoPreviewRaf = requestAnimationFrame(animateDemos);
  }
}

function renderGameScreen(payload: PuzzlePayload): void {
  cleanupGame();
  cleanupDemoPreviews();

  const { puzzle } = payload;
  let ghostEnabled = false;
  let soundEnabled = true;

  appEl.innerHTML = `
    <div class="screen">
      <header class="topbar">
        <div class="topbar-left">
          <button class="btn" id="backBtn">← GIFs</button>
          <span class="puzzle-title" title="${escapeHtml(puzzle.title)}">${escapeHtml(
    puzzle.title
  )}</span>
        </div>

        <div class="topbar-center">
          <div class="stat-pill">⏱️ <span id="timerText">00.0s</span></div>
          <div class="stat-pill">🧩 <span id="progressText">1 / 24</span></div>
        </div>

        <div class="topbar-right">
          <button class="btn" id="ghostBtn" title="Toggle faint guide">Preview</button>
          <button class="btn" id="tidyBtn" title="Move loose pieces to edges">Tidy</button>
          <button class="btn btn-active" id="soundBtn" title="Toggle snap sound">🔊</button>
          <button class="btn btn-primary" id="shareBtn">Share</button>
        </div>
      </header>

      <main class="board-stage" id="boardStage">
        <canvas class="board-canvas" id="boardCanvas"></canvas>
      </main>
    </div>
  `;

  const canvas = document.getElementById('boardCanvas') as HTMLCanvasElement;
  const timerText = document.getElementById('timerText')!;
  const progressText = document.getElementById('progressText')!;
  const ghostBtn = document.getElementById('ghostBtn')!;
  const tidyBtn = document.getElementById('tidyBtn')!;
  const soundBtn = document.getElementById('soundBtn')!;
  const shareBtn = document.getElementById('shareBtn')!;
  const backBtn = document.getElementById('backBtn')!;

  const mediaSrc = getPlayableMediaUrl(puzzle.mediaUrl);

  activeEngine = new ClassicGifJigsaw(canvas, puzzle, mediaSrc, {
    onProgress: (largestGroup, totalPieces, groupCount) => {
      progressText.textContent = `${largestGroup} / ${totalPieces} (${groupCount} groups)`;
    },
    onSolved: async (elapsedMs) => {
      if (timerInterval !== null) {
        window.clearInterval(timerInterval);
        timerInterval = null;
      }
      timerText.textContent = formatTime(elapsedMs);
      const result = await submitScore(puzzle.id, currentUser, elapsedMs);
      showVictoryModal(payload, elapsedMs, result.scores, result.rank, result.isPersonalBest);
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
    ghostEnabled = !ghostEnabled;
    activeEngine?.setShowGhost(ghostEnabled);
    ghostBtn.classList.toggle('btn-active', ghostEnabled);
  });

  tidyBtn.addEventListener('click', () => {
    activeEngine?.tidyLoosePieces();
  });

  soundBtn.addEventListener('click', () => {
    soundEnabled = !soundEnabled;
    activeEngine?.setSoundEnabled(soundEnabled);
    soundBtn.textContent = soundEnabled ? '🔊' : '🔇';
    soundBtn.classList.toggle('btn-active', soundEnabled);
  });

  shareBtn.addEventListener('click', async () => {
    const res = await sharePuzzleToChat({
      puzzleId: puzzle.id,
      title: puzzle.title,
    });
    showToast(
      res.method === 'discord'
        ? 'Shared puzzle to Discord!'
        : `Copied puzzle link (code: ${puzzle.id})`
    );
  });

  backBtn.addEventListener('click', () => {
    void renderPickerScreen();
  });
}

function showVictoryModal(
  payload: PuzzlePayload,
  elapsedMs: number,
  scores: ScoreEntry[],
  rank: number,
  isPersonalBest: boolean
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

  const modal = document.createElement('div');
  modal.className = 'modal-backdrop';
  modal.innerHTML = `
    <div class="modal-card">
      <div class="modal-header">
        <h2>🎉 Puzzle Solved!</h2>
        <div class="solve-time-big">${formatted}</div>
        <div style="font-size:13px;color:var(--text-muted);margin-top:4px;">
          ${isPersonalBest ? 'New Personal Best! ' : ''}Rank #${rank || 1} • Code: <strong>${escapeHtml(
    payload.puzzle.id
  )}</strong>
        </div>
      </div>

      <div class="leaderboard">${rowsHtml}</div>

      <div class="modal-actions">
        <button class="btn btn-primary" id="victoryShareBtn">Share Result to Chat</button>
        <button class="btn" id="replayBtn">Play Again</button>
        <button class="btn" id="newGifBtn">New GIF</button>
      </div>
    </div>
  `;

  stage.appendChild(modal);

  modal.querySelector('#victoryShareBtn')!.addEventListener('click', async () => {
    const res = await sharePuzzleToChat({
      puzzleId: payload.puzzle.id,
      title: payload.puzzle.title,
      timeFormatted: formatted,
    });
    showToast(
      res.method === 'discord'
        ? 'Result shared to Discord chat!'
        : 'Result & puzzle link copied to clipboard!'
    );
  });

  modal.querySelector('#replayBtn')!.addEventListener('click', () => {
    renderGameScreen({ puzzle: payload.puzzle, scores });
  });

  modal.querySelector('#newGifBtn')!.addEventListener('click', () => {
    void renderPickerScreen();
  });
}

async function bootstrap(): Promise<void> {
  appEl.innerHTML = '<div class="empty-state">Connecting to Discord...</div>';

  try {
    const { user, initialPuzzleId } = await initDiscord();
    currentUser = user;

    if (initialPuzzleId) {
      const payload = await fetchPuzzle(initialPuzzleId);
      if (payload) {
        renderGameScreen(payload);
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
