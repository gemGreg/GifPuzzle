export interface Point {
  x: number;
  y: number;
}

export interface CubicSegment {
  start: Point;
  cp1: Point;
  cp2: Point;
  end: Point;
}

export interface PieceSide {
  dir: 'top' | 'right' | 'bottom' | 'left';
  neighborId: number;
  cubics: CubicSegment[];
}

export interface BBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface OrganicPieceGeometry {
  id: number;
  row: number;
  col: number;
  path: Path2D;
  sides: PieceSide[];
  bbox: BBox;
  centerX: number;
  centerY: number;
}

export interface GeneratedPuzzleGeometry {
  cols: number;
  rows: number;
  cellW: number;
  cellH: number;
  avgCellSize: number;
  puzzleW: number;
  puzzleH: number;
  pieces: OrganicPieceGeometry[];
}

function randRange(rng: () => number, min: number, max: number): number {
  return min + rng() * (max - min);
}

/**
 * Convert a sequence of waypoints into smooth cubic Bezier segments
 * using a uniform Catmull-Rom spline (tau = 0.5).
 * Reversing the returned cubic segments produces the exact inverse curve.
 */
function catmullRomToCubics(points: Point[]): CubicSegment[] {
  const cubics: CubicSegment[] = [];
  const n = points.length;
  if (n < 2) return cubics;

  for (let i = 0; i < n - 1; i++) {
    const p0 =
      i > 0
        ? points[i - 1]
        : {
            x: points[0].x - (points[1].x - points[0].x),
            y: points[0].y - (points[1].y - points[0].y),
          };
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 =
      i + 2 < n
        ? points[i + 2]
        : {
            x: points[n - 1].x + (points[n - 1].x - points[n - 2].x),
            y: points[n - 1].y + (points[n - 1].y - points[n - 2].y),
          };

    const cp1 = {
      x: p1.x + (p2.x - p0.x) / 6,
      y: p1.y + (p2.y - p0.y) / 6,
    };
    const cp2 = {
      x: p2.x - (p3.x - p1.x) / 6,
      y: p2.y - (p3.y - p1.y) / 6,
    };

    cubics.push({
      start: { x: p1.x, y: p1.y },
      cp1,
      cp2,
      end: { x: p2.x, y: p2.y },
    });
  }
  return cubics;
}

function reverseCubics(cubics: CubicSegment[]): CubicSegment[] {
  const out: CubicSegment[] = [];
  for (let i = cubics.length - 1; i >= 0; i--) {
    const c = cubics[i];
    out.push({
      start: { x: c.end.x, y: c.end.y },
      cp1: { x: c.cp2.x, y: c.cp2.y },
      cp2: { x: c.cp1.x, y: c.cp1.y },
      end: { x: c.start.x, y: c.start.y },
    });
  }
  return out;
}

function cloneCubics(cubics: CubicSegment[]): CubicSegment[] {
  return cubics.map((c) => ({
    start: { ...c.start },
    cp1: { ...c.cp1 },
    cp2: { ...c.cp2 },
    end: { ...c.end },
  }));
}

/**
 * Generate an irregular, organic, rounded jigsaw edge from pA to pB
 * using a 9-waypoint Catmull-Rom spline (seeded deterministically).
 */
