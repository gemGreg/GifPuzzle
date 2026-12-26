export interface UserInfo {
  id: string;
  username: string;
  avatarUrl: string | null;
  isDiscord: boolean;
}

export interface GifItem {
  id: string;
  title: string;
  mediaUrl: string;
  previewUrl: string;
  thumbUrl?: string;
  width: number;
  height: number;
}

export type GameMode = 'classic' | 'blocks';

export interface PuzzleRecord {
  id: string;
  klipyId: string;
  title: string;
  mediaUrl: string;
  previewUrl: string;
  thumbUrl?: string;
  width: number;
  height: number;
  pieceCount?: number;
  gameMode?: GameMode;
  seed: number;
  channelId?: string | null;
  chatMessageId?: string | null;
  isPublished?: boolean | number;
  isClosed?: boolean | number;
  expiresAt?: number | null;
  createdById: string;
  createdByName: string;
  createdAt: number;
}

export interface ChannelChallengeItem extends PuzzleRecord {
  playerCount: number;
  bestTimeMs: number | null;
  bestUsername: string | null;
  topScores?: ScoreEntry[];
  myRank?: number | null;
  myTimeMs?: number | null;
}

export interface ScoreEntry {
  userId: string;
  username: string;
  avatarUrl: string | null;
  timeMs: number;
  solvedAt: number;
}

export interface PuzzlePayload {
  puzzle: PuzzleRecord;
  scores: ScoreEntry[];
}

export interface SubmitScoreResponse {
  isPersonalBest: boolean;
  rank: number;
  scores: ScoreEntry[];
  expired?: boolean;
  chatSynced?: boolean;
}
