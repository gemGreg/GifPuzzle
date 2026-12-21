import './styles.css';
import {
  cancelPuzzle,
  checkChannelBotStatus,
  consumePendingLaunch,
  createPuzzle,
  fetchChannelChallengeLists,
  fetchPuzzle,
  fetchTrendingGifs,
  getPlayableMediaUrl,
  markPuzzleStarted,
  publishPuzzle,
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
let currentChannelHasBot = false;
let currentUserActiveCount = 0;
let currentChannelActiveCount = 0;
let selectedPieceCount: 24 | 48 = 24;

let activeEngine: ClassicGifJigsaw | null = null;
let timerInterval: number | null = null;
let countdownTimer: number | null = null;
let demoPreviewRaf = 0;
let searchDebounceTimer: number | null = null;
let searchAbortController: AbortController | null = null;

function formatTime(ms: number): string {
  const totalSec = ms / 1000;
  const mins = Math.floor(totalSec / 60);
  const secs = (totalSec % 60).toFixed(1).padStart(4, '0');
  return mins > 0 ? `${mins}:${secs}` : `${secs}s`;
}

function showConfirmDialog(options: {
  title: string;
  message: string;
  confirmLabel: string;
}): Promise<boolean> {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'confirm-backdrop';
    backdrop.innerHTML = `
      <div class="confirm-dialog" role="dialog" aria-modal="true">
        <h3>${escapeHtml(options.title)}</h3>
        <p>${escapeHtml(options.message)}</p>
        <div class="confirm-actions">
          <button class="btn" type="button" id="confirmNoBtn">Cancel</button>
          <button class="btn btn-danger" type="button" id="confirmYesBtn">${escapeHtml(
            options.confirmLabel
          )}</button>
        </div>
      </div>
    `;

    const close = (result: boolean) => {
      backdrop.remove();
      resolve(result);
    };

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close(false);
    });
    backdrop.querySelector('#confirmNoBtn')!.addEventListener('click', () => close(false));
    backdrop.querySelector('#confirmYesBtn')!.addEventListener('click', () => close(true));

    document.body.appendChild(backdrop);
  });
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
  if (countdownTimer !== null) {
    window.clearTimeout(countdownTimer);
    countdownTimer = null;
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
  if (searchAbortController) {
    searchAbortController.abort();
    searchAbortController = null;
  }
}