function createOrganicEdge(
  rng: () => number,
  pA: Point,
  pB: Point,
  avgCellSize: number
): CubicSegment[] {
  const dx = pB.x - pA.x;
  const dy = pB.y - pA.y;
  const len = Math.hypot(dx, dy);
  const tx = dx / len;
  const ty = dy / len;
  const nx = -ty;
  const ny = tx;

  const tabScale = Math.min(len, avgCellSize);

  const dir = rng() < 0.5 ? 1 : -1;
  const centerU = randRange(rng, 0.42, 0.58);
  const neckHalf = randRange(rng, 0.075, 0.105);
  const headLeft = neckHalf + randRange(rng, 0.045, 0.085);
  const headRight = neckHalf + randRange(rng, 0.045, 0.085);
  const skew = randRange(rng, -0.03, 0.03);
  const headDepth = randRange(rng, 0.19, 0.255) * tabScale;
  const shoulderL = randRange(rng, -0.04, 0.04) * tabScale;
  const shoulderR = randRange(rng, -0.04, 0.04) * tabScale;
  const neckDepth = randRange(rng, 0.02, 0.045) * tabScale;
  const lobeHeight = randRange(rng, 0.55, 0.67);
  const crownTilt = randRange(rng, -0.02, 0.02);

  const toBoard = (u: number, v: number): Point => ({
    x: pA.x + tx * (u * len) + nx * v,
    y: pA.y + ty * (u * len) + ny * v,
  });

  const leftNeckU = centerU - neckHalf;
  const rightNeckU = centerU + neckHalf;
  const leftLobeU = centerU - headLeft + skew;
  const rightLobeU = centerU + headRight + skew;

  const w1u = Math.max(0.07, Math.min(leftNeckU - 0.09, leftLobeU - 0.045));
  const w7u = Math.min(0.93, Math.max(rightNeckU + 0.09, rightLobeU + 0.045));

  const waypoints: Point[] = [
    toBoard(0, 0),
    toBoard(w1u, shoulderL),
    toBoard(leftNeckU, dir * neckDepth),
    toBoard(leftLobeU, dir * headDepth * lobeHeight),
    toBoard(centerU + skew * 1.15 + crownTilt, dir * headDepth),
    toBoard(rightLobeU, dir * headDepth * (lobeHeight + randRange(rng, -0.04, 0.04))),
    toBoard(rightNeckU, dir * neckDepth),
    toBoard(w7u, shoulderR),
    toBoard(1, 0),
  ];

  return catmullRomToCubics(waypoints);
}

function createLineCubic(pA: Point, pB: Point): CubicSegment[] {
  return [
    {
      start: { x: pA.x, y: pA.y },
      cp1: { x: pA.x + (pB.x - pA.x) / 3, y: pA.y + (pB.y - pA.y) / 3 },
      cp2: { x: pA.x + ((pB.x - pA.x) * 2) / 3, y: pA.y + ((pB.y - pA.y) * 2) / 3 },
      end: { x: pB.x, y: pB.y },
    },
  ];
}

function appendCubicsToPath(path: Path2D, cubics: CubicSegment[], moveToStart: boolean): void {
  if (!cubics.length) return;
  if (moveToStart) {
    path.moveTo(cubics[0].start.x, cubics[0].start.y);
  }
  for (let i = 0; i < cubics.length; i++) {
    const c = cubics[i];
    path.bezierCurveTo(c.cp1.x, c.cp1.y, c.cp2.x, c.cp2.y, c.end.x, c.end.y);
  }
}

