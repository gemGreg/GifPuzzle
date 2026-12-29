export interface Env {
  DB?: D1Database;
  ASSETS?: Fetcher;
  DISCORD_CLIENT_ID?: string;
  DISCORD_CLIENT_SECRET?: string;
  DISCORD_BOT_TOKEN?: string;
  DISCORD_PUBLIC_KEY?: string;
  KLIPY_APP_KEY?: string;
  ALLOW_LOCAL_DEV?: string;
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
  type?: string;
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
  thumbUrl: string;
  width: number;
  height: number;
}

const CHALLENGE_DURATION_MS = 24 * 60 * 60 * 1000;
const MAX_ACTIVE_PER_USER_PER_CHANNEL = 3;
const MAX_ACTIVE_PER_CHANNEL = 12;

interface StoredPuzzle {
  id: string;
  klipyId: string;
  title: string;
  mediaUrl: string;
  previewUrl: string;
  thumbUrl: string;
  width: number;
  height: number;
  pieceCount: number;
  gameMode?: 'classic' | 'blocks';
  seed: number;
  channelId: string | null;
  chatMessageId: string | null;
  isPublished: boolean;
  isClosed: boolean;
  expiresAt: number | null;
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

interface StoredInteractionSession {
  userId: string;
  channelId: string;
  interactionToken: string;
  interactionType: number;
  sourceMessageId: string | null;
  createdAt: number;
  expiresAt: number;
}

interface StoredPuzzleWebhook {
  webhookToken: string;
  expiresAt: number;
}

const MESSAGE_COMMAND_NAME = 'Create puzzle from this GIF';

// Lightweight in-memory fallback when D1 database binding (DB) is not attached yet
const memoryPuzzles = new Map<string, StoredPuzzle>();
const memoryScores = new Map<string, StoredScore[]>();
const memoryPendingLaunches = new Map<
  string,
  { puzzleId: string | null; customGif?: GifItem | null; createdAt: number }
>();
const memoryStarts = new Map<string, number>();
const memoryInteractionSessions = new Map<string, StoredInteractionSession>();
const memoryPuzzleWebhooks = new Map<string, StoredPuzzleWebhook>();
const memoryThumbData = new Map<string, string>();

interface SessionUser {
  id: string;
  username: string;
  avatarUrl: string | null;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function getHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

async function signSessionToken(user: SessionUser, secret: string): Promise<string> {
  const payload = {
    sub: user.id,
    name: user.username,
    avatar: user.avatarUrl,
    exp: Date.now() + 24 * 60 * 60 * 1000,
  };
  const payloadB64 = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await getHmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  return `${payloadB64}.${base64UrlEncode(new Uint8Array(sig))}`;
}

async function verifySessionToken(token: string, secret: string): Promise<SessionUser | null> {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  try {
    const key = await getHmacKey(secret);
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      base64UrlDecode(sigB64),
      new TextEncoder().encode(payloadB64)
    );
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(payloadB64))) as {
      sub?: string;
      name?: string;
      avatar?: string | null;
      exp?: number;
    };
    if (!payload.sub || !payload.name || !payload.exp || payload.exp < Date.now()) {
      return null;
    }
    return {
      id: payload.sub,
      username: payload.name,
      avatarUrl: payload.avatar ?? null,
    };
  } catch {
    return null;
  }
}

function isLocalDevRequest(request: Request, env: Env): boolean {
  if (env.ALLOW_LOCAL_DEV !== '1') return false;
  try {
    const host = new URL(request.url).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1';
  } catch {
    return false;
  }
}

async function authenticateRequest(
  request: Request,
  env: Env,
  fallbackBody?: { userId?: string; username?: string; avatarUrl?: string | null } | null
): Promise<SessionUser | null> {
  const authHeader = request.headers.get('Authorization') ?? '';
  const secret = env.DISCORD_CLIENT_SECRET?.trim();

  if (authHeader.startsWith('Bearer ') && secret) {
    const token = authHeader.slice('Bearer '.length).trim();
    const verified = await verifySessionToken(token, secret);
    if (verified) return verified;
  }

  // Allow unsigned guest fallback ONLY on localhost/127.0.0.1 when ALLOW_LOCAL_DEV=1 is set
  if (isLocalDevRequest(request, env) && fallbackBody?.userId) {
    return {
      id: fallbackBody.userId.slice(0, 64),
      username: (fallbackBody.username || 'Guest').slice(0, 64),
      avatarUrl: fallbackBody.avatarUrl ? fallbackBody.avatarUrl.slice(0, 300) : null,
    };
  }

  return null;
}

let dbSchemaReady = false;
let lastExpiredCleanupMs = 0;
const botStatusCache = new Map<string, { hasBot: boolean; expiresAt: number }>();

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
        thumb_url TEXT,
        thumb_data TEXT,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        piece_count INTEGER NOT NULL DEFAULT 24,
        game_mode TEXT NOT NULL DEFAULT 'classic',
        seed INTEGER NOT NULL,
        channel_id TEXT,
        chat_message_id TEXT,
        is_published INTEGER NOT NULL DEFAULT 0,
        is_closed INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER,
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
    db.prepare(`
      CREATE TABLE IF NOT EXISTS pending_launches (
        user_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        puzzle_id TEXT NOT NULL,
        gif_json TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, channel_id)
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS puzzle_starts (
        puzzle_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        PRIMARY KEY (puzzle_id, user_id)
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS interaction_sessions (
        user_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        interaction_token TEXT NOT NULL,
        interaction_type INTEGER NOT NULL DEFAULT 2,
        source_message_id TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, channel_id)
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS puzzle_webhooks (
        puzzle_id TEXT PRIMARY KEY,
        webhook_token TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `),
  ]);
  // Migrate existing tables gracefully
  for (const sql of [
    'ALTER TABLE puzzles ADD COLUMN channel_id TEXT',
    'ALTER TABLE puzzles ADD COLUMN chat_message_id TEXT',
    'ALTER TABLE puzzles ADD COLUMN thumb_url TEXT',
    'ALTER TABLE puzzles ADD COLUMN thumb_data TEXT',
    'ALTER TABLE puzzles ADD COLUMN is_published INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE puzzles ADD COLUMN is_closed INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE puzzles ADD COLUMN expires_at INTEGER',
    'ALTER TABLE puzzles ADD COLUMN piece_count INTEGER NOT NULL DEFAULT 24',
    "ALTER TABLE puzzles ADD COLUMN game_mode TEXT NOT NULL DEFAULT 'classic'",
    'ALTER TABLE pending_launches ADD COLUMN gif_json TEXT',
    'CREATE INDEX IF NOT EXISTS idx_puzzles_channel_created ON puzzles(channel_id, created_at DESC)',
  ]) {
    try {
      await db.prepare(sql).run();
    } catch {
      // Column or index already exists
    }
  }
  dbSchemaReady = true;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function getAllowedCorsOrigin(request: Request, env: Env): string | null {
  const origin = request.headers.get('Origin');
  if (!origin) return null;
  try {
    const reqOrigin = new URL(request.url).origin;
    if (origin === reqOrigin) return origin;

    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol === 'https:' &&
      (host.endsWith('.discordsays.com') ||
        host === 'discord.com' ||
        host.endsWith('.discord.com'))
    ) {
      return origin;
    }

    if (env.ALLOW_LOCAL_DEV === '1' && (host === 'localhost' || host === '127.0.0.1')) {
      return origin;
    }
  } catch {
    return null;
  }
  return null;
}

function withCorsHeaders(response: Response, request: Request, env: Env): Response {
  const allowedOrigin = getAllowedCorsOrigin(request, env);
  const headers = new Headers(response.headers);
  headers.delete('Access-Control-Allow-Origin');
  if (allowedOrigin) {
    headers.set('Access-Control-Allow-Origin', allowedOrigin);
  }
  headers.append('Vary', 'Origin');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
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

function isSafePublicHttpsUrl(rawUrl: string, selfHost?: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port !== '' && parsed.port !== '443') return false;

    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (!host) return false;
    if (selfHost && host === selfHost.toLowerCase()) return false;
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.arpa')
    ) {
      return false;
    }
    // Reject raw IPv4 / IPv6 literals to block private/loopback/metadata IP SSRF
    if (/^\d+(\.\d+)*$/.test(host) || host.includes(':') || host.startsWith('[')) {
      return false;
    }
    // Require a valid public-style domain name with an alphabetic TLD
    if (!host.includes('.') || !/\.[a-z]{2,}$/i.test(host)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function getDiscordAttachmentInfo(rawUrl: string): { isAttachment: boolean; expiredSoon: boolean } {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const isDiscordCdn = host === 'cdn.discordapp.com' || host === 'media.discordapp.net';
    const isAttPath =
      parsed.pathname.startsWith('/attachments/') ||
      parsed.pathname.startsWith('/ephemeral-attachments/');
    if (!isDiscordCdn || !isAttPath) {
      return { isAttachment: false, expiredSoon: false };
    }
    const exHex = parsed.searchParams.get('ex');
    if (!exHex) {
      return { isAttachment: true, expiredSoon: true };
    }
    const expiresMs = parseInt(exHex, 16) * 1000;
    const expiredSoon = !Number.isFinite(expiresMs) || expiresMs <= Date.now() + 60_000;
    return { isAttachment: true, expiredSoon };
  } catch {
    return { isAttachment: false, expiredSoon: false };
  }
}

