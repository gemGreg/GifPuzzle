import { createDemoAnimator, type DemoAnimator } from './demoGifs';
import { decodeGifFramesFallback } from './gifDecoder';
import {
  generateOrganicPuzzle,
  type BBox,
  type OrganicPieceGeometry,
} from './geometry';
import { createRng } from './rng';
import type { PuzzleRecord } from './types';

interface JigsawPiece {
  id: number;
  row: number;
  col: number;
  groupId: number;
  path: Path2D;
  bbox: BBox;
  neighborIds: number[];
  /**
   * Translation of this piece's solved board origin (0, 0) in canvas coordinates.
   * Two adjacent pieces fit together seamlessly whenever their (offsetX, offsetY) match!
   */
  offsetX: number;
  offsetY: number;
  zOrder: number;
  flashUntil: number;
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

export interface JigsawCallbacks {
  onProgress: (connectedPieces: number, totalPieces: number, groupCount: number) => void;
  onSolved: (elapsedMs: number) => void;
  onPreviewChange?: (showing: boolean) => void;
  onReady?: () => void;
  onError?: (message: string) => void;
  startSolved?: boolean;
  waitForStart?: boolean;
  animatedImageSrc?: string | null;
}

/**
 * Classic 24-piece animated GIF jigsaw engine with organic Catmull-Rom shapes.
 * - Fixed 24 pieces (6x4 landscape/square, 4x6 portrait)
 * - Organic jittered vertices, curved asymmetric tabs, rounded outer corners
 * - No piece rotation, no flipping
 * - Classic free-form snapping: adjacent pieces snap together anywhere on screen
 *   and move together as a connected group.
 */
export class ClassicGifJigsaw {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private puzzle: PuzzleRecord;
  private mediaSrc: string;
  private callbacks: JigsawCallbacks;

  private cols: number;
  private rows: number;
  private avgCellSize = 90;
  private dpr = 1;
  private boardW = 0;
  private boardH = 0;
  private puzzleW = 0;
  private puzzleH = 0;
  private guideX = 0;
  private guideY = 0;

  private pieces: JigsawPiece[] = [];
  private sortedPieces: JigsawPiece[] = [];
  private sortDirty = true;
  private nextZ = 1;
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

  private bgLayerCanvas: HTMLCanvasElement;
  private bgLayerCtx: CanvasRenderingContext2D | null;
  private bgLayerValid = false;
  private dragLayerCanvas: HTMLCanvasElement;
  private dragLayerCtx: CanvasRenderingContext2D | null;
  private dragLayerOriginX = 0;
  private dragLayerOriginY = 0;
  private dragLayerW = 0;
  private dragLayerH = 0;
  private dragDeltaX = 0;
  private dragDeltaY = 0;
  private dragPauseStartMs = 0;
  private lastDrawnMedia: CanvasImageSource | null = null;

  private demoAnimator: DemoAnimator | null = null;
  private audioCtx: AudioContext | null = null;
  private isLightTheme = false;
  private colorSchemeMedia: MediaQueryList | null = null;
  private onColorSchemeChange = (e: MediaQueryListEvent): void => {
    this.isLightTheme = e.matches;
    this.boardDirty = true;
  };

  private static readonly MIN_ZOOM = 0.6;
  private static readonly MAX_ZOOM = 3.0;
  private zoom = 1;
  private panX = 0;
  private panY = 0;

  private dragGroupId: number | null = null;
  private dragPointerId: number | null = null;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private isPanning = false;
  private oneFingerPanEnabled = false;
  private panPointerId: number | null = null;
  private activePointers = new Map<number, { x: number; y: number }>();
  private lastPinchDist = 0;
  private lastPinchMidX = 0;
  private lastPinchMidY = 0;
  private waitAllPointersUp = false;

  private rafId = 0;
  private startTime = 0;
  private inputLocked = false;
  private solved = false;
  private solvedPanelReserve = 0;
  private solvedPanelBottomReserve = 0;
  private boardDirty = true;
  private lastIdleDrawMs = 0;
  private lastRenderedFrame: CanvasImageSource | null = null;
  private flashActiveUntil = 0;
  private wasFlashing = false;
  private destroyed = false;
  private resizeObserver: ResizeObserver;

  constructor(
    canvas: HTMLCanvasElement,
    puzzle: PuzzleRecord,
    mediaSrc: string,
    callbacks: JigsawCallbacks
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
    this.bgLayerCanvas = document.createElement('canvas');
    this.bgLayerCtx = this.bgLayerCanvas.getContext('2d');
    this.dragLayerCanvas = document.createElement('canvas');
    this.dragLayerCtx = this.dragLayerCanvas.getContext('2d');

    if (typeof window !== 'undefined' && window.matchMedia) {
      this.colorSchemeMedia = window.matchMedia('(prefers-color-scheme: light)');
      this.isLightTheme = this.colorSchemeMedia.matches;
      this.colorSchemeMedia.addEventListener?.('change', this.onColorSchemeChange);
    }

    // 24 pieces (6x4 / 4x6) or 48 pieces (8x6 / 6x8)
    const is48 = puzzle.pieceCount === 48;
    if (puzzle.width >= puzzle.height) {
      this.cols = is48 ? 8 : 6;
      this.rows = is48 ? 6 : 4;
    } else {
      this.cols = is48 ? 6 : 4;
      this.rows = is48 ? 8 : 6;
    }

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(this.canvas.parentElement ?? this.canvas);

    this.bindPointerEvents();
    this.initMediaAndBoard();
  }

  public setShowGhost(enabled: boolean): void {
    this.showGhost = enabled;
    this.boardDirty = true;
    this.callbacks.onPreviewChange?.(enabled);
  }

  public getCurrentMediaSource(): CanvasImageSource | null {
    return (
      this.getMediaSource() ??
      (this.lastFrameW > 0 && this.lastFrameH > 0 ? this.frameCanvas : this.lastDrawnMedia)
    );
  }

  public setSoundEnabled(enabled: boolean): void {
    this.soundEnabled = enabled;
  }

  public setOneFingerPanEnabled(enabled: boolean): void {
    this.oneFingerPanEnabled = enabled;
  }

