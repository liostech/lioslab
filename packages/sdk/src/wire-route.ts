// Orthogonal (90-degree Manhattan) wire routing & interactive editing helpers.
// Pure geometry with zero DOM or external dependencies.

export interface Pt {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** An axis-aligned segment of an already-routed wire, used to prevent parallel wire stacking. */
export interface WireSegment {
  axis: "h" | "v";
  /** Constant coordinate: y for horizontal, x for vertical. */
  pos: number;
  /** Minimum coordinate along the segment axis. */
  from: number;
  /** Maximum coordinate along the segment axis. */
  to: number;
}

const EPS = 0.05;
const LANE_PITCH = 7;
const MIN_WIRE_GAP = 5.5;
const samePt = (a: Pt, b: Pt): boolean => Math.abs(a.x - b.x) < EPS && Math.abs(a.y - b.y) < EPS;
const snapGrid = (v: number, grid = 10): number => Math.round(v / grid) * grid;

/** Extract axis-aligned segments from a routed polyline. */
export function segmentsOf(pts: readonly Pt[]): WireSegment[] {
  const out: WireSegment[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const p1 = pts[i];
    const p2 = pts[i + 1];
    if (Math.abs(p1.y - p2.y) < EPS) {
      const from = Math.min(p1.x, p2.x);
      const to = Math.max(p1.x, p2.x);
      if (to - from > EPS) out.push({ axis: "h", pos: p1.y, from, to });
    } else if (Math.abs(p1.x - p2.x) < EPS) {
      const from = Math.min(p1.y, p2.y);
      const to = Math.max(p1.y, p2.y);
      if (to - from > EPS) out.push({ axis: "v", pos: p1.x, from, to });
    }
  }
  return out;
}

/** Remove consecutive duplicates and collapse collinear intermediate vertices. */
export function simplifyOrthogonal(raw: readonly Pt[]): Pt[] {
  const dedup: Pt[] = [];
  for (const p of raw) {
    if (!dedup.length || !samePt(dedup[dedup.length - 1], p)) dedup.push({ x: p.x, y: p.y });
  }
  if (dedup.length <= 2) return dedup;
  const out: Pt[] = [dedup[0]];
  for (let i = 1; i < dedup.length - 1; i++) {
    const prev = out[out.length - 1];
    const cur = dedup[i];
    const next = dedup[i + 1];
    const sameX = Math.abs(prev.x - cur.x) < EPS && Math.abs(cur.x - next.x) < EPS;
    const sameY = Math.abs(prev.y - cur.y) < EPS && Math.abs(cur.y - next.y) < EPS;
    if (sameX || sameY) continue;
    out.push(cur);
  }
  const last = dedup[dedup.length - 1];
  if (!samePt(out[out.length - 1], last)) out.push(last);
  return out;
}

/** Convert a polyline into an SVG path with crisp rounded 90° corners. */
export function orthogonalPath(pts: readonly Pt[], radius = 4): string {
  if (!pts.length) return "";
  if (pts.length === 1) return `M${pts[0].x} ${pts[0].y}`;
  let d = `M${pts[0].x} ${pts[0].y}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const cur = pts[i];
    const next = pts[i + 1];
    const d1 = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    const d2 = Math.hypot(next.x - cur.x, next.y - cur.y);
    const r = Math.min(radius, d1 * 0.45, d2 * 0.45);
    if (r > 0.5) {
      const x1 = cur.x - ((cur.x - prev.x) / d1) * r;
      const y1 = cur.y - ((cur.y - prev.y) / d1) * r;
      const x2 = cur.x + ((next.x - cur.x) / d2) * r;
      const y2 = cur.y + ((next.y - cur.y) / d2) * r;
      d += `L${x1.toFixed(1)} ${y1.toFixed(1)}Q${cur.x} ${cur.y} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    } else {
      d += `L${cur.x} ${cur.y}`;
    }
  }
  const end = pts[pts.length - 1];
  return `${d}L${end.x} ${end.y}`;
}

