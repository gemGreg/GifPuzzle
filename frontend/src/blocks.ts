import { createDemoAnimator, type DemoAnimator } from './demoGifs';
import { decodeGifFramesFallback } from './gifDecoder';
import {
  generateOrganicPuzzle,
  type BBox,
  type CubicSegment,
  type OrganicPieceGeometry,
  type PieceSide,
} from './geometry';
import { createRng } from './rng';
import type { PuzzleRecord } from './types';

export type QuarterTurn = 0 | 1 | 2 | 3;
type SideDir = 'top' | 'right' | 'bottom' | 'left';

interface SidePathDef {
  dir: SideDir;
  path: Path2D;
}

interface BlockPieceDef {
  id: number;
  row: number;
  col: number;
  path: Path2D;
  sidePaths: SidePathDef[];
  bbox: BBox;
  centerX: number;
  centerY: number;
}

interface PlacedBlock {
  pieceId: number;
  rot: QuarterTurn;
  groupId: number;
  locked: boolean;
  flashUntil: number;
  flashColor: 'green' | 'red';
  fallFromY?: number;
  fallStartMs?: number;
  fallDurationMs?: number;
}

interface ActivePiece {
  pieceId: number;
  col: number;
  rot: QuarterTurn;
}

interface SlideAnim {
  fromCol: number;
  toCol: number;
  startMs: number;
  durationMs: number;
}

interface DroppingAnim {
  pieceId: number;
  col: number;
  targetRow: number;
  rot: QuarterTurn;
  startY: number;
  targetY: number;
  startMs: number;
  durationMs: number;
}

interface RowEvalAnim {
  toRemove: Array<{ r: number; c: number }>;
  startMs: number;
  durationMs: number;
}

interface DecodedImageFrame {
  canvas: HTMLCanvasElement;
  durationMs: number;
}

interface ImageDecoderLike {
  tracks: {
    ready: Promise<void>;
    selectedTrack: { frameCount: number } | null;
  };
  decode(options: { frameIndex: number }): Promise<{
    image: CanvasImageSource & {
      duration?: number | null;
      displayWidth?: number;
      displayHeight?: number;
      close(): void;
    };
  }>;
  close(): void;
}

interface ImageDecoderCtorLike {
  new (init: { data: BufferSource; type: string }): ImageDecoderLike;
  isTypeSupported(type: string): Promise<boolean>;
}

export interface BlocksCallbacks {
  onProgress: (placedCount: number, totalPieces: number, lockedCount: number) => void;
  onSolved: (elapsedMs: number) => void;
  onPreviewChange?: (showing: boolean) => void;
  onLayoutChange?: (controlsTopPx: number, controlsCenterXPx: number, isSideControls: boolean) => void;
  onActiveColumnChange?: (col: number, cols: number) => void;
  onReady?: () => void;
  onError?: (message: string) => void;
  startSolved?: boolean;
  waitForStart?: boolean;
  animatedImageSrc?: string | null;
}

/**
 * Tetris-style "Blocks" animated GIF puzzle engine.
 * - Grid of 24 organic jigsaw pieces (6x4 landscape/square, 4x6 portrait)
 * - Active piece spawns at the top, randomly rotated by a multiple of 90°
 * - Spawns pieces matching placed pieces below (or bottom-edge pieces when empty)
 * - Player moves left/right and rotates 90° via controls below the piece
 * - Clicking/tapping the piece drops it to the lowest empty slot in that column
 * - Completed rows are evaluated; non-matching pieces return to the pool
 */
export class BlocksGifJigsaw {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private puzzle: PuzzleRecord;
  private mediaSrc: string;
  private callbacks: BlocksCallbacks;

  private cols: number;
  private rows: number;
  private dpr = 1;
  private boardW = 0;
  private boardH = 0;
  private puzzleW = 0;
  private puzzleH = 0;
  private cellW = 0;
  private cellH = 0;
  private gridX = 0;
  private gridY = 0;
  private spawnCenterY = 0;
  private controlsCenterY = 0;
  private controlsH = 50;

  private pieceDefs: BlockPieceDef[] = [];
  private grid: (PlacedBlock | null)[][] = [];
  private pool: number[] = [];
  private activePiece: ActivePiece | null = null;
  private visualCol = 0;
  private slideAnim: SlideAnim | null = null;
  private droppingAnim: DroppingAnim | null = null;
  private rowEvalAnim: RowEvalAnim | null = null;
  private pendingPostGravityCheck = false;
  private shakeUntil = 0;

  private dragPointerId: number | null = null;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragLastStepX = 0;
  private dragDidMove = false;

  private showGhost = false;
  private soundEnabled = true;

  private video: HTMLVideoElement | null = null;
  private animatedFrames: DecodedImageFrame[] = [];
  private animatedTotalMs = 0;
  private animatedStartMs = 0;
  private frameCanvas: HTMLCanvasElement;
  private frameCtx: CanvasRenderingContext2D | null;
  private lastFrameSource: CanvasImageSource | null = null;
  private lastFrameW = 0;
  private lastFrameH = 0;
  private demoAnimator: DemoAnimator | null = null;

  private audioCtx: AudioContext | null = null;
  private isLightTheme = false;
  private colorSchemeMedia: MediaQueryList | null = null;
  private onColorSchemeChange = (e: MediaQueryListEvent): void => {
    this.isLightTheme = e.matches;
    this.boardDirty = true;
  };

  private rafId = 0;
  private startTime = 0;
  private inputLocked = false;
  private solved = false;
  private solvedPanelReserve = 0;
  private solvedPanelBottomReserve = 0;
  private boardDirty = true;
  private lastIdleDrawMs = 0;
  private lastRenderedFrame: CanvasImageSource | null = null;
  private destroyed = false;
  private resizeObserver: ResizeObserver;

  constructor(
    canvas: HTMLCanvasElement,
    puzzle: PuzzleRecord,
    mediaSrc: string,
    callbacks: BlocksCallbacks
  ) {
    this.canvas = canvas;
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('Could not initialize 2D canvas context.');
    }
    this.ctx = context;
    this.puzzle = puzzle;
    this.mediaSrc = mediaSrc;
    this.callbacks = callbacks;

    this.frameCanvas = document.createElement('canvas');
    this.frameCtx = this.frameCanvas.getContext('2d', { willReadFrequently: true });

    if (typeof window !== 'undefined' && window.matchMedia) {
      this.colorSchemeMedia = window.matchMedia('(prefers-color-scheme: light)');
      this.isLightTheme = this.colorSchemeMedia.matches;
      this.colorSchemeMedia.addEventListener?.('change', this.onColorSchemeChange);
    }

    if (puzzle.width >= puzzle.height) {
      this.cols = 6;
      this.rows = 4;
    } else {
      this.cols = 4;
      this.rows = 6;
    }

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(this.canvas.parentElement ?? this.canvas);

