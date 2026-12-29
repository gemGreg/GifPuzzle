import './styles.css';
import {
  cancelPuzzle,
  consumePendingLaunch,
  createPuzzle,
  fetchChannelChallengeLists,
  fetchPuzzle,
  fetchTrendingGifs,
  fixPuzzleThumbnail,
  getPlayableMediaUrl,
  markPuzzleStarted,
  publishPuzzle,
  searchKlipyGifs,
  submitScore,
} from './api';
import { BlocksGifJigsaw } from './blocks';
import { createDemoAnimator } from './demoGifs';
import { initDiscord } from './discord';
import { generateOrganicPuzzle } from './geometry';
import { ClassicGifJigsaw } from './jigsaw';
import { createRng } from './rng';
import type {
  ChannelChallengeItem,
  GameMode,
  GifItem,
  PuzzlePayload,
  ScoreEntry,
  UserInfo,
} from './types';

function isReliableAnimatedGifThumb(url?: string | null): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url, window.location.origin);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();
    if (!path.endsWith('.gif')) return false;
    if (host.includes('images-ext') && host.endsWith('.discordapp.net')) return false;
    if (host === 'tenor.com' || host.endsWith('.tenor.com')) return false;
    return true;
  } catch {
    return false;
  }
}

function needsCustomThumbPng(
  width: number,
  height: number,
  thumbUrl?: string | null,
  previewUrl?: string | null,
  mediaUrl?: string | null
): boolean {
  if (height > width * 1.1) return true;
  if (!isReliableAnimatedGifThumb(thumbUrl)) return true;
  for (const u of [previewUrl, mediaUrl]) {
    if (!u) continue;
    const lower = u.toLowerCase();
    if (lower.includes('images-ext') && lower.includes('.discordapp.net')) return true;
  }
  return false;
}

function renderCustomThumbPng(
  source: CanvasImageSource | null,
  width: number,
  height: number,
  currentThumbUrl?: string | null,
  previewUrl?: string | null,
  mediaUrl?: string | null
): string | undefined {
  if (
    !source ||
    width <= 0 ||
    height <= 0 ||
    !needsCustomThumbPng(width, height, currentThumbUrl, previewUrl, mediaUrl)
  ) {
    return undefined;
  }
  try {
    const isVertical = height > width * 1.1;
    const maxSize = 160;
    const scale = Math.min(maxSize / width, maxSize / height);
    const drawW = Math.max(1, Math.round(width * scale));
    const drawH = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement('canvas');
    let ctx: CanvasRenderingContext2D | null = null;
    if (isVertical) {
      canvas.width = maxSize;
      canvas.height = maxSize;
      ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return undefined;
      const dx = (maxSize - drawW) / 2;
      const dy = (maxSize - drawH) / 2;
      ctx.clearRect(0, 0, maxSize, maxSize);
      ctx.drawImage(source, dx, dy, drawW, drawH);
    } else {
      canvas.width = drawW;
      canvas.height = drawH;
      ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return undefined;
      ctx.drawImage(source, 0, 0, drawW, drawH);
    }

    // Reject empty/unrendered frames (e.g. <video> before first frame is painted)
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let hasVisiblePixel = false;
    for (let i = 3; i < pixels.length; i += 16) {
      if (pixels[i] > 16) {
        hasVisiblePixel = true;
        break;
      }
    }
    if (!hasVisiblePixel) {
      return undefined;
    }

    return canvas.toDataURL('image/png');
  } catch {
    return undefined;
  }
}

const appEl = document.getElementById('app')!;

if (!document.getElementById('appVersion')) {
  const versionEl = document.createElement('div');
  versionEl.id = 'appVersion';
  versionEl.className = 'app-version';
  versionEl.textContent = `v${__APP_VERSION__}`;
  document.body.appendChild(versionEl);
}

let currentUser: UserInfo = {
  id: 'guest',
  username: 'Guest',
  avatarUrl: null,
  isDiscord: false,
};
let currentChannelId: string | null = null;
let currentUserActiveCount = 0;
let currentChannelActiveCount = 0;
let selectedPieceCount: 24 | 48 = 24;
let selectedGameMode: GameMode = 'classic';

function normalizeMediaKey(rawUrl?: string | null): string {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl, window.location.origin);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const path = parsed.pathname;
    if (
      (host === 'cdn.discordapp.com' || host === 'media.discordapp.net') &&
      (path.startsWith('/attachments/') || path.startsWith('/ephemeral-attachments/'))
    ) {
      return `discord-att:${path.toLowerCase()}`;
    }
    if (host === 'media.discordapp.net' && path.startsWith('/stickers/')) {
      return `discord-stk:${path.toLowerCase()}`;
    }
    return `${host}${path}${parsed.search}`;
  } catch {
    return rawUrl.trim();
  }
}

function findMatchingActiveChallenges(
  gif: GifItem,
  active: ChannelChallengeItem[]
): ChannelChallengeItem[] {
  const keys = new Set(
    [gif.mediaUrl, gif.previewUrl].map((u) => normalizeMediaKey(u)).filter(Boolean)
  );
  return active.filter((ch) => {
    if (gif.id && ch.klipyId && gif.id === ch.klipyId) return true;
    return (
      keys.has(normalizeMediaKey(ch.mediaUrl)) ||
      keys.has(normalizeMediaKey(ch.previewUrl))
    );
  });
}