/** Length of an axis-aligned segment p1->p2 that overlaps rectangle r (excluding touching edges). */
function segmentRectOverlap(p1: Pt, p2: Pt, r: Rect): number {
  const rx0 = r.x;
  const ry0 = r.y;
  const rx1 = r.x + r.w;
  const ry1 = r.y + r.h;
  if (Math.abs(p1.y - p2.y) < EPS) {
    // Horizontal segment
    if (p1.y <= ry0 + EPS || p1.y >= ry1 - EPS) return 0;
    const x0 = Math.max(Math.min(p1.x, p2.x), rx0);
    const x1 = Math.min(Math.max(p1.x, p2.x), rx1);
    return Math.max(0, x1 - x0);
  }
  if (Math.abs(p1.x - p2.x) < EPS) {
    // Vertical segment
    if (p1.x <= rx0 + EPS || p1.x >= rx1 - EPS) return 0;
    const y0 = Math.max(Math.min(p1.y, p2.y), ry0);
    const y1 = Math.min(Math.max(p1.y, p2.y), ry1);
    return Math.max(0, y1 - y0);
  }
  // Fallback for any diagonal segment: bounding-box check
  const minX = Math.min(p1.x, p2.x);
  const maxX = Math.max(p1.x, p2.x);
  const minY = Math.min(p1.y, p2.y);
  const maxY = Math.max(p1.y, p2.y);
  if (maxX <= rx0 || minX >= rx1 || maxY <= ry0 || minY >= ry1) return 0;
  return Math.hypot(p2.x - p1.x, p2.y - p1.y) * 0.5;
}

function pointInsideRect(p: Pt, r: Rect): boolean {
  return p.x > r.x + EPS && p.x < r.x + r.w - EPS && p.y > r.y + EPS && p.y < r.y + r.h - EPS;
}

function wireOverlapPenalty(
  p1: Pt,
  p2: Pt,
  pinA: Pt,
  pinB: Pt,
  occupied: readonly WireSegment[],
): number {
  if (!occupied.length) return 0;
  let axis: "h" | "v";
  let pos: number;
  let from: number;
  let to: number;
  if (Math.abs(p1.y - p2.y) < EPS) {
    axis = "h";
    pos = p1.y;
    from = Math.min(p1.x, p2.x);
    to = Math.max(p1.x, p2.x);
  } else if (Math.abs(p1.x - p2.x) < EPS) {
    axis = "v";
    pos = p1.x;
    from = Math.min(p1.y, p2.y);
    to = Math.max(p1.y, p2.y);
  } else {
    return 0;
  }
  if (to - from <= EPS) return 0;

  let penalty = 0;
  for (const s of occupied) {
    if (s.axis === axis) {
      const gap = Math.abs(pos - s.pos);
      if (gap >= MIN_WIRE_GAP) continue;
      const ovStart = Math.max(from, s.from);
      const ovEnd = Math.min(to, s.to);
      const ov = ovEnd - ovStart;
      if (ov <= 1) continue;
      // Allow two wires sharing the exact same pin to touch right at the pin tip.
      const pinTouch =
        ov <= 8 &&
        ((axis === "h" &&
          ((Math.abs(pos - pinA.y) < 1 && (Math.abs(ovStart - pinA.x) < 1 || Math.abs(ovEnd - pinA.x) < 1)) ||
            (Math.abs(pos - pinB.y) < 1 && (Math.abs(ovStart - pinB.x) < 1 || Math.abs(ovEnd - pinB.x) < 1)))) ||
          (axis === "v" &&
            ((Math.abs(pos - pinA.x) < 1 && (Math.abs(ovStart - pinA.y) < 1 || Math.abs(ovEnd - pinA.y) < 1)) ||
              (Math.abs(pos - pinB.x) < 1 && (Math.abs(ovStart - pinB.y) < 1 || Math.abs(ovEnd - pinB.y) < 1)))));
      if (pinTouch) continue;
      penalty += gap < 1.5 ? ov * 90 + 260 : ov * 35 + 75;
    } else {
      // Gentle cost for perpendicular 90° crossings so non-crossing routes win ties.
      if (pos > s.from + 1 && pos < s.to - 1 && s.pos > from + 1 && s.pos < to - 1) {
        penalty += 10;
      }
    }
  }
  return penalty;
}