async function refreshDiscordAttachmentUrl(rawUrl: string, env: Env): Promise<string | null> {
  const botToken = env.DISCORD_BOT_TOKEN?.trim();
  if (!botToken) return null;
  try {
    const res = await fetch('https://discord.com/api/v10/attachments/refresh-urls', {
      method: 'POST',
      headers: {
        Authorization: `Bot ${botToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ attachment_urls: [rawUrl] }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      refreshed_urls?: Array<{ original?: string; refreshed?: string }>;
    };
    const refreshed = data?.refreshed_urls?.[0]?.refreshed;
    return refreshed && isSafePublicHttpsUrl(refreshed) ? refreshed : null;
  } catch {
    return null;
  }
}

function normalizeKlipyItem(
  raw: KlipyGifRaw,
  quality: 'desktop' | 'mobile' = 'mobile'
): GifItem | null {
  const file = raw.file;
  if (!file) return null;

  const playFormat =
    file.hd?.mp4 ??
    file.md?.mp4 ??
    file.sm?.mp4 ??
    file.hd?.gif ??
    file.md?.gif;

  const previewFormat =
    quality === 'desktop'
      ? file.md?.webp ??
        file.hd?.webp ??
        file.md?.gif ??
        file.sm?.webp ??
        file.hd?.gif ??
        file.sm?.gif ??
        file.xs?.webp ??
        file.xs?.gif ??
        file.xs?.mp4 ??
        playFormat
      : file.sm?.webp ??
        file.xs?.webp ??
        file.sm?.gif ??
        file.xs?.gif ??
        file.md?.webp ??
        file.xs?.mp4 ??
        playFormat;

  const thumbFormat =
    file.sm?.gif ??
    file.xs?.gif ??
    file.md?.gif ??
    file.sm?.webp ??
    file.sm?.jpg ??
    file.md?.jpg ??
    previewFormat;

  if (!playFormat?.url || !previewFormat?.url) return null;

  return {
    id: String(raw.id ?? raw.slug ?? generateShortId(6)),
    title: (raw.title || raw.slug || 'Klipy GIF').replace(/-/g, ' ').trim(),
    mediaUrl: playFormat.url,
    previewUrl: previewFormat.url,
    thumbUrl: thumbFormat?.url || previewFormat.url,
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
    console.error('Discord token exchange failed:', tokenRes.status, detail);
    return jsonResponse({ error: 'Failed to exchange Discord token.' }, 502);
  }

  const tokenData = (await tokenRes.json()) as { access_token?: string };
  if (!tokenData.access_token) {
    return jsonResponse({ error: 'Discord response missing access_token.' }, 502);
  }

  // Fetch verified Discord user identity and issue a signed HMAC session token
  let sessionToken: string | null = null;
  try {
    const meRes = await fetch('https://discord.com/api/v10/users/@me', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    if (meRes.ok) {
      const me = (await meRes.json()) as {
        id: string;
        username: string;
        global_name?: string | null;
        avatar?: string | null;
      };
      const avatarUrl = me.avatar
        ? `https://cdn.discordapp.com/avatars/${me.id}/${me.avatar}.png?size=64`
        : null;
      sessionToken = await signSessionToken(
        {
          id: me.id,
          username: me.global_name || me.username,
          avatarUrl,
        },
        env.DISCORD_CLIENT_SECRET
      );
    }
  } catch {
    // Ignore if user lookup fails; frontend handles missing session token
  }

  return jsonResponse({
    access_token: tokenData.access_token,
    session_token: sessionToken,
  });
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
  const uploadedBlob = file as unknown as Blob;
  if (uploadedBlob.size > 2 * 1024 * 1024) {
    return jsonResponse({ error: 'Score card image exceeds 2 MB limit.' }, 413);
  }

  const buffer = await uploadedBlob.arrayBuffer();
  const pngFile = new File([buffer], 'gifpuzzle-score.png', {
    type: uploadedBlob.type || 'image/png',
  });

  const upstreamForm = new FormData();
  upstreamForm.append('file', pngFile);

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
    console.error('Discord attachment upload failed:', discordRes.status, detail);
    return jsonResponse(
      { error: 'Discord attachment upload failed.', status: discordRes.status },
      502
    );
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
    return jsonResponse({ configured: false, items: [], hasNext: false });
  }

  const url = new URL(request.url);
  const query = url.searchParams.get('q')?.trim() ?? '';
  const page = Math.max(1, Number(url.searchParams.get('page') ?? '1') || 1);
  const perPage = Math.min(36, Math.max(8, Number(url.searchParams.get('per_page') ?? '20') || 20));
  const customerId = url.searchParams.get('customer_id')?.trim() || 'anon';
  const locale = url.searchParams.get('locale')?.trim();
  const quality: 'desktop' | 'mobile' =
    url.searchParams.get('quality') === 'desktop' ? 'desktop' : 'mobile';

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
  klipyUrl.searchParams.set('content_filter', 'low');
  if (locale && /^[a-z]{2}(-[A-Z]{2})?$/i.test(locale)) {
    klipyUrl.searchParams.set('locale', locale.slice(0, 2).toLowerCase());
  }

  const res = await fetch(klipyUrl.toString(), {
    headers: { Accept: 'application/json' },
  });

  if (!res.ok) {
    const detail = await res.text();
    console.error('Klipy API request failed:', res.status, detail);
    return jsonResponse({ error: 'Klipy API request failed.', status: res.status }, 502);
  }

  const payload = (await res.json()) as {
    data?: { data?: KlipyGifRaw[]; has_next?: boolean };
  };

  // Trust Klipy's own tag & semantic ranking (only exclude ads / non-GIF entries)
  const rawList = (Array.isArray(payload?.data?.data) ? payload.data.data : []).filter(
    (item) => !item.type || item.type === 'gif'
  );

  const items = rawList
    .map((item) => normalizeKlipyItem(item, quality))
    .filter((item): item is GifItem => item !== null);

  return jsonResponse({
    configured: true,
    items,
    hasNext: Boolean(payload?.data?.has_next) && items.length > 0,
  });
}

const MAX_MEDIA_PROXY_BYTES = 25 * 1024 * 1024;

async function handleMediaProxy(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const selfHost = url.hostname;
  const target = url.searchParams.get('url') ?? '';
  if (!isSafePublicHttpsUrl(target, selfHost)) {
    return jsonResponse({ error: 'Invalid or disallowed media URL.' }, 400);
  }

  const attInfo = getDiscordAttachmentInfo(target);
  let fetchTarget = target;
  let alreadyRefreshed = false;

  if (attInfo.isAttachment && attInfo.expiredSoon) {
    const refreshed = await refreshDiscordAttachmentUrl(target, env);
    if (refreshed) {
      fetchTarget = refreshed;
      alreadyRefreshed = true;
    }
  }

  const fetchHeaders = {
    Accept: 'video/mp4,video/webm,image/gif,image/webp,*/*',
  };

  let upstream = await fetch(fetchTarget, {
    headers: fetchHeaders,
    redirect: 'follow',
  });

  if (
    !upstream.ok &&
    attInfo.isAttachment &&
    !alreadyRefreshed &&
    (upstream.status === 403 || upstream.status === 404 || upstream.status === 410)
  ) {
    const refreshed = await refreshDiscordAttachmentUrl(target, env);
    if (refreshed) {
      fetchTarget = refreshed;
      upstream = await fetch(fetchTarget, {
        headers: fetchHeaders,
        redirect: 'follow',
      });
    }
  }

  if (!upstream.ok) {
    try {
      const parsedTarget = new URL(fetchTarget);
      if (parsedTarget.pathname.startsWith('/stickers/')) {
        const cleanPath = parsedTarget.pathname;
        const altHosts = ['media.discordapp.net', 'cdn.discordapp.com', 'discord.com'];
        for (const altHost of altHosts) {
          const altUrl = `https://${altHost}${cleanPath}`;
          if (altUrl === fetchTarget) continue;
          const retryRes = await fetch(altUrl, {
            headers: fetchHeaders,
            redirect: 'follow',
          });
          if (retryRes.ok) {
            fetchTarget = altUrl;
            upstream = retryRes;
            break;
          }
        }
      }
    } catch {
      // Ignore fallback error
    }
  }

  if (!upstream.ok) {
    return jsonResponse({ error: 'Failed to fetch media.' }, upstream.status);
  }

  if (upstream.url && !isSafePublicHttpsUrl(upstream.url, selfHost)) {
    return jsonResponse({ error: 'Disallowed media redirect target.' }, 400);
  }

  const contentLength = Number(upstream.headers.get('Content-Length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_MEDIA_PROXY_BYTES) {
    return jsonResponse({ error: 'Media file exceeds 25 MB limit.' }, 413);
  }

  const rawContentType = (upstream.headers.get('Content-Type') ?? '').toLowerCase();
  const cleanTargetPath = fetchTarget.split('?')[0].toLowerCase();
  const isOctetStreamWithMediaExt =
    rawContentType.startsWith('application/octet-stream') &&
    (cleanTargetPath.endsWith('.gif') ||
      cleanTargetPath.endsWith('.webp') ||
      cleanTargetPath.endsWith('.jpg') ||
      cleanTargetPath.endsWith('.jpeg') ||
      cleanTargetPath.endsWith('.png') ||
      cleanTargetPath.endsWith('.avif') ||
      cleanTargetPath.endsWith('.bmp') ||
      cleanTargetPath.endsWith('.mp4') ||
      cleanTargetPath.endsWith('.webm'));

  if (
    !rawContentType.startsWith('video/') &&
    !rawContentType.startsWith('image/') &&
    !isOctetStreamWithMediaExt
  ) {
    return jsonResponse({ error: 'Upstream resource is not a valid image or video.' }, 415);
  }

  const headers = new Headers(upstream.headers);
  if (isOctetStreamWithMediaExt) {
    if (cleanTargetPath.endsWith('.gif')) headers.set('Content-Type', 'image/gif');
    else if (cleanTargetPath.endsWith('.webp')) headers.set('Content-Type', 'image/webp');
    else if (cleanTargetPath.endsWith('.jpg') || cleanTargetPath.endsWith('.jpeg')) {
      headers.set('Content-Type', 'image/jpeg');
    } else if (cleanTargetPath.endsWith('.png')) headers.set('Content-Type', 'image/png');
    else if (cleanTargetPath.endsWith('.avif')) headers.set('Content-Type', 'image/avif');
    else if (cleanTargetPath.endsWith('.bmp')) headers.set('Content-Type', 'image/bmp');
    else if (cleanTargetPath.endsWith('.mp4')) headers.set('Content-Type', 'video/mp4');
    else if (cleanTargetPath.endsWith('.webm')) headers.set('Content-Type', 'video/webm');
  }
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Cache-Control', 'public, max-age=86400');

  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

async function recordPuzzleStart(env: Env, puzzleId: string, userId: string): Promise<void> {
  const now = Date.now();
  if (!env.DB) {
    memoryStarts.set(`${puzzleId}:${userId}`, now);
    return;
  }
  await ensureDbSchema(env.DB);
  await env.DB.prepare(
    `INSERT INTO puzzle_starts (puzzle_id, user_id, started_at)
     VALUES (?, ?, ?)
     ON CONFLICT(puzzle_id, user_id) DO UPDATE SET started_at = excluded.started_at`
  )
    .bind(puzzleId, userId, now)
    .run();
}

async function getPuzzleStart(env: Env, puzzleId: string, userId: string): Promise<number | null> {
  if (!env.DB) {
    return memoryStarts.get(`${puzzleId}:${userId}`) ?? null;
  }
  await ensureDbSchema(env.DB);
  const row = (await env.DB.prepare(
    'SELECT started_at AS startedAt FROM puzzle_starts WHERE puzzle_id = ? AND user_id = ?'
  )
    .bind(puzzleId, userId)
    .first()) as { startedAt: number } | null;
  return row?.startedAt ?? null;
}

async function handleStartPuzzle(
  request: Request,
  env: Env,
  puzzleId: string
): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { userId?: string; username?: string } | null;
  const user = await authenticateRequest(request, env, body);
  if (!user) {
    return jsonResponse({ error: 'Unauthorized.' }, 401);
  }
  await recordPuzzleStart(env, puzzleId, user.id);
  return jsonResponse({ ok: true });
}

async function handleCreatePuzzle(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => null)) as {
    klipyId?: string;
    title?: string;
    mediaUrl?: string;
    previewUrl?: string;
    thumbUrl?: string;
    width?: number;
    height?: number;
    pieceCount?: number;
    gameMode?: 'classic' | 'blocks';
    channelId?: string | null;
    createdById?: string;
    createdByName?: string;
  } | null;

  const user = await authenticateRequest(request, env, {
    userId: body?.createdById,
    username: body?.createdByName,
  });
  if (!user) {
    return jsonResponse({ error: 'Unauthorized.' }, 401);
  }

  if (!body?.mediaUrl || !body?.title) {
    return jsonResponse({ error: 'Missing required puzzle fields.' }, 400);
  }

  const selfHost = new URL(request.url).hostname;
  const isDemo = body.mediaUrl.startsWith('demo://');
  if (!isDemo && !isSafePublicHttpsUrl(body.mediaUrl, selfHost)) {
    return jsonResponse({ error: 'Media URL must be a valid HTTPS media URL or built-in demo.' }, 400);
  }

  const id = generateShortId(8);
  const seedArray = new Uint32Array(1);
  crypto.getRandomValues(seedArray);
  const seed = seedArray[0] || 1337;
  const now = Date.now();

  const gameMode: 'classic' | 'blocks' = body.gameMode === 'blocks' ? 'blocks' : 'classic';
  const pieceCount = gameMode === 'blocks' ? 24 : body.pieceCount === 48 ? 48 : 24;

  const safePreviewUrl =
    body.previewUrl &&
    (body.previewUrl.startsWith('demo://') || isSafePublicHttpsUrl(body.previewUrl, selfHost))
      ? body.previewUrl
      : body.mediaUrl;
  const safeThumbUrl =
    body.thumbUrl &&
    (body.thumbUrl.startsWith('demo://') || isSafePublicHttpsUrl(body.thumbUrl, selfHost))
      ? body.thumbUrl
      : safePreviewUrl;

  const puzzle: StoredPuzzle = {
    id,
    klipyId: body.klipyId ?? '',
    title: body.title.slice(0, 120),
    mediaUrl: body.mediaUrl,
    previewUrl: safePreviewUrl,
    thumbUrl: safeThumbUrl,
    width: Math.max(64, Math.min(2048, Number(body.width) || 480)),
    height: Math.max(64, Math.min(2048, Number(body.height) || 360)),
    pieceCount,
    gameMode,
    seed,
    channelId: body.channelId ? body.channelId.slice(0, 64) : null,
    chatMessageId: null,
    isPublished: false,
    isClosed: false,
    expiresAt: null,
    createdById: user.id.slice(0, 64),
    createdByName: user.username.slice(0, 64),
    createdAt: now,
  };

  if (env.DB) {
    await ensureDbSchema(env.DB);
    await env.DB.prepare(
      `INSERT INTO puzzles (
        id, klipy_id, title, media_url, preview_url, thumb_url,
        width, height, piece_count, game_mode, seed, channel_id, chat_message_id, is_published, is_closed, expires_at,
        created_by_id, created_by_name, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        puzzle.id,
        puzzle.klipyId,
        puzzle.title,
        puzzle.mediaUrl,
        puzzle.previewUrl,
        puzzle.thumbUrl,
        puzzle.width,
        puzzle.height,
        puzzle.pieceCount,
        puzzle.gameMode ?? 'classic',
        puzzle.seed,
        puzzle.channelId,
        puzzle.chatMessageId,
        0,
        0,
        null,
        puzzle.createdById,
        puzzle.createdByName,
        puzzle.createdAt
      )
      .run();
  } else {
    memoryPuzzles.set(puzzle.id, puzzle);
    memoryScores.set(puzzle.id, []);
  }

  await recordPuzzleStart(env, puzzle.id, user.id);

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

async function handleGetChannelPuzzles(
  request: Request,
  env: Env,
  channelId: string
): Promise<Response> {
  const now = Date.now();
  const endedCutoff = now - CHALLENGE_DURATION_MS;
  const userId = new URL(request.url).searchParams.get('userId')?.trim() ?? '';

  if (!env.DB) {
    // Delete any manually closed puzzles or puzzles past 48h (24h active + 24h ended)
    for (const [id, p] of memoryPuzzles.entries()) {
      const expireTime = p.expiresAt ?? p.createdAt + CHALLENGE_DURATION_MS;
      if (p.isClosed || expireTime <= endedCutoff) {
        memoryPuzzles.delete(id);
        memoryScores.delete(id);
      }
    }

    const channelPuzzles = [...memoryPuzzles.values()].filter(
      (p) => p.channelId === channelId && p.isPublished && !p.isClosed
    );
    const decorate = (p: StoredPuzzle) => {
      const scores = [...(memoryScores.get(p.id) ?? [])].sort((a, b) => a.timeMs - b.timeMs);
      const myIdx = userId ? scores.findIndex((s) => s.userId === userId) : -1;
      return {
        ...p,
        playerCount: scores.length,
        bestTimeMs: scores[0]?.timeMs ?? null,
        bestUsername: scores[0]?.username ?? null,
        topScores: scores,
        myRank: myIdx >= 0 ? myIdx + 1 : null,
        myTimeMs: myIdx >= 0 ? scores[myIdx].timeMs : null,
      };
    };

    const items = channelPuzzles
      .filter((p) => p.expiresAt === null || p.expiresAt > now)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_ACTIVE_PER_CHANNEL)
      .map(decorate);

    const endedItems = channelPuzzles
      .filter((p) => p.expiresAt !== null && p.expiresAt <= now && p.expiresAt > endedCutoff)
      .sort((a, b) => (b.expiresAt ?? 0) - (a.expiresAt ?? 0))
      .slice(0, 8)
      .map(decorate);

    return jsonResponse({ items, endedItems });
  }

  await ensureDbSchema(env.DB);
  // Throttle automatic cleanup of closed/48h+ puzzles to at most once every 5 min per isolate
  if (now - lastExpiredCleanupMs > 5 * 60 * 1000) {
    lastExpiredCleanupMs = now;
    await env.DB.batch([
      env.DB.prepare(
        `DELETE FROM scores
         WHERE puzzle_id IN (
           SELECT id FROM puzzles
           WHERE COALESCE(is_closed, 0) = 1
              OR COALESCE(expires_at, created_at + ?) <= ?
         )`
      ).bind(CHALLENGE_DURATION_MS, endedCutoff),
      env.DB.prepare(
        `DELETE FROM puzzle_starts
         WHERE puzzle_id IN (
           SELECT id FROM puzzles
           WHERE COALESCE(is_closed, 0) = 1
              OR COALESCE(expires_at, created_at + ?) <= ?
         )`
      ).bind(CHALLENGE_DURATION_MS, endedCutoff),
      env.DB.prepare(
        `DELETE FROM puzzles
         WHERE COALESCE(is_closed, 0) = 1
            OR COALESCE(expires_at, created_at + ?) <= ?`
      ).bind(CHALLENGE_DURATION_MS, endedCutoff),
      env.DB.prepare('DELETE FROM interaction_sessions WHERE expires_at <= ?').bind(now),
      env.DB.prepare('DELETE FROM puzzle_webhooks WHERE expires_at <= ?').bind(now),
    ]);
  }

  const selectCols = `
       p.id,
       p.klipy_id AS klipyId,
       p.title,
       p.media_url AS mediaUrl,
       p.preview_url AS previewUrl,
       COALESCE(p.thumb_url, p.preview_url) AS thumbUrl,
       p.width,
       p.height,
       COALESCE(p.piece_count, 24) AS pieceCount,
       COALESCE(p.game_mode, 'classic') AS gameMode,
       p.seed,
       p.channel_id AS channelId,
       p.is_closed AS isClosed,
       p.expires_at AS expiresAt,
       p.created_by_id AS createdById,
       p.created_by_name AS createdByName,
       p.created_at AS createdAt`;

  const [activeRes, endedRes] = await Promise.all([
    env.DB.prepare(
      `SELECT ${selectCols}
       FROM puzzles p
       WHERE p.channel_id = ?
         AND p.is_published = 1
         AND COALESCE(p.is_closed, 0) = 0
         AND (p.expires_at IS NULL OR p.expires_at > ?)
       ORDER BY p.created_at DESC
       LIMIT 10`
    )
      .bind(channelId, now)
      .all<Record<string, unknown> & { id: string }>(),
    env.DB.prepare(
      `SELECT ${selectCols}
       FROM puzzles p
       WHERE p.channel_id = ?
         AND p.is_published = 1
         AND COALESCE(p.is_closed, 0) = 0
         AND p.expires_at IS NOT NULL
         AND p.expires_at <= ?
         AND p.expires_at > ?
       ORDER BY p.expires_at DESC
       LIMIT 8`
    )
      .bind(channelId, now, endedCutoff)
      .all<Record<string, unknown> & { id: string }>(),
  ]);

  const activePuzzles = activeRes.results ?? [];
  const endedPuzzles = endedRes.results ?? [];
  const allPuzzles = [...activePuzzles, ...endedPuzzles];
  const scoresByPuzzle = new Map<string, StoredScore[]>();

  if (allPuzzles.length > 0) {
    const placeholders = allPuzzles.map(() => '?').join(',');
    const scoreRows = await env.DB.prepare(
      `SELECT puzzle_id AS puzzleId, user_id AS userId, username, avatar_url AS avatarUrl,
              time_ms AS timeMs, solved_at AS solvedAt
       FROM scores
       WHERE puzzle_id IN (${placeholders})
       ORDER BY time_ms ASC, solved_at ASC`
    )
      .bind(...allPuzzles.map((p) => p.id))
      .all<StoredScore & { puzzleId: string }>();

    for (const row of scoreRows.results ?? []) {
      const list = scoresByPuzzle.get(row.puzzleId) ?? [];
      list.push({
        userId: row.userId,
        username: row.username,
        avatarUrl: row.avatarUrl,
        timeMs: row.timeMs,
        solvedAt: row.solvedAt,
      });
      scoresByPuzzle.set(row.puzzleId, list);
    }
  }

  const decorateRow = (p: Record<string, unknown> & { id: string }) => {
    const scores = scoresByPuzzle.get(p.id) ?? [];
    const myIdx = userId ? scores.findIndex((s) => s.userId === userId) : -1;
    return {
      ...p,
      playerCount: scores.length,
      bestTimeMs: scores[0]?.timeMs ?? null,
      bestUsername: scores[0]?.username ?? null,
      topScores: scores,
      myRank: myIdx >= 0 ? myIdx + 1 : null,
      myTimeMs: myIdx >= 0 ? scores[myIdx].timeMs : null,
    };
  };

  return jsonResponse({
    items: activePuzzles.map(decorateRow),
    endedItems: endedPuzzles.map(decorateRow),
  });
}

async function handleGetChannelBotStatus(env: Env, channelId: string): Promise<Response> {
  const botToken = env.DISCORD_BOT_TOKEN?.trim();
  const safeChannelId = channelId.trim();
  if (!botToken || !safeChannelId || !/^\d{15,22}$/.test(safeChannelId)) {
    return jsonResponse({ hasBot: false });
  }
  const now = Date.now();
  const cached = botStatusCache.get(safeChannelId);
  if (cached && cached.expiresAt > now) {
    return jsonResponse({ hasBot: cached.hasBot });
  }
  try {
    const res = await fetch(`https://discord.com/api/v10/channels/${safeChannelId}`, {
      method: 'GET',
      headers: { Authorization: `Bot ${botToken}` },
    });
    const hasBot = res.ok;
    if (botStatusCache.size >= 500) {
      botStatusCache.clear();
    }
    botStatusCache.set(safeChannelId, { hasBot, expiresAt: now + 60 * 1000 });
    return jsonResponse({ hasBot });
  } catch {
    return jsonResponse({ hasBot: false });
  }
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
            preview_url AS previewUrl, COALESCE(thumb_url, preview_url) AS thumbUrl,
            width, height, COALESCE(piece_count, 24) AS pieceCount, COALESCE(game_mode, 'classic') AS gameMode, seed,
            channel_id AS channelId, chat_message_id AS chatMessageId,
            is_published AS isPublished, is_closed AS isClosed, expires_at AS expiresAt,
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