function renderModeSquareIcon(mode: '24' | '48' | 'blocks', size = 28): string {
  if (mode === '24') {
    return `
      <svg viewBox="0 0 36 36" width="${size}" height="${size}" aria-hidden="true">
        <path d="M9 12h5.2a2.7 2.7 0 1 1 5.6 0H25v5.2a2.7 2.7 0 1 1 0 5.6V28H19.8a2.7 2.7 0 1 0-5.6 0H9v-5.2a2.7 2.7 0 1 0 0-5.6V12z"
              fill="currentColor" stroke="rgba(255,255,255,0.35)" stroke-width="1" stroke-linejoin="round"/>
      </svg>
    `;
  }
  if (mode === '48') {
    return `
      <svg viewBox="0 0 36 36" width="${size}" height="${size}" aria-hidden="true">
        <path d="M12.5 5.5h3.2a1.7 1.7 0 1 1 3.6 0h3.2v3.2a1.7 1.7 0 1 1 0 3.6v3.2h-3.2a1.7 1.7 0 1 0-3.6 0h-3.2v-3.2a1.7 1.7 0 1 0 0-3.6V5.5z"
              fill="currentColor" stroke="rgba(255,255,255,0.35)" stroke-width="0.9" stroke-linejoin="round"/>
        <path d="M5 18.5h3.2a1.7 1.7 0 1 1 3.6 0H15v3.2a1.7 1.7 0 1 1 0 3.6v3.2h-3.2a1.7 1.7 0 1 0-3.6 0H5v-3.2a1.7 1.7 0 1 0 0-3.6v-3.2z"
              fill="currentColor" stroke="rgba(255,255,255,0.35)" stroke-width="0.9" stroke-linejoin="round"/>
        <path d="M20 18.5h3.2a1.7 1.7 0 1 1 3.6 0H30v3.2a1.7 1.7 0 1 1 0 3.6v3.2h-3.2a1.7 1.7 0 1 0-3.6 0H20v-3.2a1.7 1.7 0 1 0 0-3.6v-3.2z"
              fill="currentColor" stroke="rgba(255,255,255,0.35)" stroke-width="0.9" stroke-linejoin="round"/>
      </svg>
    `;
  }
  return `
    <svg viewBox="0 0 36 36" width="${size}" height="${size}" aria-hidden="true">
      <rect x="6" y="10" width="8" height="8" rx="1.6" fill="currentColor" stroke="rgba(255,255,255,0.4)" stroke-width="1"/>
      <rect x="14" y="10" width="8" height="8" rx="1.6" fill="currentColor" stroke="rgba(255,255,255,0.4)" stroke-width="1"/>
      <rect x="14" y="18" width="8" height="8" rx="1.6" fill="currentColor" stroke="rgba(255,255,255,0.4)" stroke-width="1"/>
      <rect x="22" y="18" width="8" height="8" rx="1.6" fill="currentColor" stroke="rgba(255,255,255,0.4)" stroke-width="1"/>
    </svg>
  `;
}