function isLaneFree(
  axis: "h" | "v",
  pos: number,
  from: number,
  to: number,
  occupied: readonly WireSegment[],
): boolean {
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  if (hi - lo <= 1) return true;
  for (const s of occupied) {
    if (s.axis !== axis) continue;
    if (Math.abs(pos - s.pos) < MIN_WIRE_GAP && Math.min(hi, s.to) - Math.max(lo, s.from) > 2) {
      return false;
    }
  }
  return true;
}

function scoreRoute(
  pts: readonly Pt[],
  outA: Pt,
  outB: Pt,
  obstacles: readonly Rect[],
  occupied: readonly WireSegment[],
): number {
  let length = 0;
  let obstaclePenalty = 0;
  let overlapPenalty = 0;
  const n = pts.length;
  const pinA = pts[0];
  const pinB = pts[n - 1];
  for (let i = 0; i < n - 1; i++) {
    const p1 = pts[i];
    const p2 = pts[i + 1];
    length += Math.abs(p2.x - p1.x) + Math.abs(p2.y - p1.y);
    const isEdgeStub = i === 0 || i === n - 2;
    for (const r of obstacles) {
      const ov = segmentRectOverlap(p1, p2, r);
      if (ov > 0) {
        // Pins sit right on their own part/board edge; penalize interior crossings far more than tiny pin-edge exit.
        obstaclePenalty += ov * (isEdgeStub && (pointInsideRect(p1, r) || pointInsideRect(p2, r)) ? 4 : 36);
      }
    }
    overlapPenalty += wireOverlapPenalty(p1, p2, pinA, pinB, occupied);
  }
  const bends = Math.max(0, n - 2);
  let dirPenalty = 0;
  if (n >= 2) {
    const d0x = pts[1].x - pts[0].x;
    const d0y = pts[1].y - pts[0].y;
    const dotA = d0x * outA.x + d0y * outA.y;
    if (dotA < -EPS) dirPenalty += 120;
    else if (Math.abs(dotA) < EPS && (outA.x !== 0 || outA.y !== 0)) dirPenalty += 35;

    const dnx = pts[n - 2].x - pts[n - 1].x;
    const dny = pts[n - 2].y - pts[n - 1].y;
    const dotB = dnx * outB.x + dny * outB.y;
    if (dotB < -EPS) dirPenalty += 120;
    else if (Math.abs(dotB) < EPS && (outB.x !== 0 || outB.y !== 0)) dirPenalty += 35;
  }
  return length + bends * 18 + dirPenalty + obstaclePenalty + overlapPenalty;
}

export interface RouteOptions {
  obstacles?: readonly Rect[];
  /** Minimum straight exit stub length from each pin. */
  stub?: number;
  /** Subtle corridor offset (px) to fan out parallel wires without stacking. */
  laneOffset?: number;
  /** Segments already occupied by other wires so parallel runs pick clean, non-overlapping lanes. */
  occupied?: readonly WireSegment[];
}

/** Pick the first `limit` unoccupied lane coordinates fanning outward (`dir = ±1`) or alternating (`dir = 0`). */
function pickFreeLanes(
  axis: "h" | "v",
  base: number,
  from: number,
  to: number,
  occupied: readonly WireSegment[],
  dir: -1 | 0 | 1,
  limit = 2,
): number[] {
  const out: number[] = [];
  const maxSteps = 12;
  for (let k = 0; k <= maxSteps && out.length < limit; k++) {
    const offsets = dir === 0 ? (k === 0 ? [0] : [k * LANE_PITCH, -k * LANE_PITCH]) : [dir * k * LANE_PITCH];
    for (const off of offsets) {
      const pos = base + off;
      if (isLaneFree(axis, pos, from, to, occupied)) {
        out.push(pos);
        if (out.length >= limit) break;
      }
    }
  }
  if (!out.length) out.push(base);
  return out;
}