function formatDiscordTime(ms: number): string {
  const totalSec = ms / 1000;
  const mins = Math.floor(totalSec / 60);
  const secs = (totalSec % 60).toFixed(1).padStart(4, '0');
  return mins > 0 ? `${mins}:${secs}` : `${secs}s`;
}

function formatRemainingTime(expiresAt: number | null): string {
  if (!expiresAt) return '24h left';
  const diff = expiresAt - Date.now();
  if (diff <= 0) return 'Ended';
  const hours = Math.floor(diff / (60 * 60 * 1000));
  if (hours >= 1) return `${hours}h left`;
  const mins = Math.max(1, Math.ceil(diff / (60 * 1000)));
  return `${mins}m left`;
}

function isChallengeEnded(puzzle: StoredPuzzle): boolean {
  if (Boolean(puzzle.isClosed)) return true;
  if (puzzle.expiresAt && puzzle.expiresAt <= Date.now()) return true;
  return false;
}

const SILENT_MESSAGE_FLAG = 1 << 12; // 4096 = SUPPRESS_NOTIFICATIONS (@silent)
const INTERACTION_TOKEN_TTL_MS = (14 * 60 + 30) * 1000; // 14m30s safety margin inside Discord's 15m limit

async function saveInteractionSession(
  env: Env,
  session: StoredInteractionSession
): Promise<void> {
  const keyChannel = session.channelId || 'any';
  if (!env.DB) {
    for (const [k, v] of memoryInteractionSessions.entries()) {
      if (v.expiresAt <= session.createdAt) {
        memoryInteractionSessions.delete(k);
      }
    }
    memoryInteractionSessions.set(`${session.userId}:${keyChannel}`, {
      ...session,
      channelId: keyChannel,
    });
    return;
  }

  await ensureDbSchema(env.DB);
  await env.DB.prepare(
    `INSERT INTO interaction_sessions (
       user_id, channel_id, interaction_token, interaction_type, source_message_id, created_at, expires_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, channel_id) DO UPDATE SET
       interaction_token = excluded.interaction_token,
       interaction_type = excluded.interaction_type,
       source_message_id = excluded.source_message_id,
       created_at = excluded.created_at,
       expires_at = excluded.expires_at`
  )
    .bind(
      session.userId,
      keyChannel,
      session.interactionToken,
      session.interactionType,
      session.sourceMessageId,
      session.createdAt,
      session.expiresAt
    )
    .run();
}

async function getInteractionSession(
  env: Env,
  userId: string,
  channelId: string | null
): Promise<StoredInteractionSession | null> {
  const now = Date.now();
  const safeChannel = channelId?.trim() || '';

  if (!env.DB) {
    if (safeChannel) {
      const exact = memoryInteractionSessions.get(`${userId}:${safeChannel}`);
      if (exact && exact.expiresAt > now) return exact;
      return null;
    }
    let latest: StoredInteractionSession | null = null;
    for (const v of memoryInteractionSessions.values()) {
      if (v.userId === userId && v.expiresAt > now) {
        if (!latest || v.createdAt > latest.createdAt) {
          latest = v;
        }
      }
    }
    return latest;
  }

  await ensureDbSchema(env.DB);
  if (safeChannel) {
    const row = await env.DB.prepare(
      `SELECT user_id AS userId, channel_id AS channelId, interaction_token AS interactionToken,
              interaction_type AS interactionType, source_message_id AS sourceMessageId,
              created_at AS createdAt, expires_at AS expiresAt
       FROM interaction_sessions
       WHERE user_id = ? AND channel_id = ? AND expires_at > ?
       LIMIT 1`
    )
      .bind(userId, safeChannel, now)
      .first<StoredInteractionSession>();
    return row ?? null;
  }

  const fallbackRow = await env.DB.prepare(
    `SELECT user_id AS userId, channel_id AS channelId, interaction_token AS interactionToken,
            interaction_type AS interactionType, source_message_id AS sourceMessageId,
            created_at AS createdAt, expires_at AS expiresAt
     FROM interaction_sessions
     WHERE user_id = ? AND expires_at > ?
     ORDER BY created_at DESC
     LIMIT 1`
  )
    .bind(userId, now)
    .first<StoredInteractionSession>();
  return fallbackRow ?? null;
}

async function savePuzzleWebhook(
  env: Env,
  puzzleId: string,
  webhookToken: string,
  expiresAt: number
): Promise<void> {
  if (!env.DB) {
    memoryPuzzleWebhooks.set(puzzleId, { webhookToken, expiresAt });
    return;
  }
  await ensureDbSchema(env.DB);
  await env.DB.prepare(
    `INSERT INTO puzzle_webhooks (puzzle_id, webhook_token, expires_at)
     VALUES (?, ?, ?)
     ON CONFLICT(puzzle_id) DO UPDATE SET
       webhook_token = excluded.webhook_token,
       expires_at = excluded.expires_at`
  )
    .bind(puzzleId, webhookToken, expiresAt)
    .run();
}

async function getPuzzleWebhook(
  env: Env,
  puzzleId: string
): Promise<StoredPuzzleWebhook | null> {
  const now = Date.now();
  if (!env.DB) {
    const entry = memoryPuzzleWebhooks.get(puzzleId);
    if (!entry || entry.expiresAt <= now) {
      memoryPuzzleWebhooks.delete(puzzleId);
      return null;
    }
    return entry;
  }
  await ensureDbSchema(env.DB);
  const row = await env.DB.prepare(
    `SELECT webhook_token AS webhookToken, expires_at AS expiresAt
     FROM puzzle_webhooks
     WHERE puzzle_id = ? AND expires_at > ?`
  )
    .bind(puzzleId, now)
    .first<StoredPuzzleWebhook>();
  return row ?? null;
}

interface EntryPointSyncStatus {
  synced: boolean;
  handler?: number;
  integrationTypes?: number[] | null;
  contexts?: number[] | null;
}

let lastEntryPointAttemptMs = 0;
let lastEntryPointVerifiedMs = 0;
let cachedEntryPointStatus: EntryPointSyncStatus | null = null;

/**
 * Ensures the global PRIMARY_ENTRY_POINT command (type 4) uses handler: 1 (APP_HANDLER)
 * instead of Discord's noisy default DISCORD_LAUNCH_ACTIVITY (2), so launching the Activity
 * opens silently without auto-posting a system card to chat.
 * Also enables USER_INSTALL + DM/Group DM contexts automatically when User Install is turned on
 * in the Discord Developer Portal.
 */
async function ensureDiscordEntryPointCommand(env: Env): Promise<EntryPointSyncStatus> {
  const now = Date.now();
  if (cachedEntryPointStatus?.synced && now - lastEntryPointVerifiedMs < 30 * 60 * 1000) {
    return cachedEntryPointStatus;
  }
  if (now - lastEntryPointAttemptMs < 60 * 1000) {
    return cachedEntryPointStatus ?? { synced: false };
  }
  lastEntryPointAttemptMs = now;

  const appId = env.DISCORD_CLIENT_ID?.trim();
  if (!appId) {
    return { synced: false };
  }

  let authHeader = '';
  const botToken = env.DISCORD_BOT_TOKEN?.trim();
  const clientSecret = env.DISCORD_CLIENT_SECRET?.trim();

  if (botToken) {
    authHeader = `Bot ${botToken}`;
  } else if (clientSecret) {
    try {
      const credsRes = await fetch('https://discord.com/api/v10/oauth2/token', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${btoa(`${appId}:${clientSecret}`)}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          scope: 'applications.commands.update',
        }),
      });
      if (credsRes.ok) {
        const creds = (await credsRes.json()) as { access_token?: string };
        if (creds.access_token) {
          authHeader = `Bearer ${creds.access_token}`;
        }
      }
    } catch {
      // Fall through
    }
  }

  if (!authHeader) {
    return { synced: false };
  }

  try {
    // Check which installation contexts (0 = Guild Install, 1 = User Install) are enabled on the app
    let appIntegrationTypes: number[] | null = null;
    if (botToken) {
      try {
        const appRes = await fetch('https://discord.com/api/v10/applications/@me', {
          headers: { Authorization: `Bot ${botToken}` },
        });
        if (appRes.ok) {
          const appData = (await appRes.json()) as {
            integration_types_config?: Record<string, unknown>;
          };
          if (appData?.integration_types_config) {
            const types = Object.keys(appData.integration_types_config)
              .map((k) => Number(k))
              .filter((n) => n === 0 || n === 1);
            if (types.length > 0) {
              appIntegrationTypes = types;
            }
          }
        }
      } catch {
        // Ignore and keep existing command contexts
      }
    }

    const userInstallEnabled = Boolean(appIntegrationTypes && appIntegrationTypes.includes(1));

    const cmdsRes = await fetch(
      `https://discord.com/api/v10/applications/${encodeURIComponent(appId)}/commands`,
      { headers: { Authorization: authHeader } }
    );
    if (!cmdsRes.ok) {
      return { synced: false };
    }

    const commands = (await cmdsRes.json()) as Array<{
      id: string;
      name: string;
      type?: number;
      handler?: number;
      integration_types?: number[];
      contexts?: number[];
    }>;

    const ensureSlashCommand = async () => {
      const existingSlash = commands.find((c) => c.type === 1 && c.name === 'gifpuzzle');
      if (existingSlash) {
        const hasUserInstall =
          Array.isArray(existingSlash.integration_types) &&
          existingSlash.integration_types.includes(1);
        const hasAllContexts =
          Array.isArray(existingSlash.contexts) &&
          existingSlash.contexts.includes(0) &&
          existingSlash.contexts.includes(2);
        if (!userInstallEnabled || (hasUserInstall && hasAllContexts)) {
          return;
        }
        if (appIntegrationTypes) {
          await fetch(
            `https://discord.com/api/v10/applications/${encodeURIComponent(
              appId
            )}/commands/${encodeURIComponent(existingSlash.id)}`,
            {
              method: 'PATCH',
              headers: {
                Authorization: authHeader,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                integration_types: appIntegrationTypes,
                contexts: [0, 1, 2],
              }),
            }
          ).catch(() => {});
        }
        return;
      }

      const slashPayload: Record<string, unknown> = {
        name: 'gifpuzzle',
        description: 'Play animated GIF jigsaw puzzles!',
        type: 1,
      };
      if (userInstallEnabled && appIntegrationTypes) {
        slashPayload.integration_types = appIntegrationTypes;
        slashPayload.contexts = [0, 1, 2];
      }
      await fetch(
        `https://discord.com/api/v10/applications/${encodeURIComponent(appId)}/commands`,
        {
          method: 'POST',
          headers: {
            Authorization: authHeader,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(slashPayload),
        }
      ).catch(() => {});
    };

    const ensureMessageCommand = async () => {
      const existingMsgCmd = commands.find(
        (c) => c.type === 3 && c.name === MESSAGE_COMMAND_NAME
      );
      if (existingMsgCmd) {
        const hasUserInstall =
          Array.isArray(existingMsgCmd.integration_types) &&
          existingMsgCmd.integration_types.includes(1);
        const hasAllContexts =
          Array.isArray(existingMsgCmd.contexts) &&
          existingMsgCmd.contexts.includes(0) &&
          existingMsgCmd.contexts.includes(2);
        if (!userInstallEnabled || (hasUserInstall && hasAllContexts)) {
          return;
        }
        if (appIntegrationTypes) {
          await fetch(
            `https://discord.com/api/v10/applications/${encodeURIComponent(
              appId
            )}/commands/${encodeURIComponent(existingMsgCmd.id)}`,
            {
              method: 'PATCH',
              headers: {
                Authorization: authHeader,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                integration_types: appIntegrationTypes,
                contexts: [0, 1, 2],
              }),
            }
          ).catch(() => {});
        }
        return;
      }

      // Note: Discord API v10 forbids the `description` field on MESSAGE (type 3) commands
      const msgCmdPayload: Record<string, unknown> = {
        name: MESSAGE_COMMAND_NAME,
        type: 3,
      };
      if (userInstallEnabled && appIntegrationTypes) {
        msgCmdPayload.integration_types = appIntegrationTypes;
        msgCmdPayload.contexts = [0, 1, 2];
      }
      const res = await fetch(
        `https://discord.com/api/v10/applications/${encodeURIComponent(appId)}/commands`,
        {
          method: 'POST',
          headers: {
            Authorization: authHeader,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(msgCmdPayload),
        }
      ).catch(() => null);

      // Safe fallback if Discord rejected integration_types/contexts
      if (res && !res.ok && Object.keys(msgCmdPayload).length > 2) {
        await fetch(
          `https://discord.com/api/v10/applications/${encodeURIComponent(appId)}/commands`,
          {
            method: 'POST',
            headers: {
              Authorization: authHeader,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              name: MESSAGE_COMMAND_NAME,
              type: 3,
            }),
          }
        ).catch(() => {});
      }
    };

    await ensureSlashCommand();
    await ensureMessageCommand();

    const entryCmd = commands.find((c) => c.type === 4);

    if (entryCmd) {
      const needsHandler = entryCmd.handler !== 1;
      const hasUserInstall =
        Array.isArray(entryCmd.integration_types) && entryCmd.integration_types.includes(1);
      const hasAllContexts =
        Array.isArray(entryCmd.contexts) &&
        entryCmd.contexts.includes(0) &&
        entryCmd.contexts.includes(2);
      const needsContexts = userInstallEnabled && (!hasUserInstall || !hasAllContexts);

      if (!needsHandler && !needsContexts) {
        cachedEntryPointStatus = {
          synced: true,
          handler: entryCmd.handler,
          integrationTypes: entryCmd.integration_types ?? null,
          contexts: entryCmd.contexts ?? null,
        };
        lastEntryPointVerifiedMs = now;
        return cachedEntryPointStatus;
      }

      const patchPayload: Record<string, unknown> = { handler: 1 };
      if (userInstallEnabled && appIntegrationTypes) {
        patchPayload.integration_types = appIntegrationTypes;
        patchPayload.contexts = [0, 1, 2];
      }

      let patchRes = await fetch(
        `https://discord.com/api/v10/applications/${encodeURIComponent(
          appId
        )}/commands/${encodeURIComponent(entryCmd.id)}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: authHeader,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(patchPayload),
        }
      );

      // Safe fallback: if Discord rejected context/integration_types changes, still enforce handler: 1
      if (!patchRes.ok && Object.keys(patchPayload).length > 1) {
        patchRes = await fetch(
          `https://discord.com/api/v10/applications/${encodeURIComponent(
            appId
          )}/commands/${encodeURIComponent(entryCmd.id)}`,
          {
            method: 'PATCH',
            headers: {
              Authorization: authHeader,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ handler: 1 }),
          }
        );
      }

      if (patchRes.ok) {
        const updated = (await patchRes.json()) as {
          handler?: number;
          integration_types?: number[];
          contexts?: number[];
        };
        cachedEntryPointStatus = {
          synced: updated.handler === 1,
          handler: updated.handler,
          integrationTypes: updated.integration_types ?? null,
          contexts: updated.contexts ?? null,
        };
        if (cachedEntryPointStatus.synced) {
          lastEntryPointVerifiedMs = now;
        }
        return cachedEntryPointStatus;
      }
      return { synced: false };
    }

    // No PRIMARY_ENTRY_POINT command exists yet — create one with APP_HANDLER (1)
    const createPayload: Record<string, unknown> = {
      name: 'launch',
      description: 'Play animated GIF jigsaw puzzles!',
      type: 4,
      handler: 1,
    };
    if (userInstallEnabled && appIntegrationTypes) {
      createPayload.integration_types = appIntegrationTypes;
      createPayload.contexts = [0, 1, 2];
    }

    const createRes = await fetch(
      `https://discord.com/api/v10/applications/${encodeURIComponent(appId)}/commands`,
      {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(createPayload),
      }
    );
    if (createRes.ok) {
      const created = (await createRes.json()) as {
        handler?: number;
        integration_types?: number[];
        contexts?: number[];
      };
      cachedEntryPointStatus = {
        synced: created.handler === 1,
        handler: created.handler,
        integrationTypes: created.integration_types ?? null,
        contexts: created.contexts ?? null,
      };
      if (cachedEntryPointStatus.synced) {
        lastEntryPointVerifiedMs = now;
      }
      return cachedEntryPointStatus;
    }
    return { synced: false };
  } catch (err) {
    console.error('Failed to sync Discord Entry Point command:', err);
    return { synced: false };
  }
}