function renderUserPill(): string {
  const avatar = currentUser.avatarUrl
    ? `<img src="${escapeHtml(currentUser.avatarUrl)}" alt="" />`
    : '';
  return `<div class="user-pill">${avatar}<span>${escapeHtml(currentUser.username)}</span></div>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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

  // Use lightweight lazy-loaded <img> for WebP/GIF/JPG thumbnails (0 hardware video decoders on mobile!)
  const lower = previewUrl.toLowerCase();
  if (!lower.endsWith('.mp4') && !lower.endsWith('.webm')) {
    const img = document.createElement('img');
    img.src = getPlayableMediaUrl(previewUrl);
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    return img;
  }

  // Fallback for older saved challenges whose previewUrl was an MP4
  const video = document.createElement('video');
  video.src = getPlayableMediaUrl(previewUrl);
  video.autoplay = true;
  video.loop = true;
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.disableRemotePlayback = true;
  video.setAttribute('muted', '');
  video.setAttribute('playsinline', '');
  video.preload = 'metadata';
  return video;
}

async function renderPickerScreen(initialQuery = ''): Promise<void> {
  cleanupGame();
  cleanupDemoPreviews();

  appEl.innerHTML = `
    <div class="screen">
      <header class="topbar">
        <div class="topbar-left">
          <div class="brand">🧩 GIF Puzzle <span class="badge">Classic Jigsaw</span></div>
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
            placeholder="Search KLIPY"
            value="${escapeHtml(initialQuery)}"
          />
          <select class="select-input" id="pieceCountSelect" title="Number of puzzle pieces">
            <option value="24" ${selectedPieceCount === 24 ? 'selected' : ''}>24 pcs</option>
            <option value="48" ${selectedPieceCount === 48 ? 'selected' : ''}>48 pcs</option>
          </select>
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

        <section id="endedChallengesSection" style="display:none;">
          <h3 class="section-heading">🏁 Ended Challenges (Last 24h)</h3>
          <div class="challenges-strip" id="endedChallengesStrip"></div>
        </section>

        <section>
          <h3 class="section-heading" id="gifSectionHeading">🎬 Start a New Puzzle</h3>
          <div class="gif-grid" id="gifGrid">
            <div class="empty-state">Search KLIPY above or tap Trending to pick a GIF.</div>
          </div>
          <div id="loadMoreWrap" style="display:none;text-align:center;margin-top:16px;">
            <button class="btn" id="loadMoreBtn" type="button">Load More GIFs</button>
          </div>
          <div style="text-align:center;margin-top:18px;font-size:11px;color:var(--text-muted);opacity:0.75;">
            Powered by KLIPY
          </div>
        </section>
      </div>
    </div>
  `;

  const searchForm = document.getElementById('searchForm') as HTMLFormElement;
  const searchInput = document.getElementById('searchInput') as HTMLInputElement;
  const pieceCountSelect = document.getElementById('pieceCountSelect') as HTMLSelectElement;
  const trendingBtn = document.getElementById('trendingBtn') as HTMLButtonElement;
  const gifSectionHeading = document.getElementById('gifSectionHeading')!;

  pieceCountSelect.addEventListener('change', () => {
    selectedPieceCount = pieceCountSelect.value === '48' ? 48 : 24;
  });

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
    const { active, ended } = await fetchChannelChallengeLists(currentChannelId, currentUser.id);
    currentChannelActiveCount = active.length;
    currentUserActiveCount = active.filter((ch) => ch.createdById === currentUser.id).length;
    const section = document.getElementById('challengesSection');
    const strip = document.getElementById('challengesStrip');
    const endedSection = document.getElementById('endedChallengesSection');
    const endedStrip = document.getElementById('endedChallengesStrip');

    if (section && strip) {
      if (active.length === 0) {
        section.style.display = 'none';
      } else {
        section.style.display = 'block';
        strip.innerHTML = '';
        for (const ch of active) {
          strip.appendChild(renderChallengeCard(ch, demoUpdaters, false));
        }
      }
    }

    if (endedSection && endedStrip) {
      if (ended.length === 0) {
        endedSection.style.display = 'none';
      } else {
        endedSection.style.display = 'block';
        endedStrip.innerHTML = '';
        for (const ch of ended) {
          endedStrip.appendChild(renderChallengeCard(ch, demoUpdaters, true));
        }
      }
    }

    startDemoLoop();
  };

  let latestSearchId = 0;
  let currentQuery = initialQuery;
  let currentPage = 1;

  const loadMoreWrap = document.getElementById('loadMoreWrap')!;
  const loadMoreBtn = document.getElementById('loadMoreBtn') as HTMLButtonElement;

  const loadGifs = async (query: string, append = false) => {
    const requestId = ++latestSearchId;
    const grid = document.getElementById('gifGrid');
    const bannerSlot = document.getElementById('bannerSlot');
    if (!grid || !bannerSlot) return;

    if (searchAbortController) {
      searchAbortController.abort();
    }
    searchAbortController = new AbortController();
    const { signal } = searchAbortController;

    if (!append) {
      currentQuery = query;
      currentPage = 1;
      grid.innerHTML = '<div class="empty-state">Searching KLIPY...</div>';
      loadMoreWrap.style.display = 'none';
      gifSectionHeading.textContent = query.trim()
        ? `🔍 Results for "${query.trim()}"`
        : '🎬 Start a New Puzzle';
    } else {
      loadMoreBtn.disabled = true;
      loadMoreBtn.textContent = 'Loading...';
    }

    let res;
    try {
      res = query.trim()
        ? await searchKlipyGifs(query, currentUser.id, currentPage, signal)
        : await fetchTrendingGifs(currentUser.id, currentPage, signal);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      return;
    }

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

    renderGifCards(res.items, demoUpdaters, append);
    startDemoLoop();

    loadMoreBtn.disabled = false;
    loadMoreBtn.textContent = 'Load More GIFs';
    loadMoreWrap.style.display = res.hasNext ? 'block' : 'none';
  };

  loadMoreBtn.addEventListener('click', () => {
    currentPage += 1;
    void loadGifs(currentQuery, true);
  });

  searchInput.addEventListener('input', () => {
    if (searchDebounceTimer !== null) {
      window.clearTimeout(searchDebounceTimer);
    }
    const query = searchInput.value;
    if (!query.trim()) {
      searchDebounceTimer = null;
      latestSearchId += 1;
      if (searchAbortController) {
        searchAbortController.abort();
        searchAbortController = null;
      }
      currentQuery = '';
      currentPage = 1;
      const grid = document.getElementById('gifGrid');
      if (grid) {
        grid.innerHTML =
          '<div class="empty-state">Search KLIPY above or tap Trending to pick a GIF.</div>';
      }
      loadMoreWrap.style.display = 'none';
      gifSectionHeading.textContent = '🎬 Start a New Puzzle';
      return;
    }
    searchDebounceTimer = window.setTimeout(() => {
      searchDebounceTimer = null;
      void loadGifs(query);
    }, 400);
  });

  searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (searchDebounceTimer !== null) {
      window.clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    const query = searchInput.value;
    if (!query.trim()) return;
    void loadGifs(query);
  });

  trendingBtn.addEventListener('click', () => {
    if (searchDebounceTimer !== null) {
      window.clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    searchInput.value = '';
    void loadGifs('');
  });

  if (initialQuery.trim()) {
    await Promise.all([loadChallenges(), loadGifs(initialQuery)]);
  } else {
    await loadChallenges();
  }
}

function formatTimeLeft(expiresAt?: number | null): string {
  if (!expiresAt) return '24h left';
  const diff = expiresAt - Date.now();
  if (diff <= 0) return 'Ended';
  const hours = Math.floor(diff / (60 * 60 * 1000));
  if (hours >= 1) return `${hours}h left`;
  const mins = Math.max(1, Math.ceil(diff / (60 * 1000)));
  return `${mins}m left`;
}

function isPuzzleChallengeEnded(puzzle: PuzzlePayload['puzzle']): boolean {
  if (Boolean(puzzle.isClosed)) return true;
  if (typeof puzzle.expiresAt === 'number' && puzzle.expiresAt <= Date.now()) return true;
  return false;
}

function renderChallengeCard(
  ch: ChannelChallengeItem,
  demoUpdaters: Array<(t: number) => void>,
  isEnded = false
): HTMLElement {
  const card = document.createElement('div');
  const hasPlayed = typeof ch.myRank === 'number' && ch.myRank > 0;
  card.className = isEnded
    ? 'challenge-card is-ended'
    : hasPlayed
    ? 'challenge-card is-played'
    : 'challenge-card';

  const topRow = document.createElement('div');
  topRow.className = 'challenge-card-top';

  const thumb = document.createElement('div');
  thumb.className = 'challenge-thumb';
  thumb.appendChild(createThumbElement(ch.thumbUrl || ch.previewUrl, demoUpdaters, 136, 104));

  const pcs = ch.pieceCount === 48 ? 48 : 24;
  const countText = isEnded
    ? `${pcs} pcs • ${ch.playerCount} ${ch.playerCount === 1 ? 'player' : 'players'} played`
    : `${pcs} pcs • ${ch.playerCount} ${
        ch.playerCount === 1 ? 'player' : 'players'
      } • ⏳ ${formatTimeLeft(ch.expiresAt)}`;

  const meta = document.createElement('div');
  meta.className = 'challenge-meta';
  if (isEnded) {
    const endedLabel =
      hasPlayed && ch.myTimeMs !== null && ch.myTimeMs !== undefined
        ? `🏁 Ended • #${ch.myRank} (${formatTime(ch.myTimeMs)})`
        : '🏁 Ended';
    meta.innerHTML = `
      <div class="challenge-ended-badge">${escapeHtml(endedLabel)}</div>
      <div class="challenge-sub">${escapeHtml(countText)}</div>
    `;
  } else if (hasPlayed && ch.myTimeMs !== null && ch.myTimeMs !== undefined) {
    meta.innerHTML = `
      <div class="challenge-played-badge">✅ Played • #${ch.myRank} (${formatTime(ch.myTimeMs)})</div>
      <div class="challenge-sub">${escapeHtml(countText)}</div>
    `;
  } else {
    const bestText =
      ch.bestTimeMs !== null && ch.bestUsername
        ? `🥇 ${formatTime(ch.bestTimeMs)} • ${ch.bestUsername}`
        : 'Be the first to solve!';
    meta.innerHTML = `
      <div class="challenge-stat">${escapeHtml(bestText)}</div>
      <div class="challenge-sub">${escapeHtml(countText)}</div>
    `;
  }

  topRow.appendChild(thumb);
  topRow.appendChild(meta);
  card.appendChild(topRow);

  // Compact leaderboard preview (top 3 + current player's row if ranked outside top 3)
  const scores = Array.isArray(ch.topScores) ? ch.topScores : [];
  if (scores.length > 0) {
    const medals = isEnded ? ['👑', '🥈', '🥉'] : ['🥇', '🥈', '🥉'];
    const lb = document.createElement('div');
    lb.className = 'challenge-leaderboard';
    const topThree = scores.slice(0, 3);
    const parts = topThree.map((s, idx) => {
      const prefix = medals[idx] ?? `#${idx + 1}`;
      const isMe = s.userId === currentUser.id;
      return `
        <div class="challenge-lb-row ${isMe ? 'me' : ''}">
          <span class="challenge-lb-name">${prefix} ${escapeHtml(s.username)}</span>
          <span class="challenge-lb-time">${formatTime(s.timeMs)}</span>
        </div>
      `;
    });

    if (
      hasPlayed &&
      ch.myRank! > 3 &&
      ch.myTimeMs !== null &&
      ch.myTimeMs !== undefined
    ) {
      parts.push('<div class="challenge-lb-sep">⋯</div>');
      parts.push(`
        <div class="challenge-lb-row me">
          <span class="challenge-lb-name">#${ch.myRank} ${escapeHtml(currentUser.username)}</span>
          <span class="challenge-lb-time">${formatTime(ch.myTimeMs)}</span>
        </div>
      `);
    }

    lb.innerHTML = parts.join('');
    card.appendChild(lb);
  }

  // Ended challenges are read-only (no cancel button, no click handler)
  if (isEnded) {
    return card;
  }

  // Author can end/cancel their own challenge directly from the card
  if (ch.createdById === currentUser.id) {
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'challenge-cancel-btn';
    cancelBtn.type = 'button';
    cancelBtn.title = 'End / cancel your challenge';
    cancelBtn.textContent = '✕';
    cancelBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const confirmed = await showConfirmDialog({
        title: 'End Challenge?',
        message:
          'Are you sure you want to end this challenge? It will be deleted immediately and final results will be posted to chat.',
        confirmLabel: 'End Challenge',
      });
      if (!confirmed) return;

      cancelBtn.disabled = true;
      const ok = await cancelPuzzle(ch.id, currentUser.id);
      if (ok) {
        void renderPickerScreen();
        showToast('Challenge ended & final results posted.');
      } else {
        cancelBtn.disabled = false;
        showToast('Could not end challenge.');
      }
    });
    card.appendChild(cancelBtn);
  }

  card.addEventListener('click', async () => {
    card.style.opacity = '0.6';
    const payload = await fetchPuzzle(ch.id);
    if (payload) {
      if (isPuzzleChallengeEnded(payload.puzzle)) {
        showToast('This challenge has already ended.');
        void renderPickerScreen();
        return;
      }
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
  demoUpdaters: Array<(t: number) => void>,
  append = false
): void {
  const grid = document.getElementById('gifGrid')!;
  if (!append) {
    if (items.length === 0) {
      grid.innerHTML = '<div class="empty-state">No GIFs found. Try another search!</div>';
      return;
    }
    grid.innerHTML = '';
  }

  for (const gif of items) {
    const card = document.createElement('div');
    card.className = 'gif-card';

    card.appendChild(createThumbElement(gif.previewUrl, demoUpdaters));

    card.addEventListener('click', async () => {
      card.style.opacity = '0.6';
      const payload = await createPuzzle(gif, currentUser, currentChannelId, selectedPieceCount);
      renderGameScreen(payload, false);
    });

    grid.appendChild(card);
  }
}

function renderGameScreen(
  payload: PuzzlePayload,
  isJoinedChallenge: boolean,
  forceReplay = false
): void {
  cleanupGame();
  cleanupDemoPreviews();

  const { puzzle, scores } = payload;
  const topScore = scores[0] ?? null;
  const existingScore = forceReplay
    ? null
    : scores.find((s) => s.userId === currentUser.id) ?? null;
  const alreadySolved = Boolean(existingScore);

  let ghostEnabled = false;
  const isMobile =
    window.matchMedia('(pointer: coarse)').matches || window.innerWidth <= 768;
  let soundEnabled = !isMobile;

  const targetPillHtml = topScore
    ? `<div class="stat-pill" title="Fastest solve on this GIF">🏆 ${formatTime(
        topScore.timeMs
      )} (${escapeHtml(topScore.username)})</div>`
    : '';

  const totalPcs = puzzle.pieceCount === 48 ? 48 : 24;
  const initialTimerLabel = existingScore ? formatTime(existingScore.timeMs) : '00.0s';
  const initialProgressLabel = alreadySolved ? `${totalPcs} / ${totalPcs}` : `1 / ${totalPcs}`;

  appEl.innerHTML = `
    <div class="screen screen-game">
      <header class="topbar">
        <div class="topbar-left">
          <button class="btn" id="backBtn">← New GIF Challenge</button>
        </div>

        <div class="topbar-center">
          <div class="stat-pill">⏱️ <span id="timerText">${initialTimerLabel}</span></div>
          <div class="stat-pill">🧩 <span id="progressText">${initialProgressLabel}</span></div>
          ${targetPillHtml}
        </div>

        <div class="topbar-right">
          <button class="btn" id="ghostBtn" title="Show full GIF preview">Preview</button>
          <button class="btn ${soundEnabled ? 'btn-active' : ''}" id="soundBtn" title="Toggle snap sound">${
            soundEnabled ? '🔊' : '🔇'
          }</button>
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
  const backBtn = document.getElementById('backBtn')!;

  const mediaSrc = getPlayableMediaUrl(puzzle.mediaUrl);

  const startCountdown = () => {
    const stage = document.getElementById('boardStage');
    if (!stage || !activeEngine) return;

    const existing = stage.querySelector('.countdown-overlay');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.className = 'countdown-overlay';
    stage.appendChild(overlay);

    const steps = ['3', '2', '1'];
    let idx = 0;

    const showStep = () => {
      if (!activeEngine) {
        overlay.remove();
        return;
      }

      if (idx < steps.length) {
        overlay.innerHTML = `
          <div class="countdown-number">${steps[idx]}</div>
          <div class="countdown-subtitle">Get Ready!</div>
        `;
        activeEngine.playCountdownBeep(false);
        idx += 1;
        countdownTimer = window.setTimeout(showStep, 900);
      } else {
        // GO! Unlock board, start stopwatch, and notify backend of exact start time
        overlay.classList.add('is-go');
        overlay.innerHTML = '<div class="countdown-number">GO!</div>';
        activeEngine.playCountdownBeep(true);
        activeEngine.beginPlay();
        void markPuzzleStarted(puzzle.id, currentUser);

        timerInterval = window.setInterval(() => {
          if (activeEngine) {
            timerText.textContent = formatTime(activeEngine.getElapsedMs());
          }
        }, 100);

        countdownTimer = window.setTimeout(() => {
          countdownTimer = null;
          overlay.remove();
        }, 450);
      }
    };

    showStep();
  };

  const rawAnimUrl = [puzzle.thumbUrl, puzzle.previewUrl, puzzle.mediaUrl].find((u) => {
    if (!u || u.startsWith('demo://')) return false;
    const clean = u.split('?')[0].toLowerCase();
    return clean.endsWith('.gif') || clean.endsWith('.webp');
  });
  const animatedImageSrc = rawAnimUrl ? getPlayableMediaUrl(rawAnimUrl) : null;

  activeEngine = new ClassicGifJigsaw(canvas, puzzle, mediaSrc, {
    animatedImageSrc,
    startSolved: alreadySolved,
    waitForStart: !alreadySolved,
    onReady: () => {
      if (!alreadySolved) {
        startCountdown();
      }
    },
    onProgress: (largestGroup, totalPieces, groupCount) => {
      progressText.textContent = alreadySolved
        ? `${totalPieces} / ${totalPieces}`
        : `${largestGroup} / ${totalPieces} (${groupCount} groups)`;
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
      // Give the player a brief moment to enjoy the completed animated GIF before sliding the panel in
      window.setTimeout(() => {
        showVictoryPanel(
          payload,
          elapsedMs,
          result.scores,
          result.rank,
          result.isPersonalBest,
          isJoinedChallenge,
          Boolean(result.expired),
          Boolean(result.chatSynced)
        );
      }, 650);
    },
    onError: (msg) => {
      showToast(msg);
    },
  });
  activeEngine.setSoundEnabled(soundEnabled);

  if (alreadySolved && existingScore) {
    const rank = scores.findIndex((s) => s.userId === currentUser.id) + 1;
    const isExpired =
      Boolean(puzzle.isClosed) ||
      (typeof puzzle.expiresAt === 'number' && puzzle.expiresAt <= Date.now());
    showVictoryPanel(
      payload,
      existingScore.timeMs,
      scores,
      rank,
      false,
      isJoinedChallenge,
      isExpired
    );
  }

  ghostBtn.addEventListener('click', () => {
    activeEngine?.setShowGhost(!ghostEnabled);
  });

  soundBtn.addEventListener('click', () => {
    soundEnabled = !soundEnabled;
    activeEngine?.setSoundEnabled(soundEnabled);
    soundBtn.textContent = soundEnabled ? '🔊' : '🔇';
    soundBtn.classList.toggle('btn-active', soundEnabled);
  });

  backBtn.addEventListener('click', () => {
    void renderPickerScreen();
  });
}

async function renderScoreCardPng(
  scores: ScoreEntry[],
  media: CanvasImageSource | null,
  pieceCount = 24
): Promise<Blob | null> {
  const top = scores.slice(0, 5);
  const myIdx = scores.findIndex((s) => s.userId === currentUser.id);
  const extraMeEntry = myIdx >= 5 ? { score: scores[myIdx], rank: myIdx + 1 } : null;

  const w = 432;
  const rowStartY = 44;
  const rowH = 22;
  const rowStep = 25;
  const rowsBottom = rowStartY + Math.max(top.length, 1) * rowStep;
  const extraH = extraMeEntry ? 34 : 0;
  const footerY = rowsBottom + extraH + 14;
  const h = Math.max(124, footerY + 14);

  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) return null;

  // Compact Discord embed-style card
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(0, 0, w, h, 8);
  ctx.clip();

  ctx.fillStyle = '#2b2d31';
  ctx.fillRect(0, 0, w, h);

  // Subtle blurple accent bar on the left (matches bot embed)
  ctx.fillStyle = '#5865f2';
  ctx.fillRect(0, 0, 4, h);

  // Right: compact square thumbnail (cover-cropped, like Discord embed.thumbnail)
  const thumbSize = 92;
  const thumbX = w - 16 - thumbSize;
  const thumbY = 16;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(thumbX, thumbY, thumbSize, thumbSize, 8);
  ctx.clip();
  ctx.fillStyle = '#1e1f22';
  ctx.fillRect(thumbX, thumbY, thumbSize, thumbSize);
  if (media) {
    const srcW =
      (media as HTMLVideoElement).videoWidth ||
      (media as HTMLCanvasElement).width ||
      thumbSize;
    const srcH =
      (media as HTMLVideoElement).videoHeight ||
      (media as HTMLCanvasElement).height ||
      thumbSize;
    const srcAspect = srcW / Math.max(1, srcH);
    let sx = 0;
    let sy = 0;
    let sw = srcW;
    let sh = srcH;
    if (srcAspect > 1) {
      sw = srcH;
      sx = (srcW - sw) / 2;
    } else if (srcAspect < 1) {
      sh = srcW;
      sy = (srcH - sh) / 2;
    }
    ctx.drawImage(media, sx, sy, sw, sh, thumbX, thumbY, thumbSize, thumbSize);
  }
  ctx.restore();

  // Left: Title & compact leaderboard
  const lx = 18;
  const listW = thumbX - lx - 14;
  ctx.fillStyle = '#f2f3f5';
  ctx.font = '700 15px "Segoe UI", system-ui, sans-serif';
  ctx.fillText(`🧩 GIF Puzzle (${pieceCount === 48 ? 48 : 24} pcs)`, lx, 29);

  const medals = ['🥇', '🥈', '🥉'];
  const drawRow = (s: ScoreEntry, idx: number, y: number) => {
    const isMe = s.userId === currentUser.id;
    ctx.fillStyle =
      idx === 0
        ? 'rgba(88, 101, 242, 0.24)'
        : isMe
        ? 'rgba(88, 101, 242, 0.14)'
        : 'rgba(255, 255, 255, 0.04)';
    ctx.beginPath();
    ctx.roundRect(lx, y, listW, rowH, 5);
    ctx.fill();

    ctx.fillStyle = '#f2f3f5';
    ctx.font = '600 12px "Segoe UI", system-ui, sans-serif';
    const label = `${medals[idx] ?? `#${idx + 1}`} ${s.username.slice(0, 18)}`;
    ctx.fillText(label, lx + 8, y + 15);

    ctx.fillStyle = '#57f287';
    ctx.font = '700 12px "Segoe UI", system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(formatTime(s.timeMs), lx + listW - 8, y + 15);
    ctx.textAlign = 'left';
  };

  top.forEach((s, idx) => {
    drawRow(s, idx, rowStartY + idx * rowStep);
  });

  if (extraMeEntry) {
    ctx.fillStyle = '#949ba4';
    ctx.font = '600 11px "Segoe UI", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('⋯', lx + listW / 2, rowsBottom + 8);
    ctx.textAlign = 'left';
    drawRow(extraMeEntry.score, extraMeEntry.rank - 1, rowsBottom + 12);
  }

  // Subtle footer matching Discord bot embed
  ctx.fillStyle = '#949ba4';
  ctx.font = '500 10px "Segoe UI", system-ui, sans-serif';
  ctx.fillText(
    `${scores.length} ${scores.length === 1 ? 'player' : 'players'} solved`,
    lx,
    footerY
  );

  ctx.restore();

  return new Promise((resolve) => c.toBlob((blob) => resolve(blob), 'image/png'));
}

function showVictoryPanel(
  payload: PuzzlePayload,
  elapsedMs: number,
  scores: ScoreEntry[],
  rank: number,
  isPersonalBest: boolean,
  isJoinedChallenge: boolean,
  isExpired = false,
  chatSynced = false
): void {
  const stage = document.getElementById('boardStage');
  if (!stage) return;

  // Hide the in-game topbar so the completed animated GIF and victory panel get the full screen
  const topbar = document.querySelector('.topbar') as HTMLElement | null;
  if (topbar) {
    topbar.style.display = 'none';
  }

  // On desktop, reserve 356px on the right so the completed animated GIF sits cleanly beside the panel
  const isDesktop = window.innerWidth > 768;
  activeEngine?.setSolvedPanelReserve(isDesktop ? 356 : 0);

  const formatted = formatTime(elapsedMs);
  const medals = isExpired ? ['👑', '🥈', '🥉'] : ['🥇', '🥈', '🥉'];

  const renderScoreRow = (s: ScoreEntry, idx: number): string => {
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
  };

  let rowsHtml = '';
  if (scores.length === 0) {
    rowsHtml =
      '<div class="empty-state" style="padding:12px;">You are the first to solve this GIF!</div>';
  } else {
    const topFive = scores.slice(0, 5);
    const parts = topFive.map((s, idx) => renderScoreRow(s, idx));

    const myIdx = scores.findIndex((s) => s.userId === currentUser.id);
    if (myIdx >= 5) {
      parts.push(
        '<div style="text-align:center;color:var(--text-muted);font-size:12px;line-height:1;">⋯</div>'
      );
      parts.push(renderScoreRow(scores[myIdx], myIdx));
    }

    rowsHtml = parts.join('');
  }

  // Only show "Open Challenge in Chat" if this is a brand-new challenge created by the player
  const isUserLimitReached = currentUserActiveCount >= 2;
  const isChannelLimitReached = currentChannelActiveCount >= 10;
  let openChallengeBtnHtml = '';
  if (!isJoinedChallenge && !isExpired) {
    if (isUserLimitReached) {
      openChallengeBtnHtml =
        '<button class="btn" id="victoryShareBtn" disabled title="You already have 2 active challenges in this channel. End one to open another." style="flex:1 1 100%;">Limit Reached (2/2 Your Challenges)</button>';
    } else if (isChannelLimitReached) {
      openChallengeBtnHtml =
        '<button class="btn" id="victoryShareBtn" disabled title="This channel already has 10 active challenges. Wait for one to end." style="flex:1 1 100%;">Channel Limit Reached (10/10)</button>';
    } else {
      openChallengeBtnHtml =
        '<button class="btn btn-primary" id="victoryShareBtn" style="flex:1 1 100%;">🏆 Open Challenge in Chat</button>';
    }
  }

  const cardBtnClass = isJoinedChallenge || isExpired ? 'btn btn-primary' : 'btn';
  const chatAutoSynced = isPersonalBest
    ? Boolean(currentChannelHasBot || chatSynced)
    : Boolean(currentChannelHasBot || payload.puzzle.chatMessageId || chatSynced);
  const isChallengeOpen = Boolean(
    isJoinedChallenge || payload.puzzle.isPublished || payload.puzzle.chatMessageId
  );
  const shareBtnStyle =
    !chatAutoSynced && isChallengeOpen ? 'flex:1 1 100%;' : 'flex:1 1 100%;display:none;';
  const shareCardBtnHtml = chatAutoSynced
    ? ''
    : `<button class="${cardBtnClass}" id="shareCardImgBtn" style="${shareBtnStyle}">🖼️ Share GIF Thumbnail + Ranking</button>`;

  const mySavedScore = scores.find((s) => s.userId === currentUser.id) ?? null;
  const keptBestPrefix =
    !isPersonalBest && mySavedScore && mySavedScore.timeMs < elapsedMs
      ? `Best: ${formatTime(mySavedScore.timeMs)} • `
      : '';
  const subStatus = isExpired
    ? 'Challenge already ended — played for fun!'
    : `${isPersonalBest ? 'New Personal Best • ' : keptBestPrefix}Rank #${rank || 1} of ${
        scores.length || 1
      }`;

  const panel = document.createElement('aside');
  panel.className = 'victory-panel';
  panel.innerHTML = `
    <div class="victory-header">
      <h2>${isExpired ? '🏁 Puzzle Solved!' : '🎉 Puzzle Solved!'}</h2>
      <div class="solve-time-big">${formatted}</div>
      <div style="font-size:12px;color:var(--text-muted);margin-top:2px;">
        ${subStatus}
      </div>
    </div>

    <div class="leaderboard">${rowsHtml}</div>

    <div class="modal-actions">
      ${openChallengeBtnHtml}
      ${shareCardBtnHtml}
      ${
        isExpired
          ? ''
          : '<button class="btn" id="replayBtn" style="flex:1 1 100%;">Play again to improve score</button>'
      }
      <button class="btn" id="newGifBtn" style="flex:1 1 100%;">New GIF Challenge</button>
    </div>
  `;

  stage.appendChild(panel);

  const victoryShareBtn = panel.querySelector('#victoryShareBtn') as HTMLButtonElement | null;
  if (victoryShareBtn && !victoryShareBtn.disabled) {
    victoryShareBtn.addEventListener('click', async () => {
      victoryShareBtn.disabled = true;
      victoryShareBtn.textContent = 'Opening challenge...';

      const pub = await publishPuzzle(payload.puzzle.id);
      if (pub.published) {
        if (!payload.puzzle.isPublished) {
          currentUserActiveCount += 1;
          currentChannelActiveCount += 1;
        }
        payload.puzzle.isPublished = true;
        if (pub.postedByBot) {
          if (pub.viaBot) {
            currentChannelHasBot = true;
          }
          panel.querySelector('#shareCardImgBtn')?.remove();
        } else if (!currentChannelHasBot) {
          const shareBtn = panel.querySelector('#shareCardImgBtn') as HTMLButtonElement | null;
          if (shareBtn) {
            shareBtn.style.display = '';
          }
        }
        victoryShareBtn.textContent = pub.postedByBot
          ? '✅ Challenge Opened in Chat'
          : '✅ Challenge Opened';
        showToast(
          pub.postedByBot
            ? 'Challenge posted to Discord chat!'
            : 'Challenge is now active in this channel!'
        );
        return;
      }

      if (pub.code === 'USER_LIMIT') {
        currentUserActiveCount = Math.max(currentUserActiveCount, 2);
        victoryShareBtn.disabled = true;
        victoryShareBtn.className = 'btn';
        victoryShareBtn.textContent = 'Limit Reached (2/2 Your Challenges)';
        victoryShareBtn.title =
          pub.error ||
          'You already have 2 active challenges in this channel. End one to open another.';
        showToast(pub.error || 'Limit reached: max 2 active challenges per user.');
        return;
      }

      if (pub.code === 'CHANNEL_LIMIT') {
        currentChannelActiveCount = Math.max(currentChannelActiveCount, 10);
        victoryShareBtn.disabled = true;
        victoryShareBtn.className = 'btn';
        victoryShareBtn.textContent = 'Channel Limit Reached (10/10)';
        victoryShareBtn.title =
          pub.error ||
          'This channel already has 10 active challenges. Wait for one to end.';
        showToast(pub.error || 'Channel limit reached: max 10 active challenges.');
        return;
      }

      victoryShareBtn.disabled = false;
      victoryShareBtn.textContent = '🏆 Open Challenge in Chat';
      showToast(pub.error || 'Could not open challenge.');
    });
  }

  const shareCardBtn = panel.querySelector('#shareCardImgBtn') as HTMLButtonElement | null;
  if (shareCardBtn) {
    shareCardBtn.addEventListener('click', async () => {
      const btn = shareCardBtn;
    btn.disabled = true;
    btn.textContent = 'Sharing results...';
    let latestScores = scores;
    try {
      const fresh = await fetchPuzzle(payload.puzzle.id);
      if (fresh && fresh.scores.length > 0) {
        latestScores = fresh.scores;
      }
    } catch {
      // Fall back to the scores already loaded in the victory panel
    }
    const media = activeEngine?.getCurrentMediaSource() ?? null;
    const blob = await renderScoreCardPng(latestScores, media, payload.puzzle.pieceCount ?? 24);
    if (blob) {
      const res = await shareScoreCardImage(blob);
      if (res.shared) {
        btn.disabled = false;
        btn.textContent = '🖼️ Share GIF Thumbnail + Ranking';
        showToast(
          res.method === 'discord'
            ? 'Score card opened in Discord share dialog!'
            : 'Score card PNG downloaded!'
        );
        return;
      }
      if (!res.unsupported) {
        btn.disabled = false;
        btn.textContent = '🖼️ Share GIF Thumbnail + Ranking';
        console.error('Share score card failed:', res.error);
        const shortErr = res.error ? ` (${res.error.slice(0, 90)})` : '';
        showToast(`Could not share score card.${shortErr}`);
        return;
      }
    }

    // Mobile fallback (OPEN_SHARE_MOMENT_DIALOG is unsupported on Discord mobile)
    const linkRes = await sharePuzzleToChat({
      puzzleId: payload.puzzle.id,
      title: payload.puzzle.title,
      pieceCount: payload.puzzle.pieceCount,
      timeFormatted: formatted,
      scores: latestScores,
      currentUserId: currentUser.id,
    });
    btn.disabled = false;
    btn.textContent = '🖼️ Share GIF Thumbnail + Ranking';
    showToast(
      linkRes.shared
        ? linkRes.method === 'discord'
          ? 'Ranking & challenge link shared to Discord!'
          : 'Ranking & challenge link copied to clipboard!'
        : 'Could not share ranking on this device.'
    );
    });
  }

  panel.querySelector('#replayBtn')?.addEventListener('click', () => {
    renderGameScreen({ puzzle: payload.puzzle, scores }, isJoinedChallenge, true);
  });

  panel.querySelector('#newGifBtn')!.addEventListener('click', () => {
    void renderPickerScreen();
  });
}

let checkingPendingLaunch = false;

async function checkAndOpenPendingLaunch(): Promise<boolean> {
  if (checkingPendingLaunch || !currentUser.id || currentUser.id === 'guest') {
    return false;
  }
  checkingPendingLaunch = true;
  try {
    const pendingId = await consumePendingLaunch(currentUser.id);
    if (!pendingId) return false;
    const payload = await fetchPuzzle(pendingId);
    if (payload && !isPuzzleChallengeEnded(payload.puzzle)) {
      renderGameScreen(payload, true);
      return true;
    }
    showToast('This challenge has already ended.');
    await renderPickerScreen();
    return true;
  } finally {
    checkingPendingLaunch = false;
  }
}

async function bootstrap(): Promise<void> {
  // Tell mobile browsers (iOS 16.4+) to mix with background media (Twitch PiP, music) instead of pausing it
  try {
    const nav = navigator as Navigator & { audioSession?: { type: string } };
    if (nav.audioSession) {
      nav.audioSession.type = 'ambient';
    }
  } catch {
    // Ignore unsupported browsers
  }

  appEl.innerHTML = '<div class="empty-state">Connecting to Discord...</div>';

  try {
    const { user, channelId, initialPuzzleId } = await initDiscord();
    currentUser = user;
    currentChannelId = channelId;
    void checkChannelBotStatus(channelId).then((hasBot) => {
      currentChannelHasBot = hasBot;
    });

    if (initialPuzzleId) {
      const payload = await fetchPuzzle(initialPuzzleId);
      if (payload && !isPuzzleChallengeEnded(payload.puzzle)) {
        renderGameScreen(payload, true);
      } else {
        showToast(
          payload
            ? 'This challenge has already ended.'
            : 'Shared puzzle not found — pick a GIF to start a new one!'
        );
        await renderPickerScreen();
      }
    } else {
      const openedPending = await checkAndOpenPendingLaunch();
      if (!openedPending) {
        await renderPickerScreen();
      }
    }

    // If the Activity was already open/minimized when the user clicked "Solve This GIF",
    // Discord focuses the existing iframe without reloading it — check pending launch on focus!
    window.addEventListener('focus', () => {
      void checkAndOpenPendingLaunch();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        void checkAndOpenPendingLaunch();
      }
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Initialization error';
    appEl.innerHTML = `<div class="empty-state">Failed to start: ${escapeHtml(msg)}</div>`;
  }
}

void bootstrap();