/**
 * Compute a clean 90° orthogonal (Manhattan) route between pins `a` and `b`
 * leaving along `outA` and `outB`, avoiding overlapping board/part bodies
 * and separating parallel segments from already-routed `occupied` wires.
 */
export function routeOrthogonal(a: Pt, b: Pt, outA: Pt, outB: Pt, opts: RouteOptions = {}): Pt[] {
  if (samePt(a, b)) return [{ ...a }];
  const obstacles = opts.obstacles ?? [];
  const occupied = opts.occupied ?? [];
  const stub = opts.stub ?? 16;
  const lane = opts.laneOffset ?? 0;

  // Slightly inset obstacles for interior crossing checks so wires can hug edges cleanly.
  const bodyObstacles = obstacles
    .filter((r) => r.w > 8 && r.h > 8)
    .map((r) => ({ x: r.x + 2, y: r.y + 2, w: r.w - 4, h: r.h - 4 }));

  // Compute pin exit stubs — when other wires already turn along the default stub line,
  // automatically pick the nearest free staggered stub length so parallel exits fan cleanly.
  const stubExit = (pin: Pt, out: Pt, peer: Pt): Pt => {
    const def: Pt = { x: pin.x + out.x * stub, y: pin.y + out.y * stub };
    if (!occupied.length || (out.x === 0 && out.y === 0)) return def;
    if (Math.abs(out.x) >= Math.abs(out.y)) {
      const dir = out.x >= 0 ? 1 : -1;
      const freeX = pickFreeLanes("v", def.x, pin.y, peer.y, occupied, dir, 1)[0];
      return { x: freeX, y: pin.y };
    }
    const dir = out.y >= 0 ? 1 : -1;
    const freeY = pickFreeLanes("h", def.y, pin.x, peer.x, occupied, dir, 1)[0];
    return { x: pin.x, y: freeY };
  };

  const saBase: Pt = { x: a.x + outA.x * stub, y: a.y + outA.y * stub };
  const sbBase: Pt = { x: b.x + outB.x * stub, y: b.y + outB.y * stub };
  const saFree = stubExit(a, outA, sbBase);
  const sbFree = stubExit(b, outB, saBase);

  const saList: Pt[] = samePt(saBase, saFree) ? [saBase] : [saFree, saBase];
  const sbList: Pt[] = samePt(sbBase, sbFree) ? [sbBase] : [sbFree, sbBase];

  const candidates: { pts: Pt[]; tie: number }[] = [];
  const add = (raw: Pt[], tie = 0) => {
    const clean = simplifyOrthogonal(raw);
    if (clean.length >= 2) candidates.push({ pts: clean, tie });
  };

  // Direct line if already axis-aligned
  if (Math.abs(a.x - b.x) < EPS || Math.abs(a.y - b.y) < EPS) {
    add([a, b], 0);
  }

  // Clean 1-bend L-shapes directly from pins (great for adjacent parts when unobstructed & free)
  const nonLanedTie = lane !== 0 ? 4 : 1;
  add([a, { x: b.x, y: a.y }, b], nonLanedTie);
  add([a, { x: a.x, y: b.y }, b], nonLanedTie);

  // Stub-respecting Z-shapes & L-shapes with free parallel lane spreading
  for (const sa of saList) {
    for (const sb of sbList) {
      add([a, sa, { x: sb.x, y: sa.y }, sb, b], nonLanedTie);
      add([a, sa, { x: sa.x, y: sb.y }, sb, b], nonLanedTie);

      const baseMidX = snapGrid((sa.x + sb.x) / 2, 5) + lane;
      const baseMidY = snapGrid((sa.y + sb.y) / 2, 5) + lane;
      const midXs = occupied.length
        ? pickFreeLanes("v", baseMidX, sa.y, sb.y, occupied, 0, 2)
        : [baseMidX];
      const midYs = occupied.length
        ? pickFreeLanes("h", baseMidY, sa.x, sb.x, occupied, 0, 2)
        : [baseMidY];
      for (const mx of midXs) {
        add([a, sa, { x: mx, y: sa.y }, { x: mx, y: sb.y }, sb, b], 0);
      }
      for (const my of midYs) {
        add([a, sa, { x: sa.x, y: my }, { x: sb.x, y: my }, sb, b], 0);
      }
    }
  }

  // Obstacle-avoiding U-corridors around boards/parts in the bounding span (fanning OUTWARD into free lanes)
  const spanMinX = Math.min(a.x, b.x, saFree.x, sbFree.x) - 28;
  const spanMaxX = Math.max(a.x, b.x, saFree.x, sbFree.x) + 28;
  const spanMinY = Math.min(a.y, b.y, saFree.y, sbFree.y) - 28;
  const spanMaxY = Math.max(a.y, b.y, saFree.y, sbFree.y) + 28;
  const margin = 12;

  const xs = new Set<number>();
  const ys = new Set<number>();
  for (const r of obstacles) {
    if (r.x + r.w < spanMinX || r.x > spanMaxX || r.y + r.h < spanMinY || r.y > spanMaxY) continue;
    const leftBase = snapGrid(r.x - margin, 5);
    const rightBase = snapGrid(r.x + r.w + margin, 5);
    const topBase = snapGrid(r.y - margin, 5);
    const botBase = snapGrid(r.y + r.h + margin, 5);
    if (occupied.length) {
      for (const x of pickFreeLanes("v", leftBase, saFree.y, sbFree.y, occupied, -1, 2)) xs.add(x);
      for (const x of pickFreeLanes("v", rightBase, saFree.y, sbFree.y, occupied, 1, 2)) xs.add(x);
      for (const y of pickFreeLanes("h", topBase, saFree.x, sbFree.x, occupied, -1, 2)) ys.add(y);
      for (const y of pickFreeLanes("h", botBase, saFree.x, sbFree.x, occupied, 1, 2)) ys.add(y);
    } else {
      xs.add(leftBase - Math.abs(lane));
      xs.add(rightBase + Math.abs(lane));
      ys.add(topBase - Math.abs(lane));
      ys.add(botBase + Math.abs(lane));
    }
  }
  for (const cx of xs) {
    add([a, saFree, { x: cx, y: saFree.y }, { x: cx, y: sbFree.y }, sbFree, b], 0);
  }
  for (const cy of ys) {
    add([a, saFree, { x: saFree.x, y: cy }, { x: sbFree.x, y: cy }, sbFree, b], 0);
  }

  let best = candidates[0].pts;
  let bestScore = Infinity;
  for (const c of candidates) {
    const s = scoreRoute(c.pts, outA, outB, bodyObstacles, occupied) + c.tie;
    if (s < bestScore) {
      bestScore = s;
      best = c.pts;
    }
  }
  return best;
}

