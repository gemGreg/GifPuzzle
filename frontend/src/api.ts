import { DEMO_GIFS } from './demoGifs';
import { getApiBase, getAuthHeaders } from './discord';
import type {
  ChannelChallengeItem,
  GifItem,
  PuzzlePayload,
  PuzzleRecord,
  ScoreEntry,
  SubmitScoreResponse,
  UserInfo,
} from './types';

export interface GifSearchResponse {
  configured: boolean;
  items: GifItem[];
  hasNext?: boolean;
  usingFallback?: boolean;
}

export function getPlayableMediaUrl(mediaUrl: string): string {
  if (mediaUrl.startsWith('demo://')) {
    return mediaUrl;
  }
  const thumbMatch = mediaUrl.match(/\/api\/puzzles\/([a-zA-Z0-9_-]+)\/thumb\.png(?:[?#]|$)/);
  if (thumbMatch) {
    return `${getApiBase()}/puzzles/${encodeURIComponent(thumbMatch[1])}/thumb.png`;
  }
  return `${getApiBase()}/media?url=${encodeURIComponent(mediaUrl)}`;
}

function getPreferredGifQuality(): 'desktop' | 'mobile' {
  if (typeof window === 'undefined') return 'mobile';
  const isMobile =
    window.matchMedia('(pointer: coarse)').matches || window.innerWidth <= 768;
  return isMobile ? 'mobile' : 'desktop';
}

export async function fetchTrendingGifs(
  customerId: string,
  page = 1,
  signal?: AbortSignal
): Promise<GifSearchResponse> {
  try {
    const locale = navigator.language?.slice(0, 2) || 'en';
    const quality = getPreferredGifQuality();
    const res = await fetch(
      `${getApiBase()}/gifs/trending?per_page=20&page=${page}&customer_id=${encodeURIComponent(
        customerId
      )}&locale=${encodeURIComponent(locale)}&quality=${quality}`,
      { signal }
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as {
      configured: boolean;
      items: GifItem[];
      hasNext?: boolean;
    };
    if (!data.configured || (page === 1 && data.items.length === 0)) {
      return { configured: false, items: DEMO_GIFS, hasNext: false, usingFallback: true };
    }
    return { configured: true, items: data.items, hasNext: Boolean(data.hasNext) };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    return { configured: false, items: DEMO_GIFS, hasNext: false, usingFallback: true };
  }
}

export async function searchKlipyGifs(
  query: string,
  customerId: string,
  page = 1,
  signal?: AbortSignal
): Promise<GifSearchResponse> {
  const trimmed = query.trim();
  if (!trimmed) {
    return fetchTrendingGifs(customerId, page, signal);
  }

  try {
    const locale = navigator.language?.slice(0, 2) || 'en';
    const quality = getPreferredGifQuality();
    const res = await fetch(
      `${getApiBase()}/gifs/search?q=${encodeURIComponent(
        trimmed
      )}&per_page=20&page=${page}&customer_id=${encodeURIComponent(
        customerId
      )}&locale=${encodeURIComponent(locale)}&quality=${quality}`,
      { signal }
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as {
      configured: boolean;
      items: GifItem[];
      hasNext?: boolean;
    };
    if (!data.configured) {
      return { configured: false, items: DEMO_GIFS, hasNext: false, usingFallback: true };
    }
    return { configured: true, items: data.items, hasNext: Boolean(data.hasNext) };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    return { configured: false, items: DEMO_GIFS, hasNext: false, usingFallback: true };
  }
}

// Local storage fallback so developers can play even before running `wrangler dev`
function localPuzzleKey(id: string): string {
  return `gifpuzzle_local_puzzle_${id}`;
}

function createLocalPuzzle(
  gif: GifItem,
  user: UserInfo,
  channelId: string | null,
  pieceCount: number,
  gameMode: 'classic' | 'blocks' = 'classic'
): PuzzlePayload {
  const id = Math.random().toString(36).slice(2, 10);
  const puzzle: PuzzleRecord = {
    id,
    klipyId: gif.id,
    title: gif.title,
    mediaUrl: gif.mediaUrl,
    previewUrl: gif.previewUrl,
    width: gif.width,
    height: gif.height,
    pieceCount,
    gameMode,
    seed: Math.floor(Math.random() * 1_000_000_000) || 42,
    channelId,
    createdById: user.id,
    createdByName: user.username,
    createdAt: Date.now(),
  };
  const payload: PuzzlePayload = { puzzle, scores: [] };
  try {
    localStorage.setItem(localPuzzleKey(id), JSON.stringify(payload));
  } catch {
    // Ignore
  }
  return payload;
}

export async function createPuzzle(
  gif: GifItem,
  user: UserInfo,
  channelId: string | null,
  pieceCount = 24,
  gameMode: 'classic' | 'blocks' = 'classic'
): Promise<PuzzlePayload> {
  try {
    const res = await fetch(`${getApiBase()}/puzzles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({
        klipyId: gif.id,
        title: gif.title,
        mediaUrl: gif.mediaUrl,
        previewUrl: gif.previewUrl,
        thumbUrl: gif.thumbUrl || gif.previewUrl,
        width: gif.width,
        height: gif.height,
        pieceCount,
        gameMode,
        channelId,
        createdById: user.id,
        createdByName: user.username,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as PuzzlePayload;
  } catch {
    return createLocalPuzzle(gif, user, channelId, pieceCount, gameMode);
  }
}

export async function fetchChannelChallengeLists(
  channelId: string | null,
  userId?: string | null
): Promise<{ active: ChannelChallengeItem[]; ended: ChannelChallengeItem[] }> {
  if (!channelId) return { active: [], ended: [] };
  try {
    const query = userId ? `?userId=${encodeURIComponent(userId)}` : '';
    const res = await fetch(
      `${getApiBase()}/channels/${encodeURIComponent(channelId)}/puzzles${query}`
    );
    if (!res.ok) return { active: [], ended: [] };
    const data = (await res.json()) as {
      items?: ChannelChallengeItem[];
      endedItems?: ChannelChallengeItem[];
    };
    return {
      active: Array.isArray(data.items) ? data.items : [],
      ended: Array.isArray(data.endedItems) ? data.endedItems : [],
    };
  } catch {
    return { active: [], ended: [] };
  }
}

export async function fetchChannelChallenges(
  channelId: string | null,
  userId?: string | null
): Promise<ChannelChallengeItem[]> {
  const { active } = await fetchChannelChallengeLists(channelId, userId);
  return active;
}

export async function checkChannelBotStatus(channelId: string | null): Promise<boolean> {
  if (!channelId) return false;
  try {
    const res = await fetch(
      `${getApiBase()}/channels/${encodeURIComponent(channelId)}/bot-status`
    );
    if (!res.ok) return false;
    const data = (await res.json()) as { hasBot?: boolean };
    return Boolean(data.hasBot);
  } catch {
    return false;
  }
}

export async function fetchPuzzle(puzzleId: string): Promise<PuzzlePayload | null> {
  try {
    const res = await fetch(`${getApiBase()}/puzzles/${encodeURIComponent(puzzleId)}`);
    if (res.ok) {
      return (await res.json()) as PuzzlePayload;
    }
  } catch {
    // Fall back to local storage
  }

  try {
    const saved = localStorage.getItem(localPuzzleKey(puzzleId));
    if (saved) {
      return JSON.parse(saved) as PuzzlePayload;
    }
  } catch {
    // Ignore
  }
  return null;
}

export async function markPuzzleStarted(puzzleId: string, user: UserInfo): Promise<void> {
  try {
    await fetch(`${getApiBase()}/puzzles/${encodeURIComponent(puzzleId)}/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ userId: user.id, username: user.username }),
    });
  } catch {
    // Ignore
  }
}

export async function publishPuzzle(
  puzzleId: string,
  thumbPngBase64?: string
): Promise<{
  published: boolean;
  postedByBot: boolean;
  viaBot?: boolean;
  expiresAt?: number | null;
  error?: string;
  code?: string;
}> {
  try {
    const headers: Record<string, string> = { ...getAuthHeaders() };
    let body: string | undefined;
    if (thumbPngBase64) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify({ thumbPngBase64 });
    }
    const res = await fetch(`${getApiBase()}/puzzles/${encodeURIComponent(puzzleId)}/publish`, {
      method: 'POST',
      headers,
      body,
    });
    if (!res.ok) {
      const errData = (await res.json().catch(() => null)) as {
        error?: string;
        code?: string;
      } | null;
      return {
        published: false,
        postedByBot: false,
        error: errData?.error,
        code: errData?.code,
      };
    }
    return (await res.json()) as {
      published: boolean;
      postedByBot: boolean;
      viaBot?: boolean;
      expiresAt?: number | null;
    };
  } catch {
    return { published: false, postedByBot: false };
  }
}

export async function fixPuzzleThumbnail(
  puzzleId: string,
  thumbPngBase64: string,
  width?: number,
  height?: number
): Promise<{ updated: boolean; thumbUrl?: string; chatSynced?: boolean }> {
  try {
    const res = await fetch(`${getApiBase()}/puzzles/${encodeURIComponent(puzzleId)}/thumb`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify({ thumbPngBase64, width, height }),
    });
    if (!res.ok) {
      return { updated: false };
    }
    return (await res.json()) as { updated: boolean; thumbUrl?: string; chatSynced?: boolean };
  } catch {
    return { updated: false };
  }
}

