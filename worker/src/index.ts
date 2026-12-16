export interface Env {
  DB?: D1Database;
  ASSETS?: Fetcher;
  DISCORD_CLIENT_ID?: string;
  DISCORD_CLIENT_SECRET?: string;
  KLIPY_APP_KEY?: string;
}

interface KlipyFormat {
  url?: string;
  width?: number;
  height?: number;
  size?: number;
}

interface KlipyTier {
  mp4?: KlipyFormat;
  webm?: KlipyFormat;
  gif?: KlipyFormat;
  webp?: KlipyFormat;
  jpg?: KlipyFormat;
}

interface KlipyGifRaw {
  id?: string | number;
  slug?: string;
  title?: string;
  file?: {
    hd?: KlipyTier;
    md?: KlipyTier;
    sm?: KlipyTier;
    xs?: KlipyTier;
  };
}

interface GifItem {
  id: string;
  title: string;
  mediaUrl: string;
  previewUrl: string;
  width: number;
  height: number;
}

interface StoredPuzzle {
  id: string;
  klipyId: string;
  title: string;
  mediaUrl: string;
  previewUrl: string;
  width: number;
  height: number;
  seed: number;
  channelId: string | null;
  createdById: string;
  createdByName: string;
  createdAt: number;
}

interface StoredScore {
  userId: string;
  username: string;
  avatarUrl: string | null;
  timeMs: number;
  solvedAt: number;
}

// Lightweight in-memory fallback when D1 database binding (DB) is not attached yet
const memoryPuzzles = new Map<string, StoredPuzzle>();
const memoryScores = new Map<string, StoredScore[]>();

let dbSchemaReady = false;