function computePieceBBox(sides: PieceSide[]): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const side of sides) {
    for (const c of side.cubics) {
      const steps = 10;
      for (let k = 0; k <= steps; k++) {
        const t = k / steps;
        const mt = 1 - t;
        const x =
          mt * mt * mt * c.start.x +
          3 * mt * mt * t * c.cp1.x +
          3 * mt * t * t * c.cp2.x +
          t * t * t * c.end.x;
        const y =
          mt * mt * mt * c.start.y +
          3 * mt * mt * t * c.cp1.y +
          3 * mt * t * t * c.cp2.y +
          t * t * t * c.end.y;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }

  return {
    x: minX,
    y: minY,
    w: maxX - minX,
    h: maxY - minY,
  };
}

function applyOuterCornerRounding(
  sides: PieceSide[],
  r: number,
  c: number,
  rows: number,
  cols: number,
  radius: number
): void {
  const k = 0.5522847498;

  // Top-Left corner
  if (r === 0 && c === 0) {
    const top = sides[0].cubics[0];
    const left = sides[3].cubics[0];
    const rr = Math.min(
      radius,
      (top.end.x - top.start.x) * 0.45,
      (left.start.y - left.end.y) * 0.45
    );
    const pStart = { x: 0, y: rr };
    const pEnd = { x: rr, y: 0 };
    left.end = pStart;
    left.cp2 = { x: 0, y: (left.start.y + rr) * 0.5 };
    top.start = pEnd;
    top.cp1 = { x: (rr + top.end.x) * 0.5, y: 0 };
    sides[0].cubics.unshift({
      start: pStart,
      cp1: { x: 0, y: rr * (1 - k) },
      cp2: { x: rr * (1 - k), y: 0 },
      end: pEnd,
    });
  }

  // Top-Right corner
  if (r === 0 && c === cols - 1) {
    const top = sides[0].cubics[sides[0].cubics.length - 1];
    const right = sides[1].cubics[0];
    const bx = top.end.x;
    const rr = Math.min(
      radius,
      (top.end.x - top.start.x) * 0.45,
      (right.end.y - right.start.y) * 0.45
    );
    const pStart = { x: bx - rr, y: 0 };
    const pEnd = { x: bx, y: rr };
    top.end = pStart;
    top.cp2 = { x: (top.start.x + pStart.x) * 0.5, y: 0 };
    right.start = pEnd;
    right.cp1 = { x: bx, y: (rr + right.end.y) * 0.5 };
    sides[1].cubics.unshift({
      start: pStart,
      cp1: { x: bx - rr * (1 - k), y: 0 },
      cp2: { x: bx, y: rr * (1 - k) },
      end: pEnd,
    });
  }

  // Bottom-Right corner
  if (r === rows - 1 && c === cols - 1) {
    const right = sides[1].cubics[sides[1].cubics.length - 1];
    const bottom = sides[2].cubics[0];
    const bx = right.end.x;
    const by = right.end.y;
    const rr = Math.min(
      radius,
      (right.end.y - right.start.y) * 0.45,
      (bottom.start.x - bottom.end.x) * 0.45
    );
    const pStart = { x: bx, y: by - rr };
    const pEnd = { x: bx - rr, y: by };
    right.end = pStart;
    right.cp2 = { x: bx, y: (right.start.y + pStart.y) * 0.5 };
    bottom.start = pEnd;
    bottom.cp1 = { x: (pEnd.x + bottom.end.x) * 0.5, y: by };
    sides[2].cubics.unshift({
      start: pStart,
      cp1: { x: bx, y: by - rr * (1 - k) },
      cp2: { x: bx - rr * (1 - k), y: by },
      end: pEnd,
    });
  }

  // Bottom-Left corner
  if (r === rows - 1 && c === 0) {
    const bottom = sides[2].cubics[sides[2].cubics.length - 1];
    const left = sides[3].cubics[0];
    const by = bottom.end.y;
    const rr = Math.min(
      radius,
      (bottom.start.x - bottom.end.x) * 0.45,
      (left.start.y - left.end.y) * 0.45
    );
    const pStart = { x: rr, y: by };
    const pEnd = { x: 0, y: by - rr };
    bottom.end = pStart;
    bottom.cp2 = { x: (bottom.start.x + rr) * 0.5, y: by };
    left.start = pEnd;
    left.cp1 = { x: 0, y: (pEnd.y + left.end.y) * 0.5 };
    sides[3].cubics.unshift({
      start: pStart,
      cp1: { x: rr * (1 - k), y: by },
      cp2: { x: 0, y: by - rr * (1 - k) },
      end: pEnd,
    });
  }
}

/**
 * Generates deterministic, organic 24-piece jigsaw geometry in puzzle-board
 * coordinates [0..puzzleW, 0..puzzleH].
 */
export function generateOrganicPuzzle(
  puzzleW: number,
  puzzleH: number,
  cols: number,
  rows: number,
  rng: () => number
): GeneratedPuzzleGeometry {
  const cellW = puzzleW / cols;
  const cellH = puzzleH / rows;
  const avgCellSize = Math.min(cellW, cellH);

  // 1. Jittered grid vertices for natural irregular piece contours
  const vertices: Point[][] = [];
  for (let r = 0; r <= rows; r++) {
    const rowVerts: Point[] = [];
    for (let c = 0; c <= cols; c++) {
      let x = c * cellW;
      let y = r * cellH;
      if (c > 0 && c < cols) {
        x += randRange(rng, -0.17, 0.17) * cellW;
      }
      if (r > 0 && r < rows) {
        y += randRange(rng, -0.17, 0.17) * cellH;
      }
      rowVerts.push({ x, y });
    }
    vertices.push(rowVerts);
  }

  // 2. Shared horizontal & vertical organic edges
  const hEdges: CubicSegment[][][] = [];
  for (let r = 0; r <= rows; r++) {
    const rowEdges: CubicSegment[][] = [];
    for (let c = 0; c < cols; c++) {
      const pA = vertices[r][c];
      const pB = vertices[r][c + 1];
      rowEdges.push(
        r === 0 || r === rows
          ? createLineCubic(pA, pB)
          : createOrganicEdge(rng, pA, pB, avgCellSize)
      );
    }
    hEdges.push(rowEdges);
  }

  const vEdges: CubicSegment[][][] = [];
  for (let r = 0; r < rows; r++) {
    const rowEdges: CubicSegment[][] = [];
    for (let c = 0; c <= cols; c++) {
      const pA = vertices[r][c];
      const pB = vertices[r + 1][c];
      rowEdges.push(
        c === 0 || c === cols
          ? createLineCubic(pA, pB)
          : createOrganicEdge(rng, pA, pB, avgCellSize)
      );
    }
    vEdges.push(rowEdges);
  }

  // 3. Assemble each piece clockwise with rounded outer board corners
  const cornerRadius = Math.min(18, avgCellSize * 0.22);
  const pieces: OrganicPieceGeometry[] = [];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const id = r * cols + c;
      const sides: PieceSide[] = [
        {
          dir: 'top',
          neighborId: r > 0 ? (r - 1) * cols + c : -1,
          cubics: cloneCubics(hEdges[r][c]),
        },
        {
          dir: 'right',
          neighborId: c < cols - 1 ? r * cols + (c + 1) : -1,
          cubics: cloneCubics(vEdges[r][c + 1]),
        },
        {
          dir: 'bottom',
          neighborId: r < rows - 1 ? (r + 1) * cols + c : -1,
          cubics: reverseCubics(hEdges[r + 1][c]),
        },
        {
          dir: 'left',
          neighborId: c > 0 ? r * cols + (c - 1) : -1,
          cubics: reverseCubics(vEdges[r][c]),
        },
      ];

      applyOuterCornerRounding(sides, r, c, rows, cols, cornerRadius);

      const path = new Path2D();
      for (let s = 0; s < sides.length; s++) {
        appendCubicsToPath(path, sides[s].cubics, s === 0);
      }
      path.closePath();

      const bbox = computePieceBBox(sides);
      const centerX =
        (vertices[r][c].x +
          vertices[r][c + 1].x +
          vertices[r + 1][c].x +
          vertices[r + 1][c + 1].x) /
        4;
      const centerY =
        (vertices[r][c].y +
          vertices[r][c + 1].y +
          vertices[r + 1][c].y +
          vertices[r + 1][c + 1].y) /
        4;

      pieces.push({
        id,
        row: r,
        col: c,
        path,
        sides,
        bbox,
        centerX,
        centerY,
      });
    }
  }

  return {
    cols,
    rows,
    cellW,
    cellH,
    avgCellSize,
    puzzleW,
    puzzleH,
    pieces,
  };
}