let activeEngine: ClassicGifJigsaw | BlocksGifJigsaw | null = null;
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
  confirmVariant?: 'primary' | 'danger';
}): Promise<boolean> {
  return new Promise((resolve) => {
    const btnClass = options.confirmVariant === 'primary' ? 'btn btn-primary' : 'btn btn-danger';
    const backdrop = document.createElement('div');
    backdrop.className = 'confirm-backdrop';
    backdrop.innerHTML = `
      <div class="confirm-dialog" role="dialog" aria-modal="true">
        <h3>${escapeHtml(options.title)}</h3>
        <p>${escapeHtml(options.message)}</p>
        <div class="confirm-actions">
          <button class="btn" type="button" id="confirmNoBtn">Cancel</button>
          <button class="${btnClass}" type="button" id="confirmYesBtn">${escapeHtml(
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

async function confirmChallengeLimitBeforeStart(): Promise<boolean> {
  try {
    const { active } = await fetchChannelChallengeLists(currentChannelId, currentUser.id);
    currentChannelActiveCount = active.length;
    currentUserActiveCount = active.filter((ch) => ch.createdById === currentUser.id).length;
  } catch {
    // Fall back to last known counts if offline
  }

  if (currentUserActiveCount >= 3) {
    return showConfirmDialog({
      title: 'Challenge Limit Reached (3/3)',
      message:
        'You already have 3 active challenges in this channel, so you will not be able to open a new challenge after solving this puzzle.',
      confirmLabel: 'Solve anyway',
      confirmVariant: 'primary',
    });
  }

  if (currentChannelActiveCount >= 12) {
    return showConfirmDialog({
      title: 'Channel Limit Reached (12/12)',
      message:
        'This channel already has 12 active challenges, so you will not be able to open a new challenge after solving this puzzle.',
      confirmLabel: 'Solve anyway',
      confirmVariant: 'primary',
    });
  }

  return true;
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
  const cleanLower = previewUrl.split('?')[0].toLowerCase();
  if (!cleanLower.endsWith('.mp4') && !cleanLower.endsWith('.webm')) {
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
          <div class="brand">GIF Puzzle <span class="badge">Classic Jigsaw</span></div>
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
          <button class="btn btn-primary" type="submit">Search</button>
          <button class="btn" type="button" id="trendingBtn">Trending</button>
        </form>
      </div>

      <div id="bannerSlot"></div>
      <div class="gif-grid-wrap">
        <section id="challengesSection" style="display:none;">
          <h3 class="section-heading">🏆 Active Challenges in This Channel</h3>
          <div class="mode-challenges-groups">
            <div class="mode-challenges-group is-mode-24" id="challengesGroup24" style="display:none;">
              <div class="mode-group-title"><span class="mode-title-icon is-mode-24">${renderModeSquareIcon('24', 18)}</span><span>24 classic</span></div>
              <div class="challenges-strip" id="challengesStrip24"></div>
            </div>
            <div class="mode-challenges-group is-mode-48" id="challengesGroup48" style="display:none;">
              <div class="mode-group-title"><span class="mode-title-icon is-mode-48">${renderModeSquareIcon('48', 18)}</span><span>48 hard</span></div>
              <div class="challenges-strip" id="challengesStrip48"></div>
            </div>
            <div class="mode-challenges-group is-mode-blocks" id="challengesGroupBlocks" style="display:none;">
              <div class="mode-group-title"><span class="mode-title-icon is-mode-blocks">${renderModeSquareIcon('blocks', 18)}</span><span>Blocks</span></div>
              <div class="challenges-strip" id="challengesStripBlocks"></div>
            </div>
          </div>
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
    const { active, ended } = await fetchChannelChallengeLists(currentChannelId, currentUser.id);
    currentChannelActiveCount = active.length;
    currentUserActiveCount = active.filter((ch) => ch.createdById === currentUser.id).length;
    const section = document.getElementById('challengesSection');
    const group24 = document.getElementById('challengesGroup24');
    const strip24 = document.getElementById('challengesStrip24');
    const group48 = document.getElementById('challengesGroup48');
    const strip48 = document.getElementById('challengesStrip48');
    const groupBlocks = document.getElementById('challengesGroupBlocks');
    const stripBlocks = document.getElementById('challengesStripBlocks');
    const endedSection = document.getElementById('endedChallengesSection');
    const endedStrip = document.getElementById('endedChallengesStrip');

    if (section && group24 && strip24 && group48 && strip48 && groupBlocks && stripBlocks) {
      if (active.length === 0) {
        section.style.display = 'none';
      } else {
        section.style.display = 'block';
        const items24 = active.filter((ch) => ch.gameMode !== 'blocks' && ch.pieceCount !== 48);
        const items48 = active.filter((ch) => ch.gameMode !== 'blocks' && ch.pieceCount === 48);
        const itemsBlocks = active.filter((ch) => ch.gameMode === 'blocks');

        const renderGroup = (
          groupEl: HTMLElement,
          stripEl: HTMLElement,
          items: ChannelChallengeItem[]
        ) => {
          if (items.length === 0) {
            groupEl.style.display = 'none';
            stripEl.innerHTML = '';
          } else {
            groupEl.style.display = 'block';
            stripEl.innerHTML = '';
            for (const ch of items) {
              stripEl.appendChild(renderChallengeCard(ch, demoUpdaters, false));
            }
          }
        };

        renderGroup(group24, strip24, items24);
        renderGroup(group48, strip48, items48);
        renderGroup(groupBlocks, stripBlocks, itemsBlocks);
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
  const gifGridWrap = document.querySelector<HTMLElement>('.gif-grid-wrap');
  let hasAutoScrolledForSearch = Boolean(initialQuery.trim());
  let pendingScrollToResults = false;

  const scrollToGifResults = () => {
    if (!gifGridWrap) return;
    const wrapRect = gifGridWrap.getBoundingClientRect();
    const headRect = gifSectionHeading.getBoundingClientRect();
    const targetTop = gifGridWrap.scrollTop + (headRect.top - wrapRect.top) - 12;
    gifGridWrap.scrollTo({
      top: Math.max(0, targetTop),
      behavior: 'smooth',
    });
  };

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

    if (!append && pendingScrollToResults) {
      pendingScrollToResults = false;
      requestAnimationFrame(scrollToGifResults);
    }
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
      hasAutoScrolledForSearch = false;
      pendingScrollToResults = false;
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
    if (!hasAutoScrolledForSearch) {
      hasAutoScrolledForSearch = true;
      pendingScrollToResults = true;
      scrollToGifResults();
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
    if (!hasAutoScrolledForSearch) {
      hasAutoScrolledForSearch = true;
      pendingScrollToResults = true;
      scrollToGifResults();
    }
    void loadGifs(query);
  });

  trendingBtn.addEventListener('click', () => {
    if (searchDebounceTimer !== null) {
      window.clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    searchInput.value = '';
    hasAutoScrolledForSearch = false;
    pendingScrollToResults = true;
    scrollToGifResults();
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

  const body = document.createElement('div');
  body.className = 'challenge-body';

  const thumb = document.createElement('div');
  thumb.className = 'challenge-thumb';
  thumb.appendChild(createThumbElement(ch.previewUrl || ch.thumbUrl || '', demoUpdaters, 136, 104));

  const pcs = ch.pieceCount === 48 ? 48 : 24;
  const modeLabel = ch.gameMode === 'blocks' ? 'blocks' : `${pcs} pcs`;
  const countText = isEnded
    ? `${modeLabel} • ${ch.playerCount} ${ch.playerCount === 1 ? 'player' : 'players'} played`
    : `${modeLabel} • ${ch.playerCount} ${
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

  body.appendChild(meta);

  // Leaderboard list (shows up to 5 rows, scrollable for all players)
  const scores = Array.isArray(ch.topScores) ? ch.topScores : [];
  if (scores.length > 0) {
    const medals = isEnded ? ['👑', '🥈', '🥉'] : ['🥇', '🥈', '🥉'];
    const lb = document.createElement('div');
    lb.className = 'challenge-leaderboard';
    const parts = scores.map((s, idx) => {
      const prefix = medals[idx] ?? `#${idx + 1}`;
      const isMe = s.userId === currentUser.id;
      return `
        <div class="challenge-lb-row ${isMe ? 'me' : ''}">
          <span class="challenge-lb-name">${prefix} ${escapeHtml(s.username)}</span>
          <span class="challenge-lb-time">${formatTime(s.timeMs)}</span>
        </div>
      `;
    });

    lb.innerHTML = parts.join('');
    if (scores.length > 5) {
      lb.addEventListener('click', (e) => {
        if (e.target === lb && e.offsetX > lb.clientWidth) {
          e.stopPropagation();
        }
      });
    }
    body.appendChild(lb);
  }

  card.appendChild(thumb);
  card.appendChild(body);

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
      renderGameScreen(payload, true, true);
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

    card.addEventListener('click', () => {
      void renderCustomGifPreviewScreen(gif);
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

  const isBlocks = puzzle.gameMode === 'blocks';
  const totalPcs = isBlocks ? 24 : puzzle.pieceCount === 48 ? 48 : 24;
  const initialTimerLabel = existingScore ? formatTime(existingScore.timeMs) : '00.0s';
  const initialProgressLabel = alreadySolved
    ? `${totalPcs} / ${totalPcs}`
    : isBlocks
    ? `0 / ${totalPcs}`
    : `1 / ${totalPcs}`;

  appEl.innerHTML = `
    <div class="screen screen-game">
      <header class="topbar">
        <div class="topbar-left">
          <button class="btn" id="backBtn">
            <span class="label-desktop">← New GIF Challenge</span>
            <span class="label-mobile">← New</span>
          </button>
        </div>

        <div class="topbar-center">
          <div class="stat-pill">⏱️ <span id="timerText">${initialTimerLabel}</span></div>
          <div class="stat-pill">Pieces: <span id="progressText">${initialProgressLabel}</span></div>
          ${targetPillHtml}
        </div>

        <div class="topbar-right">
          <button
            type="button"
            class="board-pan-switch"
            id="oneFingerPanBtn"
            role="switch"
            aria-checked="false"
            title="Toggle 1-finger screen panning"
            ${isBlocks ? 'hidden' : ''}
          >
            <span class="board-pan-switch-track" aria-hidden="true">
              <span class="board-pan-switch-thumb"></span>
            </span>
            <span class="board-pan-switch-label">1-Finger Pan</span>
          </button>
          <button class="btn" id="ghostBtn" title="Show full GIF preview">Preview</button>
          <button class="btn ${soundEnabled ? 'btn-active' : ''}" id="soundBtn" title="Toggle snap sound">${
            soundEnabled ? '🔊' : '🔇'
          }</button>
        </div>
      </header>

      <div class="board-shell">
        <main class="board-stage ${isBlocks ? 'is-blocks-mode' : ''}" id="boardStage">
          <canvas class="board-canvas" id="boardCanvas"></canvas>
          ${
            isBlocks && !alreadySolved
              ? `<div class="blocks-controls" id="blocksControls" aria-label="Block controls">
                  <button type="button" class="btn blocks-ctrl-btn" id="blocksLeftBtn" aria-label="Move left" title="Move left (←)">◀</button>
                  <button type="button" class="btn blocks-ctrl-btn blocks-ctrl-rotate" id="blocksRotateBtn" aria-label="Rotate 90 degrees" title="Rotate 90° (↑)">↻</button>
                  <button type="button" class="btn blocks-ctrl-btn" id="blocksRightBtn" aria-label="Move right" title="Move right (→)">▶</button>
                </div>`
              : ''
          }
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
  const oneFingerPanBtn = document.getElementById('oneFingerPanBtn') as HTMLButtonElement;
  const blocksControlsEl = document.getElementById('blocksControls') as HTMLElement | null;
  let oneFingerPanEnabled = false;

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

  const animCandidates = [puzzle.thumbUrl, puzzle.previewUrl, puzzle.mediaUrl].filter(
    (u): u is string => {
      if (!u || u.startsWith('demo://')) return false;
      const clean = u.split('?')[0].toLowerCase();
      return clean.endsWith('.gif') || clean.endsWith('.webp');
    }
  );
  const rawAnimUrl =
    animCandidates.find((u) => u.split('?')[0].toLowerCase().endsWith('.gif')) ??
    animCandidates[0];
  const animatedImageSrc = rawAnimUrl ? getPlayableMediaUrl(rawAnimUrl) : null;

  const handleReady = () => {
    if (
      puzzle.isPublished &&
      !puzzle.isClosed &&
      !puzzle.thumbUrl?.includes('att=1') &&
      needsCustomThumbPng(
        puzzle.width,
        puzzle.height,
        puzzle.thumbUrl,
        puzzle.previewUrl,
        puzzle.mediaUrl
      )
    ) {
      const tryUploadThumb = (attempt = 0) => {
        if (!activeEngine || puzzle.thumbUrl?.includes('att=1')) return;
        const thumbPngBase64 = renderCustomThumbPng(
          activeEngine.getCurrentMediaSource(),
          puzzle.width,
          puzzle.height,
          puzzle.thumbUrl,
          puzzle.previewUrl,
          puzzle.mediaUrl
        );
        if (thumbPngBase64) {
          void fixPuzzleThumbnail(puzzle.id, thumbPngBase64, puzzle.width, puzzle.height).then(
            (res) => {
              if (res.thumbUrl) {
                puzzle.thumbUrl = res.thumbUrl;
              }
            }
          );
        } else if (attempt < 3) {
          window.setTimeout(() => tryUploadThumb(attempt + 1), attempt === 0 ? 250 : 600);
        }
      };
      tryUploadThumb();
    }
    if (!alreadySolved) {
      startCountdown();
    }
  };

  const handleSolved = async (elapsedMs: number) => {
    oneFingerPanBtn.hidden = true;
    if (blocksControlsEl) {
      blocksControlsEl.style.display = 'none';
    }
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
        Boolean(result.expired)
      );
    }, 650);
  };

  if (isBlocks) {
    const leftBtn = document.getElementById('blocksLeftBtn') as HTMLButtonElement | null;
    const rotateBtn = document.getElementById('blocksRotateBtn') as HTMLButtonElement | null;
    const rightBtn = document.getElementById('blocksRightBtn') as HTMLButtonElement | null;

    const blocksEngine = new BlocksGifJigsaw(canvas, puzzle, mediaSrc, {
      animatedImageSrc,
      startSolved: alreadySolved,
      waitForStart: !alreadySolved,
      onReady: handleReady,
      onLayoutChange: (controlsCenterY, controlsCenterX, isSideControls) => {
        if (blocksControlsEl) {
          blocksControlsEl.style.top = `${controlsCenterY}px`;
          blocksControlsEl.style.left = `${controlsCenterX}px`;
          blocksControlsEl.classList.toggle('is-side-controls', isSideControls);
        }
      },
      onActiveColumnChange: (col, cols) => {
        if (leftBtn) leftBtn.disabled = col <= 0;
        if (rightBtn) rightBtn.disabled = col >= cols - 1;
      },
      onProgress: (placedCount, totalPieces) => {
        progressText.textContent = `${placedCount} / ${totalPieces}`;
      },
      onPreviewChange: (showing) => {
        ghostEnabled = showing;
        ghostBtn.classList.toggle('btn-active', showing);
      },
      onSolved: handleSolved,
      onError: (msg) => {
        showToast(msg);
      },
    });
    activeEngine = blocksEngine;

    leftBtn?.addEventListener('click', () => {
      blocksEngine.moveLeft();
    });
    rotateBtn?.addEventListener('click', () => {
      blocksEngine.rotatePiece();
    });
    rightBtn?.addEventListener('click', () => {
      blocksEngine.moveRight();
    });
  } else {
    activeEngine = new ClassicGifJigsaw(canvas, puzzle, mediaSrc, {
      animatedImageSrc,
      startSolved: alreadySolved,
      waitForStart: !alreadySolved,
      onReady: handleReady,
      onProgress: (largestGroup, totalPieces, groupCount) => {
        progressText.textContent = alreadySolved
          ? `${totalPieces} / ${totalPieces}`
          : `${largestGroup} / ${totalPieces} (${groupCount} groups)`;
      },
      onPreviewChange: (showing) => {
        ghostEnabled = showing;
        ghostBtn.classList.toggle('btn-active', showing);
      },
      onSolved: handleSolved,
      onError: (msg) => {
        showToast(msg);
      },
    });
  }
  activeEngine.setSoundEnabled(soundEnabled);

  if (alreadySolved && existingScore) {
    oneFingerPanBtn.hidden = true;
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

  oneFingerPanBtn.addEventListener('click', () => {
    oneFingerPanEnabled = !oneFingerPanEnabled;
    activeEngine?.setOneFingerPanEnabled(oneFingerPanEnabled);
    oneFingerPanBtn.setAttribute('aria-checked', String(oneFingerPanEnabled));
    oneFingerPanBtn.classList.toggle('is-on', oneFingerPanEnabled);
  });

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

function showVictoryPanel(
  payload: PuzzlePayload,
  elapsedMs: number,
  scores: ScoreEntry[],
  rank: number,
  isPersonalBest: boolean,
  isJoinedChallenge: boolean,
  isExpired = false
): void {
  const stage = document.getElementById('boardStage');
  if (!stage) return;

  // Hide the in-game topbar so the completed animated GIF and victory panel get the full screen
  const topbar = document.querySelector('.topbar') as HTMLElement | null;
  if (topbar) {
    topbar.style.display = 'none';
  }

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
  const isUserLimitReached = currentUserActiveCount >= 3;
  const isChannelLimitReached = currentChannelActiveCount >= 12;
  let openChallengeBtnHtml = '';
  if (!isJoinedChallenge && !isExpired) {
    if (isUserLimitReached) {
      openChallengeBtnHtml =
        '<button class="btn" id="victoryShareBtn" disabled title="You already have 3 active challenges in this channel. End one to open another." style="flex:1 1 100%;">Limit Reached (3/3 Your Challenges)</button>';
    } else if (isChannelLimitReached) {
      openChallengeBtnHtml =
        '<button class="btn" id="victoryShareBtn" disabled title="This channel already has 12 active challenges. Wait for one to end." style="flex:1 1 100%;">Channel Limit Reached (12/12)</button>';
    } else {
      openChallengeBtnHtml =
        '<button class="btn btn-primary" id="victoryShareBtn" style="flex:1 1 100%;">🏆 Open Challenge in Chat</button>';
    }
  }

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

  const actionsHtml = openChallengeBtnHtml
    ? `<div class="modal-actions">${openChallengeBtnHtml}</div>`
    : '';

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

    ${actionsHtml}
  `;

  stage.appendChild(panel);

  const updateVictoryReserve = () => {
    if (!panel.isConnected) {
      window.removeEventListener('resize', updateVictoryReserve);
      return;
    }
    const isWide = window.innerWidth > 768;
    if (isWide) {
      activeEngine?.setSolvedPanelReserve(356, 0);
    } else {
      const bottomReserve = Math.min(
        Math.round(stage.clientHeight * 0.5),
        panel.offsetHeight + 16
      );
      activeEngine?.setSolvedPanelReserve(0, bottomReserve);
    }
  };
  updateVictoryReserve();
  requestAnimationFrame(updateVictoryReserve);
  window.addEventListener('resize', updateVictoryReserve);

  const victoryShareBtn = panel.querySelector('#victoryShareBtn') as HTMLButtonElement | null;
  if (victoryShareBtn && !victoryShareBtn.disabled) {
    victoryShareBtn.addEventListener('click', async () => {
      victoryShareBtn.disabled = true;
      victoryShareBtn.textContent = 'Opening challenge...';

      const thumbPngBase64 = renderCustomThumbPng(
        activeEngine?.getCurrentMediaSource() ?? null,
        payload.puzzle.width,
        payload.puzzle.height,
        payload.puzzle.thumbUrl,
        payload.puzzle.previewUrl,
        payload.puzzle.mediaUrl
      );

      const pub = await publishPuzzle(payload.puzzle.id, thumbPngBase64);
      if (pub.published) {
        if (!payload.puzzle.isPublished) {
          currentUserActiveCount += 1;
          currentChannelActiveCount += 1;
        }
        payload.puzzle.isPublished = true;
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
        currentUserActiveCount = Math.max(currentUserActiveCount, 3);
        victoryShareBtn.disabled = true;
        victoryShareBtn.className = 'btn';
        victoryShareBtn.textContent = 'Limit Reached (3/3 Your Challenges)';
        victoryShareBtn.title =
          pub.error ||
          'You already have 3 active challenges in this channel. End one to open another.';
        showToast(pub.error || 'Limit reached: max 3 active challenges per user.');
        return;
      }

      if (pub.code === 'CHANNEL_LIMIT') {
        currentChannelActiveCount = Math.max(currentChannelActiveCount, 12);
        victoryShareBtn.disabled = true;
        victoryShareBtn.className = 'btn';
        victoryShareBtn.textContent = 'Channel Limit Reached (12/12)';
        victoryShareBtn.title =
          pub.error ||
          'This channel already has 12 active challenges. Wait for one to end.';
        showToast(pub.error || 'Channel limit reached: max 12 active challenges.');
        return;
      }

      victoryShareBtn.disabled = false;
      victoryShareBtn.textContent = '🏆 Open Challenge in Chat';
      showToast(pub.error || 'Could not open challenge.');
    });
  }
}

async function renderCustomGifPreviewScreen(gif: GifItem): Promise<void> {
  cleanupGame();
  cleanupDemoPreviews();

  const resolvedGif: GifItem = { ...gif };
  const demoUpdaters: Array<(t: number) => void> = [];

  const { active } = currentChannelId
    ? await fetchChannelChallengeLists(currentChannelId, currentUser.id)
    : { active: [] };
  currentChannelActiveCount = active.length;
  currentUserActiveCount = active.filter((ch) => ch.createdById === currentUser.id).length;

  const matchingChallenges = findMatchingActiveChallenges(resolvedGif, active);
  const has24 = matchingChallenges.some((c) => c.gameMode !== 'blocks' && c.pieceCount !== 48);
  const has48 = matchingChallenges.some((c) => c.gameMode !== 'blocks' && c.pieceCount === 48);
  const hasBlocks = matchingChallenges.some((c) => c.gameMode === 'blocks');
  const allModesTaken = has24 && has48 && hasBlocks;

  if (
    (selectedGameMode === 'classic' && selectedPieceCount === 24 && has24) ||
    (selectedGameMode === 'classic' && selectedPieceCount === 48 && has48) ||
    (selectedGameMode === 'blocks' && hasBlocks)
  ) {
    if (!has24) {
      selectedGameMode = 'classic';
      selectedPieceCount = 24;
    } else if (!has48) {
      selectedGameMode = 'classic';
      selectedPieceCount = 48;
    } else if (!hasBlocks) {
      selectedGameMode = 'blocks';
      selectedPieceCount = 24;
    }
  }

  const existingListHtml =
    matchingChallenges.length > 0
      ? `
        <div class="custom-existing-section">
          <div class="custom-existing-heading">🏆 Active Challenges for This GIF</div>
          <div class="custom-existing-list" id="customExistingList">
            ${matchingChallenges
              .map((ch) => {
                const modeKey: '24' | '48' | 'blocks' =
                  ch.gameMode === 'blocks'
                    ? 'blocks'
                    : ch.pieceCount === 48
                    ? '48'
                    : '24';
                const modeTitle =
                  modeKey === 'blocks'
                    ? 'Blocks'
                    : modeKey === '48'
                    ? '48 hard'
                    : '24 classic';
                const hasPlayed = ch.myTimeMs !== null && ch.myTimeMs !== undefined;
                const statusText = hasPlayed
                  ? `✅ Played • #${ch.myRank ?? 1} (${formatTime(ch.myTimeMs!)})`
                  : ch.bestTimeMs !== null && ch.bestUsername
                  ? `🥇 ${formatTime(ch.bestTimeMs)} • ${escapeHtml(ch.bestUsername)}`
                  : 'Be the first to solve!';
                const subText = `${ch.playerCount} ${
                  ch.playerCount === 1 ? 'player' : 'players'
                } • ⏳ ${formatTimeLeft(ch.expiresAt)}`;

                const scores = Array.isArray(ch.topScores) ? ch.topScores : [];
                const medals = ['🥇', '🥈', '🥉'];
                const lbHtml =
                  scores.length > 0
                    ? `<div class="challenge-leaderboard custom-existing-lb">${scores
                        .map((s, idx) => {
                          const prefix = medals[idx] ?? `#${idx + 1}`;
                          const isMe = s.userId === currentUser.id;
                          return `
                            <div class="challenge-lb-row ${isMe ? 'me' : ''}">
                              <span class="challenge-lb-name">${prefix} ${escapeHtml(s.username)}</span>
                              <span class="challenge-lb-time">${formatTime(s.timeMs)}</span>
                            </div>
                          `;
                        })
                        .join('')}</div>`
                    : '';

                const modeClass =
                  modeKey === 'blocks'
                    ? 'is-mode-blocks'
                    : modeKey === '48'
                    ? 'is-mode-48'
                    : 'is-mode-24';

                return `
                  <button type="button" class="custom-existing-item ${modeClass} ${hasPlayed ? 'is-played' : ''}" data-challenge-id="${escapeHtml(ch.id)}" data-played="${hasPlayed ? '1' : '0'}" title="${modeTitle}">
                    <span class="custom-existing-icon ${modeClass}" aria-label="${modeTitle}">
                      ${renderModeSquareIcon(modeKey)}
                    </span>
                    <span class="custom-existing-body">
                      <span class="custom-existing-top">
                        <span class="custom-existing-info">
                          <span class="custom-existing-stat ${hasPlayed ? 'is-played' : ''}">${statusText}</span>
                          <span class="custom-existing-sub">${escapeHtml(subText)}</span>
                        </span>
                        <span class="custom-existing-cta">${hasPlayed ? 'Replay' : 'Play'}</span>
                      </span>
                      ${lbHtml}
                    </span>
                  </button>
                `;
              })
              .join('')}
          </div>
        </div>
      `
      : '';

  const headerTitle = matchingChallenges.length > 0 ? 'GIF Challenges' : 'Create Puzzle';
  const headerSub = allModesTaken
    ? 'All modes are active for this GIF — pick one below to play.'
    : matchingChallenges.length > 0
    ? 'Join an existing challenge below or start a new mode.'
    : 'Choose difficulty and solve to open a 24h challenge in this channel.';

  const modeButtonsHtml = allModesTaken
    ? ''
    : `
          <div class="custom-gif-pieces" role="group" aria-label="Puzzle mode">
            <button
              type="button"
              class="btn custom-piece-btn ${selectedGameMode === 'classic' && selectedPieceCount === 24 && !has24 ? 'btn-active' : ''} ${has24 ? 'is-disabled' : ''}"
              data-mode="classic"
              data-pieces="24"
              ${has24 ? 'disabled' : ''}
            >
              <span class="custom-piece-icon is-mode-24">${renderModeSquareIcon('24', 22)}</span>
              <span>24 pcs</span>
              <span class="custom-piece-sub">${has24 ? 'Already active' : 'Classic (6×4)'}</span>
            </button>
            <button
              type="button"
              class="btn custom-piece-btn ${selectedGameMode === 'classic' && selectedPieceCount === 48 && !has48 ? 'btn-active' : ''} ${has48 ? 'is-disabled' : ''}"
              data-mode="classic"
              data-pieces="48"
              ${has48 ? 'disabled' : ''}
            >
              <span class="custom-piece-icon is-mode-48">${renderModeSquareIcon('48', 22)}</span>
              <span>48 pcs</span>
              <span class="custom-piece-sub">${has48 ? 'Already active' : 'Hard (8×6)'}</span>
            </button>
            <button
              type="button"
              class="btn custom-piece-btn ${selectedGameMode === 'blocks' && !hasBlocks ? 'btn-active' : ''} ${hasBlocks ? 'is-disabled' : ''}"
              data-mode="blocks"
              data-pieces="24"
              ${hasBlocks ? 'disabled' : ''}
            >
              <span class="custom-piece-icon is-mode-blocks">${renderModeSquareIcon('blocks', 22)}</span>
              <span>Blocks</span>
              <span class="custom-piece-sub">${hasBlocks ? 'Already active' : '(6×4)'}</span>
            </button>
          </div>
      `;

  appEl.innerHTML = `
    <div class="screen">
      <header class="topbar">
        <div class="topbar-left">
          <button class="btn" id="customBackBtn" type="button">← Main Menu</button>
        </div>
        <div class="topbar-right">
          ${renderUserPill()}
        </div>
      </header>

      <div class="custom-gif-stage">
        <div class="custom-gif-card">
          <div class="custom-gif-header">
            <h2>${headerTitle}</h2>
            <p>${headerSub}</p>
          </div>

          <div class="custom-gif-preview ${matchingChallenges.length > 0 ? 'is-compact' : ''}" id="customGifPreview"></div>

          ${existingListHtml}

          ${modeButtonsHtml}

          <div class="custom-gif-actions">
            ${
              allModesTaken
                ? ''
                : `<button class="btn btn-primary custom-gif-start-btn" id="customStartBtn" type="button">Play</button>`
            }
            <button class="btn custom-gif-exit-btn ${allModesTaken ? 'is-full' : ''}" id="customExitBtn" type="button">
              Main Menu
            </button>
          </div>
        </div>
      </div>
    </div>
  `;

  const previewBox = document.getElementById('customGifPreview')!;
  const previewSrc = resolvedGif.previewUrl || resolvedGif.mediaUrl;
  const mediaEl = createThumbElement(
    previewSrc,
    demoUpdaters,
    resolvedGif.width || 420,
    resolvedGif.height || 315
  );

  const mediaWrap = document.createElement('div');
  mediaWrap.className = 'custom-gif-media-wrap';
  const overlayCanvas = document.createElement('canvas');
  overlayCanvas.className = 'custom-gif-cut-overlay';

  let activeMediaEl: HTMLElement = mediaEl;

  const shouldUseBlackOutline = (el: HTMLElement): boolean => {
    try {
      let ready = false;
      if (el instanceof HTMLImageElement) {
        ready = el.complete && el.naturalWidth > 0;
      } else if (el instanceof HTMLVideoElement) {
        ready = el.readyState >= 2 && el.videoWidth > 0;
      } else if (el instanceof HTMLCanvasElement) {
        ready = el.width > 0 && el.height > 0;
      }
      if (!ready) return false;

      const sample = document.createElement('canvas');
      sample.width = 16;
      sample.height = 16;
      const sctx = sample.getContext('2d', { willReadFrequently: true });
      if (!sctx) return false;
      sctx.drawImage(el as CanvasImageSource, 0, 0, 16, 16);
      const data = sctx.getImageData(0, 0, 16, 16).data;
      let lumSum = 0;
      let count = 0;
      for (let i = 0; i < data.length; i += 4) {
        const a = data[i + 3];
        if (a < 16) continue;
        lumSum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        count++;
      }
      if (count === 0) return false;
      return lumSum / count >= 112;
    } catch {
      return false;
    }
  };

  const drawModeCutPreview = () => {
    if (allModesTaken) {
      overlayCanvas.style.display = 'none';
      return;
    }
    const w = activeMediaEl.clientWidth;
    const h = activeMediaEl.clientHeight;
    if (w <= 0 || h <= 0) return;

    overlayCanvas.style.display = 'block';
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    overlayCanvas.width = Math.round(w * dpr);
    overlayCanvas.height = Math.round(h * dpr);

    const ctx = overlayCanvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const isLandscape = (resolvedGif.width || w) >= (resolvedGif.height || h);
    const isBlocks = selectedGameMode === 'blocks';
    const is48 = !isBlocks && selectedPieceCount === 48;
    const cols = isLandscape ? (is48 ? 8 : 6) : is48 ? 6 : 4;
    const rows = isLandscape ? (is48 ? 6 : 4) : is48 ? 8 : 6;

    let seed = 1337;
    const seedKey = resolvedGif.id || 'preview';
    for (let i = 0; i < seedKey.length; i++) {
      seed = (seed * 31 + seedKey.charCodeAt(i)) >>> 0;
    }
    const geom = generateOrganicPuzzle(w, h, cols, rows, createRng(seed));

    const useBlack = shouldUseBlackOutline(activeMediaEl);
    const outlineStroke = useBlack ? 'rgba(0, 0, 0, 0.32)' : 'rgba(255, 255, 255, 0.35)';

    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    if (isBlocks) {
      const solvedIds = new Set<number>();
      for (const p of geom.pieces) {
        if (p.row >= rows - 2) {
          solvedIds.add(p.id);
        } else if (p.row === rows - 3 && (p.col === 1 || p.col === 2)) {
          solvedIds.add(p.id);
        }
      }

      // Half-transparent veil over the whole background image, punched out for solved pieces
      ctx.fillStyle = 'rgba(17, 18, 20, 0.56)';
      ctx.fillRect(0, 0, w, h);

      ctx.save();
      ctx.globalCompositeOperation = 'destination-out';
      ctx.fillStyle = '#000';
      for (const p of geom.pieces) {
        if (solvedIds.has(p.id)) {
          ctx.fill(p.path);
        }
      }
      ctx.restore();

      ctx.strokeStyle = outlineStroke;
      ctx.lineWidth = 1.1;
      for (const p of geom.pieces) {
        if (!solvedIds.has(p.id)) continue;
        ctx.stroke(p.path);
      }
    } else {
      ctx.strokeStyle = outlineStroke;
      ctx.lineWidth = 1.1;
      for (const p of geom.pieces) {
        ctx.stroke(p.path);
      }
    }
  };

  let cutObserver: ResizeObserver | null =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          drawModeCutPreview();
        })
      : null;

  let didFixMatchingThumbs = false;
  const fixMatchingVideoThumbnails = () => {
    if (didFixMatchingThumbs || matchingChallenges.length === 0) return;
    const w = resolvedGif.width || 0;
    const h = resolvedGif.height || 0;
    if (w <= 0 || h <= 0) return;
    const needsFix = matchingChallenges.filter(
      (ch) =>
        !ch.thumbUrl?.includes('att=1') &&
        needsCustomThumbPng(w, h, ch.thumbUrl, ch.previewUrl, ch.mediaUrl)
    );
    if (needsFix.length === 0) {
      didFixMatchingThumbs = true;
      return;
    }
    const thumbPngBase64 = renderCustomThumbPng(
      activeMediaEl as CanvasImageSource,
      w,
      h,
      needsFix[0].thumbUrl,
      needsFix[0].previewUrl,
      needsFix[0].mediaUrl
    );
    if (!thumbPngBase64) return;
    didFixMatchingThumbs = true;
    for (const ch of needsFix) {
      void fixPuzzleThumbnail(ch.id, thumbPngBase64, w, h).then((res) => {
        if (res.thumbUrl) {
          ch.thumbUrl = res.thumbUrl;
        }
      });
    }
  };

  const bindMediaElement = (el: HTMLElement) => {
    activeMediaEl = el;
    cutObserver?.observe(el);
    if (el instanceof HTMLImageElement) {
      el.loading = 'eager';
      const onImgReady = () => {
        if (el.naturalWidth > 0 && el.naturalHeight > 0) {
          resolvedGif.width = el.naturalWidth;
          resolvedGif.height = el.naturalHeight;
        }
        drawModeCutPreview();
        fixMatchingVideoThumbnails();
      };
      el.addEventListener('load', onImgReady);
      if (el.complete && el.naturalWidth > 0) {
        onImgReady();
      }
    } else if (el instanceof HTMLVideoElement) {
      el.preload = 'auto';
      const onMeta = () => {
        if (el.videoWidth > 0 && el.videoHeight > 0) {
          resolvedGif.width = el.videoWidth;
          resolvedGif.height = el.videoHeight;
        }
        drawModeCutPreview();
      };
      const onData = () => {
        drawModeCutPreview();
        fixMatchingVideoThumbnails();
      };
      const onFrameProgress = () => {
        if (!didFixMatchingThumbs) {
          drawModeCutPreview();
          fixMatchingVideoThumbnails();
        }
      };
      el.addEventListener('loadedmetadata', onMeta);
      el.addEventListener('loadeddata', onData);
      el.addEventListener('canplay', onFrameProgress);
      el.addEventListener('timeupdate', onFrameProgress);
      if (el.readyState >= 1) onMeta();
      if (el.readyState >= 2) {
        onData();
      }
      void el.play().catch(() => {});
    }
  };

  bindMediaElement(mediaEl);

  if (mediaEl instanceof HTMLImageElement) {
    mediaEl.addEventListener(
      'error',
      () => {
        if (resolvedGif.mediaUrl && resolvedGif.mediaUrl !== previewSrc) {
          const fallbackEl = createThumbElement(resolvedGif.mediaUrl, demoUpdaters);
          cutObserver?.unobserve(mediaEl);
          mediaWrap.replaceChild(fallbackEl, mediaEl);
          bindMediaElement(fallbackEl);
          requestAnimationFrame(drawModeCutPreview);
        }
      },
      { once: true }
    );
  }

  mediaWrap.appendChild(mediaEl);
  mediaWrap.appendChild(overlayCanvas);
  previewBox.appendChild(mediaWrap);
  requestAnimationFrame(drawModeCutPreview);

  if (demoUpdaters.length > 0) {
    const animateDemos = () => {
      const t = performance.now() / 1000;
      for (const fn of demoUpdaters) fn(t);
      demoPreviewRaf = requestAnimationFrame(animateDemos);
    };
    demoPreviewRaf = requestAnimationFrame(animateDemos);
  }

  const existingItems = Array.from(
    document.querySelectorAll<HTMLButtonElement>('.custom-existing-item')
  );
  for (const item of existingItems) {
    item.addEventListener('click', async () => {
      const challengeId = item.dataset.challengeId;
      if (!challengeId || item.disabled) return;
      item.disabled = true;
      item.style.opacity = '0.6';
      const payload = await fetchPuzzle(challengeId);
      if (!payload || isPuzzleChallengeEnded(payload.puzzle)) {
        showToast('This challenge has already ended.');
        void renderPickerScreen();
        return;
      }
      const forceReplay = item.dataset.played === '1';
      renderGameScreen(payload, true, forceReplay);
    });
  }

  const pieceBtns = Array.from(
    document.querySelectorAll<HTMLButtonElement>('.custom-piece-btn')
  );
  for (const btn of pieceBtns) {
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      selectedGameMode = btn.dataset.mode === 'blocks' ? 'blocks' : 'classic';
      selectedPieceCount = btn.dataset.pieces === '48' ? 48 : 24;
      for (const b of pieceBtns) {
        b.classList.toggle('btn-active', b === btn);
      }
      drawModeCutPreview();
    });
  }

  const exitToMenu = () => {
    cutObserver?.disconnect();
    cutObserver = null;
    void renderPickerScreen();
  };
  document.getElementById('customBackBtn')!.addEventListener('click', exitToMenu);
  document.getElementById('customExitBtn')!.addEventListener('click', exitToMenu);

  const startBtn = document.getElementById('customStartBtn') as HTMLButtonElement | null;
  startBtn?.addEventListener('click', async () => {
    if (allModesTaken) return;
    startBtn.disabled = true;
    startBtn.textContent = 'Checking...';
    const proceed = await confirmChallengeLimitBeforeStart();
    if (!proceed) {
      startBtn.disabled = false;
      startBtn.textContent = 'Play';
      return;
    }
    startBtn.textContent = 'Starting...';
    const payload = await createPuzzle(
      resolvedGif,
      currentUser,
      currentChannelId,
      selectedPieceCount,
      selectedGameMode
    );
    renderGameScreen(payload, false);
  });
}