async function ensureDbSchema(db: D1Database): Promise<void> {
  if (dbSchemaReady) return;
  await db.batch([
    db.prepare(`
      CREATE TABLE IF NOT EXISTS puzzles (
        id TEXT PRIMARY KEY,
        klipy_id TEXT,
        title TEXT NOT NULL,
        media_url TEXT NOT NULL,
        preview_url TEXT NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        seed INTEGER NOT NULL,
        channel_id TEXT,
        created_by_id TEXT NOT NULL,
        created_by_name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS scores (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        puzzle_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        username TEXT NOT NULL,
        avatar_url TEXT,
        time_ms INTEGER NOT NULL,
        solved_at INTEGER NOT NULL,
        FOREIGN KEY (puzzle_id) REFERENCES puzzles(id) ON DELETE CASCADE,
        UNIQUE(puzzle_id, user_id)
      )
    `),
    db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_scores_puzzle_time
        ON scores(puzzle_id, time_ms ASC)
    `),
  ]);
  // Migrate existing tables that were created before channel_id existed
  try {
    await db.prepare('ALTER TABLE puzzles ADD COLUMN channel_id TEXT').run();
  } catch {
    // Column already exists
  }
  try {
    await db
      .prepare('CREATE INDEX IF NOT EXISTS idx_puzzles_channel_created ON puzzles(channel_id, created_at DESC)')
      .run();
  } catch {
    // Ignore
  }
  dbSchemaReady = true;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
    },
  });
}

function generateShortId(length = 8): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let id = '';
  for (let i = 0; i < length; i++) {
    id += alphabet[bytes[i] % alphabet.length];
  }
  return id;
}

function isAllowedKlipyMediaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'klipy.com' || host.endsWith('.klipy.com');
  } catch {
    return false;
  }
}

function normalizeKlipyItem(raw: KlipyGifRaw): GifItem | null {
  const file = raw.file;
  if (!file) return null;

  const playFormat =
    file.hd?.mp4 ??
    file.md?.mp4 ??
    file.sm?.mp4 ??
    file.hd?.gif ??
    file.md?.gif;

  const previewFormat =
    file.sm?.mp4 ??
    file.xs?.mp4 ??
    file.md?.mp4 ??
    file.sm?.gif ??
    file.xs?.gif ??
    playFormat;

  if (!playFormat?.url || !previewFormat?.url) return null;

  return {
    id: String(raw.id ?? raw.slug ?? generateShortId(6)),
    title: (raw.title || raw.slug || 'Klipy GIF').replace(/-/g, ' ').trim(),
    mediaUrl: playFormat.url,
    previewUrl: previewFormat.url,
    width: Number(playFormat.width) || 480,
    height: Number(playFormat.height) || 360,
  };
}

async function handleDiscordToken(request: Request, env: Env): Promise<Response> {
  if (!env.DISCORD_CLIENT_ID || !env.DISCORD_CLIENT_SECRET) {
    return jsonResponse({ error: 'Discord OAuth secrets are not configured on the worker.' }, 500);
  }

  const body = (await request.json().catch(() => null)) as { code?: string } | null;
  if (!body?.code) {
    return jsonResponse({ error: 'Missing OAuth code.' }, 400);
  }

  const params = new URLSearchParams({
    client_id: env.DISCORD_CLIENT_ID,
    client_secret: env.DISCORD_CLIENT_SECRET,
    grant_type: 'authorization_code',
    code: body.code,
  });

  const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params,
  });

  if (!tokenRes.ok) {
    const detail = await tokenRes.text();
    return jsonResponse({ error: 'Failed to exchange Discord token.', detail }, 502);
  }

  const tokenData = (await tokenRes.json()) as { access_token?: string };
  if (!tokenData.access_token) {
    return jsonResponse({ error: 'Discord response missing access_token.' }, 502);
  }

  return jsonResponse({ access_token: tokenData.access_token });
}

async function handleShareCardUpload(request: Request, env: Env): Promise<Response> {
  if (!env.DISCORD_CLIENT_ID) {
    return jsonResponse({ error: 'DISCORD_CLIENT_ID is not configured.' }, 500);
  }
  const authHeader = request.headers.get('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return jsonResponse({ error: 'Missing Discord user Bearer token.' }, 401);
  }

  const formData = await request.formData();
  const file = formData.get('file');
  if (!file || typeof file === 'string') {
    return jsonResponse({ error: 'Missing PNG file.' }, 400);
  }

  const upstreamForm = new FormData();
  upstreamForm.append('file', file, 'gifpuzzle-score.png');

  const discordRes = await fetch(
    `https://discord.com/api/v10/applications/${encodeURIComponent(
      env.DISCORD_CLIENT_ID
    )}/attachment`,
    {
      method: 'POST',
      headers: {
        Authorization: authHeader,
      },
      body: upstreamForm,
    }
  );

  if (!discordRes.ok) {
    const detail = await discordRes.text();
    return jsonResponse({ error: 'Discord attachment upload failed.', detail }, 502);
  }

  const data = (await discordRes.json()) as { attachment?: { url?: string } };
  const mediaUrl = data?.attachment?.url;
  if (!mediaUrl) {
    return jsonResponse({ error: 'Discord response missing attachment URL.' }, 502);
  }

  return jsonResponse({ mediaUrl });
}

async function handleKlipyGifs(
  request: Request,
  env: Env,
  mode: 'trending' | 'search'
): Promise<Response> {
  const key = env.KLIPY_APP_KEY?.trim();
  if (!key || key === 'your_klipy_app_key') {
    return jsonResponse({ configured: false, items: [] });
  }

  const url = new URL(request.url);
  const query = url.searchParams.get('q')?.trim() ?? '';
  const page = Math.max(1, Number(url.searchParams.get('page') ?? '1') || 1);
  const perPage = Math.min(24, Math.max(1, Number(url.searchParams.get('per_page') ?? '18') || 18));
  const customerId = url.searchParams.get('customer_id')?.trim() || 'anon';

  const endpoint =
    mode === 'search' && query.length > 0
      ? `https://api.klipy.com/api/v1/${encodeURIComponent(key)}/gifs/search`
      : `https://api.klipy.com/api/v1/${encodeURIComponent(key)}/gifs/trending`;

  const klipyUrl = new URL(endpoint);
  if (mode === 'search' && query.length > 0) {
    klipyUrl.searchParams.set('q', query);
  }
  klipyUrl.searchParams.set('page', String(page));
  klipyUrl.searchParams.set('per_page', String(perPage));
  klipyUrl.searchParams.set('customer_id', customerId);
  klipyUrl.searchParams.set('content_filter', 'medium');

  const res = await fetch(klipyUrl.toString(), {
    headers: { Accept: 'application/json' },
  });

  if (!res.ok) {
    const detail = await res.text();
    return jsonResponse({ error: 'Klipy API request failed.', status: res.status, detail }, 502);
  }

  const payload = (await res.json()) as {
    data?: { data?: KlipyGifRaw[]; has_next?: boolean };
  };

  const rawList = Array.isArray(payload?.data?.data) ? payload.data.data : [];
  const items = rawList
    .map(normalizeKlipyItem)
    .filter((item): item is GifItem => item !== null);

  return jsonResponse({
    configured: true,
    items,
    hasNext: Boolean(payload?.data?.has_next),
  });
}

