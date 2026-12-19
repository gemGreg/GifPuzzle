import { DiscordSDK } from '@discord/embedded-app-sdk';
import type { ScoreEntry, UserInfo } from './types';

let discordSdk: DiscordSDK | null = null;
let discordAccessToken: string | null = null;
let sessionToken: string | null = null;

export function getAuthHeaders(): Record<string, string> {
  return sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {};
}

export function isRunningInDiscord(): boolean {
  const params = new URLSearchParams(window.location.search);
  return params.has('frame_id') && params.has('instance_id');
}

export function getApiBase(): string {
  return isRunningInDiscord() ? '/.proxy/api' : '/api';
}

function getOrCreateLocalUser(): UserInfo {
  const storageKey = 'gifpuzzle_local_user';
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved) {
      return JSON.parse(saved) as UserInfo;
    }
  } catch {
    // Ignore storage errors
  }

  const suffix = Math.floor(1000 + Math.random() * 9000);
  const user: UserInfo = {
    id: `local-${suffix}`,
    username: `Player${suffix}`,
    avatarUrl: null,
    isDiscord: false,
  };

  try {
    localStorage.setItem(storageKey, JSON.stringify(user));
  } catch {
    // Ignore storage errors
  }
  return user;
}

export interface DiscordInitResult {
  user: UserInfo;
  channelId: string | null;
  initialPuzzleId: string | null;
}

export async function initDiscord(): Promise<DiscordInitResult> {
  const urlParams = new URLSearchParams(window.location.search);
  const queryPuzzleId = urlParams.get('puzzle');

  if (!isRunningInDiscord()) {
    return {
      user: getOrCreateLocalUser(),
      channelId: 'local-channel',
      initialPuzzleId: queryPuzzleId,
    };
  }

  const clientId = import.meta.env.VITE_DISCORD_CLIENT_ID as string | undefined;
  if (!clientId) {
    throw new Error('VITE_DISCORD_CLIENT_ID is not set in frontend/.env');
  }

  discordSdk = new DiscordSDK(clientId);
  await discordSdk.ready();

  const { code } = await discordSdk.commands.authorize({
    client_id: clientId,
    response_type: 'code',
    state: '',
    prompt: 'none',
    scope: ['identify'],
  });

  const tokenRes = await fetch(`${getApiBase()}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });

  if (!tokenRes.ok) {
    throw new Error('Failed to authenticate with Discord backend.');
  }

  const { access_token, session_token } = (await tokenRes.json()) as {
    access_token: string;
    session_token?: string | null;
  };
  discordAccessToken = access_token;
  sessionToken = session_token ?? null;
  const auth = await discordSdk.commands.authenticate({ access_token });

  const u = auth.user;
  const avatarUrl = u.avatar
    ? `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=64`
    : null;

  const rawCustomId =
    discordSdk.customId ??
    urlParams.get('custom_id') ??
    queryPuzzleId;
  const initialPuzzleId =
    rawCustomId && rawCustomId !== 'undefined' && rawCustomId !== 'null'
      ? rawCustomId
      : null;

  return {
    user: {
      id: u.id,
      username: u.global_name || u.username,
      avatarUrl,
      isDiscord: true,
    },
    channelId: discordSdk.channelId ?? null,
    initialPuzzleId,
  };
}

function formatLeaderboardTime(ms: number): string {
  const totalSec = ms / 1000;
  const mins = Math.floor(totalSec / 60);
  const secs = (totalSec % 60).toFixed(1).padStart(4, '0');
  return mins > 0 ? `${mins}:${secs}` : `${secs}s`;
}

function buildChallengeMessage(options: {
  pieceCount?: number;
  timeFormatted?: string;
  scores?: ScoreEntry[];
  gifUrl?: string;
  currentUserId?: string;
}): string {
  const pcs = options.pieceCount === 48 ? 48 : 24;
  const medals = ['🥇', '🥈', '🥉'];
  const lines: string[] = [];

  lines.push(`🧩 **GIF Puzzle Challenge** (${pcs} pcs)`);

  if (options.scores && options.scores.length > 0) {
    const top = options.scores.slice(0, 5);
    top.forEach((s, idx) => {
      const prefix = medals[idx] ?? `#${idx + 1}`;
      lines.push(`${prefix} **${s.username}** — ${formatLeaderboardTime(s.timeMs)}`);
    });
    const myIdx = options.currentUserId
      ? options.scores.findIndex((s) => s.userId === options.currentUserId)
      : -1;
    if (myIdx >= 5) {
      const me = options.scores[myIdx];
      lines.push('⋯');
      lines.push(`#${myIdx + 1} **${me.username}** — ${formatLeaderboardTime(me.timeMs)}`);
    } else if (options.scores.length > 5) {
      lines.push(`…and ${options.scores.length - 5} more players`);
    }
    lines.push('');
    lines.push('Can you beat the #1 time? Open the challenge to play this exact GIF!');
  } else if (options.timeFormatted) {
    lines.push(`⏱️ Solved in **${options.timeFormatted}** — can you beat my time?`);
  } else {
    lines.push(`Can you solve this animated ${pcs}-piece GIF faster? Open to play!`);
  }

  if (
    options.gifUrl &&
    options.gifUrl.startsWith('https://') &&
    !options.gifUrl.split('?')[0].toLowerCase().endsWith('.mp4') &&
    !options.gifUrl.split('?')[0].toLowerCase().endsWith('.webm')
  ) {
    lines.push(options.gifUrl);
  }

  return lines.join('\n');
}