export async function cancelPuzzle(puzzleId: string, userId: string): Promise<boolean> {
  try {
    const res = await fetch(`${getApiBase()}/puzzles/${encodeURIComponent(puzzleId)}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ userId }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface PendingLaunchPayload {
  puzzleId: string | null;
  customGif: GifItem | null;
}

export async function consumePendingLaunch(
  userId: string
): Promise<PendingLaunchPayload | null> {
  if (!userId) return null;
  try {
    const res = await fetch(
      `${getApiBase()}/pending-launch?userId=${encodeURIComponent(userId)}&t=${Date.now()}`,
      { cache: 'no-store', headers: { ...getAuthHeaders() } }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      puzzleId?: string | null;
      customGif?: GifItem | null;
    };
    const puzzleId = data.puzzleId ?? null;
    const customGif = data.customGif ?? null;
    if (!puzzleId && !customGif) return null;
    return { puzzleId, customGif };
  } catch {
    return null;
  }
}

export async function submitScore(
  puzzleId: string,
  user: UserInfo,
  timeMs: number
): Promise<SubmitScoreResponse> {
  try {
    const res = await fetch(`${getApiBase()}/puzzles/${encodeURIComponent(puzzleId)}/scores`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({
        userId: user.id,
        username: user.username,
        avatarUrl: user.avatarUrl,
        timeMs: Math.round(timeMs),
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as SubmitScoreResponse;
  } catch {
    // Local fallback
    const key = localPuzzleKey(puzzleId);
    const saved = localStorage.getItem(key);
    const payload: PuzzlePayload | null = saved ? (JSON.parse(saved) as PuzzlePayload) : null;
    const scores: ScoreEntry[] = payload?.scores ?? [];
    const existing = scores.find((s) => s.userId === user.id);
    const isPersonalBest = !existing || timeMs < existing.timeMs;

    if (existing) {
      if (timeMs < existing.timeMs) {
        existing.timeMs = Math.round(timeMs);
        existing.solvedAt = Date.now();
      }
    } else {
      scores.push({
        userId: user.id,
        username: user.username,
        avatarUrl: user.avatarUrl,
        timeMs: Math.round(timeMs),
        solvedAt: Date.now(),
      });
    }

    scores.sort((a, b) => a.timeMs - b.timeMs);
    if (payload) {
      payload.scores = scores;
      try {
        localStorage.setItem(key, JSON.stringify(payload));
      } catch {
        // Ignore
      }
    }

    const rank = scores.findIndex((s) => s.userId === user.id) + 1;
    return { isPersonalBest, rank, scores };
  }
}