interface ScoreboardSyncResult {
  synced: boolean;
  viaBot: boolean;
}

/**
 * Wordle-style silent Discord scoreboard:
 * - Nothing is posted when a user merely launches or plays a GIF.
 * - When a creator clicks "Open Challenge in Chat", posts an @silent (SUPPRESS_NOTIFICATIONS = 4096)
 *   embed with the GIF thumbnail, leaderboard, and "Solve This GIF" button:
 *   1) Uses the Bot API when the bot is present in the channel (allowing 24h edits & reposts).
 *   2) Automatically falls back to the player's 15-minute Interaction Webhook when the bot is NOT
 *      installed in the server (User-Installed apps, Group DMs, or restricted channels).
 * - Edits existing messages in place via Bot API, stored creator webhook token, or component token.
 */
const WEBHOOK_REPOST_AFTER_MS = 60 * 60 * 1000;

function getDiscordSnowflakeTimestampMs(snowflakeId: string): number | null {
  if (!/^\d{15,22}$/.test(snowflakeId)) return null;
  try {
    return Number((BigInt(snowflakeId) >> 22n) + 1420070400000n);
  } catch {
    return null;
  }
}

async function getPuzzleThumbBytes(env: Env, puzzleId: string): Promise<Uint8Array | null> {
  let thumbBase64: string | null = null;
  if (!env.DB) {
    thumbBase64 = memoryThumbData.get(puzzleId) ?? null;
  } else {
    await ensureDbSchema(env.DB);
    const row = (await env.DB.prepare(
      'SELECT thumb_data AS thumbData FROM puzzles WHERE id = ?'
    )
      .bind(puzzleId)
      .first()) as { thumbData?: string | null } | null;
    thumbBase64 = row?.thumbData ?? null;
  }
  if (!thumbBase64) return null;
  try {
    const binary = atob(thumbBase64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes.byteLength > 0 ? bytes : null;
  } catch {
    return null;
  }
}

async function syncDiscordChannelScoreboard(
  env: Env,
  puzzle: StoredPuzzle,
  scores: StoredScore[],
  actingUserId?: string | null,
  options?: { editOnly?: boolean }
): Promise<ScoreboardSyncResult> {
  const botToken = env.DISCORD_BOT_TOKEN?.trim();
  const appId = env.DISCORD_CLIENT_ID?.trim();
  const session = actingUserId
    ? await getInteractionSession(env, actingUserId, puzzle.channelId)
    : null;

  if (!puzzle.channelId && session?.channelId && session.channelId !== 'any') {
    puzzle.channelId = session.channelId;
    if (env.DB) {
      await ensureDbSchema(env.DB);
      await env.DB.prepare('UPDATE puzzles SET channel_id = ? WHERE id = ?')
        .bind(puzzle.channelId, puzzle.id)
        .run();
    } else {
      memoryPuzzles.set(puzzle.id, puzzle);
    }
  }

  const channelId = puzzle.channelId?.trim() ?? '';
  const hasValidChannelId = /^\d{15,22}$/.test(channelId);
  const canTryBot =
    Boolean(botToken) &&
    hasValidChannelId &&
    botStatusCache.get(channelId)?.hasBot !== false;

  if (!canTryBot && !appId) {
    return { synced: false, viaBot: false };
  }

  const ended = isChallengeEnded(puzzle);
  const medals = ended ? ['👑', '🥈', '🥉'] : ['🥇', '🥈', '🥉'];
  const topScores = scores.slice(0, 5);
  const lines = topScores.map((s, idx) => {
    const prefix = medals[idx] ?? `**#${idx + 1}**`;
    return `${prefix} **${s.username}** — \`${formatDiscordTime(s.timeMs)}\``;
  });
  if (scores.length > 5) {
    lines.push(`*…and ${scores.length - 5} more players*`);
  }
  if (lines.length === 0) {
    lines.push(ended ? '*Challenge ended with no scores.*' : '*Be the first to solve!*');
  }

  const pcs = puzzle.pieceCount === 48 ? 48 : 24;
  const modeLabel = puzzle.gameMode === 'blocks' ? 'blocks' : `${pcs} pcs`;
  const embed: Record<string, unknown> = {
    title: ended ? `🏁 GIF Puzzle (${modeLabel}) — Final Results` : `GIF Puzzle (${modeLabel})`,
    description: lines.join('\n'),
    color: ended ? 0x57f287 : 0x5865f2,
    footer: {
      text: ended
        ? `${scores.length} ${scores.length === 1 ? 'player' : 'players'} played • Challenge ended`
        : `${scores.length} ${scores.length === 1 ? 'player' : 'players'} solved • ⏳ ${formatRemainingTime(
            puzzle.expiresAt
          )} • Launch GIF Puzzle to beat #1!`,
    },
    timestamp: new Date().toISOString(),
  };

  // Prefer attaching stored PNG thumbnail bytes directly as attachment://thumb.png so Discord
  // never fails or stalls trying to crawl external video/proxy/Worker URLs
  const thumbBytes = await getPuzzleThumbBytes(env, puzzle.id);
  const thumb = puzzle.thumbUrl || '';
  const thumbPath = thumb.split('?')[0].toLowerCase();
  if (thumbBytes && thumbBytes.byteLength > 0) {
    embed.thumbnail = { url: 'attachment://thumb.png' };
  } else if (
    thumb.startsWith('https://') &&
    !thumbPath.endsWith('.mp4') &&
    !thumbPath.endsWith('.webm')
  ) {
    embed.thumbnail = { url: thumb };
  }

  // Attach a clickable "Solve This GIF" button while the challenge is active
  const components = ended
    ? []
    : [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 1,
              label: 'Play now!',
              custom_id: `play_puzzle:${puzzle.id}`,
            },
          ],
        },
      ];

  // SUPPRESS_NOTIFICATIONS (4096 = @silent) is set on POST creation; omitted on PATCH edits
  const editPayload: Record<string, unknown> = {
    embeds: [embed],
    components,
    allowed_mentions: { parse: [] },
  };
  const createPayload: Record<string, unknown> = {
    embeds: [embed],
    components,
    flags: SILENT_MESSAGE_FLAG,
    allowed_mentions: { parse: [] },
  };

  const buildDiscordRequestInit = (
    method: 'POST' | 'PATCH',
    payloadObj: Record<string, unknown>,
    authHeader?: string
  ): RequestInit => {
    if (thumbBytes && thumbBytes.byteLength > 0) {
      const fd = new FormData();
      fd.append(
        'payload_json',
        JSON.stringify({
          ...payloadObj,
          attachments: [{ id: 0, filename: 'thumb.png' }],
        })
      );
      fd.append(
        'files[0]',
        new Blob([thumbBytes.buffer as ArrayBuffer], { type: 'image/png' }),
        'thumb.png'
      );
      return {
        method,
        headers: authHeader ? { Authorization: authHeader } : undefined,
        body: fd,
      };
    }
    return {
      method,
      headers: authHeader
        ? { Authorization: authHeader, 'Content-Type': 'application/json' }
        : { 'Content-Type': 'application/json' },
      body: JSON.stringify(payloadObj),
    };
  };

  const rememberBotStatus = (hasBot: boolean) => {
    if (!hasValidChannelId) return;
    if (botStatusCache.size >= 500) {
      botStatusCache.clear();
    }
    botStatusCache.set(channelId, { hasBot, expiresAt: Date.now() + 60 * 1000 });
  };

  const persistChatMessageId = async (messageId: string) => {
    puzzle.chatMessageId = messageId;
    if (env.DB) {
      await env.DB.prepare('UPDATE puzzles SET chat_message_id = ? WHERE id = ?')
        .bind(messageId, puzzle.id)
        .run();
    } else {
      memoryPuzzles.set(puzzle.id, puzzle);
    }
  };

  // CASE A: Challenge already has a Discord chat message — edit in place (or repost if buried & bot present)
  if (puzzle.chatMessageId) {
    if (canTryBot && botToken) {
      try {
        let shouldRepost = false;
        if (!ended && !options?.editOnly) {
          try {
            const afterRes = await fetch(
              `https://discord.com/api/v10/channels/${channelId}/messages?after=${puzzle.chatMessageId}&limit=10`,
              { method: 'GET', headers: { Authorization: `Bot ${botToken}` } }
            );
            if (afterRes.ok) {
              rememberBotStatus(true);
              const newer = (await afterRes.json()) as unknown[];
              if (Array.isArray(newer) && newer.length >= 10) {
                shouldRepost = true;
              }
            }
          } catch {
            // Fall back to editing in place if Read Message History is unavailable
          }
        }

        const botAuth = `Bot ${botToken}`;
        const botJsonHeaders = {
          Authorization: botAuth,
          'Content-Type': 'application/json',
        };

        if (!shouldRepost) {
          const patchRes = await fetch(
            `https://discord.com/api/v10/channels/${channelId}/messages/${puzzle.chatMessageId}`,
            buildDiscordRequestInit('PATCH', editPayload, botAuth)
          );
          if (patchRes.ok) {
            rememberBotStatus(true);
            return { synced: true, viaBot: true };
          }

          if (patchRes.status === 404) {
            const errJson = (await patchRes.json().catch(() => null)) as { code?: number } | null;
            // 10008 = Unknown Message (bot IS in channel, old message was deleted) -> repost silently if active
            if (errJson?.code === 10008 && !ended) {
              const repostRes = await fetch(
                `https://discord.com/api/v10/channels/${channelId}/messages`,
                buildDiscordRequestInit('POST', createPayload, botAuth)
              );
              if (repostRes.ok) {
                rememberBotStatus(true);
                const posted = (await repostRes.json()) as { id?: string };
                if (posted.id) {
                  await persistChatMessageId(posted.id);
                }
                return { synced: true, viaBot: true };
              }
            } else {
              // 10003 = Unknown Channel (bot not installed in server)
              rememberBotStatus(false);
            }
          } else if (patchRes.status === 403 || patchRes.status === 401) {
            rememberBotStatus(false);
          }
        } else {
          // >= 10 newer messages in a bot-enabled channel: disable button on old message & repost @silent at bottom
          fetch(
            `https://discord.com/api/v10/channels/${channelId}/messages/${puzzle.chatMessageId}`,
            { method: 'PATCH', headers: botJsonHeaders, body: JSON.stringify({ components: [] }) }
          ).catch(() => {});

          const postRes = await fetch(
            `https://discord.com/api/v10/channels/${channelId}/messages`,
            buildDiscordRequestInit('POST', createPayload, botAuth)
          );
          if (postRes.ok) {
            rememberBotStatus(true);
            const posted = (await postRes.json()) as { id?: string };
            if (posted.id) {
              await persistChatMessageId(posted.id);
            }
            return { synced: true, viaBot: true };
          }
        }
      } catch {
        // Fall through to Interaction Webhook edit paths
      }
    }

    // Bot not in server/channel — edit via stored creator webhook token or active component token
    if (appId) {
      const jsonHeaders = { 'Content-Type': 'application/json' };
      const existingMsgId = puzzle.chatMessageId;
      const existingMsgTs = getDiscordSnowflakeTimestampMs(existingMsgId);
      const shouldRepostViaWebhook =
        !ended &&
        !options?.editOnly &&
        existingMsgTs !== null &&
        Date.now() - existingMsgTs >= WEBHOOK_REPOST_AFTER_MS;

      if (shouldRepostViaWebhook && session && session.expiresAt > Date.now()) {
        try {
          if (session.interactionType === 3 && session.sourceMessageId === existingMsgId) {
            fetch(
              `https://discord.com/api/v10/webhooks/${encodeURIComponent(
                appId
              )}/${encodeURIComponent(session.interactionToken)}/messages/@original`,
              {
                method: 'PATCH',
                headers: jsonHeaders,
                body: JSON.stringify({ components: [] }),
              }
            ).catch(() => {});
          }

          const whPost = await fetch(
            `https://discord.com/api/v10/webhooks/${encodeURIComponent(
              appId
            )}/${encodeURIComponent(session.interactionToken)}?wait=true`,
            buildDiscordRequestInit('POST', createPayload)
          );
          if (whPost.ok) {
            const posted = (await whPost.json().catch(() => null)) as { id?: string } | null;
            if (posted?.id) {
              await persistChatMessageId(posted.id);
              await savePuzzleWebhook(
                env,
                puzzle.id,
                session.interactionToken,
                session.expiresAt
              );
            }
            return { synced: true, viaBot: false };
          }
        } catch {
          // Fall through to edit-in-place paths
        }
      }

      try {
        const pw = await getPuzzleWebhook(env, puzzle.id);
        if (pw) {
          const whPatch = await fetch(
            `https://discord.com/api/v10/webhooks/${encodeURIComponent(
              appId
            )}/${encodeURIComponent(pw.webhookToken)}/messages/${encodeURIComponent(
              existingMsgId
            )}`,
            buildDiscordRequestInit('PATCH', editPayload)
          );
          if (whPatch.ok) {
            return { synced: true, viaBot: false };
          }
        }
      } catch {
        // Fall through to acting player's session token
      }

      if (session && session.expiresAt > Date.now()) {
        try {
          const directPatch = await fetch(
            `https://discord.com/api/v10/webhooks/${encodeURIComponent(
              appId
            )}/${encodeURIComponent(session.interactionToken)}/messages/${encodeURIComponent(
              existingMsgId
            )}`,
            buildDiscordRequestInit('PATCH', editPayload)
          );
          if (directPatch.ok) {
            await savePuzzleWebhook(
              env,
              puzzle.id,
              session.interactionToken,
              session.expiresAt
            );
            return { synced: true, viaBot: false };
          }

          if (session.interactionType === 3 && session.sourceMessageId === existingMsgId) {
            const origPatch = await fetch(
              `https://discord.com/api/v10/webhooks/${encodeURIComponent(
                appId
              )}/${encodeURIComponent(session.interactionToken)}/messages/@original`,
              buildDiscordRequestInit('PATCH', editPayload)
            );
            if (origPatch.ok) {
              return { synced: true, viaBot: false };
            }
          }
        } catch {
          // Ignore webhook errors
        }
      }
    }

    return { synced: false, viaBot: false };
  }

  // CASE B: First-time post when creator clicks "Open Challenge in Chat" (!puzzle.chatMessageId)
  if (ended) {
    return { synced: false, viaBot: false };
  }

  // 1. Try Bot API first (silent message via flags: 4096)
  if (canTryBot && botToken) {
    try {
      const postRes = await fetch(
        `https://discord.com/api/v10/channels/${channelId}/messages`,
        buildDiscordRequestInit('POST', createPayload, `Bot ${botToken}`)
      );
      if (postRes.ok) {
        rememberBotStatus(true);
        const posted = (await postRes.json()) as { id?: string };
        if (posted.id) {
          await persistChatMessageId(posted.id);
        }
        return { synced: true, viaBot: true };
      }
      if (postRes.status === 403 || postRes.status === 404 || postRes.status === 401) {
        rememberBotStatus(false);
      }
    } catch {
      // Fall through to Interaction Followup Webhook
    }
  }

  // 2. Fallback: Interaction Followup Webhook (works WITHOUT a bot in the server / User-Installed apps!)
  if (appId && session && session.expiresAt > Date.now()) {
    try {
      const whPost = await fetch(
        `https://discord.com/api/v10/webhooks/${encodeURIComponent(
          appId
        )}/${encodeURIComponent(session.interactionToken)}?wait=true`,
        buildDiscordRequestInit('POST', createPayload)
      );
      if (whPost.ok) {
        const posted = (await whPost.json().catch(() => null)) as { id?: string } | null;
        if (posted?.id) {
          await persistChatMessageId(posted.id);
          await savePuzzleWebhook(
            env,
            puzzle.id,
            session.interactionToken,
            session.expiresAt
          );
        }
        return { synced: true, viaBot: false };
      }
    } catch {
      // Ignore webhook errors
    }
  }

  return { synced: false, viaBot: false };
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

  const user = await authenticateRequest(request, env, body);
  if (!user) {
    return jsonResponse({ error: 'Unauthorized. Valid Discord session required.' }, 401);
  }

  if (typeof body?.timeMs !== 'number') {
    return jsonResponse({ error: 'Missing solve time.' }, 400);
  }

  let timeMs = Math.round(body.timeMs);
  if (timeMs < 3000 || timeMs > 24 * 60 * 60 * 1000) {
    return jsonResponse({ error: 'Invalid solve time.' }, 400);
  }

  // Server-side anti-cheat: require /start record and ensure reported solve time cannot be faster than server elapsed time
  const startedAt = await getPuzzleStart(env, puzzleId, user.id);
  if (startedAt === null) {
    return jsonResponse({ error: 'Puzzle start record not found.' }, 400);
  }
  const serverElapsed = Date.now() - startedAt;
  if (serverElapsed < 2500) {
    return jsonResponse({ error: 'Solve time too fast.' }, 400);
  }
  if (timeMs < serverElapsed - 3000) {
    timeMs = Math.max(3000, serverElapsed - 1500);
  }

  const now = Date.now();

  if (!env.DB) {
    const puzzle = memoryPuzzles.get(puzzleId);
    if (!puzzle) {
      return jsonResponse({ error: 'Puzzle not found.' }, 404);
    }
    if (isChallengeEnded(puzzle)) {
      const scores = await fetchScores(env, puzzleId);
      return jsonResponse({ isPersonalBest: false, rank: 0, scores, expired: true });
    }
    const list = memoryScores.get(puzzleId) ?? [];
    const existing = list.find((s) => s.userId === user.id);
    const isPersonalBest = !existing || timeMs < existing.timeMs;

    if (existing) {
      if (timeMs < existing.timeMs) {
        existing.timeMs = timeMs;
        existing.solvedAt = now;
      }
      existing.username = user.username.slice(0, 64);
      existing.avatarUrl = user.avatarUrl ? user.avatarUrl.slice(0, 300) : null;
    } else {
      list.push({
        userId: user.id.slice(0, 64),
        username: user.username.slice(0, 64),
        avatarUrl: user.avatarUrl ? user.avatarUrl.slice(0, 300) : null,
        timeMs,
        solvedAt: now,
      });
    }
    memoryScores.set(puzzleId, list);
    const scores = await fetchScores(env, puzzleId);
    const rank = scores.findIndex((s) => s.userId === user.id) + 1;
    // Only update/repost Discord chat when a player sets a new or improved score on a published Challenge
    const syncRes =
      isPersonalBest && (puzzle.isPublished || Boolean(puzzle.chatMessageId))
        ? await syncDiscordChannelScoreboard(env, puzzle, scores, user.id)
        : { synced: false, viaBot: false };
    return jsonResponse({ isPersonalBest, rank, scores, chatSynced: syncRes.synced });
  }

  await ensureDbSchema(env.DB);
  const puzzle = await env.DB.prepare(
    `SELECT id, klipy_id AS klipyId, title, media_url AS mediaUrl,
            preview_url AS previewUrl, COALESCE(thumb_url, preview_url) AS thumbUrl,
            width, height, COALESCE(piece_count, 24) AS pieceCount, COALESCE(game_mode, 'classic') AS gameMode, seed,
            channel_id AS channelId, chat_message_id AS chatMessageId,
            is_published AS isPublished, is_closed AS isClosed, expires_at AS expiresAt,
            created_by_id AS createdById, created_by_name AS createdByName,
            created_at AS createdAt
     FROM puzzles WHERE id = ?`
  )
    .bind(puzzleId)
    .first<StoredPuzzle>();
  if (!puzzle) {
    return jsonResponse({ error: 'Puzzle not found.' }, 404);
  }
  if (isChallengeEnded(puzzle)) {
    const scores = await fetchScores(env, puzzleId);
    return jsonResponse({ isPersonalBest: false, rank: 0, scores, expired: true });
  }

  const prev = (await env.DB.prepare(
    'SELECT time_ms AS timeMs FROM scores WHERE puzzle_id = ? AND user_id = ?'
  )
    .bind(puzzleId, user.id)
    .first()) as { timeMs: number } | null;

  const isPersonalBest = !prev || timeMs < prev.timeMs;

  if (isPersonalBest) {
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
        user.id.slice(0, 64),
        user.username.slice(0, 64),
        user.avatarUrl ? user.avatarUrl.slice(0, 300) : null,
        timeMs,
        now
      )
      .run();
  }

  const scores = await fetchScores(env, puzzleId);
  const rank = scores.findIndex((s) => s.userId === user.id) + 1;
  // Only update/repost Discord chat when a player sets a new or improved score on a published Challenge
  const syncRes =
    isPersonalBest && (Boolean(puzzle.isPublished) || Boolean(puzzle.chatMessageId))
      ? await syncDiscordChannelScoreboard(env, puzzle, scores, user.id)
      : { synced: false, viaBot: false };

  return jsonResponse({ isPersonalBest, rank, scores, chatSynced: syncRes.synced });
}