/** Decide whether an L-bend from `last` to `target` should leave horizontally first. */
function preferHorizontalFirst(a: Pt, outA: Pt, via: readonly Pt[], flip: boolean): boolean {
  let horiz: boolean;
  if (via.length === 0) {
    horiz = Math.abs(outA.x) >= Math.abs(outA.y);
  } else {
    const prev = via.length >= 2 ? via[via.length - 2] : a;
    const last = via[via.length - 1];
    // Alternate axis from the previous segment so consecutive clicks form natural 90° turns.
    const prevWasHoriz = Math.abs(last.x - prev.x) >= Math.abs(last.y - prev.y);
    horiz = !prevWasHoriz;
  }
  return flip ? !horiz : horiz;
}

/** Live 90° preview polyline while the user is actively drawing a wire. */
export function previewOrthogonal(a: Pt, outA: Pt, via: readonly Pt[], cursor: Pt, flip = false): Pt[] {
  const last = via.length ? via[via.length - 1] : a;
  if (samePt(last, cursor)) return simplifyOrthogonal([a, ...via]);
  if (Math.abs(last.x - cursor.x) < EPS || Math.abs(last.y - cursor.y) < EPS) {
    return simplifyOrthogonal([a, ...via, cursor]);
  }
  const hFirst = preferHorizontalFirst(a, outA, via, flip);
  const elbow: Pt = hFirst ? { x: cursor.x, y: last.y } : { x: last.x, y: cursor.y };
  return simplifyOrthogonal([a, ...via, elbow, cursor]);
}

