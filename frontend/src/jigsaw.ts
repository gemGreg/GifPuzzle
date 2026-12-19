import { createDemoAnimator, type DemoAnimator } from './demoGifs';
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

export interface JigsawCallbacks {
  onProgress: (connectedPieces: number, totalPieces: number, groupCount: number) => void;
  onSolved: (elapsedMs: number) => void;
  onPreviewChange?: (showing: boolean) => void;
  onReady?: () => void;
  onError?: (message: string) => void;
  startSolved?: boolean;
  waitForStart?: boolean;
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
  private nextZ = 1;
  private showGhost = false;
  private soundEnabled = true;

  private video: HTMLVideoElement | null = null;
  private demoAnimator: DemoAnimator | null = null;
  private audioCtx: AudioContext | null = null;

  private dragGroupId: number | null = null;
  private dragPointerId: number | null = null;
  private lastPointerX = 0;
  private lastPointerY = 0;

  private rafId = 0;
  private startTime = 0;
  private inputLocked = false;
  private solved = false;
  private solvedPanelReserve = 0;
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
    this.callbacks.onPreviewChange?.(enabled);
  }

  public getCurrentMediaSource(): CanvasImageSource | null {
    return this.getMediaSource();
  }

  public setSoundEnabled(enabled: boolean): void {
    this.soundEnabled = enabled;
  }

  /** Reserves horizontal space on the right (desktop) when the victory panel is docked */
  public setSolvedPanelReserve(px: number): void {
    this.solvedPanelReserve = Math.max(0, px);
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
  }

  public destroy(): void {
    this.destroyed = true;
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.unbindPointerEvents();
    if (this.video) {
      this.video.pause();
      this.video.src = '';
      this.video.load();
      this.video = null;
    }
    if (this.audioCtx) {
      void this.audioCtx.close();
      this.audioCtx = null;
    }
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
        if (!this.destroyed) {
          this.callbacks.onError?.('Could not load the animated GIF media.');
        }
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

    // Target assembled puzzle size = ~60% of playfield so players have room around the edges
    const aspect = this.puzzle.width / this.puzzle.height;
    const maxW = this.boardW * 0.62;
    const maxH = this.boardH * 0.62;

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

  private bindPointerEvents(): void {
    this.canvas.addEventListener('pointerdown', this.onPointerDown);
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

  private onPointerDown = (e: PointerEvent): void => {
    if (this.solved || this.inputLocked || this.dragPointerId !== null) return;

    // Clicking anywhere while Preview overlay is open closes Preview cleanly
    if (this.showGhost) {
      this.setShowGhost(false);
      return;
    }

    if (this.video && this.video.paused) {
      this.video.play().catch(() => {});
    }

    const { x, y } = this.getCanvasPoint(e);
    const sortedTopFirst = [...this.pieces].sort((a, b) => b.zOrder - a.zOrder);

    for (const piece of sortedTopFirst) {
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
        this.dragGroupId = piece.groupId;
        this.dragPointerId = e.pointerId;
        this.lastPointerX = x;
        this.lastPointerY = y;

        const newZ = ++this.nextZ;
        for (const p of this.pieces) {
          if (p.groupId === this.dragGroupId) {
            p.zOrder = newZ;
          }
        }

        try {
          this.canvas.setPointerCapture(e.pointerId);
        } catch {
          // Ignore
        }
        this.canvas.style.cursor = 'grabbing';
        break;
      }
    }
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (this.dragGroupId === null || e.pointerId !== this.dragPointerId) return;
    const { x, y } = this.getCanvasPoint(e);
    const dx = x - this.lastPointerX;
    const dy = y - this.lastPointerY;
    this.lastPointerX = x;
    this.lastPointerY = y;

    for (const p of this.pieces) {
      if (p.groupId === this.dragGroupId) {
        p.offsetX += dx;
        p.offsetY += dy;
      }
    }
  };

  private onPointerUp = (e: PointerEvent): void => {
    if (this.dragGroupId === null || e.pointerId !== this.dragPointerId) return;

    const droppedGroupId = this.dragGroupId;
    this.dragGroupId = null;
    this.dragPointerId = null;
    this.canvas.style.cursor = 'grab';

    const snapped = this.trySnapGroup(droppedGroupId);
    const groupPieces = this.pieces.filter((p) => p.groupId === droppedGroupId);
    this.clampGroupToBoard(groupPieces);

    if (snapped) {
      this.playSnapSound();
      this.reportProgress();
      this.checkSolved();
    }
  };

  /**
   * Classic jigsaw snapping: adjacent pieces fit together whenever their
   * (offsetX, offsetY) board-origin translations are within the snap threshold.
   */
  private trySnapGroup(activeGroupId: number): boolean {
    const threshold = this.avgCellSize * 0.28;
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

    const margin = 12;
    let dx = 0;
    let dy = 0;

    if (minX < margin) dx = margin - minX;
    else if (maxX > this.boardW - margin) dx = this.boardW - margin - maxX;

    if (minY < margin) dy = margin - minY;
    else if (maxY > this.boardH - margin) dy = this.boardH - margin - maxY;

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
      this.draw(now);
      this.rafId = requestAnimationFrame(render);
    };
    this.rafId = requestAnimationFrame(render);
  }

  private getMediaSource(): CanvasImageSource | null {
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
    ctx.clearRect(0, 0, this.boardW, this.boardH);

    const isLight =
      window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
    ctx.fillStyle = isLight ? '#f2f3f5' : '#1e1f22';
    ctx.fillRect(0, 0, this.boardW, this.boardH);

    const media = this.getMediaSource();

    // Completed puzzle celebration view (shifts cleanly beside the victory panel)
    if (this.solved && media) {
      const availW = Math.max(200, this.boardW - this.solvedPanelReserve - 32);
      const availH = Math.max(180, this.boardH - 48);
      const aspect = this.puzzle.width / this.puzzle.height;
      let drawW = availW;
      let drawH = drawW / aspect;
      if (drawH > availH) {
        drawH = availH;
        drawW = drawH * aspect;
      }
      const drawX = (this.boardW - this.solvedPanelReserve - drawW) / 2;
      const drawY = (this.boardH - drawH) / 2;

      ctx.save();
      ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
      ctx.shadowBlur = 24;
      ctx.beginPath();
      ctx.roundRect(drawX, drawY, drawW, drawH, 14);
      ctx.save();
      ctx.clip();
      ctx.drawImage(media, drawX, drawY, drawW, drawH);
      ctx.restore();
      ctx.restore();
      return;
    }

    const drawOrder = [...this.pieces].sort((a, b) => a.zOrder - b.zOrder);

    for (const piece of drawOrder) {
      ctx.save();
      ctx.translate(piece.offsetX, piece.offsetY);

      const isDragged = piece.groupId === this.dragGroupId;
      ctx.shadowColor = isDragged ? 'rgba(0, 0, 0, 0.55)' : 'rgba(0, 0, 0, 0.35)';
      ctx.shadowBlur = isDragged ? 16 : 6;
      ctx.shadowOffsetY = isDragged ? 6 : 2;

      ctx.fillStyle = '#2b2d31';
      ctx.fill(piece.path);

      // Clip to the organic piece path and draw the live animated frame
      ctx.save();
      ctx.shadowColor = 'transparent';
      ctx.clip(piece.path);
      if (media) {
        ctx.drawImage(media, 0, 0, this.puzzleW, this.puzzleH);
      }
      ctx.restore();

      // Subtle bevel highlight & outer edge stroke
      ctx.shadowColor = 'transparent';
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