function parseValidPngBase64(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  const prefix = 'data:image/png;base64,';
  if (cleaned.startsWith(prefix)) {
    cleaned = cleaned.slice(prefix.length);
  }
  if (!cleaned || cleaned.length > 120_000 || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
    return null;
  }
  try {
    const binary = atob(cleaned);
    if (
      binary.length < 8 ||
      binary.charCodeAt(0) !== 0x89 ||
      binary.charCodeAt(1) !== 0x50 ||
      binary.charCodeAt(2) !== 0x4e ||
      binary.charCodeAt(3) !== 0x47
    ) {
      return null;
    }
    return cleaned;
  } catch {
    return null;
  }
}

async function handleGetPuzzleThumb(env: Env, puzzleId: string): Promise<Response> {
  let thumbBase64: string | null = null;
  if (!env.DB) {
    thumbBase64 = memoryThumbData.get(puzzleId) ?? null;
  } else {
    await ensureDbSchema(env.DB);
    const row = (await env.DB.prepare(
      'SELECT thumb_data AS thumbData FROM puzzles WHERE id = ?'
    )
      .bind(puzzleId)
      .first()) as { thumbData?: string | null } | null;
    thumbBase64 = row?.thumbData ?? null;
  }

  if (!thumbBase64) {
    return new Response('Not found', { status: 404 });
  }

  try {
    const binary = atob(thumbBase64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'public, max-age=86400',
      },
    });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}

async function handleFixPuzzleThumb(
  request: Request,
  env: Env,
  puzzleId: string
): Promise<Response> {
  const user = await authenticateRequest(request, env, { userId: 'local' });
  if (!user) {
    return jsonResponse({ error: 'Unauthorized.' }, 401);
  }
  const body = (await request.json().catch(() => null)) as {
    thumbPngBase64?: unknown;
    width?: unknown;
    height?: unknown;
  } | null;
  const validThumbBase64 = parseValidPngBase64(body?.thumbPngBase64);
  if (!validThumbBase64) {
    return jsonResponse({ error: 'Invalid PNG thumbnail.' }, 400);
  }
  const bodyW = Number(body?.width);
  const bodyH = Number(body?.height);
  const hasValidDims =
    Number.isFinite(bodyW) && Number.isFinite(bodyH) && bodyW >= 32 && bodyH >= 32;

  const customThumbUrl = `${new URL(request.url).origin}/api/puzzles/${encodeURIComponent(puzzleId)}/thumb.png?att=1`;

  if (!env.DB) {
    const puzzle = memoryPuzzles.get(puzzleId);
    if (!puzzle) return jsonResponse({ error: 'Puzzle not found.' }, 404);
    if (puzzle.thumbUrl.includes('att=1')) {
      return jsonResponse({ updated: false, reason: 'already_fixed' });
    }
    if (hasValidDims) {
      puzzle.width = Math.round(bodyW);
      puzzle.height = Math.round(bodyH);
    }
    memoryThumbData.set(puzzleId, validThumbBase64);
    puzzle.thumbUrl = customThumbUrl;
    memoryPuzzles.set(puzzleId, puzzle);
    let chatSynced = false;
    if (puzzle.isPublished && !puzzle.isClosed && puzzle.chatMessageId) {
      const scores = await fetchScores(env, puzzleId);
      const syncRes = await syncDiscordChannelScoreboard(env, puzzle, scores, user.id, {
        editOnly: true,
      });
      chatSynced = syncRes.synced;
    }
    return jsonResponse({ updated: true, thumbUrl: customThumbUrl, chatSynced });
  }

  await ensureDbSchema(env.DB);
  const puzzle = await env.DB.prepare(
    `SELECT id, klipy_id AS klipyId, title, media_url AS mediaUrl,
            preview_url AS previewUrl, COALESCE(thumb_url, preview_url) AS thumbUrl,
            width, height, COALESCE(piece_count, 24) AS pieceCount, COALESCE(game_mode, 'classic') AS gameMode, seed,
            channel_id AS channelId, chat_message_id AS chatMessageId,
            is_published AS isPublished, is_closed AS isClosed, expires_at AS expiresAt,
            created_by_id AS createdById, created_by_name AS createdByName,
            created_at AS createdAt
     FROM puzzles WHERE id = ?`
  )
    .bind(puzzleId)
    .first<StoredPuzzle>();

  if (!puzzle) {
    return jsonResponse({ error: 'Puzzle not found.' }, 404);
  }
  if (puzzle.thumbUrl.includes('att=1')) {
    return jsonResponse({ updated: false, reason: 'already_fixed' });
  }
  if (hasValidDims) {
    puzzle.width = Math.round(bodyW);
    puzzle.height = Math.round(bodyH);
  }

  await env.DB.prepare(
    'UPDATE puzzles SET thumb_data = ?, thumb_url = ?, width = ?, height = ? WHERE id = ?'
  )
    .bind(validThumbBase64, customThumbUrl, puzzle.width, puzzle.height, puzzleId)
    .run();
  puzzle.thumbUrl = customThumbUrl;

  let chatSynced = false;
  if (Boolean(puzzle.isPublished) && !Boolean(puzzle.isClosed) && puzzle.chatMessageId) {
    const scores = await fetchScores(env, puzzleId);
    const syncRes = await syncDiscordChannelScoreboard(env, puzzle, scores, user.id, {
      editOnly: true,
    });
    chatSynced = syncRes.synced;
  }

  return jsonResponse({ updated: true, thumbUrl: customThumbUrl, chatSynced });
}