/** Commit an empty-canvas click during wiring into the updated `via` waypoint list. */
export function commitOrthogonalClick(a: Pt, outA: Pt, via: readonly Pt[], cursor: Pt, flip = false): Pt[] {
  const full = previewOrthogonal(a, outA, via, cursor, flip);
  // Drop the starting pin `a`; keep all bend points including the clicked point.
  return full.slice(1);
}

/** Finish a manually-bent wire at target pin `b`, ensuring the final leg is strictly 90°. */
export function finishOrthogonalWire(a: Pt, outA: Pt, via: readonly Pt[], b: Pt, flip = false): Pt[] | undefined {
  if (!via.length) return undefined;
  const full = previewOrthogonal(a, outA, via, b, flip);
  const middle = full.slice(1, -1);
  return middle.length ? middle : undefined;
}

/**
 * Slide segment `segIndex` (between `pts[segIndex]` and `pts[segIndex + 1]`) orthogonally
 * to `targetCoord` (Y for horizontal segments, X for vertical segments), keeping pins anchored
 * and all corners 90°. Returns the resulting `via` list (excluding endpoints `pts[0]` and `pts[last]`).
 */
export function dragOrthogonalSegment(pts: readonly Pt[], segIndex: number, targetCoord: number): Pt[] | null {
  if (pts.length < 2 || segIndex < 0 || segIndex >= pts.length - 1) return null;
  const p1 = pts[segIndex];
  const p2 = pts[segIndex + 1];
  const isHoriz = Math.abs(p1.y - p2.y) < EPS;
  const isVert = Math.abs(p1.x - p2.x) < EPS;
  if (!isHoriz && !isVert) return null;

  const copy = pts.map((p) => ({ x: p.x, y: p.y }));
  let i1 = segIndex;
  let i2 = segIndex + 1;

  // If the dragged segment touches the start pin, insert a perpendicular stub so the pin stays fixed.
  if (i1 === 0) {
    copy.splice(1, 0, { x: copy[0].x, y: copy[0].y });
    i1 = 1;
    i2 = 2;
  }
  // If the dragged segment touches the end pin, insert a perpendicular stub before the end pin.
  if (i2 === copy.length - 1) {
    copy.splice(i2, 0, { x: copy[i2].x, y: copy[i2].y });
  }

  if (isHoriz) {
    copy[i1].y = targetCoord;
    copy[i2].y = targetCoord;
  } else {
    copy[i1].x = targetCoord;
    copy[i2].x = targetCoord;
  }
  const clean = simplifyOrthogonal(copy);
  return clean.slice(1, -1);
}

/** Classify whether segment `segIndex` is horizontal, vertical, or diagonal. */
export function segmentAxis(pts: readonly Pt[], segIndex: number): "h" | "v" | null {
  if (segIndex < 0 || segIndex >= pts.length - 1) return null;
  const p1 = pts[segIndex];
  const p2 = pts[segIndex + 1];
  if (Math.abs(p1.y - p2.y) < EPS && Math.abs(p1.x - p2.x) > EPS) return "h";
  if (Math.abs(p1.x - p2.x) < EPS && Math.abs(p1.y - p2.y) > EPS) return "v";
  return null;
}

/** Return the index of the closest segment on `pts` to world point `pt`. */
export function nearestSegment(pts: readonly Pt[], pt: Pt): number {
  let bestIdx = -1;
  let bestDist = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const len2 = dx * dx + dy * dy;
    const t = len2 > EPS ? Math.max(0, Math.min(1, ((pt.x - p1.x) * dx + (pt.y - p1.y) * dy) / len2)) : 0;
    const d = Math.hypot(pt.x - (p1.x + t * dx), pt.y - (p1.y + t * dy));
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}
