import type { Furniture, Plan, Vec2, Wall } from './schema.ts';
import { withDefaults } from './schema.ts';
import { shownInOption } from './options.ts';

/** Grid a dragged piece snaps to, in metres. */
export const SNAP_GRID = 0.1;
/** A piece this close to a wall face goes flush against it. */
export const WALL_SNAP = 0.15;
/** Turn per wheel step while a piece is held or selected, in degrees. */
export const TURN_STEP = 15;
/** Overlap two outlines may have before they count as touching, so flush pieces fit. */
const TOUCH = 0.01;
/** Free depth in front of a window that only pieces below its sill may take. */
const WINDOW_REACH = 0.25;
/** Free depth on both sides of a doorway without a hinged leaf. */
const PASSAGE = 0.5;

/** Corners of a piece's outline in plan coordinates, from its centre, turn and [width, depth]. */
export function footprint([x, y]: Vec2, rotation: number, [w, d]: readonly number[]): Vec2[] {
  // Clockwise on screen with y down, as the builder turns pieces.
  const r = (rotation * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
  return ([[-1, -1], [1, -1], [1, 1], [-1, 1]] as const).map(([sx, sy]): Vec2 => {
    const lx = (sx * w) / 2, ly = (sy * d) / 2;
    return [x + lx * c - ly * s, y + lx * s + ly * c];
  });
}

function axisOverlap(
  ax: number, ay: number,
  px0: number, py0: number, px1: number, py1: number, px2: number, py2: number, px3: number, py3: number,
  qx0: number, qy0: number, qx1: number, qy1: number, qx2: number, qy2: number, qx3: number, qy3: number,
) {
  const l = Math.hypot(ax, ay) || 1;
  const nx = ax / l, ny = ay / l;
  const p0 = px0 * nx + py0 * ny;
  const p1 = px1 * nx + py1 * ny;
  const p2 = px2 * nx + py2 * ny;
  const p3 = px3 * nx + py3 * ny;
  const pMin = Math.min(p0, p1, p2, p3);
  const pMax = Math.max(p0, p1, p2, p3);
  const q0 = qx0 * nx + qy0 * ny;
  const q1 = qx1 * nx + qy1 * ny;
  const q2 = qx2 * nx + qy2 * ny;
  const q3 = qx3 * nx + qy3 * ny;
  const qMin = Math.min(q0, q1, q2, q3);
  const qMax = Math.max(q0, q1, q2, q3);
  return Math.min(pMax, qMax) - Math.max(pMin, qMin);
}

/**
 * True when two convex rectangles overlap deeper than `TOUCH` along every separating axis.
 * Disjoint AABBs fast-reject before running exact 4-axis SAT (rectangles have 2 unique edge normals each).
 */
function quadsOverlapTouch(
  pMinX: number, pMaxX: number, pMinY: number, pMaxY: number,
  px0: number, py0: number, px1: number, py1: number, px2: number, py2: number, px3: number, py3: number,
  qx0: number, qy0: number, qx1: number, qy1: number, qx2: number, qy2: number, qx3: number, qy3: number,
) {
  const qMinX = Math.min(qx0, qx1, qx2, qx3);
  const qMaxX = Math.max(qx0, qx1, qx2, qx3);
  if (pMaxX <= qMinX || qMaxX <= pMinX) return false;
  const qMinY = Math.min(qy0, qy1, qy2, qy3);
  const qMaxY = Math.max(qy0, qy1, qy2, qy3);
  if (pMaxY <= qMinY || qMaxY <= pMinY) return false;
  // Edges 0->1 and 1->2 of p and q cover all 4 unique normals (opposite edges are parallel).
  if (axisOverlap(-(py1 - py0), px1 - px0, px0, py0, px1, py1, px2, py2, px3, py3, qx0, qy0, qx1, qy1, qx2, qy2, qx3, qy3) <= TOUCH) return false;
  if (axisOverlap(-(py2 - py1), px2 - px1, px0, py0, px1, py1, px2, py2, px3, py3, qx0, qy0, qx1, qy1, qx2, qy2, qx3, qy3) <= TOUCH) return false;
  if (axisOverlap(-(qy1 - qy0), qx1 - qx0, px0, py0, px1, py1, px2, py2, px3, py3, qx0, qy0, qx1, qy1, qx2, qy2, qx3, qy3) <= TOUCH) return false;
  if (axisOverlap(-(qy2 - qy1), qx2 - qx1, px0, py0, px1, py1, px2, py2, px3, py3, qx0, qy0, qx1, qy1, qx2, qy2, qx3, qy3) <= TOUCH) return false;
  return true;
}

/**
 * Where a dragged piece lands: its centre on the 10 cm grid, then pushed flush against a wall
 * face it comes within 15 cm of. `storey` holds the walls of the piece's floor.
 */
export function snapPlacement(storey: Plan, position: Vec2, rotation: number, size: readonly number[]): Vec2 {
  let px = Math.round(position[0] / SNAP_GRID) * SNAP_GRID;
  let py = Math.round(position[1] / SNAP_GRID) * SNAP_GRID;
  const d = withDefaults(storey);
  const rad = (rotation * Math.PI) / 180;
  const cos = Math.cos(rad), sin = Math.sin(rad);
  const hw = size[0] / 2, hd = size[1] / 2;
  const dx1 = hw * cos, dy1 = hw * sin;
  const dx2 = -hd * sin, dy2 = hd * cos;
  const c0x = px - dx1 - dx2, c0y = py - dy1 - dy2;
  const c1x = px + dx1 - dx2, c1y = py + dy1 - dy2;
  const c2x = px + dx1 + dx2, c2y = py + dy1 + dy2;
  const c3x = px - dx1 + dx2, c3y = py - dy1 + dy2;

  let bestX = 0, bestY = 0, hasBest = false, bestGap = WALL_SNAP;
  for (const w of storey.walls) {
    const wx = w.b[0] - w.a[0], wy = w.b[1] - w.a[1];
    const L = Math.hypot(wx, wy);
    const invL = L ? 1 / L : 1;
    const dirX = wx * invL, dirY = wy * invL;
    const wax = w.a[0], way = w.a[1];
    const a0 = (c0x - wax) * dirX + (c0y - way) * dirY;
    const a1 = (c1x - wax) * dirX + (c1y - way) * dirY;
    const a2 = (c2x - wax) * dirX + (c2y - way) * dirY;
    const a3 = (c3x - wax) * dirX + (c3y - way) * dirY;
    if (Math.max(a0, a1, a2, a3) < 0 || Math.min(a0, a1, a2, a3) > L) continue;

    const half = (w.thickness ?? (w.exterior ? d.exteriorThickness : d.interiorThickness)) / 2;
    const leftX = dirY, leftY = -dirX;
    const n0 = (c0x - wax) * leftX + (c0y - way) * leftY;
    const n1 = (c1x - wax) * leftX + (c1y - way) * leftY;
    const n2 = (c2x - wax) * leftX + (c2y - way) * leftY;
    const n3 = (c3x - wax) * leftX + (c3y - way) * leftY;
    const minN = Math.min(n0, n1, n2, n3);
    const maxN = Math.max(n0, n1, n2, n3);

    // side = 1: n = wallLeft(w)
    const gapPos = minN - half;
    const absPos = Math.abs(gapPos);
    if (absPos < bestGap && maxN > half) {
      bestGap = absPos;
      bestX = -leftX * gapPos;
      bestY = -leftY * gapPos;
      hasBest = true;
    }
    // side = -1: n = -wallLeft(w)
    const gapNeg = -maxN - half;
    const absNeg = Math.abs(gapNeg);
    if (absNeg < bestGap && -minN > half) {
      bestGap = absNeg;
      bestX = leftX * gapNeg;
      bestY = leftY * gapNeg;
      hasBest = true;
    }
  }
  if (hasBest) {
    px += bestX;
    py += bestY;
  }
  return [Math.round(px * 1000) / 1000, Math.round(py * 1000) / 1000];
}

/**
 * The nearest spot to `near` where a piece is `free` to stand, after `snap`: rings of candidates
 * 10 cm apart, out to a metre and a half. Null when there is none.
 */
export function nearestFreeSpot(near: Vec2, snap: (position: Vec2) => Vec2, free: (position: Vec2) => boolean): Vec2 | null {
  const seen = new Set<string>();
  const tryAt = (x: number, y: number): Vec2 | null => {
    const at = snap([x, y]);
    const key = `${at[0]},${at[1]}`;
    if (seen.has(key)) return null;
    seen.add(key);
    return free(at) ? at : null;
  };
  const zero = tryAt(near[0], near[1]);
  if (zero) return zero;
  for (let r = 1; r <= 15; r++) {
    const count = 8 * r;
    const radius = r * 0.1;
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2;
      const hit = tryAt(near[0] + Math.cos(a) * radius, near[1] + Math.sin(a) * radius);
      if (hit) return hit;
    }
  }
  return null;
}