async function handlePublishPuzzle(
  request: Request,
  env: Env,
  puzzleId: string
): Promise<Response> {
  const user = await authenticateRequest(request, env, { userId: 'local' });
  if (!user) {
    return jsonResponse({ error: 'Unauthorized.' }, 401);
  }
  const body = (await request.json().catch(() => null)) as { thumbPngBase64?: unknown } | null;
  const validThumbBase64 = parseValidPngBase64(body?.thumbPngBase64);
  const customThumbUrl = validThumbBase64
    ? `${new URL(request.url).origin}/api/puzzles/${encodeURIComponent(puzzleId)}/thumb.png?att=1`
    : null;
  const now = Date.now();
  const expiresAt = now + CHALLENGE_DURATION_MS;

  if (!env.DB) {
    const puzzle = memoryPuzzles.get(puzzleId);
    if (!puzzle) return jsonResponse({ error: 'Puzzle not found.' }, 404);
    if (puzzle.createdById !== user.id && !isLocalDevRequest(request, env)) {
      return jsonResponse({ error: 'Only the puzzle creator can open this challenge.' }, 403);
    }
    if (!puzzle.isPublished && puzzle.channelId) {
      const activeInChannel = [...memoryPuzzles.values()].filter(
        (p) =>
          p.id !== puzzle.id &&
          p.channelId === puzzle.channelId &&
          p.isPublished &&
          !p.isClosed &&
          (p.expiresAt === null || p.expiresAt > now)
      );
      const userActiveCount = activeInChannel.filter(
        (p) => p.createdById === puzzle.createdById
      ).length;
      if (userActiveCount >= MAX_ACTIVE_PER_USER_PER_CHANNEL) {
        return jsonResponse(
          {
            error: `You already have ${MAX_ACTIVE_PER_USER_PER_CHANNEL} active challenges in this channel. End one to open another.`,
            code: 'USER_LIMIT',
          },
          409
        );
      }
      if (activeInChannel.length >= MAX_ACTIVE_PER_CHANNEL) {
        return jsonResponse(
          {
            error: `This channel already has ${MAX_ACTIVE_PER_CHANNEL} active challenges. Wait for one to end.`,
            code: 'CHANNEL_LIMIT',
          },
          409
        );
      }
    }
    if (validThumbBase64 && customThumbUrl) {
      memoryThumbData.set(puzzleId, validThumbBase64);
      puzzle.thumbUrl = customThumbUrl;
    }
    puzzle.isPublished = true;
    puzzle.isClosed = false;
    puzzle.expiresAt = puzzle.expiresAt ?? expiresAt;
    memoryPuzzles.set(puzzleId, puzzle);
    const scores = await fetchScores(env, puzzleId);
    const syncRes = await syncDiscordChannelScoreboard(env, puzzle, scores, user.id);
    return jsonResponse({
      published: true,
      postedByBot: syncRes.synced,
      viaBot: syncRes.viaBot,
      expiresAt: puzzle.expiresAt,
    });
  }

  await ensureDbSchema(env.DB);
  const puzzle = await env.DB.prepare(
    `SELECT id, klipy_id AS klipyId, title, media_url AS mediaUrl,
            preview_url AS previewUrl, COALESCE(thumb_url, preview_url) AS thumbUrl,
            width, height, COALESCE(piece_count, 24) AS pieceCount, COALESCE(game_mode, 'classic') AS gameMode, seed,
            channel_id AS channelId, chat_message_id AS chatMessageId,
            is_published AS isPublished, is_closed AS isClosed, expires_at AS expiresAt,
            created_by_id AS createdById, created_by_name AS createdByName,
            created_at AS createdAt
     FROM puzzles WHERE id = ?`
  )
    .bind(puzzleId)
    .first<StoredPuzzle>();

  if (!puzzle) {
    return jsonResponse({ error: 'Puzzle not found.' }, 404);
  }
  if (puzzle.createdById !== user.id && !isLocalDevRequest(request, env)) {
    return jsonResponse({ error: 'Only the puzzle creator can open this challenge.' }, 403);
  }

  if (!Boolean(puzzle.isPublished) && puzzle.channelId) {
    const counts = (await env.DB.prepare(
      `SELECT
         COUNT(*) AS channelCount,
         SUM(CASE WHEN created_by_id = ? THEN 1 ELSE 0 END) AS userCount
       FROM puzzles
       WHERE channel_id = ?
         AND id != ?
         AND is_published = 1
         AND COALESCE(is_closed, 0) = 0
         AND (expires_at IS NULL OR expires_at > ?)`
    )
      .bind(puzzle.createdById, puzzle.channelId, puzzle.id, now)
      .first()) as { channelCount?: number; userCount?: number } | null;

    const userActiveCount = Number(counts?.userCount ?? 0);
    const channelActiveCount = Number(counts?.channelCount ?? 0);

    if (userActiveCount >= MAX_ACTIVE_PER_USER_PER_CHANNEL) {
      return jsonResponse(
        {
          error: `You already have ${MAX_ACTIVE_PER_USER_PER_CHANNEL} active challenges in this channel. End one to open another.`,
          code: 'USER_LIMIT',
        },
        409
      );
    }
    if (channelActiveCount >= MAX_ACTIVE_PER_CHANNEL) {
      return jsonResponse(
        {
          error: `This channel already has ${MAX_ACTIVE_PER_CHANNEL} active challenges. Wait for one to end.`,
          code: 'CHANNEL_LIMIT',
        },
        409
      );
    }
  }

  const finalExpiresAt = puzzle.expiresAt ?? expiresAt;
  if (validThumbBase64 && customThumbUrl) {
    await env.DB.prepare(
      'UPDATE puzzles SET is_published = 1, is_closed = 0, expires_at = ?, thumb_data = ?, thumb_url = ? WHERE id = ?'
    )
      .bind(finalExpiresAt, validThumbBase64, customThumbUrl, puzzleId)
      .run();
    puzzle.thumbUrl = customThumbUrl;
  } else {
    await env.DB.prepare(
      'UPDATE puzzles SET is_published = 1, is_closed = 0, expires_at = ? WHERE id = ?'
    )
      .bind(finalExpiresAt, puzzleId)
      .run();
  }
  puzzle.isPublished = true;
  puzzle.isClosed = false;
  puzzle.expiresAt = finalExpiresAt;

  const scores = await fetchScores(env, puzzleId);
  const syncRes = await syncDiscordChannelScoreboard(env, puzzle, scores, user.id);
  return jsonResponse({
    published: true,
    postedByBot: syncRes.synced,
    viaBot: syncRes.viaBot,
    expiresAt: finalExpiresAt,
  });
}

async function handleCancelPuzzle(
  request: Request,
  env: Env,
  puzzleId: string
): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { userId?: string } | null;
  const user = await authenticateRequest(request, env, body);
  if (!user) {
    return jsonResponse({ error: 'Unauthorized.' }, 401);
  }

  if (!env.DB) {
    const puzzle = memoryPuzzles.get(puzzleId);
    if (!puzzle) return jsonResponse({ error: 'Puzzle not found.' }, 404);
    if (puzzle.createdById !== user.id) {
      return jsonResponse({ error: 'Only the challenge author can end it.' }, 403);
    }
    puzzle.isClosed = true;
    const scores = await fetchScores(env, puzzleId);
    if (puzzle.chatMessageId) {
      await syncDiscordChannelScoreboard(env, puzzle, scores, user.id);
    }
    memoryPuzzles.delete(puzzleId);
    memoryScores.delete(puzzleId);
    memoryPuzzleWebhooks.delete(puzzleId);
    memoryThumbData.delete(puzzleId);
    return jsonResponse({ closed: true, deleted: true });
  }

  await ensureDbSchema(env.DB);
  const puzzle = await env.DB.prepare(
    `SELECT id, klipy_id AS klipyId, title, media_url AS mediaUrl,
            preview_url AS previewUrl, COALESCE(thumb_url, preview_url) AS thumbUrl,
            width, height, COALESCE(piece_count, 24) AS pieceCount, COALESCE(game_mode, 'classic') AS gameMode, seed,
            channel_id AS channelId, chat_message_id AS chatMessageId,
            is_published AS isPublished, is_closed AS isClosed, expires_at AS expiresAt,
            created_by_id AS createdById, created_by_name AS createdByName,
            created_at AS createdAt
     FROM puzzles WHERE id = ?`
  )
    .bind(puzzleId)
    .first<StoredPuzzle>();

  if (!puzzle) {
    return jsonResponse({ error: 'Puzzle not found.' }, 404);
  }
  if (puzzle.createdById !== user.id) {
    return jsonResponse({ error: 'Only the challenge author can end it.' }, 403);
  }

  puzzle.isClosed = true;
  if (puzzle.chatMessageId) {
    const scores = await fetchScores(env, puzzleId);
    await syncDiscordChannelScoreboard(env, puzzle, scores, user.id);
  }

  await env.DB.batch([
    env.DB.prepare('DELETE FROM scores WHERE puzzle_id = ?').bind(puzzleId),
    env.DB.prepare('DELETE FROM puzzle_starts WHERE puzzle_id = ?').bind(puzzleId),
    env.DB.prepare('DELETE FROM puzzle_webhooks WHERE puzzle_id = ?').bind(puzzleId),
    env.DB.prepare('DELETE FROM puzzles WHERE id = ?').bind(puzzleId),
  ]);

  return jsonResponse({ closed: true, deleted: true });
}

function hexToUint8Array(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function verifyDiscordSignature(
  request: Request,
  rawBody: string,
  publicKeyHex: string
): Promise<boolean> {
  const signatureHex = request.headers.get('X-Signature-Ed25519');
  const timestamp = request.headers.get('X-Signature-Timestamp');
  if (!signatureHex || !timestamp) return false;

  try {
    const publicKey = await crypto.subtle.importKey(
      'raw',
      hexToUint8Array(publicKeyHex),
      { name: 'Ed25519' },
      false,
      ['verify']
    );
    const message = new TextEncoder().encode(timestamp + rawBody);
    const signature = hexToUint8Array(signatureHex);
    return await crypto.subtle.verify('Ed25519', publicKey, signature, message);
  } catch {
    return false;
  }
}

interface DiscordEmbedLike {
  title?: string;
  description?: string;
  color?: number;
  thumbnail?: { url?: string };
  footer?: { text?: string };
}

async function markDeletedChallengeMessageEnded(
  env: Env,
  channelId: string,
  sourceMessageId: string,
  interactionToken: string,
  existingEmbed?: DiscordEmbedLike | null
): Promise<void> {
  const rawTitle = existingEmbed?.title || 'GIF Puzzle';
  const endedTitle = rawTitle.includes('Final Results')
    ? rawTitle
    : `🏁 ${rawTitle.replace(/^🧩\s*/, '')} — Final Results`;

  let endedDescription = existingEmbed?.description || '*Challenge ended.*';
  if (endedDescription.includes('Be the first to solve!')) {
    endedDescription = '*Challenge ended with no scores.*';
  } else {
    endedDescription = endedDescription.replace(/^🥇/m, '👑');
  }

  const rawFooter = existingEmbed?.footer?.text || '';
  const endedFooter = rawFooter.includes('•')
    ? `${rawFooter.split('•')[0].trim()} • Challenge ended`
    : 'Challenge ended';

  const embed: Record<string, unknown> = {
    title: endedTitle,
    description: endedDescription,
    color: 0x57f287,
    footer: { text: endedFooter },
    timestamp: new Date().toISOString(),
  };
  if (existingEmbed?.thumbnail?.url) {
    embed.thumbnail = { url: existingEmbed.thumbnail.url };
  }

  const editBody = JSON.stringify({
    embeds: [embed],
    components: [],
    allowed_mentions: { parse: [] },
  });

  const botToken = env.DISCORD_BOT_TOKEN?.trim();
  const hasValidChannelId = /^\d{15,22}$/.test(channelId);
  if (botToken && hasValidChannelId && botStatusCache.get(channelId)?.hasBot !== false) {
    const botPatch = await fetch(
      `https://discord.com/api/v10/channels/${encodeURIComponent(
        channelId
      )}/messages/${encodeURIComponent(sourceMessageId)}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bot ${botToken}`,
          'Content-Type': 'application/json',
        },
        body: editBody,
      }
    );
    if (botPatch.ok) return;
  }

  const appId = env.DISCORD_CLIENT_ID?.trim();
  if (!appId || !interactionToken) return;

  const whHeaders = { 'Content-Type': 'application/json' };
  const directPatch = await fetch(
    `https://discord.com/api/v10/webhooks/${encodeURIComponent(
      appId
    )}/${encodeURIComponent(interactionToken)}/messages/${encodeURIComponent(
      sourceMessageId
    )}`,
    { method: 'PATCH', headers: whHeaders, body: editBody }
  );
  if (directPatch.ok) return;

  await fetch(
    `https://discord.com/api/v10/webhooks/${encodeURIComponent(
      appId
    )}/${encodeURIComponent(interactionToken)}/messages/@original`,
    { method: 'PATCH', headers: whHeaders, body: editBody }
  );
}

async function refreshStaleEndedChallengeCard(
  env: Env,
  puzzleId: string,
  actingUserId: string,
  fallback?: {
    channelId: string;
    sourceMessageId: string | null;
    interactionToken: string;
    existingEmbed?: DiscordEmbedLike | null;
  }
): Promise<void> {
  try {
    let puzzle: StoredPuzzle | null = null;
    if (!env.DB) {
      puzzle = memoryPuzzles.get(puzzleId) ?? null;
    } else {
      await ensureDbSchema(env.DB);
      puzzle = await env.DB.prepare(
        `SELECT id, klipy_id AS klipyId, title, media_url AS mediaUrl,
                preview_url AS previewUrl, COALESCE(thumb_url, preview_url) AS thumbUrl,
                width, height, COALESCE(piece_count, 24) AS pieceCount, COALESCE(game_mode, 'classic') AS gameMode, seed,
                channel_id AS channelId, chat_message_id AS chatMessageId,
                is_published AS isPublished, is_closed AS isClosed, expires_at AS expiresAt,
                created_by_id AS createdById, created_by_name AS createdByName,
                created_at AS createdAt
         FROM puzzles WHERE id = ?`
      )
        .bind(puzzleId)
        .first<StoredPuzzle>();
    }
    if (puzzle) {
      if (!puzzle.chatMessageId && fallback?.sourceMessageId) {
        puzzle.chatMessageId = fallback.sourceMessageId;
      }
      if (puzzle.chatMessageId) {
        const scores = await fetchScores(env, puzzleId);
        await syncDiscordChannelScoreboard(env, puzzle, scores, actingUserId, {
          editOnly: true,
        });
      }
      return;
    }

    if (!puzzle && fallback?.sourceMessageId) {
      await markDeletedChallengeMessageEnded(
        env,
        fallback.channelId,
        fallback.sourceMessageId,
        fallback.interactionToken,
        fallback.existingEmbed
      );
    }
  } catch {
    // Best-effort background cleanup
  }
}

export interface DiscordAttachmentLike {
  id?: string;
  filename?: string;
  title?: string;
  description?: string;
  content_type?: string;
  url?: string;
  proxy_url?: string;
  width?: number;
  height?: number;
  size?: number;
}

export interface DiscordEmbedMediaLike {
  url?: string;
  proxy_url?: string;
  width?: number;
  height?: number;
}

