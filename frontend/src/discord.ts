import { DiscordSDK } from '@discord/embedded-app-sdk';
import type { UserInfo } from './types';

let discordSdk: DiscordSDK | null = null;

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
  initialPuzzleId: string | null;
}

export async function initDiscord(): Promise<DiscordInitResult> {
  const urlParams = new URLSearchParams(window.location.search);
  const queryPuzzleId = urlParams.get('puzzle');

  if (!isRunningInDiscord()) {
    return {
      user: getOrCreateLocalUser(),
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

  const { access_token } = (await tokenRes.json()) as { access_token: string };
  const auth = await discordSdk.commands.authenticate({ access_token });

  const u = auth.user;
  const avatarUrl = u.avatar
    ? `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=64`
    : null;

  const customId =
    (discordSdk as unknown as { customId?: string | null }).customId ??
    urlParams.get('custom_id') ??
    queryPuzzleId;

  return {
    user: {
      id: u.id,
      username: u.global_name || u.username,
      avatarUrl,
      isDiscord: true,
    },
    initialPuzzleId: customId || null,
  };
}

export async function sharePuzzleToChat(options: {
  puzzleId: string;
  title: string;
  timeFormatted?: string;
}): Promise<{ shared: boolean; method: 'discord' | 'clipboard'; message: string }> {
  const message = options.timeFormatted
    ? `🧩 I solved "${options.title}" (24 pcs) in ${options.timeFormatted}! Can you beat my time?`
    : `🧩 Try this 24-piece GIF puzzle: "${options.title}"!`;

  if (discordSdk) {
    try {
      const shareCmd = (
        discordSdk.commands as unknown as {
          shareLink?: (args: { message: string; custom_id?: string }) => Promise<{ success: boolean }>;
        }
      ).shareLink;

      if (shareCmd) {
        const res = await shareCmd({
          message,
          custom_id: options.puzzleId,
        });
        return { shared: Boolean(res?.success), method: 'discord', message };
      }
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