async function handleMediaProxy(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const target = url.searchParams.get('url') ?? '';
  if (!isAllowedKlipyMediaUrl(target)) {
    return jsonResponse({ error: 'Invalid or disallowed media URL.' }, 400);
  }

  const upstream = await fetch(target, {
    headers: {
      Accept: 'video/mp4,video/webm,image/gif,image/webp,*/*',
    },
  });

  if (!upstream.ok) {
    return jsonResponse({ error: 'Failed to fetch media.' }, upstream.status);
  }

  const headers = new Headers(upstream.headers);
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Cache-Control', 'public, max-age=86400');

  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

async function handleCreatePuzzle(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => null)) as {
    klipyId?: string;
    title?: string;
    mediaUrl?: string;
    previewUrl?: string;
    width?: number;
    height?: number;
    channelId?: string | null;
    createdById?: string;
    createdByName?: string;
  } | null;

  if (!body?.mediaUrl || !body?.title) {
    return jsonResponse({ error: 'Missing required puzzle fields.' }, 400);
  }

  const isDemo = body.mediaUrl.startsWith('demo://');
  if (!isDemo && !isAllowedKlipyMediaUrl(body.mediaUrl)) {
    return jsonResponse({ error: 'Media URL must be from Klipy CDN or a built-in demo.' }, 400);
  }

  const id = generateShortId(8);
  const seedArray = new Uint32Array(1);
  crypto.getRandomValues(seedArray);
  const seed = seedArray[0] || 1337;
  const now = Date.now();

  const puzzle: StoredPuzzle = {
    id,
    klipyId: body.klipyId ?? '',
    title: body.title.slice(0, 120),
    mediaUrl: body.mediaUrl,
    previewUrl: body.previewUrl || body.mediaUrl,
    width: Math.max(64, Math.min(2048, Number(body.width) || 480)),
    height: Math.max(64, Math.min(2048, Number(body.height) || 360)),
    seed,
    channelId: body.channelId ? body.channelId.slice(0, 64) : null,
    createdById: (body.createdById || 'guest').slice(0, 64),
    createdByName: (body.createdByName || 'Guest').slice(0, 64),
    createdAt: now,
  };

  if (env.DB) {
    await ensureDbSchema(env.DB);
    await env.DB.prepare(
      `INSERT INTO puzzles (
        id, klipy_id, title, media_url, preview_url,
        width, height, seed, channel_id, created_by_id, created_by_name, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        puzzle.id,
        puzzle.klipyId,
        puzzle.title,
        puzzle.mediaUrl,
        puzzle.previewUrl,
        puzzle.width,
        puzzle.height,
        puzzle.seed,
        puzzle.channelId,
        puzzle.createdById,
        puzzle.createdByName,
        puzzle.createdAt
      )
      .run();
  } else {
    memoryPuzzles.set(puzzle.id, puzzle);
    memoryScores.set(puzzle.id, []);
  }

  return jsonResponse({ puzzle, scores: [] }, 201);
}

async function fetchScores(env: Env, puzzleId: string): Promise<StoredScore[]> {
  if (!env.DB) {
    return [...(memoryScores.get(puzzleId) ?? [])].sort((a, b) => a.timeMs - b.timeMs);
  }

  await ensureDbSchema(env.DB);
  const { results } = await env.DB.prepare(
    `SELECT user_id AS userId, username, avatar_url AS avatarUrl,
            time_ms AS timeMs, solved_at AS solvedAt
     FROM scores
     WHERE puzzle_id = ?
     ORDER BY time_ms ASC, solved_at ASC
     LIMIT 50`
  )
    .bind(puzzleId)
    .all<StoredScore>();

  return results ?? [];
}

async function handleGetChannelPuzzles(env: Env, channelId: string): Promise<Response> {
  if (!env.DB) {
    const items = [...memoryPuzzles.values()]
      .filter((p) => p.channelId === channelId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 8)
      .map((p) => {
        const scores = [...(memoryScores.get(p.id) ?? [])].sort((a, b) => a.timeMs - b.timeMs);
        return {
          ...p,
          playerCount: scores.length,
          bestTimeMs: scores[0]?.timeMs ?? null,
          bestUsername: scores[0]?.username ?? null,
        };
      });
    return jsonResponse({ items });
  }

  await ensureDbSchema(env.DB);
  const { results } = await env.DB.prepare(
    `SELECT
       p.id,
       p.klipy_id AS klipyId,
       p.title,
       p.media_url AS mediaUrl,
       p.preview_url AS previewUrl,
       p.width,
       p.height,
       p.seed,
       p.channel_id AS channelId,
       p.created_by_id AS createdById,
       p.created_by_name AS createdByName,
       p.created_at AS createdAt,
       (SELECT COUNT(*) FROM scores s WHERE s.puzzle_id = p.id) AS playerCount,
       (SELECT s.time_ms FROM scores s WHERE s.puzzle_id = p.id ORDER BY s.time_ms ASC LIMIT 1) AS bestTimeMs,
       (SELECT s.username FROM scores s WHERE s.puzzle_id = p.id ORDER BY s.time_ms ASC LIMIT 1) AS bestUsername
     FROM puzzles p
     WHERE p.channel_id = ?
     ORDER BY p.created_at DESC
     LIMIT 8`
  )
    .bind(channelId)
    .all();

  return jsonResponse({ items: results ?? [] });
}

async function handleGetPuzzle(env: Env, puzzleId: string): Promise<Response> {
  if (!env.DB) {
    const puzzle = memoryPuzzles.get(puzzleId);
    if (!puzzle) return jsonResponse({ error: 'Puzzle not found.' }, 404);
    const scores = await fetchScores(env, puzzleId);
    return jsonResponse({ puzzle, scores });
  }

  await ensureDbSchema(env.DB);
  const row = await env.DB.prepare(
    `SELECT id, klipy_id AS klipyId, title, media_url AS mediaUrl,
            preview_url AS previewUrl, width, height, seed,
            channel_id AS channelId,
            created_by_id AS createdById, created_by_name AS createdByName,
            created_at AS createdAt
     FROM puzzles
     WHERE id = ?`
  )
    .bind(puzzleId)
    .first<StoredPuzzle>();

  if (!row) {
    return jsonResponse({ error: 'Puzzle not found.' }, 404);
  }

  const scores = await fetchScores(env, puzzleId);
  return jsonResponse({ puzzle: row, scores });
}

async function handleSubmitScore(
  request: Request,
  env: Env,
  puzzleId: string
): Promise<Response> {
  const body = (await request.json().catch(() => null)) as {
    userId?: string;
    username?: string;
    avatarUrl?: string | null;
    timeMs?: number;
  } | null;

  if (!body?.userId || !body?.username || typeof body.timeMs !== 'number') {
    return jsonResponse({ error: 'Missing required score fields.' }, 400);
  }

  const timeMs = Math.round(body.timeMs);
  if (timeMs < 1000 || timeMs > 24 * 60 * 60 * 1000) {
    return jsonResponse({ error: 'Invalid solve time.' }, 400);
  }

  const now = Date.now();

  if (!env.DB) {
    if (!memoryPuzzles.has(puzzleId)) {
      return jsonResponse({ error: 'Puzzle not found.' }, 404);
    }
    const list = memoryScores.get(puzzleId) ?? [];
    const existing = list.find((s) => s.userId === body.userId);
    const isPersonalBest = !existing || timeMs < existing.timeMs;

    if (existing) {
      if (timeMs < existing.timeMs) {
        existing.timeMs = timeMs;
        existing.solvedAt = now;
      }
      existing.username = body.username.slice(0, 64);
      existing.avatarUrl = body.avatarUrl ? body.avatarUrl.slice(0, 300) : null;
    } else {
      list.push({
        userId: body.userId.slice(0, 64),
        username: body.username.slice(0, 64),
        avatarUrl: body.avatarUrl ? body.avatarUrl.slice(0, 300) : null,
        timeMs,
        solvedAt: now,
      });
    }
    memoryScores.set(puzzleId, list);
    const scores = await fetchScores(env, puzzleId);
    const rank = scores.findIndex((s) => s.userId === body.userId) + 1;
    return jsonResponse({ isPersonalBest, rank, scores });
  }

  await ensureDbSchema(env.DB);
  const exists = await env.DB.prepare('SELECT id FROM puzzles WHERE id = ?')
    .bind(puzzleId)
    .first();
  if (!exists) {
    return jsonResponse({ error: 'Puzzle not found.' }, 404);
  }

  const prev = (await env.DB.prepare(
    'SELECT time_ms AS timeMs FROM scores WHERE puzzle_id = ? AND user_id = ?'
  )
    .bind(puzzleId, body.userId)
    .first()) as { timeMs: number } | null;

  const isPersonalBest = !prev || timeMs < prev.timeMs;

  await env.DB.prepare(
    `INSERT INTO scores (puzzle_id, user_id, username, avatar_url, time_ms, solved_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(puzzle_id, user_id) DO UPDATE SET
       username = excluded.username,
       avatar_url = excluded.avatar_url,
       time_ms = CASE WHEN excluded.time_ms < scores.time_ms THEN excluded.time_ms ELSE scores.time_ms END,
       solved_at = CASE WHEN excluded.time_ms < scores.time_ms THEN excluded.solved_at ELSE scores.solved_at END`
  )
    .bind(
      puzzleId,
      body.userId.slice(0, 64),
      body.username.slice(0, 64),
      body.avatarUrl ? body.avatarUrl.slice(0, 300) : null,
      timeMs,
      now
    )
    .run();

  const scores = await fetchScores(env, puzzleId);
  const rank = scores.findIndex((s) => s.userId === body.userId) + 1;

  return jsonResponse({ isPersonalBest, rank, scores });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    // Serve static frontend files for non-API requests when ASSETS binding is present
    if (!path.startsWith('/api/')) {
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return jsonResponse({ ok: true, service: 'gifpuzzle-worker' });
    }

    try {
      if (path === '/api/health' && request.method === 'GET') {
        return jsonResponse({ ok: true, hasDb: Boolean(env.DB) });
      }

      if (path === '/api/token' && request.method === 'POST') {
        return await handleDiscordToken(request, env);
      }

      if (path === '/api/share-card' && request.method === 'POST') {
        return await handleShareCardUpload(request, env);
      }

      if (path === '/api/gifs/trending' && request.method === 'GET') {
        return await handleKlipyGifs(request, env, 'trending');
      }

      if (path === '/api/gifs/search' && request.method === 'GET') {
        return await handleKlipyGifs(request, env, 'search');
      }

      if (path === '/api/media' && request.method === 'GET') {
        return await handleMediaProxy(request);
      }

      if (path === '/api/puzzles' && request.method === 'POST') {
        return await handleCreatePuzzle(request, env);
      }

      const channelMatch = path.match(/^\/api\/channels\/([a-zA-Z0-9_-]+)\/puzzles$/);
      if (channelMatch && request.method === 'GET') {
        return await handleGetChannelPuzzles(env, channelMatch[1]);
      }

      const puzzleMatch = path.match(/^\/api\/puzzles\/([a-zA-Z0-9_-]+)$/);
      if (puzzleMatch && request.method === 'GET') {
        return await handleGetPuzzle(env, puzzleMatch[1]);
      }

      const scoreMatch = path.match(/^\/api\/puzzles\/([a-zA-Z0-9_-]+)\/scores$/);
      if (scoreMatch && request.method === 'POST') {
        return await handleSubmitScore(request, env, scoreMatch[1]);
      }

      return jsonResponse({ error: 'Not found.' }, 404);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal server error';
      return jsonResponse({ error: message }, 500);
    }
  },
};