export interface DiscordResolvedEmbed {
  type?: string;
  url?: string;
  title?: string;
  description?: string;
  provider?: { name?: string };
  image?: DiscordEmbedMediaLike;
  thumbnail?: DiscordEmbedMediaLike;
  video?: DiscordEmbedMediaLike;
}

export interface DiscordStickerItemLike {
  id?: string;
  name?: string;
  format_type?: number;
}

export interface DiscordComponentLike {
  type?: number;
  components?: DiscordComponentLike[];
  items?: Array<{
    media?: {
      url?: string;
      proxy_url?: string;
      content_type?: string;
      width?: number;
      height?: number;
    };
    description?: string;
  }>;
  media?: {
    url?: string;
    proxy_url?: string;
    content_type?: string;
    width?: number;
    height?: number;
  };
}

export interface DiscordResolvedMessage {
  id?: string;
  content?: string;
  attachments?: DiscordAttachmentLike[];
  embeds?: DiscordResolvedEmbed[];
  sticker_items?: DiscordStickerItemLike[];
  stickers?: DiscordStickerItemLike[];
  components?: DiscordComponentLike[];
  message_snapshots?: Array<{ message?: DiscordResolvedMessage }>;
}

const EPHEMERAL_MESSAGE_FLAG = 1 << 6; // 64 = EPHEMERAL

function hasGifUrlPath(rawUrl?: string | null): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.pathname.toLowerCase().endsWith('.gif')) return true;
    if (parsed.searchParams.get('format')?.toLowerCase() === 'gif') return true;
    return false;
  } catch {
    return rawUrl.split('?')[0].toLowerCase().endsWith('.gif');
  }
}

const IMAGE_EXT_RE = /\.(gif|jpe?g|png|webp|avif|bmp)$/i;
const SUPPORTED_IMAGE_MIME_SET = new Set([
  'image/gif',
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/bmp',
]);

function isSupportedImageMime(contentType?: string | null): boolean {
  if (!contentType) return false;
  const ct = contentType.toLowerCase().split(';')[0].trim();
  return SUPPORTED_IMAGE_MIME_SET.has(ct);
}

function hasImageUrlPath(rawUrl?: string | null): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (IMAGE_EXT_RE.test(parsed.pathname)) return true;
    const fmt = parsed.searchParams.get('format')?.toLowerCase() ?? '';
    return ['gif', 'jpg', 'jpeg', 'png', 'webp', 'avif'].includes(fmt);
  } catch {
    return IMAGE_EXT_RE.test(rawUrl.split('?')[0]);
  }
}

function hasPlayableMediaExt(rawUrl?: string | null): boolean {
  if (!rawUrl) return false;
  const clean = rawUrl.split('?')[0].toLowerCase();
  return (
    clean.endsWith('.mp4') ||
    clean.endsWith('.webm') ||
    clean.endsWith('.gif') ||
    clean.endsWith('.webp')
  );
}