export async function sharePuzzleToChat(options: {
  puzzleId: string;
  title: string;
  pieceCount?: number;
  timeFormatted?: string;
  scores?: ScoreEntry[];
  gifUrl?: string;
  currentUserId?: string;
}): Promise<{ shared: boolean; method: 'discord' | 'clipboard'; message: string }> {
  const message = buildChallengeMessage(options);

  if (discordSdk) {
    try {
      const res = await discordSdk.commands.shareLink({
        message,
        custom_id: options.puzzleId,
      });
      return {
        shared: Boolean(res?.success || res?.didSendMessage || res?.didCopyLink),
        method: 'discord',
        message,
      };
    } catch {
      // Fall through to clipboard copy
    }
  }

  const shareUrl = `${window.location.origin}${window.location.pathname}?puzzle=${encodeURIComponent(
    options.puzzleId
  )}`;
  const clipText = `${message}\n${shareUrl}`;

  try {
    await navigator.clipboard.writeText(clipText);
    return { shared: true, method: 'clipboard', message: clipText };
  } catch {
    return { shared: false, method: 'clipboard', message: clipText };
  }
}

export async function shareScoreCardImage(
  pngBlob: Blob
): Promise<{
  shared: boolean;
  method: 'discord' | 'download';
  unsupported?: boolean;
  error?: string;
}> {
  if (discordSdk && discordAccessToken) {
    try {
      const form = new FormData();
      form.append('file', pngBlob, 'gifpuzzle-score.png');

      const uploadRes = await fetch(`${getApiBase()}/share-card`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${discordAccessToken}`,
        },
        body: form,
      });

      if (!uploadRes.ok) {
        const detail = await uploadRes.text();
        return { shared: false, method: 'discord', error: detail };
      }

      const { mediaUrl } = (await uploadRes.json()) as { mediaUrl: string };
      await discordSdk.commands.openShareMomentDialog({ mediaUrl });
      return { shared: true, method: 'discord' };
    } catch (err) {
      const errorMsg =
        err instanceof Error
          ? err.message
          : typeof err === 'object' && err !== null
          ? (err as { message?: string }).message || JSON.stringify(err)
          : String(err);
      const unsupported = /unsupported\s+command/i.test(errorMsg);
      return {
        shared: false,
        method: 'discord',
        unsupported,
        error: errorMsg || 'Share failed',
      };
    }
  }

  // Browser dev fallback: download the generated PNG card
  const url = URL.createObjectURL(pngBlob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'gifpuzzle-score.png';
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return { shared: true, method: 'download' };
}