async function openGifChallengesForSolvedPuzzle(payload: PuzzlePayload): Promise<void> {
  if (!currentChannelId && payload.puzzle.channelId) {
    currentChannelId = payload.puzzle.channelId;
  }
  const gifFromPuzzle: GifItem = {
    id: payload.puzzle.klipyId || payload.puzzle.id,
    title: payload.puzzle.title,
    mediaUrl: payload.puzzle.mediaUrl,
    previewUrl: payload.puzzle.previewUrl,
    thumbUrl: payload.puzzle.thumbUrl,
    width: payload.puzzle.width,
    height: payload.puzzle.height,
  };
  await renderCustomGifPreviewScreen(gifFromPuzzle);
}

let checkingPendingLaunch = false;

async function checkAndOpenPendingLaunch(): Promise<boolean> {
  if (checkingPendingLaunch || !currentUser.id || currentUser.id === 'guest') {
    return false;
  }
  checkingPendingLaunch = true;
  try {
    const pending = await consumePendingLaunch(currentUser.id);
    if (!pending) return false;

    if (pending.customGif) {
      await renderCustomGifPreviewScreen(pending.customGif);
      return true;
    }

    if (!pending.puzzleId) return false;
    const payload = await fetchPuzzle(pending.puzzleId);
    if (payload && !isPuzzleChallengeEnded(payload.puzzle)) {
      const alreadySolved = payload.scores.some((s) => s.userId === currentUser.id);
      if (alreadySolved) {
        await openGifChallengesForSolvedPuzzle(payload);
        return true;
      }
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

    if (initialPuzzleId) {
      const payload = await fetchPuzzle(initialPuzzleId);
      if (payload && !isPuzzleChallengeEnded(payload.puzzle)) {
        const alreadySolved = payload.scores.some((s) => s.userId === currentUser.id);
        if (alreadySolved) {
          await openGifChallengesForSolvedPuzzle(payload);
        } else {
          renderGameScreen(payload, true);
        }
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