function extractGiphyId(rawUrl?: string | null): string | null {
  if (!rawUrl) return null;
  const m =
    rawUrl.match(/^https?:\/\/(?:www\.)?giphy\.com\/gifs\/(?:.*-)?([a-zA-Z0-9]{8,32})(?:[/?#]|$)/i) ??
    rawUrl.match(/^https?:\/\/(?:www\.)?giphy\.com\/embed\/([a-zA-Z0-9]{8,32})(?:[/?#]|$)/i) ??
    rawUrl.match(
      /^https?:\/\/(?:media\d*|i)\.giphy\.com\/media\/(?:v1\.[^/]+\/)?([a-zA-Z0-9]{8,32})(?:[/.?#]|$)/i
    );
  return m ? m[1] : null;
}

function humanizeGifTitle(raw?: string | null, fallback = 'Discord Image'): string {
  if (!raw) return fallback;
  const cleaned = raw
    .replace(/\.(gifv?|mp4|webm|webp|jpe?g|png|avif|bmp)$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || /^[0-9a-f]{14,}$/i.test(cleaned)) {
    return fallback;
  }
  return cleaned.slice(0, 90);
}

function deriveTitleFromUrl(rawUrl?: string | null, fallback = 'Shared Image'): string {
  if (!rawUrl) return fallback;
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1] ?? '';
    const withoutId = last.replace(/-\d+$/, '');
    return humanizeGifTitle(decodeURIComponent(withoutId), fallback);
  } catch {
    return fallback;
  }
}

async function resolveGifSharePageMeta(pageUrl: string): Promise<GifItem | null> {
  try {
    const parsed = new URL(pageUrl);
    const host = parsed.hostname.toLowerCase();
    const isKnownShareHost =
      host === 'tenor.com' ||
      host.endsWith('.tenor.com') ||
      host === 'klipy.com' ||
      host.endsWith('.klipy.com');
    if (!isKnownShareHost) return null;

    const res = await fetch(pageUrl, {
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': 'Discordbot/2.0',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) return null;
    const html = (await res.text()).slice(0, 120_000);

    const findMeta = (prop: string): string | null => {
      const re1 = new RegExp(
        `<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`,
        'i'
      );
      const re2 = new RegExp(
        `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${prop}["']`,
        'i'
      );
      const val = re1.exec(html)?.[1] ?? re2.exec(html)?.[1] ?? null;
      return val ? val.replace(/&amp;/g, '&').trim() : null;
    };

    const ogVideo = findMeta('og:video:secure_url') ?? findMeta('og:video:url') ?? findMeta('og:video');
    const ogImage = findMeta('og:image:secure_url') ?? findMeta('og:image:url') ?? findMeta('og:image');
    const ogWidth = Number(findMeta('og:video:width') ?? findMeta('og:image:width')) || 480;
    const ogHeight = Number(findMeta('og:video:height') ?? findMeta('og:image:height')) || 360;
    const ogTitle = findMeta('og:title');

    const validVideo = ogVideo && isSafePublicHttpsUrl(ogVideo) && hasPlayableMediaExt(ogVideo) ? ogVideo : null;
    const validGifImg = ogImage && isSafePublicHttpsUrl(ogImage) && hasGifUrlPath(ogImage) ? ogImage : null;
    const validThumb = ogImage && isSafePublicHttpsUrl(ogImage) ? ogImage : null;

    const mediaUrl = validVideo ?? validGifImg;
    if (!mediaUrl) return null;

    return {
      id: `msg-${generateShortId(6)}`,
      title: humanizeGifTitle(ogTitle, deriveTitleFromUrl(pageUrl)),
      mediaUrl,
      previewUrl: validGifImg ?? mediaUrl,
      thumbUrl: validGifImg ?? validThumb ?? mediaUrl,
      width: Math.max(64, Math.min(2048, ogWidth)),
      height: Math.max(64, Math.min(2048, ogHeight)),
    };
  } catch {
    return null;
  }
}

function extractGifFromComponents(components?: DiscordComponentLike[]): GifItem | null {
  if (!Array.isArray(components)) return null;
  for (const comp of components) {
    const candidates = [
      ...(comp.media ? [{ media: comp.media, description: undefined }] : []),
      ...(Array.isArray(comp.items) ? comp.items : []),
    ];
    for (const item of candidates) {
      const m = item.media;
      if (!m) continue;
      const isImg =
        isSupportedImageMime(m.content_type) ||
        hasImageUrlPath(m.url) ||
        hasImageUrlPath(m.proxy_url);
      if (!isImg) continue;
      const bestUrl =
        (m.url && isSafePublicHttpsUrl(m.url) ? m.url : null) ??
        (m.proxy_url && isSafePublicHttpsUrl(m.proxy_url) ? m.proxy_url : null);
      if (!bestUrl) continue;
      return {
        id: `msg-${generateShortId(6)}`,
        title: humanizeGifTitle(item.description, deriveTitleFromUrl(bestUrl, 'Discord Image')),
        mediaUrl: bestUrl,
        previewUrl: bestUrl,
        thumbUrl: bestUrl,
        width: Math.max(64, Math.min(2048, Number(m.width) || 480)),
        height: Math.max(64, Math.min(2048, Number(m.height) || 360)),
      };
    }
    if (Array.isArray(comp.components)) {
      const nested = extractGifFromComponents(comp.components);
      if (nested) return nested;
    }
  }
  return null;
}

async function extractGifFromSingleMessage(
  msg: DiscordResolvedMessage | null | undefined
): Promise<GifItem | null> {
  if (!msg) return null;

  // 1. Uploaded image/GIF attachments from disk (JPG, PNG, WebP, GIF, AVIF, BMP)
  if (Array.isArray(msg.attachments)) {
    for (const att of msg.attachments) {
      const isImage =
        isSupportedImageMime(att.content_type) ||
        (att.filename ? IMAGE_EXT_RE.test(att.filename) : false) ||
        hasImageUrlPath(att.url) ||
        hasImageUrlPath(att.proxy_url);
      if (!isImage) continue;

      const mediaUrl =
        (att.url && isSafePublicHttpsUrl(att.url) ? att.url : null) ??
        (att.proxy_url && isSafePublicHttpsUrl(att.proxy_url) ? att.proxy_url : null);
      if (!mediaUrl) continue;

      return {
        id: att.id ? `att-${att.id}` : `att-${generateShortId(6)}`,
        title: humanizeGifTitle(att.title || att.description || att.filename, 'Uploaded Image'),
        mediaUrl,
        previewUrl: mediaUrl,
        thumbUrl: mediaUrl,
        width: Math.max(64, Math.min(2048, Number(att.width) || 480)),
        height: Math.max(64, Math.min(2048, Number(att.height) || 360)),
      };
    }
  }

  // 2. Discord Components v2 (Media Gallery / Thumbnail items)
  const compGif = extractGifFromComponents(msg.components);
  if (compGif) return compGif;

  // 3. Discord Stickers (format_type 4 = GIF, 1 = PNG, 2 = APNG)
  const stickers = [
    ...(Array.isArray(msg.sticker_items) ? msg.sticker_items : []),
    ...(Array.isArray(msg.stickers) ? msg.stickers : []),
  ];
  for (const st of stickers) {
    if (
      (st.format_type === 4 || st.format_type === 1 || st.format_type === 2) &&
      st.id &&
      /^\d+$/.test(st.id)
    ) {
      const stickerUrl =
        st.format_type === 4
          ? `https://media.discordapp.net/stickers/${st.id}.gif`
          : `https://cdn.discordapp.com/stickers/${st.id}.png`;
      return {
        id: `stk-${st.id}`,
        title: humanizeGifTitle(st.name, 'Sticker'),
        mediaUrl: stickerUrl,
        previewUrl: stickerUrl,
        thumbUrl: stickerUrl,
        width: 320,
        height: 320,
      };
    }
  }

  // 4. Unfurled Discord embeds (Tenor / Giphy / Klipy / Imgur gifv, direct video, or direct image/GIF embeds)
  if (Array.isArray(msg.embeds)) {
    for (const emb of msg.embeds) {
      if (emb.type === 'gifv' || emb.type === 'video') {
        const giphyId =
          extractGiphyId(emb.url) ??
          extractGiphyId(emb.video?.url) ??
          extractGiphyId(emb.thumbnail?.url);

        const directVideo =
          emb.video?.url &&
          isSafePublicHttpsUrl(emb.video.url) &&
          hasPlayableMediaExt(emb.video.url)
            ? emb.video.url
            : null;
        const proxiedVideo =
          emb.video?.proxy_url &&
          isSafePublicHttpsUrl(emb.video.proxy_url) &&
          (emb.type === 'gifv' || hasPlayableMediaExt(emb.video.proxy_url))
            ? emb.video.proxy_url
            : null;
        const giphyMp4 = giphyId ? `https://media.giphy.com/media/${giphyId}/giphy.mp4` : null;

        const rawThumb =
          (giphyId ? `https://media.giphy.com/media/${giphyId}/giphy.gif` : null) ??
          (emb.thumbnail?.url && isSafePublicHttpsUrl(emb.thumbnail.url)
            ? emb.thumbnail.url
            : null) ??
          (emb.thumbnail?.proxy_url && isSafePublicHttpsUrl(emb.thumbnail.proxy_url)
            ? emb.thumbnail.proxy_url
            : null);

        const mediaUrl =
          directVideo ??
          proxiedVideo ??
          giphyMp4 ??
          (rawThumb && hasGifUrlPath(rawThumb) ? rawThumb : null);
        if (!mediaUrl) continue;

        const thumbClean = (rawThumb || '').split('?')[0].toLowerCase();
        const isAnimatedThumb = thumbClean.endsWith('.gif') || thumbClean.endsWith('.webp');
        const previewUrl = isAnimatedThumb && rawThumb ? rawThumb : mediaUrl;
        const thumbUrl = rawThumb ?? previewUrl;

        const width = Number(emb.video?.width || emb.thumbnail?.width) || 480;
        const height = Number(emb.video?.height || emb.thumbnail?.height) || 360;

        return {
          id: `gifv-${generateShortId(6)}`,
          title: humanizeGifTitle(
            emb.title,
            deriveTitleFromUrl(emb.url || mediaUrl, emb.provider?.name ? `${emb.provider.name} GIF` : 'Shared GIF')
          ),
          mediaUrl,
          previewUrl,
          thumbUrl,
          width: Math.max(64, Math.min(2048, width)),
          height: Math.max(64, Math.min(2048, height)),
        };
      }

      // Direct image/GIF embed or image/thumbnail inside rich/link embeds
      const imgCandidates = [
        { media: emb.image, fallbackUrl: emb.type === 'image' ? emb.url : undefined },
        { media: emb.thumbnail, fallbackUrl: emb.type === 'image' ? emb.url : undefined },
      ];
      for (const cand of imgCandidates) {
        const m = cand.media;
        const isImg =
          emb.type === 'image' ||
          hasImageUrlPath(m?.url) ||
          hasImageUrlPath(m?.proxy_url) ||
          hasImageUrlPath(cand.fallbackUrl);
        if (!isImg) continue;

        const imgUrl =
          (m?.url && isSafePublicHttpsUrl(m.url) && hasImageUrlPath(m.url) ? m.url : null) ??
          (m?.proxy_url && isSafePublicHttpsUrl(m.proxy_url) ? m.proxy_url : null) ??
          (m?.url && isSafePublicHttpsUrl(m.url) ? m.url : null) ??
          (cand.fallbackUrl && isSafePublicHttpsUrl(cand.fallbackUrl) ? cand.fallbackUrl : null);
        if (!imgUrl) continue;

        return {
          id: `emb-${generateShortId(6)}`,
          title: humanizeGifTitle(emb.title, deriveTitleFromUrl(imgUrl, 'Shared Image')),
          mediaUrl: imgUrl,
          previewUrl: imgUrl,
          thumbUrl: imgUrl,
          width: Math.max(64, Math.min(2048, Number(m?.width) || 480)),
          height: Math.max(64, Math.min(2048, Number(m?.height) || 360)),
        };
      }
    }
  }

  // 5. Raw links in message content (e.g. suppressed embeds <https://...> or not-yet-unfurled links)
  if (typeof msg.content === 'string' && msg.content.includes('https://')) {
    const rawMatches = msg.content.match(/https:\/\/[^\s<>)"']+/gi) ?? [];
    for (const rawMatch of rawMatches.slice(0, 5)) {
      const candidate = rawMatch.replace(/[.,!?;:\]]+$/, '');
      if (!isSafePublicHttpsUrl(candidate)) continue;

      if (hasImageUrlPath(candidate) || hasPlayableMediaExt(candidate)) {
        return {
          id: `url-${generateShortId(6)}`,
          title: deriveTitleFromUrl(candidate, 'Linked GIF'),
          mediaUrl: candidate,
          previewUrl: candidate,
          thumbUrl: candidate,
          width: 480,
          height: 360,
        };
      }

      const imgurGifv = candidate.match(
        /^https:\/\/(?:i\.)?imgur\.com\/([a-zA-Z0-9]+)\.gifv(?:\?.*)?$/i
      );
      if (imgurGifv) {
        const imgurId = imgurGifv[1];
        const mp4 = `https://i.imgur.com/${imgurId}.mp4`;
        const gif = `https://i.imgur.com/${imgurId}.gif`;
        return {
          id: `imgur-${imgurId}`,
          title: 'Imgur GIF',
          mediaUrl: mp4,
          previewUrl: mp4,
          thumbUrl: gif,
          width: 480,
          height: 360,
        };
      }

      const giphyId = extractGiphyId(candidate);
      if (giphyId) {
        const mp4 = `https://media.giphy.com/media/${giphyId}/giphy.mp4`;
        const gif = `https://media.giphy.com/media/${giphyId}/giphy.gif`;
        return {
          id: `giphy-${giphyId}`,
          title: deriveTitleFromUrl(candidate, 'Giphy GIF'),
          mediaUrl: mp4,
          previewUrl: gif,
          thumbUrl: gif,
          width: 480,
          height: 360,
        };
      }

      const resolvedShare = await resolveGifSharePageMeta(candidate);
      if (resolvedShare) {
        return resolvedShare;
      }
    }
  }

  return null;
}

export async function extractGifFromDiscordMessage(
  msg: DiscordResolvedMessage | null | undefined
): Promise<GifItem | null> {
  if (!msg) return null;
  const direct = await extractGifFromSingleMessage(msg);
  if (direct) return direct;

  // Check forwarded message snapshots if present
  if (Array.isArray(msg.message_snapshots)) {
    for (const snap of msg.message_snapshots) {
      const fromSnap = await extractGifFromSingleMessage(snap?.message);
      if (fromSnap) return fromSnap;
    }
  }

  return null;
}

function normalizeMediaKey(rawUrl?: string | null): string {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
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

async function findActiveChallengeByMediaUrl(
  env: Env,
  channelId: string,
  gif: GifItem
): Promise<string | null> {
  const safeChannel = channelId.trim();
  if (!safeChannel) return null;

  const targetKeys = new Set(
    [gif.mediaUrl, gif.previewUrl].map((u) => normalizeMediaKey(u)).filter(Boolean)
  );
  if (targetKeys.size === 0) return null;

  const now = Date.now();

  if (!env.DB) {
    const active = [...memoryPuzzles.values()]
      .filter(
        (p) =>
          p.channelId === safeChannel &&
          p.isPublished &&
          !p.isClosed &&
          (p.expiresAt === null || p.expiresAt > now)
      )
      .sort((a, b) => b.createdAt - a.createdAt);

    for (const p of active) {
      if (
        targetKeys.has(normalizeMediaKey(p.mediaUrl)) ||
        targetKeys.has(normalizeMediaKey(p.previewUrl))
      ) {
        return p.id;
      }
    }
    return null;
  }

  await ensureDbSchema(env.DB);
  const res = await env.DB.prepare(
    `SELECT id, media_url AS mediaUrl, preview_url AS previewUrl
     FROM puzzles
     WHERE channel_id = ?
       AND is_published = 1
       AND COALESCE(is_closed, 0) = 0
       AND (expires_at IS NULL OR expires_at > ?)
     ORDER BY created_at DESC
     LIMIT 12`
  )
    .bind(safeChannel, now)
    .all<{ id: string; mediaUrl: string; previewUrl: string }>();

  for (const row of res.results ?? []) {
    if (
      targetKeys.has(normalizeMediaKey(row.mediaUrl)) ||
      targetKeys.has(normalizeMediaKey(row.previewUrl))
    ) {
      return row.id;
    }
  }
  return null;
}

async function handleDiscordInteraction(
  request: Request,
  env: Env,
  ctx?: ExecutionContext
): Promise<Response> {
  const publicKey = env.DISCORD_PUBLIC_KEY?.trim();
  if (!publicKey) {
    return jsonResponse({ error: 'DISCORD_PUBLIC_KEY is not configured.' }, 500);
  }

  const rawBody = await request.text();
  const isValid = await verifyDiscordSignature(request, rawBody, publicKey);
  if (!isValid) {
    return new Response('Invalid request signature', { status: 401 });
  }

  const interaction = JSON.parse(rawBody) as {
    type?: number;
    token?: string;
    channel_id?: string;
    message?: {
      id?: string;
      embeds?: DiscordEmbedLike[];
    };
    member?: { user?: { id?: string } };
    user?: { id?: string };
    data?: {
      type?: number;
      name?: string;
      custom_id?: string;
      target_id?: string;
      resolved?: {
        messages?: Record<string, DiscordResolvedMessage>;
      };
    };
  };

  // Type 1: PING (Discord endpoint verification)
  if (interaction.type === 1) {
    return jsonResponse({ type: 1 });
  }

  const userId = interaction.member?.user?.id ?? interaction.user?.id ?? '';
  const channelId = interaction.channel_id ?? '';
  const interactionToken = interaction.token?.trim() ?? '';
  const sourceMessageId = interaction.message?.id?.trim() || null;

  // Type 2 + Command Type 3 (MESSAGE context menu: "Create puzzle from this GIF")
  if (
    interaction.type === 2 &&
    (interaction.data?.type === 3 || interaction.data?.name === MESSAGE_COMMAND_NAME)
  ) {
    const targetId = interaction.data?.target_id ?? '';
    const targetMessage = targetId ? interaction.data?.resolved?.messages?.[targetId] : null;
    const extractedGif = await extractGifFromDiscordMessage(targetMessage);

    if (!extractedGif) {
      return jsonResponse({
        type: 4,
        data: {
          content:
            '❌ No image or GIF found in that message. Right-click a message with an uploaded image/GIF or a link and choose **Create puzzle from this GIF**!',
          flags: EPHEMERAL_MESSAGE_FLAG,
        },
      });
    }

    if (userId && interactionToken) {
      const now = Date.now();
      try {
        await saveInteractionSession(env, {
          userId,
          channelId: channelId || 'any',
          interactionToken,
          interactionType: 2,
          sourceMessageId: null,
          createdAt: now,
          expiresAt: now + INTERACTION_TOKEN_TTL_MS,
        });
      } catch (err) {
        console.error('Failed to save interaction session:', err);
      }
    }

    if (userId) {
      const now = Date.now();
      const chKey = channelId || 'any';
      try {
        if (env.DB) {
          await ensureDbSchema(env.DB);
          await env.DB.prepare('DELETE FROM pending_launches WHERE user_id = ?')
            .bind(userId)
            .run();
          await env.DB.prepare(
            `INSERT INTO pending_launches (user_id, channel_id, puzzle_id, gif_json, created_at)
             VALUES (?, ?, ?, ?, ?)`
          )
            .bind(
              userId,
              chKey,
              '',
              JSON.stringify(extractedGif),
              now
            )
            .run();
        } else {
          memoryPendingLaunches.set(userId, {
            puzzleId: null,
            customGif: extractedGif,
            createdAt: now,
          });
        }
      } catch (err) {
        console.error('Failed to store pending GIF launch:', err);
      }
    }

    // Type 12: LAUNCH_ACTIVITY — opens custom preview / existing challenge picker screen!
    return jsonResponse({ type: 12 });
  }

  // Store the 15-minute interaction token so the app can silently post/edit a challenge card later
  // even on servers or DMs where the bot user is not installed (User-Installed APP_HANDLER flow)
  if (userId && interactionToken) {
    const now = Date.now();
    try {
      await saveInteractionSession(env, {
        userId,
        channelId: channelId || 'any',
        interactionToken,
        interactionType: Number(interaction.type) || 2,
        sourceMessageId,
        createdAt: now,
        expiresAt: now + INTERACTION_TOKEN_TTL_MS,
      });
    } catch (err) {
      console.error('Failed to save interaction session:', err);
    }
  }

  // Type 3: MESSAGE_COMPONENT ("Play now!" / legacy "Solve This GIF" button click)
  if (interaction.type === 3 && interaction.data?.custom_id?.startsWith('play_puzzle:')) {
    const puzzleId = interaction.data.custom_id.slice('play_puzzle:'.length);

    if (puzzleId && userId) {
      const now = Date.now();
      const chKey = channelId || 'any';
      try {
        if (env.DB) {
          await ensureDbSchema(env.DB);
          await env.DB.prepare('DELETE FROM pending_launches WHERE user_id = ?')
            .bind(userId)
            .run();
          await env.DB.prepare(
            `INSERT INTO pending_launches (user_id, channel_id, puzzle_id, gif_json, created_at)
             VALUES (?, ?, ?, ?, ?)`
          )
            .bind(userId, chKey, puzzleId, null, now)
            .run();
        } else {
          memoryPendingLaunches.set(userId, { puzzleId, customGif: null, createdAt: now });
        }
      } catch (err) {
        console.error('Failed to store pending launch:', err);
      }

      if (ctx?.waitUntil) {
        ctx.waitUntil(
          refreshStaleEndedChallengeCard(env, puzzleId, userId, {
            channelId,
            sourceMessageId,
            interactionToken,
            existingEmbed: interaction.message?.embeds?.[0] ?? null,
          })
        );
      }
    }

    // Type 12: LAUNCH_ACTIVITY — silently opens GIF Puzzle inside Discord without spamming chat!
    return jsonResponse({ type: 12 });
  }

  // Type 2 (PRIMARY_ENTRY_POINT / slash command) -> Type 12: silent LAUNCH_ACTIVITY!
  return jsonResponse({ type: 12 });
}

async function handleConsumePendingLaunch(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const queryUserId = url.searchParams.get('userId')?.trim() ?? '';
  const user = await authenticateRequest(request, env, { userId: queryUserId });
  if (!user) {
    return jsonResponse({ puzzleId: null, customGif: null }, 401);
  }
  const userId = user.id;

  const maxAgeMs = 120 * 1000;
  const cutoff = Date.now() - maxAgeMs;

  if (!env.DB) {
    const entry = memoryPendingLaunches.get(userId);
    memoryPendingLaunches.delete(userId);
    if (!entry || entry.createdAt < cutoff) {
      return jsonResponse({ puzzleId: null, customGif: null });
    }
    return jsonResponse({
      puzzleId: entry.puzzleId || null,
      customGif: entry.customGif ?? null,
    });
  }

  await ensureDbSchema(env.DB);
  const row = (await env.DB.prepare(
    `SELECT puzzle_id AS puzzleId, gif_json AS gifJson, created_at AS createdAt
     FROM pending_launches
     WHERE user_id = ?
     ORDER BY created_at DESC
     LIMIT 1`
  )
    .bind(userId)
    .first()) as { puzzleId: string; gifJson?: string | null; createdAt: number } | null;

  if (row) {
    await env.DB.prepare('DELETE FROM pending_launches WHERE user_id = ?')
      .bind(userId)
      .run();
  }

  if (!row || row.createdAt < cutoff) {
    return jsonResponse({ puzzleId: null, customGif: null });
  }

  let customGif: GifItem | null = null;
  if (row.gifJson) {
    try {
      customGif = JSON.parse(row.gifJson) as GifItem;
    } catch {
      customGif = null;
    }
  }

  return jsonResponse({
    puzzleId: row.puzzleId || null,
    customGif,
  });
}

export { isSafePublicHttpsUrl };

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return withCorsHeaders(new Response(null, { status: 204, headers: CORS_HEADERS }), request, env);
    }

    const url = new URL(request.url);
    const path = url.pathname;

    // Serve static frontend files for non-API requests when ASSETS binding is present
    if (!path.startsWith('/api/')) {
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return withCorsHeaders(jsonResponse({ ok: true, service: 'gifpuzzle-worker' }), request, env);
    }

    const apiResponse = await (async (): Promise<Response> => {
      try {
        if (path === '/api/health' && request.method === 'GET') {
          if (url.searchParams.get('sync') === '1') {
            const entryPoint = await ensureDiscordEntryPointCommand(env);
            return jsonResponse({ ok: true, hasDb: Boolean(env.DB), entryPoint });
          }
          return jsonResponse({ ok: true, hasDb: Boolean(env.DB) });
        }

        if (path === '/api/interactions' && request.method === 'POST') {
          return await handleDiscordInteraction(request, env, ctx);
        }

        if (path === '/api/pending-launch' && request.method === 'GET') {
          return await handleConsumePendingLaunch(request, env);
        }

        if (path === '/api/token' && request.method === 'POST') {
          const bgSync = ensureDiscordEntryPointCommand(env).catch(() => {});
          if (ctx?.waitUntil) {
            ctx.waitUntil(bgSync);
          }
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
          return await handleMediaProxy(request, env);
        }

        if (path === '/api/puzzles' && request.method === 'POST') {
          return await handleCreatePuzzle(request, env);
        }

        const channelBotMatch = path.match(/^\/api\/channels\/([a-zA-Z0-9_-]+)\/bot-status$/);
        if (channelBotMatch && request.method === 'GET') {
          return await handleGetChannelBotStatus(env, channelBotMatch[1]);
        }

        const channelMatch = path.match(/^\/api\/channels\/([a-zA-Z0-9_-]+)\/puzzles$/);
        if (channelMatch && request.method === 'GET') {
          return await handleGetChannelPuzzles(request, env, channelMatch[1]);
        }

        const thumbMatch = path.match(/^\/api\/puzzles\/([a-zA-Z0-9_-]+)\/thumb\.png$/);
        if (thumbMatch && request.method === 'GET') {
          return await handleGetPuzzleThumb(env, thumbMatch[1]);
        }

        const thumbFixMatch = path.match(/^\/api\/puzzles\/([a-zA-Z0-9_-]+)\/thumb$/);
        if (thumbFixMatch && request.method === 'POST') {
          return await handleFixPuzzleThumb(request, env, thumbFixMatch[1]);
        }

        const puzzleMatch = path.match(/^\/api\/puzzles\/([a-zA-Z0-9_-]+)$/);
        if (puzzleMatch && request.method === 'GET') {
          return await handleGetPuzzle(env, puzzleMatch[1]);
        }

        const startMatch = path.match(/^\/api\/puzzles\/([a-zA-Z0-9_-]+)\/start$/);
        if (startMatch && request.method === 'POST') {
          return await handleStartPuzzle(request, env, startMatch[1]);
        }

        const publishMatch = path.match(/^\/api\/puzzles\/([a-zA-Z0-9_-]+)\/publish$/);
        if (publishMatch && request.method === 'POST') {
          return await handlePublishPuzzle(request, env, publishMatch[1]);
        }

        const cancelMatch = path.match(/^\/api\/puzzles\/([a-zA-Z0-9_-]+)\/cancel$/);
        if (cancelMatch && request.method === 'POST') {
          return await handleCancelPuzzle(request, env, cancelMatch[1]);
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
    })();

    return withCorsHeaders(apiResponse, request, env);
  },
};