export type PlacementProblem =
  | { kind: 'furniture'; id: string }
  | { kind: 'wall' | 'door' | 'window'; id: string };

/** A piece as it would stand: its outline and the heights it takes. */
export interface Placed {
  id: string;
  type: Furniture['type'];
  position: Vec2;
  rotation: number;
  /** [width, depth, height]. */
  size: readonly number[];
  elevation?: number;
}

/** Rugs and other flat pieces lie under furniture without counting as in the way. */
const flat = (type: string, height: number) => type === 'rug' || height <= 0.03;

/**
 * What a piece would run into where it stands, if anything: another piece in the look on show,
 * a wall, the swing of a door or the free space of a doorway, or a window it would stand in
 * front of above the sill. Rugs and other flat pieces only meet walls. `storey` holds the piece's floor; `sizeOf` gives other pieces' sizes.
 */
export function placementProblem(storey: Plan, piece: Placed, sizeOf: (f: Furniture) => readonly number[], look: string | null): PlacementProblem | null {
  const rad = (piece.rotation * Math.PI) / 180;
  const cos = Math.cos(rad), sin = Math.sin(rad);
  const hw = piece.size[0] / 2, hd = piece.size[1] / 2;
  const dx1 = hw * cos, dy1 = hw * sin;
  const dx2 = -hd * sin, dy2 = hd * cos;
  const cx = piece.position[0], cy = piece.position[1];
  const px0 = cx - dx1 - dx2, py0 = cy - dy1 - dy2;
  const px1 = cx + dx1 - dx2, py1 = cy + dy1 - dy2;
  const px2 = cx + dx1 + dx2, py2 = cy + dy1 + dy2;
  const px3 = cx - dx1 + dx2, py3 = cy - dy1 + dy2;
  const pMinX = Math.min(px0, px1, px2, px3), pMaxX = Math.max(px0, px1, px2, px3);
  const pMinY = Math.min(py0, py1, py2, py3), pMaxY = Math.max(py0, py1, py2, py3);

  const isFlat = flat(piece.type, piece.size[2]);
  const low = piece.elevation ?? 0, high = low + piece.size[2];
  if (!isFlat) {
    for (const f of storey.furniture ?? []) {
      if (f.id === piece.id || f.roof || f.ground || !shownInOption(f, look)) continue;
      const size = sizeOf(f);
      const fLow = f.elevation ?? 0;
      if (flat(f.type, size[2]) || fLow >= high - TOUCH || fLow + size[2] <= low + TOUCH) continue;
      const fRad = ((f.rotation ?? 0) * Math.PI) / 180;
      const fc = Math.cos(fRad), fs = Math.sin(fRad);
      const fhw = size[0] / 2, fhd = size[1] / 2;
      const fdx1 = fhw * fc, fdy1 = fhw * fs;
      const fdx2 = -fhd * fs, fdy2 = fhd * fc;
      const fx = f.position[0], fy = f.position[1];
      if (quadsOverlapTouch(
        pMinX, pMaxX, pMinY, pMaxY, px0, py0, px1, py1, px2, py2, px3, py3,
        fx - fdx1 - fdx2, fy - fdy1 - fdy2,
        fx + fdx1 - fdx2, fy + fdy1 - fdy2,
        fx + fdx1 + fdx2, fy + fdy1 + fdy2,
        fx - fdx1 + fdx2, fy - fdy1 + fdy2,
      )) return { kind: 'furniture', id: f.id };
    }
  }
  const d = withDefaults(storey);
  for (const w of storey.walls) {
    const wx = w.b[0] - w.a[0], wy = w.b[1] - w.a[1];
    const invL = (Math.hypot(wx, wy) || 1);
    const nx = wy / invL, ny = -wx / invL;
    const half = (w.thickness ?? (w.exterior ? d.exteriorThickness : d.interiorThickness)) / 2;
    const hx = nx * half, hy = ny * half;
    if (quadsOverlapTouch(
      pMinX, pMaxX, pMinY, pMaxY, px0, py0, px1, py1, px2, py2, px3, py3,
      w.a[0] - hx, w.a[1] - hy,
      w.b[0] - hx, w.b[1] - hy,
      w.b[0] + hx, w.b[1] + hy,
      w.a[0] + hx, w.a[1] + hy,
    )) return { kind: 'wall', id: w.id };
  }
  // A door sweeps over a rug and a rug never blocks a window.
  if (isFlat) return null;
  const openings = storey.openings;
  if (!openings?.length) return null;
  const wallsById = new Map<string, Wall>();
  for (const w of storey.walls) wallsById.set(w.id, w);
  const checkRect = (ax: number, ay: number, bx: number, by: number, nx: number, ny: number, from: number, to: number) =>
    quadsOverlapTouch(
      pMinX, pMaxX, pMinY, pMaxY, px0, py0, px1, py1, px2, py2, px3, py3,
      ax + nx * from, ay + ny * from,
      bx + nx * from, by + ny * from,
      bx + nx * to, by + ny * to,
      ax + nx * to, ay + ny * to,
    );
  for (const o of openings) {
    const w = wallsById.get(o.wall);
    if (!w) continue;
    const wx = w.b[0] - w.a[0], wy = w.b[1] - w.a[1];
    const len = Math.hypot(wx, wy) || 1;
    const dirX = wx / len, dirY = wy / len;
    const nx = dirY, ny = -dirX;
    const half = (w.thickness ?? (w.exterior ? d.exteriorThickness : d.interiorThickness)) / 2;
    const s0 = o.offset - o.width / 2, s1 = o.offset + o.width / 2;
    const ax = w.a[0] + dirX * s0, ay = w.a[1] + dirY * s0;
    const bx = w.a[0] + dirX * s1, by = w.a[1] + dirY * s1;
    if (o.type === 'window') {
      const sill = o.sill ?? d.windowSill, top = sill + (o.height ?? d.windowHeight);
      if (high <= sill + TOUCH || low >= top - TOUCH) continue;
      if (checkRect(ax, ay, bx, by, nx, ny, half, half + WINDOW_REACH) || checkRect(ax, ay, bx, by, -nx, -ny, half, half + WINDOW_REACH)) {
        return { kind: 'window', id: o.id };
      }
      continue;
    }
    if (o.type === 'door' || o.type === 'double-door') {
      // The leaf sweeps a square as deep as it is wide on the side it opens to; right is the default.
      const sign = o.swing === 'left' ? 1 : -1;
      const reach = o.type === 'double-door' ? o.width / 2 : o.width;
      if (checkRect(ax, ay, bx, by, nx * sign, ny * sign, half, half + reach)) return { kind: 'door', id: o.id };
      continue;
    }
    if (checkRect(ax, ay, bx, by, nx, ny, half, half + PASSAGE) || checkRect(ax, ay, bx, by, -nx, -ny, half, half + PASSAGE)) {
      return { kind: 'door', id: o.id };
    }
  }
  return null;
}