  /** Reserves space on the right (desktop/landscape) or bottom (portrait mobile) when the victory panel is docked */
  public setSolvedPanelReserve(rightPx: number, bottomPx = 0): void {
    const nextRight = Math.max(0, rightPx);
    const nextBottom = Math.max(0, bottomPx);
    if (
      this.solvedPanelReserve !== nextRight ||
      this.solvedPanelBottomReserve !== nextBottom
    ) {
      this.solvedPanelReserve = nextRight;
      this.solvedPanelBottomReserve = nextBottom;
      if (this.solved) {
        this.zoom = 1;
        this.panX = 0;
        this.panY = 0;
      }
      this.boardDirty = true;
    }
  }

  public getElapsedMs(): number {
    if (!this.startTime) return 0;
    return Math.max(0, performance.now() - this.startTime);
  }

  /** Unlocks piece dragging and starts the puzzle stopwatch (called after 3-2-1 countdown) */
  public beginPlay(): void {
    if (this.solved) return;
    this.inputLocked = false;
    this.startTime = performance.now();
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
      // Ignore audio errors
    }
  }

  /** Moves single/unmerged pieces neatly around the edges of the playfield */
  public tidyLoosePieces(): void {
    if (this.solved) return;
    const counts = new Map<number, number>();
    for (const p of this.pieces) {
      counts.set(p.groupId, (counts.get(p.groupId) ?? 0) + 1);
    }

    const loose = this.pieces.filter((p) => (counts.get(p.groupId) ?? 0) === 1);
    const pad = 16;

    loose.forEach((piece, idx) => {
      const side = idx % 4;
      const ratio = (idx + 0.5) / Math.max(1, loose.length);
      const maxLeft = Math.max(pad, this.boardW - piece.bbox.w - pad);
      const maxTop = Math.max(pad, this.boardH - piece.bbox.h - pad);

      let targetLeft = pad;
      let targetTop = pad;
      if (side === 0) {
        targetLeft = pad + ratio * (maxLeft - pad);
        targetTop = pad;
      } else if (side === 1) {
        targetLeft = maxLeft;
        targetTop = pad + ratio * (maxTop - pad);
      } else if (side === 2) {
        targetLeft = pad + ratio * (maxLeft - pad);
        targetTop = maxTop;
      } else {
        targetLeft = pad;
        targetTop = pad + ratio * (maxTop - pad);
      }

      piece.offsetX = targetLeft - piece.bbox.x;
      piece.offsetY = targetTop - piece.bbox.y;
      piece.zOrder = ++this.nextZ;
    });
    this.sortDirty = true;
    this.boardDirty = true;
  }