    this.bindEvents();
    this.initMediaAndBoard();
  }

  public setShowGhost(enabled: boolean): void {
    this.showGhost = enabled;
    this.boardDirty = true;
    this.callbacks.onPreviewChange?.(enabled);
  }

  public getCurrentMediaSource(): CanvasImageSource | null {
    return this.getMediaSource();
  }

  public setSoundEnabled(enabled: boolean): void {
    this.soundEnabled = enabled;
  }

  public setOneFingerPanEnabled(_enabled: boolean): void {
    // No-op in blocks mode (fixed viewport)
  }

  public setSolvedPanelReserve(rightPx: number, bottomPx = 0): void {
    const nextRight = Math.max(0, rightPx);
    const nextBottom = Math.max(0, bottomPx);
    if (
      this.solvedPanelReserve !== nextRight ||
      this.solvedPanelBottomReserve !== nextBottom
    ) {
      this.solvedPanelReserve = nextRight;
      this.solvedPanelBottomReserve = nextBottom;
      this.computeLayout();
      this.boardDirty = true;
    }
  }

  public getElapsedMs(): number {
    if (!this.startTime) return 0;
    return Math.max(0, performance.now() - this.startTime);
  }

  public beginPlay(): void {
    if (this.solved) return;
    this.inputLocked = false;
    this.startTime = performance.now();
    this.boardDirty = true;
  }

  private getCurrentVisualCol(now: number): number {
    if (this.slideAnim) {
      const t = Math.min(1, (now - this.slideAnim.startMs) / this.slideAnim.durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      return this.slideAnim.fromCol + (this.slideAnim.toCol - this.slideAnim.fromCol) * eased;
    }
    return this.activePiece ? this.activePiece.col : this.visualCol;
  }

  private notifyActiveColumn(): void {
    if (this.activePiece) {
      this.callbacks.onActiveColumnChange?.(this.activePiece.col, this.cols);
    }
  }

  private hidePreviewIfShown(): void {
    if (this.showGhost) {
      this.setShowGhost(false);
    }
  }

  public moveLeft(): void {
    this.hidePreviewIfShown();
    if (this.inputLocked || this.solved || !this.activePiece || this.droppingAnim || this.rowEvalAnim) {
      return;
    }
    if (this.activePiece.col <= 0) {
      return;
    }
    const now = performance.now();
    const fromCol = this.getCurrentVisualCol(now);
    this.activePiece.col -= 1;
    this.slideAnim = {
      fromCol,
      toCol: this.activePiece.col,
      startMs: now,
      durationMs: 85,
    };
    this.playTickSound(440);
    this.notifyActiveColumn();
    this.boardDirty = true;
  }

  public moveRight(): void {
    this.hidePreviewIfShown();
    if (this.inputLocked || this.solved || !this.activePiece || this.droppingAnim || this.rowEvalAnim) {
      return;
    }
    if (this.activePiece.col >= this.cols - 1) {
      return;
    }
    const now = performance.now();
    const fromCol = this.getCurrentVisualCol(now);
    this.activePiece.col += 1;
    this.slideAnim = {
      fromCol,
      toCol: this.activePiece.col,
      startMs: now,
      durationMs: 85,
    };
    this.playTickSound(480);
    this.notifyActiveColumn();
    this.boardDirty = true;
  }

  public rotatePiece(): void {
    this.hidePreviewIfShown();
    if (this.inputLocked || this.solved || !this.activePiece || this.droppingAnim || this.rowEvalAnim) {
      return;
    }
    this.activePiece.rot = ((this.activePiece.rot + 1) % 4) as QuarterTurn;
    this.playTickSound(620);
    this.boardDirty = true;
  }

  public dropPiece(): void {
    this.hidePreviewIfShown();
    if (this.inputLocked || this.solved || !this.activePiece || this.droppingAnim || this.rowEvalAnim) {
      return;
    }
    const targetRow = this.lowestEmptyRow(this.activePiece.col);
    if (targetRow < 0) {
      this.shakeUntil = performance.now() + 260;
      this.playErrorSound();
      this.boardDirty = true;
      return;
    }

    const targetY = this.gridY + (targetRow + 0.5) * this.cellH;
    this.slideAnim = null;
    this.visualCol = this.activePiece.col;
    this.droppingAnim = {
      pieceId: this.activePiece.pieceId,
      col: this.activePiece.col,
      targetRow,
      rot: this.activePiece.rot,
      startY: this.spawnCenterY,
      targetY,
      startMs: performance.now(),
      durationMs: 130,
    };
    this.activePiece = null;
    this.playTickSound(320);
    this.boardDirty = true;
  }

  private ensureAudioContext(): AudioContext | null {
    if (!this.soundEnabled) return null;
    try {
      this.audioCtx ??= new AudioContext();
      if (this.audioCtx.state === 'suspended') {
        void this.audioCtx.resume();
      }
      return this.audioCtx;
    } catch {
      return null;
    }
  }

  public playCountdownBeep(isGo = false): void {
    const audio = this.ensureAudioContext();
    if (!audio) return;
    try {
      const now = audio.currentTime;
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(isGo ? 880 : 520, now);
      gain.gain.setValueAtTime(isGo ? 0.14 : 0.1, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + (isGo ? 0.22 : 0.14));
      osc.connect(gain);
      gain.connect(audio.destination);
      osc.start(now);
      osc.stop(now + (isGo ? 0.22 : 0.14));
    } catch {
      // Ignore
    }
  }

  private playTickSound(freq: number): void {
    const audio = this.ensureAudioContext();
    if (!audio) return;
    try {
      const now = audio.currentTime;
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, now);
      gain.gain.setValueAtTime(0.06, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.06);
      osc.connect(gain);
      gain.connect(audio.destination);
      osc.start(now);
      osc.stop(now + 0.06);
    } catch {
      // Ignore
    }
  }

  private playErrorSound(): void {
    const audio = this.ensureAudioContext();
    if (!audio) return;
    try {
      const now = audio.currentTime;
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(180, now);
      osc.frequency.linearRampToValueAtTime(120, now + 0.14);
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.15);
      osc.connect(gain);
      gain.connect(audio.destination);
      osc.start(now);
      osc.stop(now + 0.15);
    } catch {
      // Ignore
    }
  }

  private playRowClearSound(allCorrect: boolean): void {
    const audio = this.ensureAudioContext();
    if (!audio) return;
    try {
      const now = audio.currentTime;
      const freqs = allCorrect ? [523.25, 659.25, 783.99] : [392, 311.13];
      freqs.forEach((f, idx) => {
        const osc = audio.createOscillator();
        const gain = audio.createGain();
        osc.type = 'sine';
        const t = now + idx * 0.055;
        osc.frequency.setValueAtTime(f, t);
        gain.gain.setValueAtTime(0.09, t);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
        osc.connect(gain);
        gain.connect(audio.destination);
        osc.start(t);
        osc.stop(t + 0.16);
      });
    } catch {
      // Ignore
    }
  }

  public destroy(): void {
    this.destroyed = true;
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.unbindEvents();
    this.colorSchemeMedia?.removeEventListener?.('change', this.onColorSchemeChange);
    if (this.video) {
      this.video.pause();
      this.video.src = '';
      this.video.load();
      this.video = null;
    }
    for (const f of this.animatedFrames) {
      f.canvas.width = 0;
      f.canvas.height = 0;
    }
    this.animatedFrames = [];
    this.animatedTotalMs = 0;
    this.frameCanvas.width = 0;
    this.frameCanvas.height = 0;
    this.lastFrameSource = null;
    if (this.audioCtx) {
      void this.audioCtx.close();
      this.audioCtx = null;
    }
  }

  private getCleanTargetPath(url: string): string {
    try {
      const parsed = new URL(url, window.location.origin);
      const rawTarget = parsed.searchParams.get('url') || parsed.pathname;
      return rawTarget.split('?')[0].toLowerCase();
    } catch {
      return url.split('?')[0].toLowerCase();
    }
  }

  private isVideoUrl(url: string): boolean {
    const clean = this.getCleanTargetPath(url);
    return clean.endsWith('.mp4') || clean.endsWith('.webm');
  }

  private initMediaAndBoard(): void {
    if (this.mediaSrc.startsWith('demo://')) {
      this.demoAnimator = createDemoAnimator(
        this.mediaSrc,
        this.puzzle.width,
        this.puzzle.height
      );
      this.setupBoard(true);
      this.startLoop();
      queueMicrotask(() => {
        if (!this.destroyed) {
          this.callbacks.onReady?.();
        }
      });
      return;
    }

    const animSrc =
      this.callbacks.animatedImageSrc || (!this.isVideoUrl(this.mediaSrc) ? this.mediaSrc : null);
    const ImageDecoderCtor =
      (window as unknown as { ImageDecoder?: ImageDecoderCtorLike }).ImageDecoder ?? null;
    if (animSrc) {
      void this.tryLoadAnimatedImage(animSrc, ImageDecoderCtor);
      return;
    }

    this.initVideoMedia();
  }

  private getAnimatedMime(
    url: string,
    contentType?: string | null
  ): 'image/gif' | 'image/webp' | 'image/png' | null {
    const ct = (contentType || '').split(';')[0].trim().toLowerCase();
    if (ct === 'image/gif') return 'image/gif';
    if (ct === 'image/webp') return 'image/webp';
    if (ct === 'image/png') return 'image/png';
    const clean = this.getCleanTargetPath(url);
    if (clean.endsWith('.gif')) return 'image/gif';
    if (clean.endsWith('.webp')) return 'image/webp';
    if (clean.endsWith('.png')) return 'image/png';
    return null;
  }

  private hasGifMagicBytes(buffer: ArrayBuffer): boolean {
    if (buffer.byteLength < 6) return false;
    const b = new Uint8Array(buffer, 0, 6);
    const hdr = String.fromCharCode(b[0], b[1], b[2], b[3], b[4], b[5]);
    return hdr === 'GIF87a' || hdr === 'GIF89a';
  }

  private finishWithDecodedFrames(frames: DecodedImageFrame[]): boolean {
    if (frames.length === 0) return false;
    let totalMs = 0;
    for (const f of frames) {
      totalMs += Math.max(20, f.durationMs || 100);
    }
    const first = frames[0].canvas;
    if (first.width > 0 && first.height > 0) {
      const wasLandscape = this.puzzle.width >= this.puzzle.height;
      const nowLandscape = first.width >= first.height;
      this.puzzle.width = first.width;
      this.puzzle.height = first.height;
      if (wasLandscape !== nowLandscape) {
        this.cols = nowLandscape ? 6 : 4;
        this.rows = nowLandscape ? 4 : 6;
      }
    }
    this.animatedFrames = frames;
    this.animatedTotalMs = totalMs;
    this.animatedStartMs = performance.now();
    this.setupBoard(true);
    this.startLoop();
    this.callbacks.onReady?.();
    return true;
  }

  private async tryLoadAnimatedImage(
    url: string,
    ImageDecoderCtor: ImageDecoderCtorLike | null
  ): Promise<void> {
    const hasVideoBackup = this.isVideoUrl(this.mediaSrc);
    const minFramesRequired = hasVideoBackup ? 2 : 1;

    let decoder: ImageDecoderLike | null = null;
    let fetchedBuffer: ArrayBuffer | null = null;
    let detectedContentType: string | null = null;

    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      detectedContentType = res.headers.get('Content-Type');
      const ctClean = (detectedContentType || '').split(';')[0].trim().toLowerCase();
      if (ctClean.startsWith('video/')) {
        if (!this.destroyed) this.initVideoMedia();
        return;
      }

      fetchedBuffer = await res.arrayBuffer();
      if (this.destroyed) return;

      const isGifBytes = this.hasGifMagicBytes(fetchedBuffer);

      if (isGifBytes) {
        try {
          const jsFrames = decodeGifFramesFallback(fetchedBuffer, {
            maxFrames: 60,
            maxDim: 420,
          });
          if (
            !this.destroyed &&
            jsFrames.length >= minFramesRequired &&
            this.finishWithDecodedFrames(jsFrames)
          ) {
            return;
          }
          for (const f of jsFrames) {
            f.canvas.width = 0;
            f.canvas.height = 0;
          }
        } catch {
          // Fall through
        }
      }

      if (this.destroyed) return;

      const mime = isGifBytes
        ? 'image/gif'
        : this.getAnimatedMime(url, detectedContentType);

      if (mime && ImageDecoderCtor) {
        const supported = await ImageDecoderCtor.isTypeSupported(mime);
        if (supported && !this.destroyed) {
          decoder = new ImageDecoderCtor({ data: fetchedBuffer.slice(0), type: mime });
          await decoder.tracks.ready;
          const track = decoder.tracks.selectedTrack;
          const frameCount = Math.max(0, track?.frameCount ?? 0);
          const requiredFrames = mime === 'image/png' ? 2 : minFramesRequired;

          if (frameCount >= requiredFrames) {
            const maxFrames = 60;
            const step = Math.max(1, Math.ceil(frameCount / maxFrames));
            const maxDim = 420;
            const frames: DecodedImageFrame[] = [];

            for (let i = 0; i < frameCount; i += step) {
              if (this.destroyed) {
                decoder.close();
                for (const f of frames) {
                  f.canvas.width = 0;
                  f.canvas.height = 0;
                }
                return;
              }
              const decoded = await decoder.decode({ frameIndex: i });
              const img = decoded.image;
              const srcW = Math.max(1, img.displayWidth || this.puzzle.width || 420);
              const srcH = Math.max(1, img.displayHeight || this.puzzle.height || 315);
              const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
              const w = Math.max(1, Math.round(srcW * scale));
              const h = Math.max(1, Math.round(srcH * scale));

              const c = document.createElement('canvas');
              c.width = w;
              c.height = h;
              const cctx = c.getContext('2d', { willReadFrequently: true });
              if (cctx) {
                if (typeof createImageBitmap === 'function') {
                  try {
                    const bmp = await createImageBitmap(img as unknown as ImageBitmapSource);
                    cctx.drawImage(bmp, 0, 0, w, h);
                    bmp.close();
                  } catch {
                    cctx.drawImage(img, 0, 0, w, h);
                  }
                } else {
                  cctx.drawImage(img, 0, 0, w, h);
                }
              }

              const rawDurationUs =
                typeof img.duration === 'number' && img.duration > 0 ? img.duration : 100_000;
              const durationMs = Math.max(20, Math.round(rawDurationUs / 1000)) * step;
              img.close();

              frames.push({ canvas: c, durationMs });
            }

            decoder.close();
            decoder = null;

            if (this.destroyed) {
              for (const f of frames) {
                f.canvas.width = 0;
                f.canvas.height = 0;
              }
              return;
            }

            if (frames.length >= minFramesRequired && this.finishWithDecodedFrames(frames)) {
              return;
            }
            for (const f of frames) {
              f.canvas.width = 0;
              f.canvas.height = 0;
            }
          } else {
            decoder.close();
            decoder = null;
          }
        }
      }
    } catch {
      try {
        decoder?.close();
      } catch {
        // Ignore
      }
      decoder = null;
    }

    if (this.destroyed) return;

    if (fetchedBuffer && this.hasGifMagicBytes(fetchedBuffer)) {
      try {
        const fallbackFrames = decodeGifFramesFallback(fetchedBuffer, {
          maxFrames: 60,
          maxDim: 420,
        });
        if (
          !this.destroyed &&
          fallbackFrames.length >= minFramesRequired &&
          this.finishWithDecodedFrames(fallbackFrames)
        ) {
          return;
        }
        for (const f of fallbackFrames) {
          f.canvas.width = 0;
          f.canvas.height = 0;
        }
      } catch {
        // Fall through
      }
    }

    if (this.destroyed) return;

    if (hasVideoBackup) {
      this.initVideoMedia();
    } else if (fetchedBuffer) {
      const ctClean = (detectedContentType || '').split(';')[0].trim() || 'image/jpeg';
      const blobUrl = URL.createObjectURL(new Blob([fetchedBuffer], { type: ctClean }));
      this.initStaticImageFallback(blobUrl, true, url);
    } else {
      this.initStaticImageFallback(url);
    }
  }

  private initStaticImageFallback(
    url: string,
    isObjectUrl = false,
    networkFallbackUrl?: string
  ): void {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (isObjectUrl) URL.revokeObjectURL(url);
      if (this.destroyed) return;
      const w = img.naturalWidth || this.puzzle.width || 420;
      const h = img.naturalHeight || this.puzzle.height || 315;
      const wasLandscape = this.puzzle.width >= this.puzzle.height;
      const nowLandscape = w >= h;
      this.puzzle.width = w;
      this.puzzle.height = h;
      if (wasLandscape !== nowLandscape) {
        this.cols = nowLandscape ? 6 : 4;
        this.rows = nowLandscape ? 4 : 6;
      }
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const cctx = c.getContext('2d');
      cctx?.drawImage(img, 0, 0, w, h);
      this.animatedFrames = [{ canvas: c, durationMs: 1000 }];
      this.animatedTotalMs = 1000;
      this.animatedStartMs = performance.now();
      this.setupBoard(true);
      this.startLoop();
      this.callbacks.onReady?.();
    };
    img.onerror = () => {
      if (isObjectUrl) URL.revokeObjectURL(url);
      if (networkFallbackUrl) {
        this.initStaticImageFallback(networkFallbackUrl, false);
        return;
      }
      if (!this.destroyed) {
        this.callbacks.onError?.('Failed to load puzzle media.');
      }
    };
    img.src = url;
  }

  private initVideoMedia(): void {
    const video = document.createElement('video');
    video.crossOrigin = 'anonymous';
    video.loop = true;
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    this.video = video;

    let ready = false;
    const onVideoReady = () => {
      if (ready || this.destroyed) return;
      ready = true;
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        const wasLandscape = this.puzzle.width >= this.puzzle.height;
        const nowLandscape = video.videoWidth >= video.videoHeight;
        this.puzzle.width = video.videoWidth;
        this.puzzle.height = video.videoHeight;
        if (wasLandscape !== nowLandscape) {
          this.cols = nowLandscape ? 6 : 4;
          this.rows = nowLandscape ? 4 : 6;
        }
      }
      void video.play().catch(() => {});
      this.setupBoard(true);
      this.startLoop();
      this.callbacks.onReady?.();
    };

    video.addEventListener('loadeddata', onVideoReady, { once: true });
    video.addEventListener('canplay', onVideoReady, { once: true });
    video.addEventListener(
      'error',
      () => {
        if (!ready && !this.destroyed) {
          this.initStaticImageFallback(this.mediaSrc);
        }
      },
      { once: true }
    );
    video.src = this.mediaSrc;
    video.load();
  }

  private computeLayout(): void {
    const parent = this.canvas.parentElement ?? this.canvas;
    const rect = parent.getBoundingClientRect();
    this.boardW = Math.max(280, Math.floor(rect.width));
    this.boardH = Math.max(320, Math.floor(rect.height));
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.canvas.width = Math.round(this.boardW * this.dpr);
    this.canvas.height = Math.round(this.boardH * this.dpr);
    this.canvas.style.width = `${this.boardW}px`;
    this.canvas.style.height = `${this.boardH}px`;

    const isCoarsePointer =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(pointer: coarse)').matches);
    const isMobileLandscape =
      this.boardW > this.boardH && (isCoarsePointer || this.boardH <= 500);

    const rightControlsW = isMobileLandscape
      ? Math.min(176, Math.max(152, Math.round(this.boardW * 0.22)))
      : 0;

    const topPad = isMobileLandscape ? 20 : 42;
    const bottomPad = isMobileLandscape ? 10 : 14;
    const availW = Math.max(
      180,
      this.boardW - this.solvedPanelReserve - rightControlsW - 24
    );
    const availH = Math.max(
      180,
      this.boardH - this.solvedPanelBottomReserve - topPad - bottomPad
    );
    const baseW = Math.max(64, this.puzzle.width || 480);
    const baseH = Math.max(64, this.puzzle.height || 360);

    const cellBase = Math.max(baseW / this.cols, baseH / this.rows);
    const spawnFactor = isMobileLandscape ? 1.24 : 1.32;
    const controlsAndGaps = isMobileLandscape ? 10 : this.controlsH + 22;

    const scaleX = availW / baseW;
    const scaleY =
      Math.max(0.15, availH - controlsAndGaps) / (baseH + cellBase * spawnFactor);
    const scale = Math.min(scaleX, scaleY) * (isMobileLandscape ? 0.96 : 0.94);

    const prevPuzzleW = this.puzzleW;
    const prevPuzzleH = this.puzzleH;

    this.puzzleW = Math.max(120, Math.round(baseW * scale));
    this.puzzleH = Math.max(100, Math.round(baseH * scale));
    this.cellW = this.puzzleW / this.cols;
    this.cellH = this.puzzleH / this.rows;

    const spawnH = Math.max(this.cellW, this.cellH) * spawnFactor;
    const totalStackH = spawnH + controlsAndGaps + this.puzzleH;
    const topStart = topPad + Math.max(0, Math.round((availH - totalStackH) / 2));

    const centerX = Math.round(
      (this.boardW - this.solvedPanelReserve - rightControlsW) / 2
    );
    this.gridX = Math.round(centerX - this.puzzleW / 2);
    this.spawnCenterY = Math.round(topStart + spawnH * 0.5);
    this.gridY = Math.round(topStart + spawnH + (isMobileLandscape ? 8 : 10));

    let controlsCenterX = centerX;
    if (isMobileLandscape) {
      this.controlsCenterY = Math.round(this.boardH / 2);
      controlsCenterX = Math.round(
        this.boardW - this.solvedPanelReserve - rightControlsW / 2 - 4
      );
    } else {
      this.controlsCenterY = Math.round(
        this.gridY + this.puzzleH + 12 + this.controlsH / 2
      );
    }

    if (
      this.pieceDefs.length === 0 ||
      Math.abs(prevPuzzleW - this.puzzleW) > 1 ||
      Math.abs(prevPuzzleH - this.puzzleH) > 1
    ) {
      const geom = generateOrganicPuzzle(
        this.puzzleW,
        this.puzzleH,
        this.cols,
        this.rows,
        createRng(this.puzzle.seed)
      );
      const buildSidePath = (cubics: CubicSegment[]): Path2D => {
        const sp = new Path2D();
        if (cubics.length > 0) {
          sp.moveTo(cubics[0].start.x, cubics[0].start.y);
          for (const c of cubics) {
            sp.bezierCurveTo(c.cp1.x, c.cp1.y, c.cp2.x, c.cp2.y, c.end.x, c.end.y);
          }
        }
        return sp;
      };

      this.pieceDefs = geom.pieces.map((p: OrganicPieceGeometry) => ({
        id: p.id,
        row: p.row,
        col: p.col,
        path: p.path,
        sidePaths: p.sides.map((s: PieceSide) => ({
          dir: s.dir,
          path: buildSidePath(s.cubics),
        })),
        bbox: p.bbox,
        centerX: p.centerX,
        centerY: p.centerY,
      }));
    }

    this.callbacks.onLayoutChange?.(
      this.controlsCenterY,
      controlsCenterX,
      isMobileLandscape
    );
  }

  private handleResize(): void {
    if (this.destroyed) return;
    this.computeLayout();
    this.boardDirty = true;
  }

  private setupBoard(initial = false): void {
    this.computeLayout();

    if (!initial && this.grid.length === this.rows) return;

    this.grid = Array.from({ length: this.rows }, () =>
      Array.from({ length: this.cols }, () => null)
    );

    if (this.callbacks.startSolved) {
      for (let r = 0; r < this.rows; r++) {
        for (let c = 0; c < this.cols; c++) {
          this.grid[r][c] = {
            pieceId: r * this.cols + c,
            rot: 0,
            groupId: 1,
            locked: true,
            flashUntil: 0,
            flashColor: 'green',
          };
        }
      }
      this.pool = [];
      this.activePiece = null;
      this.solved = true;
      this.inputLocked = true;
      this.notifyProgress();
      this.boardDirty = true;
      return;
    }

    this.pool = this.pieceDefs.map((p) => p.id);
    this.solved = false;
    this.inputLocked = Boolean(this.callbacks.waitForStart);
    this.spawnNextPiece();
    this.notifyProgress();
    this.boardDirty = true;
  }

  private lowestEmptyRow(col: number): number {
    for (let r = this.rows - 1; r >= 0; r--) {
      if (this.grid[r][col] === null) return r;
    }
    return -1;
  }

  private hasAnyPlacedPiece(): boolean {
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        if (this.grid[r][c] !== null) return true;
      }
    }
    return false;
  }

  private spawnNextPiece(): void {
    if (this.pool.length === 0) {
      this.activePiece = null;
      this.checkWinCondition();
      return;
    }

    const poolSet = new Set(this.pool);
    let candidates: number[] = [];

    if (!this.hasAnyPlacedPiece()) {
      // Board is empty: spawn from the bottom edge of the image
      candidates = this.pool.filter((id) => {
        const def = this.pieceDefs[id];
        return def && def.row === this.rows - 1;
      });
    } else {
      const candidateSet = new Set<number>();

      // Check each column's topmost piece:
      // - Empty column -> bottom-edge piece (rows - 1, c)
      // - Non-empty column -> only if the topmost piece is correctly placed, offer (topR - 1, c)
      // - If the topmost piece is wrong, do NOT offer pieces for it or anything covered beneath it
      for (let c = 0; c < this.cols; c++) {
        let topR = -1;
        for (let r = 0; r < this.rows; r++) {
          if (this.grid[r][c] !== null) {
            topR = r;
            break;
          }
        }

        if (topR === -1) {
          const bottomId = (this.rows - 1) * this.cols + c;
          if (poolSet.has(bottomId)) {
            candidateSet.add(bottomId);
          }
        } else if (topR > 0) {
          let isColumnStackValid = true;
          for (let r = topR; r < this.rows; r++) {
            const cell = this.grid[r][c];
            if (!cell || cell.pieceId !== r * this.cols + c || cell.rot !== 0) {
              isColumnStackValid = false;
              break;
            }
          }
          if (isColumnStackValid) {
            const aboveId = (topR - 1) * this.cols + c;
            if (poolSet.has(aboveId)) {
              candidateSet.add(aboveId);
            }
          }
        }
      }

      candidates = Array.from(candidateSet);

      // Only if no matching candidates exist in pool: remove all incorrect pieces from the board
      if (candidates.length === 0) {
        const now = performance.now();
        const toRemove: Array<{ r: number; c: number }> = [];
        for (let r = 0; r < this.rows; r++) {
          for (let c = 0; c < this.cols; c++) {
            const cell = this.grid[r][c];
            if (!cell) continue;
            if (cell.pieceId !== r * this.cols + c || cell.rot !== 0) {
              toRemove.push({ r, c });
              cell.locked = false;
              cell.flashUntil = now + 360;
              cell.flashColor = 'red';
            }
          }
        }
        if (toRemove.length > 0) {
          this.playRowClearSound(false);
          this.rowEvalAnim = {
            toRemove,
            startMs: now,
            durationMs: 360,
          };
          this.activePiece = null;
          this.boardDirty = true;
          return;
        }

        // Safety fallback if board has no incorrect pieces
        const maxRow = Math.max(...this.pool.map((id) => this.pieceDefs[id]?.row ?? 0));
        candidates = this.pool.filter((id) => (this.pieceDefs[id]?.row ?? 0) === maxRow);
      }
    }

    if (candidates.length === 0) {
      candidates = [...this.pool];
    }

    const chosenId = candidates[Math.floor(Math.random() * candidates.length)];
    this.pool = this.pool.filter((id) => id !== chosenId);

    const rot = Math.floor(Math.random() * 4) as QuarterTurn;
    let col = this.activePiece ? this.activePiece.col : Math.floor(this.cols / 2);
    if (this.lowestEmptyRow(col) < 0) {
      for (let c = 0; c < this.cols; c++) {
        if (this.lowestEmptyRow(c) >= 0) {
          col = c;
          break;
        }
      }
    }

    this.activePiece = { pieceId: chosenId, col, rot };
    this.visualCol = col;
    this.slideAnim = null;
    this.notifyActiveColumn();
    this.boardDirty = true;
  }

  private piecesMatch(
    cellA: PlacedBlock,
    cellB: PlacedBlock,
    dr: number,
    dc: number
  ): boolean {
    if (cellA.rot !== cellB.rot) return false;
    const defA = this.pieceDefs[cellA.pieceId];
    const defB = this.pieceDefs[cellB.pieceId];
    if (!defA || !defB) return false;

    let dr0 = dr;
    let dc0 = dc;
    if (cellA.rot === 1) {
      dr0 = -dc;
      dc0 = dr;
    } else if (cellA.rot === 2) {
      dr0 = -dr;
      dc0 = -dc;
    } else if (cellA.rot === 3) {
      dr0 = dc;
      dc0 = -dr;
    }

    return defB.row === defA.row + dr0 && defB.col === defA.col + dc0;
  }

  private recomputeGroups(): void {
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        const cell = this.grid[r][c];
        if (cell) cell.groupId = 0;
      }
    }

    let nextGroupId = 1;
    const dirs: Array<[number, number]> = [
      [-1, 0],
      [1, 0],
      [0, -1],
      [0, 1],
    ];

    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        const start = this.grid[r][c];
        if (!start || start.groupId !== 0) continue;

        const gid = nextGroupId++;
        start.groupId = gid;
        const queue: Array<[number, number]> = [[r, c]];
        let head = 0;

        while (head < queue.length) {
          const [cr, cc] = queue[head++];
          const curr = this.grid[cr][cc]!;
          for (const [dr, dc] of dirs) {
            const nr = cr + dr;
            const nc = cc + dc;
            if (nr < 0 || nr >= this.rows || nc < 0 || nc >= this.cols) continue;
            const nb = this.grid[nr][nc];
            if (!nb || nb.groupId !== 0) continue;
            if (this.piecesMatch(curr, nb, dr, dc)) {
              nb.groupId = gid;
              queue.push([nr, nc]);
            }
          }
        }
      }
    }
  }

  private findLowestFullRow(): number {
    for (let r = this.rows - 1; r >= 0; r--) {
      const row = this.grid[r];
      if (row.every((cell) => cell !== null) && row.some((cell) => cell !== null && !cell.locked)) {
        return r;
      }
    }
    return -1;
  }

  private evaluateRow(row: number): void {
    this.recomputeGroups();
    const now = performance.now();
    const badGroupIds = new Set<number>();

    for (let c = 0; c < this.cols; c++) {
      const cell = this.grid[row][c];
      if (!cell) continue;
      const expectedId = row * this.cols + c;
      if (cell.pieceId !== expectedId || cell.rot !== 0) {
        badGroupIds.add(cell.groupId);
      }
    }

    const toRemove: Array<{ r: number; c: number }> = [];
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        const cell = this.grid[r][c];
        if (!cell) continue;
        if (badGroupIds.has(cell.groupId)) {
          toRemove.push({ r, c });
          cell.locked = false;
          cell.flashUntil = now + 360;
          cell.flashColor = 'red';
        } else if (r === row) {
          cell.locked = true;
          cell.flashUntil = now + 360;
          cell.flashColor = 'green';
        }
      }
    }

    if (toRemove.length === 0) {
      this.playRowClearSound(true);
      this.notifyProgress();
      if (this.pool.length === 0 && !this.activePiece) {
        this.checkWinCondition();
      } else {
        this.spawnNextPiece();
      }
    } else {
      this.playRowClearSound(false);
      this.rowEvalAnim = {
        toRemove,
        startMs: now,
        durationMs: 360,
      };
    }
    this.boardDirty = true;
  }

  private finishRowEval(): void {
    if (!this.rowEvalAnim) return;
    const { toRemove } = this.rowEvalAnim;
    for (const { r, c } of toRemove) {
      const cell = this.grid[r][c];
      if (cell) {
        this.pool.push(cell.pieceId);
        this.grid[r][c] = null;
      }
    }
    this.rowEvalAnim = null;

    // Drop all remaining pieces above down as far as possible in each column
    const now = performance.now();
    let anyFell = false;
    for (let c = 0; c < this.cols; c++) {
      let writeR = this.rows - 1;
      for (let readR = this.rows - 1; readR >= 0; readR--) {
        const cell = this.grid[readR][c];
        if (!cell) continue;
        if (readR !== writeR) {
          this.grid[writeR][c] = cell;
          this.grid[readR][c] = null;
          cell.fallFromY = this.gridY + (readR + 0.5) * this.cellH;
          cell.fallStartMs = now;
          cell.fallDurationMs = 140;
          cell.locked = false;
          anyFell = true;
        }
        writeR -= 1;
      }
    }

    this.recomputeGroups();
    this.notifyProgress();

    if (anyFell) {
      this.pendingPostGravityCheck = true;
    } else {
      const fullRow = this.findLowestFullRow();
      if (fullRow >= 0) {
        this.evaluateRow(fullRow);
      } else {
        this.spawnNextPiece();
      }
    }
    this.boardDirty = true;
  }

  private checkWinCondition(): void {
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        const cell = this.grid[r][c];
        if (!cell || cell.pieceId !== r * this.cols + c || cell.rot !== 0) {
          return;
        }
      }
    }
    if (this.solved) return;
    this.solved = true;
    this.inputLocked = true;
    this.activePiece = null;
    this.notifyProgress();
    this.boardDirty = true;
    this.callbacks.onSolved(this.getElapsedMs());
  }

  private notifyProgress(): void {
    let placed = 0;
    let locked = 0;
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        const cell = this.grid[r][c];
        if (cell) {
          placed += 1;
          if (cell.locked) locked += 1;
        }
      }
    }
    this.callbacks.onProgress(placed, this.cols * this.rows, locked);
  }

  private onPointerDown = (e: PointerEvent): void => {
    this.hidePreviewIfShown();
    if (this.inputLocked || this.solved || !this.activePiece || this.droppingAnim || this.rowEvalAnim) {
      return;
    }
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if (this.dragPointerId !== null) return;

    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    this.dragPointerId = e.pointerId;
    this.dragStartX = x;
    this.dragStartY = y;
    this.dragLastStepX = x;
    this.dragDidMove = false;

    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      // Ignore capture errors
    }
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (e.pointerId !== this.dragPointerId) return;
    if (this.inputLocked || this.solved || !this.activePiece || this.droppingAnim || this.rowEvalAnim) {
      return;
    }

    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    if (!this.dragDidMove && Math.hypot(x - this.dragStartX, y - this.dragStartY) > 8) {
      this.dragDidMove = true;
    }

    if (!this.dragDidMove) return;

    const stepPx = Math.max(24, this.cellW * 0.72);
    while (x - this.dragLastStepX >= stepPx) {
      const prevCol = this.activePiece.col;
      this.moveRight();
      this.dragLastStepX += stepPx;
      if (this.activePiece.col === prevCol) {
        this.dragLastStepX = x;
        break;
      }
    }
    while (this.dragLastStepX - x >= stepPx) {
      const prevCol = this.activePiece.col;
      this.moveLeft();
      this.dragLastStepX -= stepPx;
      if (this.activePiece.col === prevCol) {
        this.dragLastStepX = x;
        break;
      }
    }
  };

  private onPointerUp = (e: PointerEvent): void => {
    if (e.pointerId !== this.dragPointerId) return;
    const didMove = this.dragDidMove;
    this.dragPointerId = null;
    this.dragDidMove = false;

    try {
      if (this.canvas.hasPointerCapture(e.pointerId)) {
        this.canvas.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore release errors
    }

    if (didMove || this.inputLocked || this.solved || !this.activePiece || this.droppingAnim || this.rowEvalAnim) {
      return;
    }

    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    // Only tapping the active column on the playing board drops the piece
    const colX = this.gridX + this.activePiece.col * this.cellW;
    if (
      x >= colX &&
      x <= colX + this.cellW &&
      y >= this.gridY &&
      y <= this.gridY + this.puzzleH
    ) {
      this.dropPiece();
    }
  };

  private onPointerCancel = (e: PointerEvent): void => {
    if (e.pointerId !== this.dragPointerId) return;
    this.dragPointerId = null;
    this.dragDidMove = false;
  };

  private onKeyDown = (e: KeyboardEvent): void => {
    if (this.inputLocked || this.solved) return;
    if (e.key === 'ArrowLeft' || e.key === 'a' || e.key === 'A') {
      e.preventDefault();
      this.moveLeft();
    } else if (e.key === 'ArrowRight' || e.key === 'd' || e.key === 'D') {
      e.preventDefault();
      this.moveRight();
    } else if (e.key === 'ArrowUp' || e.key === 'w' || e.key === 'W' || e.key === 'r' || e.key === 'R') {
      e.preventDefault();
      this.rotatePiece();
    } else if (e.key === ' ' || e.key === 'Enter' || e.key === 'ArrowDown' || e.key === 's' || e.key === 'S') {
      e.preventDefault();
      this.dropPiece();
    }
  };

  private onWheel = (e: WheelEvent): void => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
    }
  };

  private onTouchPreventZoom = (e: TouchEvent): void => {
    if (e.touches.length > 1) {
      e.preventDefault();
    }
  };

  private onGesturePreventZoom = (e: Event): void => {
    e.preventDefault();
  };

  private bindEvents(): void {
    const stage = this.canvas.parentElement ?? this.canvas;
    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.canvas.addEventListener('pointermove', this.onPointerMove);
    this.canvas.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('pointercancel', this.onPointerCancel);
    window.addEventListener('keydown', this.onKeyDown);
    stage.addEventListener('wheel', this.onWheel, { passive: false });
    stage.addEventListener('touchstart', this.onTouchPreventZoom, { passive: false });
    stage.addEventListener('touchmove', this.onTouchPreventZoom, { passive: false });
    stage.addEventListener('gesturestart', this.onGesturePreventZoom, { passive: false } as AddEventListenerOptions);
    stage.addEventListener('gesturechange', this.onGesturePreventZoom, { passive: false } as AddEventListenerOptions);
  }

  private unbindEvents(): void {
    const stage = this.canvas.parentElement ?? this.canvas;
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('pointercancel', this.onPointerCancel);
    window.removeEventListener('keydown', this.onKeyDown);
    stage.removeEventListener('wheel', this.onWheel);
    stage.removeEventListener('touchstart', this.onTouchPreventZoom);
    stage.removeEventListener('touchmove', this.onTouchPreventZoom);
    stage.removeEventListener('gesturestart', this.onGesturePreventZoom);
    stage.removeEventListener('gesturechange', this.onGesturePreventZoom);
  }

  private getMediaSource(): CanvasImageSource | null {
    if (this.demoAnimator) {
      this.demoAnimator.update(performance.now() / 1000);
      return this.demoAnimator.canvas;
    }

    if (this.animatedFrames.length > 0) {
      if (this.animatedFrames.length === 1 || this.animatedTotalMs <= 0) {
        return this.animatedFrames[0].canvas;
      }
      const elapsed = (performance.now() - this.animatedStartMs) % this.animatedTotalMs;
      let acc = 0;
      for (const frame of this.animatedFrames) {
        acc += Math.max(20, frame.durationMs || 100);
        if (elapsed < acc) return frame.canvas;
      }
      return this.animatedFrames[this.animatedFrames.length - 1].canvas;
    }

    if (this.video && this.video.readyState >= 2) {
      const vw = this.video.videoWidth || this.puzzle.width;
      const vh = this.video.videoHeight || this.puzzle.height;
      if (vw > 0 && vh > 0 && this.frameCtx) {
        if (this.frameCanvas.width !== vw || this.frameCanvas.height !== vh) {
          this.frameCanvas.width = vw;
          this.frameCanvas.height = vh;
        }
        try {
          this.frameCtx.drawImage(this.video, 0, 0, vw, vh);
          this.lastFrameSource = this.frameCanvas;
          this.lastFrameW = vw;
          this.lastFrameH = vh;
        } catch {
          // Ignore transient draw errors
        }
      }
      return this.lastFrameSource ?? (this.lastFrameW > 0 && this.lastFrameH > 0 ? this.frameCanvas : null);
    }

    return this.lastFrameSource;
  }

  private startLoop(): void {
    const tick = () => {
      if (this.destroyed) return;
      const now = performance.now();

      if (this.droppingAnim) {
        const elapsed = now - this.droppingAnim.startMs;
        if (elapsed >= this.droppingAnim.durationMs) {
          const anim = this.droppingAnim;
          this.droppingAnim = null;
          this.grid[anim.targetRow][anim.col] = {
            pieceId: anim.pieceId,
            rot: anim.rot,
            groupId: 0,
            locked: false,
            flashUntil: 0,
            flashColor: 'green',
          };
          this.recomputeGroups();
          const rowFull = this.grid[anim.targetRow].every((cell) => cell !== null);
          if (rowFull) {
            this.evaluateRow(anim.targetRow);
          } else {
            this.notifyProgress();
            this.spawnNextPiece();
          }
        }
        this.boardDirty = true;
      }

      if (this.slideAnim && now - this.slideAnim.startMs >= this.slideAnim.durationMs) {
        this.visualCol = this.slideAnim.toCol;
        this.slideAnim = null;
        this.boardDirty = true;
      }

      if (this.rowEvalAnim && now - this.rowEvalAnim.startMs >= this.rowEvalAnim.durationMs) {
        this.finishRowEval();
      }

      let anyFalling = false;
      for (let r = 0; r < this.rows; r++) {
        for (let c = 0; c < this.cols; c++) {
          const cell = this.grid[r][c];
          if (cell?.fallStartMs !== undefined && cell.fallDurationMs !== undefined) {
            if (now - cell.fallStartMs >= cell.fallDurationMs) {
              delete cell.fallFromY;
              delete cell.fallStartMs;
              delete cell.fallDurationMs;
              this.boardDirty = true;
            } else {
              anyFalling = true;
            }
          }
        }
      }

      if (this.pendingPostGravityCheck && !anyFalling) {
        this.pendingPostGravityCheck = false;
        const fullRow = this.findLowestFullRow();
        if (fullRow >= 0) {
          this.evaluateRow(fullRow);
        } else {
          this.spawnNextPiece();
        }
      }

      const media = this.getMediaSource();
      const isAnimating =
        Boolean(this.slideAnim) ||
        Boolean(this.droppingAnim) ||
        Boolean(this.rowEvalAnim) ||
        anyFalling ||
        now < this.shakeUntil ||
        Boolean(this.demoAnimator) ||
        this.animatedFrames.length > 1 ||
        Boolean(this.video && !this.video.paused && this.video.readyState >= 2);

      if (
        this.boardDirty ||
        isAnimating ||
        media !== this.lastRenderedFrame ||
        now - this.lastIdleDrawMs >= 250
      ) {
        this.render(now, media);
        this.boardDirty = false;
        this.lastIdleDrawMs = now;
        this.lastRenderedFrame = media;
      }

      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private getSkippedSidesForCell(r: number, c: number, cell: PlacedBlock): Set<SideDir> | undefined {
    const skip = new Set<SideDir>();
    const localDirs: Array<{ dir: SideDir; dr0: number; dc0: number }> = [
      { dir: 'top', dr0: -1, dc0: 0 },
      { dir: 'right', dr0: 0, dc0: 1 },
      { dir: 'bottom', dr0: 1, dc0: 0 },
      { dir: 'left', dr0: 0, dc0: -1 },
    ];

    for (const { dir, dr0, dc0 } of localDirs) {
      let dr = dr0;
      let dc = dc0;
      if (cell.rot === 1) {
        dr = dc0;
        dc = -dr0;
      } else if (cell.rot === 2) {
        dr = -dr0;
        dc = -dc0;
      } else if (cell.rot === 3) {
        dr = -dc0;
        dc = dr0;
      }
      const nb = this.grid[r + dr]?.[c + dc];
      if (nb && nb.groupId === cell.groupId && cell.groupId > 0) {
        skip.add(dir);
      }
    }
    return skip.size > 0 ? skip : undefined;
  }

  private drawPieceAt(
    ctx: CanvasRenderingContext2D,
    media: CanvasImageSource | null,
    def: BlockPieceDef,
    targetCenterX: number,
    targetCenterY: number,
    rot: QuarterTurn,
    options: {
      locked?: boolean;
      flashColor?: 'green' | 'red' | null;
      isActive?: boolean;
      skipSideDirs?: Set<SideDir>;
    } = {}
  ): void {
    const cellCenterX = (def.col + 0.5) * this.cellW;
    const cellCenterY = (def.row + 0.5) * this.cellH;
    ctx.save();
    ctx.translate(targetCenterX, targetCenterY);
    if (rot !== 0) {
      ctx.rotate(rot * (Math.PI / 2));
    }
    ctx.translate(-cellCenterX, -cellCenterY);

    if (options.isActive) {
      ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
      ctx.shadowBlur = 14;
      ctx.shadowOffsetY = 5;
    }

    ctx.save();
    ctx.clip(def.path);
    if (media) {
      ctx.drawImage(media, 0, 0, this.puzzleW, this.puzzleH);
    } else {
      ctx.fillStyle = '#2b2d31';
      ctx.fillRect(0, 0, this.puzzleW, this.puzzleH);
    }

    if (options.flashColor === 'green') {
      ctx.fillStyle = 'rgba(87, 242, 135, 0.35)';
      ctx.fillRect(0, 0, this.puzzleW, this.puzzleH);
    } else if (options.flashColor === 'red') {
      ctx.fillStyle = 'rgba(237, 66, 69, 0.45)';
      ctx.fillRect(0, 0, this.puzzleW, this.puzzleH);
    }
    ctx.restore();

    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;

    ctx.lineWidth = options.isActive ? 2.2 : 1.3;
    if (options.flashColor === 'green') {
      ctx.strokeStyle = 'rgba(87, 242, 135, 0.95)';
    } else if (options.flashColor === 'red') {
      ctx.strokeStyle = 'rgba(237, 66, 69, 0.95)';
    } else if (options.isActive) {
      ctx.strokeStyle = 'rgba(88, 101, 242, 0.95)';
    } else if (options.locked) {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
    } else {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
    }

    if (options.skipSideDirs && options.skipSideDirs.size > 0) {
      for (const s of def.sidePaths) {
        if (!options.skipSideDirs.has(s.dir)) {
          ctx.stroke(s.path);
        }
      }
    } else {
      ctx.stroke(def.path);
    }
    ctx.restore();
  }

  private render(now: number, media: CanvasImageSource | null): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.scale(this.dpr, this.dpr);

    ctx.fillStyle = this.isLightTheme ? '#ebedef' : '#1e1f22';
    ctx.fillRect(0, 0, this.boardW, this.boardH);

    // Draw target puzzle area frame (without internal grid lines)
    ctx.save();
    ctx.fillStyle = this.isLightTheme ? 'rgba(0, 0, 0, 0.04)' : 'rgba(255, 255, 255, 0.03)';
    ctx.strokeStyle = this.isLightTheme ? 'rgba(0, 0, 0, 0.14)' : 'rgba(255, 255, 255, 0.12)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(this.gridX, this.gridY, this.puzzleW, this.puzzleH, 10);
    ctx.fill();
    ctx.stroke();

    // Ghost / preview image inside board
    if (this.showGhost && media) {
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(this.gridX, this.gridY, this.puzzleW, this.puzzleH, 10);
      ctx.clip();
      ctx.globalAlpha = 0.28;
      ctx.drawImage(media, this.gridX, this.gridY, this.puzzleW, this.puzzleH);
      ctx.restore();
    }

    // Highlight active column and landing cell
    if (this.activePiece && !this.solved) {
      const colX = this.gridX + this.activePiece.col * this.cellW;
      ctx.fillStyle = 'rgba(88, 101, 242, 0.09)';
      ctx.fillRect(colX, this.gridY, this.cellW, this.puzzleH);

      const landRow = this.lowestEmptyRow(this.activePiece.col);
      if (landRow >= 0) {
        const landY = this.gridY + landRow * this.cellH;
        ctx.fillStyle = 'rgba(88, 101, 242, 0.16)';
        ctx.strokeStyle = 'rgba(88, 101, 242, 0.5)';
        ctx.lineWidth = 1.5;
        ctx.fillRect(colX + 1, landY + 1, this.cellW - 2, this.cellH - 2);
        ctx.strokeRect(colX + 1, landY + 1, this.cellW - 2, this.cellH - 2);

        // Draw a crisp blue downward arrow in the target landing cell
        const arrowCx = colX + this.cellW / 2;
        const arrowCy = landY + this.cellH / 2;
        const s = Math.min(this.cellW, this.cellH) * 0.28;
        ctx.save();
        ctx.strokeStyle = '#5865f2';
        ctx.fillStyle = '#5865f2';
        ctx.lineWidth = Math.max(2.5, s * 0.28);
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(arrowCx, arrowCy - s * 0.85);
        ctx.lineTo(arrowCx, arrowCy + s * 0.65);
        ctx.stroke();

        ctx.beginPath();
        ctx.moveTo(arrowCx - s * 0.65, arrowCy + s * 0.12);
        ctx.lineTo(arrowCx, arrowCy + s * 0.85);
        ctx.lineTo(arrowCx + s * 0.65, arrowCy + s * 0.12);
        ctx.stroke();
        ctx.restore();
      }
    }
    ctx.restore();

    // Draw placed pieces on the grid
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        const cell = this.grid[r][c];
        if (!cell) continue;
        const def = this.pieceDefs[cell.pieceId];
        if (!def) continue;
        const cx = this.gridX + (c + 0.5) * this.cellW;
        const targetCy = this.gridY + (r + 0.5) * this.cellH;
        let cy = targetCy;
        if (
          cell.fallFromY !== undefined &&
          cell.fallStartMs !== undefined &&
          cell.fallDurationMs !== undefined
        ) {
          const t = Math.min(1, (now - cell.fallStartMs) / cell.fallDurationMs);
          const eased = 1 - Math.pow(1 - t, 2);
          cy = cell.fallFromY + (targetCy - cell.fallFromY) * eased;
        }
        const flashColor = now < cell.flashUntil ? cell.flashColor : null;
        const skipSideDirs = this.getSkippedSidesForCell(r, c, cell);
        this.drawPieceAt(ctx, media, def, cx, cy, cell.rot, {
          locked: cell.locked,
          flashColor,
          skipSideDirs,
        });
      }
    }

    // Draw dropping piece animation
    if (this.droppingAnim) {
      const anim = this.droppingAnim;
      const def = this.pieceDefs[anim.pieceId];
      if (def) {
        const t = Math.min(1, (now - anim.startMs) / anim.durationMs);
        const eased = 1 - Math.pow(1 - t, 2);
        const cx = this.gridX + (anim.col + 0.5) * this.cellW;
        const cy = anim.startY + (anim.targetY - anim.startY) * eased;
        this.drawPieceAt(ctx, media, def, cx, cy, anim.rot, { isActive: true });
      }
    }

    // Draw active piece at the top spawn zone
    if (this.activePiece && !this.solved) {
      const def = this.pieceDefs[this.activePiece.pieceId];
      if (def) {
        const shakeX =
          now < this.shakeUntil ? Math.sin((now - this.shakeUntil) * 0.08) * 6 : 0;
        const drawCol = this.getCurrentVisualCol(now);
        const cx = this.gridX + (drawCol + 0.5) * this.cellW + shakeX;
        const cy = this.spawnCenterY;

        // Subtle spawn slot outline
        ctx.save();
        ctx.strokeStyle = 'rgba(88, 101, 242, 0.35)';
        ctx.setLineDash([4, 4]);
        ctx.lineWidth = 1.2;
        ctx.strokeRect(
          cx - this.cellW / 2,
          cy - this.cellH / 2,
          this.cellW,
          this.cellH
        );
        ctx.restore();

        this.drawPieceAt(ctx, media, def, cx, cy, this.activePiece.rot, {
          isActive: true,
        });
      }
    }

    ctx.restore();
  }
}