  public destroy(): void {
    this.destroyed = true;
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.unbindPointerEvents();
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
    this.bgLayerCanvas.width = 0;
    this.bgLayerCanvas.height = 0;
    this.bgLayerValid = false;
    this.dragLayerCanvas.width = 0;
    this.dragLayerCanvas.height = 0;
    this.lastFrameSource = null;
    this.lastDrawnMedia = null;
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
      this.callbacks.onReady?.();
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
    // Sync puzzle aspect ratio if decoded GIF differs significantly from placeholder dimensions
    const first = frames[0].canvas;
    if (first.width > 0 && first.height > 0) {
      const wasLandscape = this.puzzle.width >= this.puzzle.height;
      const nowLandscape = first.width >= first.height;
      this.puzzle.width = first.width;
      this.puzzle.height = first.height;
      if (wasLandscape !== nowLandscape) {
        const is48 = this.puzzle.pieceCount === 48;
        this.cols = nowLandscape ? (is48 ? 8 : 6) : is48 ? 6 : 4;
        this.rows = nowLandscape ? (is48 ? 6 : 4) : is48 ? 8 : 6;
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

      // Prefer pure-JS GIF87a/GIF89a decoder for GIFs to avoid mobile WebView ImageDecoder/VideoFrame BGRA/tearing bugs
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
          // Fall through to ImageDecoder
        }
      }

      if (this.destroyed) return;

      const mime = isGifBytes
        ? 'image/gif'
        : this.getAnimatedMime(url, detectedContentType);

      if (mime && ImageDecoderCtor) {
        const supported = await ImageDecoderCtor.isTypeSupported(mime);
        if (supported && !this.destroyed) {
          // Pass a copy of the buffer in case ImageDecoder detaches/transfers it, keeping fetchedBuffer for pure-JS fallback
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
        // Ignore close error
      }
      decoder = null;
    }

    if (this.destroyed) return;

    // Pure-JS GIF87a/GIF89a fallback (e.g. older iOS Safari/WebViews without ImageDecoder)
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
      const srcW = Math.max(1, img.naturalWidth || this.puzzle.width || 420);
      const srcH = Math.max(1, img.naturalHeight || this.puzzle.height || 315);
      const scale = Math.min(1, 720 / Math.max(srcW, srcH));
      const w = Math.max(1, Math.round(srcW * scale));
      const h = Math.max(1, Math.round(srcH * scale));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      c.getContext('2d', { willReadFrequently: true })?.drawImage(img, 0, 0, w, h);
      this.finishWithDecodedFrames([{ canvas: c, durationMs: 1000 }]);
    };
    img.onerror = () => {
      if (isObjectUrl) URL.revokeObjectURL(url);
      if (!this.destroyed) {
        if (isObjectUrl && networkFallbackUrl) {
          this.initStaticImageFallback(networkFallbackUrl, false);
          return;
        }
        this.initVideoMedia(true);
      }
    };
    img.src = url;
  }

  private initVideoMedia(finalAttempt = false): void {
    const video = document.createElement('video');
    video.crossOrigin = 'anonymous';
    video.loop = true;
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.disableRemotePlayback = true;
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');
    video.preload = 'auto';
    video.src = this.mediaSrc;
    this.video = video;

    const onLoaded = () => {
      if (this.destroyed) return;
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        const wasLandscape = this.puzzle.width >= this.puzzle.height;
        const nowLandscape = video.videoWidth >= video.videoHeight;
        this.puzzle.width = video.videoWidth;
        this.puzzle.height = video.videoHeight;
        if (wasLandscape !== nowLandscape) {
          const is48 = this.puzzle.pieceCount === 48;
          this.cols = nowLandscape ? (is48 ? 8 : 6) : is48 ? 6 : 4;
          this.rows = nowLandscape ? (is48 ? 6 : 4) : is48 ? 8 : 6;
        }
      }
      video.play().catch(() => {
        // Retry on first pointer interaction if autoplay is blocked
      });
      this.setupBoard(true);
      this.startLoop();
      this.callbacks.onReady?.();
    };

    video.addEventListener('loadeddata', onLoaded, { once: true });
    video.addEventListener(
      'error',
      () => {
        if (this.destroyed) return;
        if (!finalAttempt && !this.isVideoUrl(this.mediaSrc)) {
          this.initStaticImageFallback(this.mediaSrc);
          return;
        }
        this.callbacks.onError?.('Could not load the animated GIF media.');
      },
      { once: true }
    );
  }

  private handleResize(): void {
    if (this.destroyed || this.pieces.length === 0) return;

    const prevBoardW = this.boardW || 1;
    const prevBoardH = this.boardH || 1;

    // Remember each group's visual center normalized to the previous board size
    const groupCenters = new Map<number, { nx: number; ny: number }>();
    const groupLists = new Map<number, JigsawPiece[]>();
    for (const p of this.pieces) {
      const list = groupLists.get(p.groupId) ?? [];
      list.push(p);
      groupLists.set(p.groupId, list);
    }

    for (const [gid, list] of groupLists.entries()) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const p of list) {
        minX = Math.min(minX, p.offsetX + p.bbox.x);
        minY = Math.min(minY, p.offsetY + p.bbox.y);
        maxX = Math.max(maxX, p.offsetX + p.bbox.x + p.bbox.w);
        maxY = Math.max(maxY, p.offsetY + p.bbox.y + p.bbox.h);
      }
      groupCenters.set(gid, {
        nx: ((minX + maxX) * 0.5) / prevBoardW,
        ny: ((minY + maxY) * 0.5) / prevBoardH,
      });
    }

    this.measureBoard();

    // Regenerate identical deterministic organic shapes at the new puzzle dimensions
    const geo = generateOrganicPuzzle(
      this.puzzleW,
      this.puzzleH,
      this.cols,
      this.rows,
      createRng(this.puzzle.seed)
    );
    this.avgCellSize = geo.avgCellSize;

    const geoById = new Map<number, OrganicPieceGeometry>();
    for (const gp of geo.pieces) {
      geoById.set(gp.id, gp);
    }

    for (const p of this.pieces) {
      const gp = geoById.get(p.id);
      if (gp) {
        p.path = gp.path;
        p.bbox = gp.bbox;
      }
    }

    // Re-position every group cleanly around its proportional center
    for (const [gid, list] of groupLists.entries()) {
      if (this.solved) {
        for (const p of list) {
          p.offsetX = this.guideX;
          p.offsetY = this.guideY;
        }
        continue;
      }

      const target = groupCenters.get(gid) ?? { nx: 0.5, ny: 0.5 };
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const p of list) {
        minX = Math.min(minX, p.bbox.x);
        minY = Math.min(minY, p.bbox.y);
        maxX = Math.max(maxX, p.bbox.x + p.bbox.w);
        maxY = Math.max(maxY, p.bbox.y + p.bbox.h);
      }
      const groupCenterLocalX = (minX + maxX) * 0.5;
      const groupCenterLocalY = (minY + maxY) * 0.5;
      const newOffsetX = target.nx * this.boardW - groupCenterLocalX;
      const newOffsetY = target.ny * this.boardH - groupCenterLocalY;

      for (const p of list) {
        p.offsetX = newOffsetX;
        p.offsetY = newOffsetY;
      }
      this.clampGroupToBoard(list);
    }
    if (this.solved) {
      this.zoom = 1;
      this.panX = 0;
      this.panY = 0;
    } else {
      this.clampPan();
    }
    this.bgLayerValid = false;
    this.boardDirty = true;
  }

  private measureBoard(): void {
    const parent = this.canvas.parentElement ?? this.canvas;
    const rect = parent.getBoundingClientRect();
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.boardW = Math.max(320, rect.width);
    this.boardH = Math.max(320, rect.height);

    this.canvas.width = Math.round(this.boardW * this.dpr);
    this.canvas.height = Math.round(this.boardH * this.dpr);
    this.canvas.style.width = `${this.boardW}px`;
    this.canvas.style.height = `${this.boardH}px`;
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    // On portrait mobile screens, let horizontal/square puzzles use up to 88% of width
    // (plenty of vertical space remains above/below for loose pieces); keep ~65% on desktop.
    const isPortrait = this.boardW < this.boardH;
    const isCompactLandscape = !isPortrait && this.boardH < 500;
    const maxW = this.boardW * (isPortrait ? 0.88 : isCompactLandscape ? 0.72 : 0.65);
    const maxH = this.boardH * (isPortrait ? 0.58 : isCompactLandscape ? 0.72 : 0.65);
    const aspect = this.puzzle.width / this.puzzle.height;

    if (maxW / maxH > aspect) {
      this.puzzleH = maxH;
      this.puzzleW = maxH * aspect;
    } else {
      this.puzzleW = maxW;
      this.puzzleH = maxW / aspect;
    }

    this.guideX = (this.boardW - this.puzzleW) / 2;
    this.guideY = (this.boardH - this.puzzleH) / 2;
  }

  private setupBoard(scatter: boolean): void {
    this.measureBoard();

    // Use the puzzle seed for deterministic organic shapes
    const shapeRng = createRng(this.puzzle.seed);
    const geo = generateOrganicPuzzle(
      this.puzzleW,
      this.puzzleH,
      this.cols,
      this.rows,
      shapeRng
    );
    this.avgCellSize = geo.avgCellSize;

    this.pieces = geo.pieces.map((gp) => ({
      id: gp.id,
      row: gp.row,
      col: gp.col,
      groupId: gp.id,
      path: gp.path,
      bbox: gp.bbox,
      neighborIds: gp.sides.map((s) => s.neighborId).filter((id) => id >= 0),
      offsetX: this.guideX,
      offsetY: this.guideY,
      zOrder: gp.id + 1,
      flashUntil: 0,
    }));

    this.nextZ = this.pieces.length + 1;
    this.sortDirty = true;
    this.bgLayerValid = false;
    this.boardDirty = true;

    if (this.callbacks.startSolved) {
      this.solved = true;
      for (const p of this.pieces) {
        p.groupId = 0;
        p.offsetX = this.guideX;
        p.offsetY = this.guideY;
      }
      this.reportProgress();
      return;
    }

    if (scatter) {
      // Separate seeded RNG stream for initial scatter so shapes stay identical on resize
      this.scatterPieces(createRng((this.puzzle.seed ^ 0x9e3779b9) >>> 0));
    }

    if (this.callbacks.waitForStart) {
      this.inputLocked = true;
      this.startTime = 0;
    } else {
      this.inputLocked = false;
      this.startTime = performance.now();
    }
    this.reportProgress();
  }

  private scatterPieces(rng: () => number): void {
    const pad = 16;

    const indices = this.pieces.map((_, i) => i);
    for (let i = indices.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }

    for (let k = 0; k < indices.length; k++) {
      const p = this.pieces[indices[k]];
      const maxLeft = Math.max(pad + 1, this.boardW - p.bbox.w - pad);
      const maxTop = Math.max(pad + 1, this.boardH - p.bbox.h - pad);
      const targetLeft = pad + rng() * (maxLeft - pad);
      const targetTop = pad + rng() * (maxTop - pad);
      p.offsetX = targetLeft - p.bbox.x;
      p.offsetY = targetTop - p.bbox.y;
      p.zOrder = k + 1;
    }
    this.nextZ = indices.length + 1;
    this.sortDirty = true;
  }

  private onTouchPrevent = (e: TouchEvent): void => {
    if (e.cancelable) e.preventDefault();
    if (this.video && this.video.paused) {
      this.video.play().catch(() => {});
    }
  };

  private onAppResume = (): void => {
    if (this.destroyed || document.visibilityState === 'hidden') return;

    // Re-initialize canvas transform/backing store (mobile WebViews can purge it in background)
    this.handleResize();

    // Resume or reload the animated GIF video stream paused by iOS/Android
    if (this.video) {
      if (this.video.readyState < 2) {
        try {
          this.video.load();
        } catch {
          // Ignore
        }
      }
      this.video.play().catch(() => {});
    }

    // Restart requestAnimationFrame loop in case the mobile OS suspended it
    cancelAnimationFrame(this.rafId);
    this.startLoop();
  };

  private onContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
  };

  private bindPointerEvents(): void {
    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.canvas.addEventListener('contextmenu', this.onContextMenu);
    this.canvas.addEventListener('wheel', this.onWheel, { passive: false });
    this.canvas.addEventListener('touchstart', this.onTouchPrevent, { passive: false });
    this.canvas.addEventListener('touchmove', this.onTouchPrevent, { passive: false });
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointercancel', this.onPointerUp);
    document.addEventListener('visibilitychange', this.onAppResume);
    window.addEventListener('focus', this.onAppResume);
    window.addEventListener('pageshow', this.onAppResume);
  }

  private unbindPointerEvents(): void {
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('contextmenu', this.onContextMenu);
    this.canvas.removeEventListener('wheel', this.onWheel);
    this.canvas.removeEventListener('touchstart', this.onTouchPrevent);
    this.canvas.removeEventListener('touchmove', this.onTouchPrevent);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('pointercancel', this.onPointerUp);
    document.removeEventListener('visibilitychange', this.onAppResume);
    window.removeEventListener('focus', this.onAppResume);
    window.removeEventListener('pageshow', this.onAppResume);
  }

  private getCanvasPoint(e: PointerEvent): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
  }

  private screenToWorld(sx: number, sy: number): { x: number; y: number } {
    return {
      x: (sx - this.panX) / this.zoom,
      y: (sy - this.panY) / this.zoom,
    };
  }

  private clampPan(): void {
    if (this.boardW <= 0 || this.boardH <= 0) return;
    const scaledW = this.boardW * this.zoom;
    const scaledH = this.boardH * this.zoom;
    const marginX = this.boardW * 0.18;
    const marginY = this.boardH * 0.18;

    const minPanX = Math.min(0, this.boardW - scaledW) - marginX;
    const maxPanX = Math.max(0, this.boardW - scaledW) + marginX;
    const minPanY = Math.min(0, this.boardH - scaledH) - marginY;
    const maxPanY = Math.max(0, this.boardH - scaledH) + marginY;

    this.panX = Math.max(minPanX, Math.min(maxPanX, this.panX));
    this.panY = Math.max(minPanY, Math.min(maxPanY, this.panY));
  }

  private zoomAtScreenPoint(nextZoom: number, sx: number, sy: number): void {
    const clamped = Math.max(
      ClassicGifJigsaw.MIN_ZOOM,
      Math.min(ClassicGifJigsaw.MAX_ZOOM, nextZoom)
    );
    if (Math.abs(clamped - this.zoom) < 0.0005) return;

    const worldX = (sx - this.panX) / this.zoom;
    const worldY = (sy - this.panY) / this.zoom;
    this.zoom = clamped;
    this.panX = sx - worldX * this.zoom;
    this.panY = sy - worldY * this.zoom;

    // Snap cleanly back to centered 1.0x when zooming back near default
    if (
      Math.abs(this.zoom - 1) < 0.025 &&
      Math.abs(this.panX) < 18 &&
      Math.abs(this.panY) < 18
    ) {
      this.zoom = 1;
      this.panX = 0;
      this.panY = 0;
    } else {
      this.clampPan();
    }

    this.bgLayerValid = false;
    this.boardDirty = true;
    if (this.dragGroupId !== null) {
      this.prepareDragLayers(this.dragGroupId);
    }
  }

  private onWheel = (e: WheelEvent): void => {
    if (this.inputLocked || this.showGhost) return;
    if (e.cancelable) e.preventDefault();

    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= 16;
    else if (e.deltaMode === 2) dy *= 400;

    const factor = Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0014));
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    this.zoomAtScreenPoint(this.zoom * factor, sx, sy);
  };

  private onPointerDown = (e: PointerEvent): void => {
    if (this.inputLocked) return;

    // Clicking anywhere while Preview overlay is open closes Preview cleanly
    if (this.showGhost) {
      this.setShowGhost(false);
      return;
    }

    if (this.video && this.video.paused) {
      this.video.play().catch(() => {});
    }

    const screenPt = this.getCanvasPoint(e);
    this.activePointers.set(e.pointerId, screenPt);

    // 2-finger pinch-to-zoom & pan on mobile
    if (this.activePointers.size === 2) {
      if (this.dragGroupId !== null) {
        this.finishActiveDrag();
      }
      this.isPanning = false;
      this.panPointerId = null;
      this.waitAllPointersUp = true;

      const pts = [...this.activePointers.values()];
      this.lastPinchMidX = (pts[0].x + pts[1].x) * 0.5;
      this.lastPinchMidY = (pts[0].y + pts[1].y) * 0.5;
      this.lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      return;
    }

    if (this.waitAllPointersUp || this.activePointers.size > 1 || this.dragPointerId !== null) {
      return;
    }

    // Holding right or middle mouse button anywhere on the board pans the camera
    if (e.button === 2 || e.button === 1 || this.solved) {
      this.isPanning = true;
      this.panPointerId = e.pointerId;
      this.lastPointerX = screenPt.x;
      this.lastPointerY = screenPt.y;
      this.canvas.style.cursor = 'grabbing';
      try {
        this.canvas.setPointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
      return;
    }

    const { x, y } = this.screenToWorld(screenPt.x, screenPt.y);
    if (this.sortDirty || this.sortedPieces.length !== this.pieces.length) {
      this.sortedPieces = [...this.pieces].sort((a, b) => a.zOrder - b.zOrder);
      this.sortDirty = false;
    }

    let hitPiece = false;
    for (let i = this.sortedPieces.length - 1; i >= 0; i--) {
      const piece = this.sortedPieces[i];
      const localX = x - piece.offsetX;
      const localY = y - piece.offsetY;

      if (
        localX < piece.bbox.x - 4 ||
        localX > piece.bbox.x + piece.bbox.w + 4 ||
        localY < piece.bbox.y - 4 ||
        localY > piece.bbox.y + piece.bbox.h + 4
      ) {
        continue;
      }

      // Note: ctx.isPointInPath operates in canvas backing-store pixels (scaled by dpr)
      if (this.ctx.isPointInPath(piece.path, localX * this.dpr, localY * this.dpr)) {
        hitPiece = true;
        this.dragGroupId = piece.groupId;
        this.dragPointerId = e.pointerId;
        this.lastPointerX = screenPt.x;
        this.lastPointerY = screenPt.y;

        const newZ = ++this.nextZ;
        for (const p of this.pieces) {
          if (p.groupId === this.dragGroupId) {
            p.zOrder = newZ;
          }
        }
        this.sortDirty = true;
        this.boardDirty = true;
        this.dragDeltaX = 0;
        this.dragDeltaY = 0;
        this.dragPauseStartMs = performance.now();
        this.prepareDragLayers(this.dragGroupId);

        try {
          this.canvas.setPointerCapture(e.pointerId);
        } catch {
          // Ignore
        }
        this.canvas.style.cursor = 'grabbing';
        break;
      }
    }

    // Holding/dragging empty screen with mouse pans the board; on touch, allow 1-finger pan only if enabled
    if (!hitPiece && (e.pointerType !== 'touch' || this.oneFingerPanEnabled)) {
      this.isPanning = true;
      this.panPointerId = e.pointerId;
      this.lastPointerX = screenPt.x;
      this.lastPointerY = screenPt.y;
      this.canvas.style.cursor = 'grabbing';
      try {
        this.canvas.setPointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
    }
  };

  private onPointerMove = (e: PointerEvent): void => {
    const screenPt = this.getCanvasPoint(e);
    if (this.activePointers.has(e.pointerId)) {
      this.activePointers.set(e.pointerId, screenPt);
    }

    if (this.activePointers.size === 2) {
      const pts = [...this.activePointers.values()];
      const midX = (pts[0].x + pts[1].x) * 0.5;
      const midY = (pts[0].y + pts[1].y) * 0.5;
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);

      const panDx = midX - this.lastPinchMidX;
      const panDy = midY - this.lastPinchMidY;
      if (panDx !== 0 || panDy !== 0) {
        this.panX += panDx;
        this.panY += panDy;
        this.clampPan();
        this.bgLayerValid = false;
        this.boardDirty = true;
      }

      if (this.lastPinchDist > 4 && dist > 4) {
        this.zoomAtScreenPoint(this.zoom * (dist / this.lastPinchDist), midX, midY);
      }

      this.lastPinchMidX = midX;
      this.lastPinchMidY = midY;
      this.lastPinchDist = dist;
      return;
    }

    if (this.isPanning && e.pointerId === this.panPointerId) {
      this.panX += screenPt.x - this.lastPointerX;
      this.panY += screenPt.y - this.lastPointerY;
      this.lastPointerX = screenPt.x;
      this.lastPointerY = screenPt.y;
      this.clampPan();
      this.bgLayerValid = false;
      this.boardDirty = true;
      return;
    }

    if (this.dragGroupId === null || e.pointerId !== this.dragPointerId) return;
    const dx = (screenPt.x - this.lastPointerX) / this.zoom;
    const dy = (screenPt.y - this.lastPointerY) / this.zoom;
    this.lastPointerX = screenPt.x;
    this.lastPointerY = screenPt.y;
    this.dragDeltaX += dx;
    this.dragDeltaY += dy;

    for (const p of this.pieces) {
      if (p.groupId === this.dragGroupId) {
        p.offsetX += dx;
        p.offsetY += dy;
      }
    }
  };

  private finishActiveDrag(): void {
    if (this.dragGroupId === null) return;

    const droppedGroupId = this.dragGroupId;
    this.dragGroupId = null;
    this.dragPointerId = null;
    this.canvas.style.cursor = 'grab';

    // Resume animated GIF/WebP cleanly from the exact paused frame
    if (this.dragPauseStartMs > 0) {
      const pausedMs = Math.max(0, performance.now() - this.dragPauseStartMs);
      if (this.animatedStartMs > 0) {
        this.animatedStartMs += pausedMs;
      }
      this.dragPauseStartMs = 0;
    }
    this.bgLayerValid = false;
    this.boardDirty = true;
    this.dragLayerCanvas.width = 0;
    this.dragLayerCanvas.height = 0;
    this.dragDeltaX = 0;
    this.dragDeltaY = 0;

    const snapped = this.trySnapGroup(droppedGroupId);
    const groupPieces = this.pieces.filter((p) => p.groupId === droppedGroupId);
    this.clampGroupToBoard(groupPieces);

    if (snapped) {
      this.playSnapSound();
      this.reportProgress();
      this.checkSolved();
    }
  }

  private onPointerUp = (e: PointerEvent): void => {
    this.activePointers.delete(e.pointerId);
    if (this.activePointers.size < 2) {
      this.lastPinchDist = 0;
    }
    if (this.activePointers.size === 0) {
      this.waitAllPointersUp = false;
    }

    if (this.isPanning && e.pointerId === this.panPointerId) {
      this.isPanning = false;
      this.panPointerId = null;
      this.canvas.style.cursor = 'grab';
    }

    if (this.dragGroupId === null || e.pointerId !== this.dragPointerId) return;
    this.finishActiveDrag();
  };

  /**
   * Classic jigsaw snapping: adjacent pieces fit together whenever their
   * (offsetX, offsetY) board-origin translations are within the snap threshold.
   */
  private trySnapGroup(activeGroupId: number): boolean {
    const isMobileSnap =
      (typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches) ||
      this.boardW <= 768;
    const threshold = this.avgCellSize * (isMobileSnap ? 0.56 : 0.28);
    const byId = new Map<number, JigsawPiece>();
    for (const p of this.pieces) {
      byId.set(p.id, p);
    }

    let snappedAny = false;
    let mergedInPass = true;

    while (mergedInPass) {
      mergedInPass = false;
      const activePieces = this.pieces.filter((p) => p.groupId === activeGroupId);

      outer: for (const piece of activePieces) {
        for (const nId of piece.neighborIds) {
          const neighbor = byId.get(nId);
          if (!neighbor || neighbor.groupId === activeGroupId) continue;

          const dist = Math.hypot(
            piece.offsetX - neighbor.offsetX,
            piece.offsetY - neighbor.offsetY
          );

          if (dist <= threshold) {
            const shiftX = neighbor.offsetX - piece.offsetX;
            const shiftY = neighbor.offsetY - piece.offsetY;
            const targetGroupId = neighbor.groupId;
            const flashUntil = performance.now() + 260;
            this.flashActiveUntil = flashUntil;

            for (const p of this.pieces) {
              if (p.groupId === activeGroupId) {
                p.offsetX += shiftX;
                p.offsetY += shiftY;
                p.flashUntil = flashUntil;
              } else if (p.groupId === targetGroupId) {
                p.groupId = activeGroupId;
                p.flashUntil = flashUntil;
              }
            }

            snappedAny = true;
            mergedInPass = true;
            break outer;
          }
        }
      }
    }

    return snappedAny;
  }

  private clampGroupToBoard(group: JigsawPiece[]): void {
    if (group.length === 0) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const p of group) {
      minX = Math.min(minX, p.offsetX + p.bbox.x);
      minY = Math.min(minY, p.offsetY + p.bbox.y);
      maxX = Math.max(maxX, p.offsetX + p.bbox.x + p.bbox.w);
      maxY = Math.max(maxY, p.offsetY + p.bbox.y + p.bbox.h);
    }

    const margin = 12 / Math.max(0.5, this.zoom);
    const boundLeft = Math.min(0, -this.panX / this.zoom) + margin;
    const boundRight = Math.max(this.boardW, (this.boardW - this.panX) / this.zoom) - margin;
    const boundTop = Math.min(0, -this.panY / this.zoom) + margin;
    const boundBottom = Math.max(this.boardH, (this.boardH - this.panY) / this.zoom) - margin;

    let dx = 0;
    let dy = 0;

    if (minX < boundLeft) dx = boundLeft - minX;
    else if (maxX > boundRight) dx = boundRight - maxX;

    if (minY < boundTop) dy = boundTop - minY;
    else if (maxY > boundBottom) dy = boundBottom - maxY;

    if (dx !== 0 || dy !== 0) {
      for (const p of group) {
        p.offsetX += dx;
        p.offsetY += dy;
      }
    }
  }

  private reportProgress(): void {
    const counts = new Map<number, number>();
    for (const p of this.pieces) {
      counts.set(p.groupId, (counts.get(p.groupId) ?? 0) + 1);
    }
    let largestGroup = 0;
    for (const c of counts.values()) {
      if (c > largestGroup) largestGroup = c;
    }
    this.callbacks.onProgress(largestGroup, this.pieces.length, counts.size);
  }

  private checkSolved(): void {
    const firstGroup = this.pieces[0]?.groupId;
    if (this.pieces.every((p) => p.groupId === firstGroup)) {
      this.solved = true;
      this.zoom = 1;
      this.panX = 0;
      this.panY = 0;
      this.boardDirty = true;
      const elapsedMs = this.getElapsedMs();

      for (const p of this.pieces) {
        p.offsetX = this.guideX;
        p.offsetY = this.guideY;
      }

      this.playWinSound();
      this.callbacks.onSolved(elapsedMs);
    }
  }

  private playSnapSound(): void {
    const audio = this.ensureAudioContext();
    if (!audio) return;
    try {
      const now = audio.currentTime;
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.exponentialRampToValueAtTime(780, now + 0.06);
      gain.gain.setValueAtTime(0.14, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.09);
      osc.connect(gain);
      gain.connect(audio.destination);
      osc.start(now);
      osc.stop(now + 0.09);
    } catch {
      // Ignore audio errors
    }
  }

  private playWinSound(): void {
    const audio = this.ensureAudioContext();
    if (!audio) return;
    try {
      const notes = [523.25, 659.25, 783.99, 1046.5];
      notes.forEach((freq, idx) => {
        const now = audio.currentTime + idx * 0.08;
        const osc = audio.createOscillator();
        const gain = audio.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now);
        gain.gain.setValueAtTime(0.12, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.25);
        osc.connect(gain);
        gain.connect(audio.destination);
        osc.start(now);
        osc.stop(now + 0.25);
      });
    } catch {
      // Ignore audio errors
    }
  }

  private startLoop(): void {
    const render = (now: number) => {
      if (this.destroyed) return;
      if (!document.hidden) {
        this.draw(now);
      }
      this.rafId = requestAnimationFrame(render);
    };
    this.rafId = requestAnimationFrame(render);
  }

  private drawSinglePiece(
    ctx: CanvasRenderingContext2D,
    piece: JigsawPiece,
    pieceMedia: CanvasImageSource | null,
    isDragged: boolean,
    now: number
  ): void {
    ctx.save();
    ctx.translate(piece.offsetX, piece.offsetY);

    // Fast blur-free drop shadow (much smoother than per-piece shadowBlur on mobile GPUs)
    ctx.save();
    ctx.translate(isDragged ? 3 : 1, isDragged ? 6 : 2);
    ctx.fillStyle = isDragged ? 'rgba(0, 0, 0, 0.36)' : 'rgba(0, 0, 0, 0.24)';
    ctx.fill(piece.path);
    ctx.restore();

    // Clip to the organic piece path and blit only the sub-rectangle covering piece.bbox
    ctx.save();
    ctx.clip(piece.path);
    if (pieceMedia && this.puzzleW > 0 && this.puzzleH > 0) {
      if (pieceMedia === this.frameCanvas && this.lastFrameW > 0 && this.lastFrameH > 0) {
        const pad = 2;
        const sx = Math.max(0, Math.floor(piece.bbox.x - pad));
        const sy = Math.max(0, Math.floor(piece.bbox.y - pad));
        const sw = Math.min(this.lastFrameW - sx, Math.ceil(piece.bbox.w + pad * 2));
        const sh = Math.min(this.lastFrameH - sy, Math.ceil(piece.bbox.h + pad * 2));
        if (sw > 0 && sh > 0) {
          ctx.drawImage(pieceMedia, sx, sy, sw, sh, sx, sy, sw, sh);
        }
      } else {
        ctx.drawImage(pieceMedia, 0, 0, this.puzzleW, this.puzzleH);
      }
    } else {
      ctx.fillStyle = '#2b2d31';
      ctx.fill(piece.path);
    }
    ctx.restore();

    // Subtle bevel highlight & outer edge stroke
    if (now < piece.flashUntil) {
      ctx.strokeStyle = '#57f287';
      ctx.lineWidth = 2.5;
    } else {
      ctx.strokeStyle = isDragged ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.38)';
      ctx.lineWidth = isDragged ? 1.8 : 1.15;
    }
    ctx.stroke(piece.path);

    ctx.restore();
  }

  private ensureScaledFrame(media: CanvasImageSource | null): CanvasImageSource | null {
    if (!media || !this.frameCtx || this.puzzleW <= 0 || this.puzzleH <= 0) {
      return media;
    }
    const targetW = Math.max(1, Math.round(this.puzzleW));
    const targetH = Math.max(1, Math.round(this.puzzleH));
    const resized = this.lastFrameW !== targetW || this.lastFrameH !== targetH;
    if (resized) {
      this.frameCanvas.width = targetW;
      this.frameCanvas.height = targetH;
      this.lastFrameW = targetW;
      this.lastFrameH = targetH;
    }
    const isStaticFrameCanvas = this.animatedFrames.length > 0;
    if (resized || !isStaticFrameCanvas || this.lastFrameSource !== media) {
      this.frameCtx.clearRect(0, 0, targetW, targetH);
      this.frameCtx.drawImage(media, 0, 0, targetW, targetH);
      this.lastFrameSource = media;
    }
    return this.frameCanvas;
  }

  private prepareDragLayers(dragGroupId: number): void {
    this.bgLayerValid = false;
    if (
      !this.bgLayerCtx ||
      !this.dragLayerCtx ||
      this.boardW <= 0 ||
      this.boardH <= 0
    ) {
      return;
    }

    const media = this.lastDrawnMedia ?? this.getMediaSource();
    const pieceMedia = this.ensureScaledFrame(media);
    const now = performance.now();

    if (this.sortDirty || this.sortedPieces.length !== this.pieces.length) {
      this.sortedPieces = [...this.pieces].sort((a, b) => a.zOrder - b.zOrder);
      this.sortDirty = false;
    }

    // 1. Pre-render all static (non-dragged) pieces into bgLayerCanvas
    const bgW = Math.max(1, Math.round(this.boardW * this.dpr));
    const bgH = Math.max(1, Math.round(this.boardH * this.dpr));
    if (this.bgLayerCanvas.width !== bgW || this.bgLayerCanvas.height !== bgH) {
      this.bgLayerCanvas.width = bgW;
      this.bgLayerCanvas.height = bgH;
    }
    const bctx = this.bgLayerCtx;
    bctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    bctx.fillStyle = this.isLightTheme ? '#f2f3f5' : '#1e1f22';
    bctx.fillRect(0, 0, this.boardW, this.boardH);

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const draggedPieces: JigsawPiece[] = [];

    bctx.save();
    bctx.translate(this.panX, this.panY);
    bctx.scale(this.zoom, this.zoom);
    for (const piece of this.sortedPieces) {
      if (piece.groupId === dragGroupId) {
        draggedPieces.push(piece);
        minX = Math.min(minX, piece.offsetX + piece.bbox.x);
        minY = Math.min(minY, piece.offsetY + piece.bbox.y);
        maxX = Math.max(maxX, piece.offsetX + piece.bbox.x + piece.bbox.w);
        maxY = Math.max(maxY, piece.offsetY + piece.bbox.y + piece.bbox.h);
      } else {
        this.drawSinglePiece(bctx, piece, pieceMedia, false, now);
      }
    }
    bctx.restore();

    if (draggedPieces.length === 0 || !Number.isFinite(minX)) {
      return;
    }

    // 2. Pre-render the dragged group tightly (with padding for offset shadow & stroke)
    const pad = 12;
    const originX = Math.floor(minX - pad);
    const originY = Math.floor(minY - pad);
    const boxW = Math.max(1, Math.ceil(maxX - minX + pad * 2));
    const boxH = Math.max(1, Math.ceil(maxY - minY + pad * 2));
    this.dragLayerOriginX = originX;
    this.dragLayerOriginY = originY;
    this.dragLayerW = boxW;
    this.dragLayerH = boxH;

    const dragScale = Math.min(4, this.dpr * Math.max(1, this.zoom));
    this.dragLayerCanvas.width = Math.max(1, Math.round(boxW * dragScale));
    this.dragLayerCanvas.height = Math.max(1, Math.round(boxH * dragScale));
    const dctx = this.dragLayerCtx;
    dctx.setTransform(dragScale, 0, 0, dragScale, 0, 0);
    dctx.clearRect(0, 0, boxW, boxH);
    dctx.translate(-originX, -originY);

    for (const piece of draggedPieces) {
      this.drawSinglePiece(dctx, piece, pieceMedia, true, now);
    }

    this.bgLayerValid = true;
  }

  private getMediaSource(): CanvasImageSource | null {
    // Pause animation while dragging a piece for maximum smoothness on mobile
    if (this.dragGroupId !== null && this.lastDrawnMedia) {
      return this.lastDrawnMedia;
    }
    if (this.animatedFrames.length > 0 && this.animatedTotalMs > 0) {
      let elapsed = (performance.now() - this.animatedStartMs) % this.animatedTotalMs;
      for (const frame of this.animatedFrames) {
        if (elapsed < frame.durationMs) {
          return frame.canvas;
        }
        elapsed -= frame.durationMs;
      }
      return this.animatedFrames[0].canvas;
    }
    if (this.demoAnimator) {
      this.demoAnimator.update(performance.now() / 1000);
      return this.demoAnimator.canvas;
    }
    if (this.video && this.video.readyState >= 2) {
      return this.video;
    }
    return null;
  }

  private draw(now: number): void {
    const ctx = this.ctx;

    // Ultra-fast 2-blit drag path: 1 blit for all static pieces + 1 blit for the dragged group
    if (
      this.dragGroupId !== null &&
      this.bgLayerValid &&
      !this.showGhost &&
      !this.solved &&
      this.dragLayerCanvas.width > 0
    ) {
      ctx.drawImage(this.bgLayerCanvas, 0, 0, this.boardW, this.boardH);
      ctx.save();
      ctx.translate(this.panX, this.panY);
      ctx.scale(this.zoom, this.zoom);
      ctx.drawImage(
        this.dragLayerCanvas,
        this.dragLayerOriginX + this.dragDeltaX,
        this.dragLayerOriginY + this.dragDeltaY,
        this.dragLayerW,
        this.dragLayerH
      );
      ctx.restore();
      return;
    }

    const media = this.getMediaSource() ?? this.lastDrawnMedia;
    if (media) {
      this.lastDrawnMedia = media;
    }

    const isFlashing = now < this.flashActiveUntil || this.wasFlashing;
    if (!this.boardDirty && !isFlashing) {
      if (this.animatedFrames.length > 0) {
        if (media === this.lastRenderedFrame || now - this.lastIdleDrawMs < 33) {
          return;
        }
      } else if (now - this.lastIdleDrawMs < 33) {
        return;
      }
    }
    this.boardDirty = false;
    this.lastIdleDrawMs = now;
    this.lastRenderedFrame = media;
    this.wasFlashing = now < this.flashActiveUntil;

    ctx.fillStyle = this.isLightTheme ? '#f2f3f5' : '#1e1f22';
    ctx.fillRect(0, 0, this.boardW, this.boardH);

    // Completed puzzle celebration view (scales to fit available screen space, centered evenly, zoomable & pannable)
    if (this.solved && media) {
      const pad = 16;
      const regionW = Math.max(120, this.boardW - this.solvedPanelReserve);
      const regionH = Math.max(120, this.boardH - this.solvedPanelBottomReserve);
      const availW = Math.max(80, regionW - pad * 2);
      const availH = Math.max(80, regionH - pad * 2);
      const scale = Math.min(
        availW / Math.max(1, this.puzzleW),
        availH / Math.max(1, this.puzzleH)
      );
      const drawW = this.puzzleW * scale;
      const drawH = this.puzzleH * scale;
      const drawX = (regionW - drawW) / 2;
      const drawY = (regionH - drawH) / 2;

      ctx.save();
      ctx.translate(this.panX, this.panY);
      ctx.scale(this.zoom, this.zoom);
      ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
      ctx.shadowBlur = 24;
      ctx.fillStyle = this.isLightTheme ? '#f2f3f5' : '#1e1f22';
      ctx.beginPath();
      ctx.roundRect(drawX, drawY, drawW, drawH, 14);
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      ctx.clip();
      ctx.drawImage(media, drawX, drawY, drawW, drawH);
      ctx.restore();
      return;
    }

    // Scale current animated frame ONCE into a shared offscreen buffer
    const pieceMedia = this.ensureScaledFrame(media);

    if (this.sortDirty || this.sortedPieces.length !== this.pieces.length) {
      this.sortedPieces = [...this.pieces].sort((a, b) => a.zOrder - b.zOrder);
      this.sortDirty = false;
    }

    ctx.save();
    ctx.translate(this.panX, this.panY);
    ctx.scale(this.zoom, this.zoom);
    for (const piece of this.sortedPieces) {
      this.drawSinglePiece(ctx, piece, pieceMedia, piece.groupId === this.dragGroupId, now);
    }
    ctx.restore();

    // Crisp, fully visible Preview overlay centered ON TOP of the pieces
    if (this.showGhost && media && !this.solved) {
      ctx.save();
      ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
      ctx.fillRect(0, 0, this.boardW, this.boardH);

      ctx.shadowColor = 'rgba(0, 0, 0, 0.65)';
      ctx.shadowBlur = 32;
      ctx.beginPath();
      ctx.roundRect(this.guideX, this.guideY, this.puzzleW, this.puzzleH, 14);
      ctx.save();
      ctx.clip();
      ctx.drawImage(media, this.guideX, this.guideY, this.puzzleW, this.puzzleH);
      ctx.restore();

      ctx.shadowColor = 'transparent';
      ctx.strokeStyle = '#5865f2';
      ctx.lineWidth = 3;
      ctx.stroke();

      // Subtle hint pill below preview
      const hint = 'Click anywhere to hide preview';
      ctx.font = '600 13px "gg sans", "Segoe UI", system-ui, sans-serif';
      const textW = ctx.measureText(hint).width;
      const pillW = textW + 26;
      const pillH = 28;
      const pillX = (this.boardW - pillW) / 2;
      const pillY = Math.min(this.boardH - pillH - 12, this.guideY + this.puzzleH + 14);
      ctx.fillStyle = 'rgba(17, 18, 20, 0.88)';
      ctx.beginPath();
      ctx.roundRect(pillX, pillY, pillW, pillH, 999);
      ctx.fill();
      ctx.fillStyle = '#f2f3f5';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(hint, this.boardW / 2, pillY + pillH / 2);
      ctx.restore();
    }
  }
}
