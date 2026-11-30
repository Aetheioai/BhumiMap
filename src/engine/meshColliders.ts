import { Pillar, PlacedAsset, Story, Vec2, Wall, WallOpening } from '../types/building';
import { getAssetDefinition } from './assets';
import {
  getObbCorners,
  getWallArcLength,
  isCurvedWall,
  OBB2D,
  sampleWallPolyline,
  subtractPillarIntervals,
} from './geometryKernel';

export interface ColliderOBB3D extends OBB2D {
  id: string;
  kind: 'wall' | 'pillar' | 'asset';
  label: string;
  yMin: number;
  yMax: number;
}

export interface ColliderResolutionResult {
  x: number;
  z: number;
  slid: boolean;
  stillOverlapping: boolean;
  pushedBy: string | null;
}

const COLLIDER_CLEARANCE_M = 0.015; // 15mm crisp architectural breathing clearance

/**
 * Exact 2D Separating Axis Theorem (SAT) Minimum Translation Vector (MTV).
 * Returns the shortest displacement vector (dx, dz) that pushes OBB `a` cleanly out of OBB `b`
 * with `clearanceM` extra separation, or `null` if they do not overlap.
 */
export function computeObbMtv2D(
  a: OBB2D,
  b: OBB2D,
  clearanceM = COLLIDER_CLEARANCE_M
): { dx: number; dz: number; overlap: number } | null {
  const eb: OBB2D = {
    cx: b.cx,
    cz: b.cz,
    hx: b.hx + clearanceM,
    hz: b.hz + clearanceM,
    angle: b.angle,
  };

  // Fast radial broad-phase reject
  const rA = Math.hypot(a.hx, a.hz);
  const rB = Math.hypot(eb.hx, eb.hz);
  if (Math.hypot(a.cx - eb.cx, a.cz - eb.cz) >= rA + rB) {
    return null;
  }

  const cornersA = getObbCorners(a);
  const cornersB = getObbCorners(eb);

  const ca = Math.cos(a.angle);
  const sa = Math.sin(a.angle);
  const cb = Math.cos(eb.angle);
  const sb = Math.sin(eb.angle);

  const axes: Vec2[] = [
    { x: ca, z: sa },
    { x: -sa, z: ca },
    { x: cb, z: sb },
    { x: -sb, z: cb },
  ];

  let minOverlap = Infinity;
  let bestAxisX = 0;
  let bestAxisZ = 0;

  for (const ax of axes) {
    let minA = Infinity;
    let maxA = -Infinity;
    for (const p of cornersA) {
      const proj = p.x * ax.x + p.z * ax.z;
      if (proj < minA) minA = proj;
      if (proj > maxA) maxA = proj;
    }

    let minB = Infinity;
    let maxB = -Infinity;
    for (const p of cornersB) {
      const proj = p.x * ax.x + p.z * ax.z;
      if (proj < minB) minB = proj;
      if (proj > maxB) maxB = proj;
    }

    const overlap = Math.min(maxA, maxB) - Math.max(minA, minB);
    if (overlap <= 0.0005) {
      return null; // Separated along this axis
    }

    if (overlap < minOverlap) {
      minOverlap = overlap;
      // Direct axis from B toward A so push moves A away from B
      const centerDiff = (a.cx - eb.cx) * ax.x + (a.cz - eb.cz) * ax.z;
      const sign = centerDiff >= 0 ? 1 : -1;
      bestAxisX = ax.x * sign;
      bestAxisZ = ax.z * sign;
    }
  }

  if (!Number.isFinite(minOverlap) || minOverlap <= 0) return null;

  return {
    dx: bestAxisX * minOverlap,
    dz: bestAxisZ * minOverlap,
    overlap: minOverlap,
  };
}

/** Build solid-run 3D OBB colliders for every wall in a story (excluding floor-level door/arch voids) */
export function buildWallColliders(story: Story): ColliderOBB3D[] {
  const list: ColliderOBB3D[] = [];
  const defaultH = Math.max(2.2, story.height - story.slabThickness);

  for (const wall of story.walls) {
    const wallH = wall.height !== null ? Math.min(wall.height, defaultH) : defaultH;
    const pts = sampleWallPolyline(wall, isCurvedWall(wall) ? 10 : 1);

    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const segLen = Math.hypot(b.x - a.x, b.z - a.z);
      if (segLen < 0.03) continue;

      if (!isCurvedWall(wall) && wall.openings.length > 0) {
        const solidRuns: Array<[number, number]> = [];
        const floorOpenings = [...wall.openings]
          .filter((o) => o.sillHeight < 0.15)
          .sort((o1, o2) => o1.offset - o2.offset);

        let cursor = 0;
        for (const op of floorOpenings) {
          if (op.offset > cursor + 0.02) {
            solidRuns.push([cursor, Math.min(segLen, op.offset)]);
          }
          cursor = Math.max(cursor, op.offset + op.width);
        }
        if (segLen > cursor + 0.02) {
          solidRuns.push([cursor, segLen]);
        }

        const ux = (b.x - a.x) / segLen;
        const uz = (b.z - a.z) / segLen;
        const ang = Math.atan2(uz, ux);

        for (const [r0, r1] of solidRuns) {
          const runLen = r1 - r0;
          if (runLen < 0.02) continue;
          const mid = (r0 + r1) * 0.5;
          list.push({
            id: wall.id,
            kind: 'wall',
            label: 'wall',
            cx: a.x + ux * mid,
            cz: a.z + uz * mid,
            hx: runLen * 0.5,
            hz: wall.thickness * 0.5,
            angle: ang,
            yMin: 0,
            yMax: wallH,
          });
        }
      } else {
        list.push({
          id: wall.id,
          kind: 'wall',
          label: 'wall',
          cx: (a.x + b.x) * 0.5,
          cz: (a.z + b.z) * 0.5,
          hx: segLen * 0.5,
          hz: wall.thickness * 0.5,
          angle: Math.atan2(b.z - a.z, b.x - a.x),
          yMin: 0,
          yMax: wallH,
        });
      }
    }
  }
  return list;
}

/** Build 3D OBB colliders for all columns/pillars in a story */
export function buildPillarColliders(story: Story, excludePillarId?: string | null): ColliderOBB3D[] {
  const list: ColliderOBB3D[] = [];
  for (const p of story.pillars) {
    if (p.id === excludePillarId) continue;
    list.push({
      id: p.id,
      kind: 'pillar',
      label: `column ${p.label}`,
      cx: p.x,
      cz: p.z,
      hx: p.width * 0.5,
      hz: p.depth * 0.5,
      angle: p.rotation,
      yMin: 0,
      yMax: story.height,
    });
  }
  return list;
}

function getEffectiveBand(assetId: string, elevationY?: number): string {
  const def = getAssetDefinition(assetId);
  if (def?.elevationBand) return def.elevationBand;
  if (def?.isRecessed) return 'recessed';
  const ey = elevationY ?? def?.defaultElevationY ?? 0;
  if (ey >= 2.35) return 'ceiling';
  if (ey >= 1.5) return 'wall-high';
  return 'floor';
}

function getAssetVerticalRange(a: { assetId: string; height: number; elevationY?: number }): [number, number] {
  const def = getAssetDefinition(a.assetId);
  const band = getEffectiveBand(a.assetId, a.elevationY);
  if (band === 'recessed') return [-0.75, 0.05];
  if (band === 'surface-flush') return [0, 0.04];
  const y0 = Math.max(0, a.elevationY ?? def?.defaultElevationY ?? 0);
  return [y0, y0 + Math.max(0.08, a.height)];
}

function bandsCanCollide(
  a: { assetId: string; height: number; elevationY?: number },
  b: { assetId: string; height: number; elevationY?: number }
): boolean {
  const bA = getEffectiveBand(a.assetId, a.elevationY);
  const bB = getEffectiveBand(b.assetId, b.elevationY);
  if (bA === 'surface-flush' || bB === 'surface-flush') return bA === bB;
  if (bA === 'ceiling' || bB === 'ceiling') return bA === bB;
  if (bA === 'wall-high' || bB === 'wall-high') {
    if (a.assetId === 'rain-shower' || b.assetId === 'rain-shower') return false;
    if (bA === bB) return true;
    const [a0, a1] = getAssetVerticalRange(a);
    const [b0, b1] = getAssetVerticalRange(b);
    return Math.min(a1, b1) - Math.max(a0, b0) > 0.1;
  }
  if (bA === 'recessed' || bB === 'recessed') return true;
  const [a0, a1] = getAssetVerticalRange(a);
  const [b0, b1] = getAssetVerticalRange(b);
  return Math.min(a1, b1) - Math.max(a0, b0) > 0.06;
}

/**
 * Iterative SAT/MTV auto-slide mesh collider resolver for furniture & fixtures.
 * Slides the candidate cleanly to the nearest non-overlapping spot along walls, columns,
 * and same-band assets without bouncing or jumping across rooms.
 */
export function resolveAssetColliderPose(
  candidate: {
    id?: string;
    assetId: string;
    x: number;
    z: number;
    width: number;
    depth: number;
    height: number;
    rotation: number;
    elevationY?: number;
  },
  story: Story,
  options?: {
    excludeAssetId?: string | null;
    bypass?: boolean;
    maxIterations?: number;
    maxTotalShiftM?: number;
  }
): ColliderResolutionResult {
  if (options?.bypass) {
    return {
      x: candidate.x,
      z: candidate.z,
      slid: false,
      stillOverlapping: false,
      pushedBy: null,
    };
  }

  const def = getAssetDefinition(candidate.assetId);
  const band = getEffectiveBand(candidate.assetId, candidate.elevationY);
  const [yMin, yMax] = getAssetVerticalRange(candidate);

  // Collect all relevant static colliders in this story
  const obstacles: ColliderOBB3D[] = [];

  // 1. Structural columns & walls (skip for ceiling fans, exterior props, recessed ponds, flush hatches, gates)
  const collideStructure =
    band === 'floor' &&
    candidate.assetId !== 'collapsible-gate' &&
    !def?.isExterior;

  if (collideStructure) {
    obstacles.push(...buildPillarColliders(story));
    obstacles.push(...buildWallColliders(story));
  }

  // 2. Other placed assets in conflicting vertical elevation bands
  for (const other of story.assets) {
    if (other.id === candidate.id || other.id === options?.excludeAssetId) continue;
    if (!bandsCanCollide(candidate, other)) continue;
    const [oy0, oy1] = getAssetVerticalRange(other);
    obstacles.push({
      id: other.id,
      kind: 'asset',
      label: other.label,
      cx: other.x,
      cz: other.z,
      hx: other.width * 0.5,
      hz: other.depth * 0.5,
      angle: other.rotation,
      yMin: oy0,
      yMax: oy1,
    });
  }

  if (obstacles.length === 0) {
    return {
      x: candidate.x,
      z: candidate.z,
      slid: false,
      stillOverlapping: false,
      pushedBy: null,
    };
  }

  let curX = candidate.x;
  let curZ = candidate.z;
  let slid = false;
  let pushedBy: string | null = null;
  const maxIter = options?.maxIterations ?? 6;
  const maxShift = options?.maxTotalShiftM ?? Math.max(1.8, Math.max(candidate.width, candidate.depth) * 1.4);

  for (let iter = 0; iter < maxIter; iter++) {
    let anyPush = false;
    const curObb: OBB2D = {
      cx: curX,
      cz: curZ,
      hx: candidate.width * 0.5,
      hz: candidate.depth * 0.5,
      angle: candidate.rotation,
    };

    // Resolve deepest penetration first for deterministic multi-body stability
    let deepest: { dx: number; dz: number; overlap: number; label: string } | null = null;
    for (const obs of obstacles) {
      if (Math.min(yMax, obs.yMax) - Math.max(yMin, obs.yMin) <= 0.04) continue;
      const clearance = obs.kind === 'wall' ? 0.015 : obs.kind === 'pillar' ? 0.015 : 0.02;
      const mtv = computeObbMtv2D(curObb, obs, clearance);
      if (mtv && (!deepest || mtv.overlap > deepest.overlap)) {
        deepest = { ...mtv, label: obs.label };
      }
    }

    if (!deepest) break;

    const nextX = curX + deepest.dx;
    const nextZ = curZ + deepest.dz;
    if (Math.hypot(nextX - candidate.x, nextZ - candidate.z) > maxShift) {
      // Avoid teleporting an asset across a room when squeezed in an impossible corner
      break;
    }

    curX = nextX;
    curZ = nextZ;
    slid = true;
    anyPush = true;
    if (!pushedBy) pushedBy = deepest.label;
    if (!anyPush) break;
  }

  // Final check to see if any residual overlap remains (e.g., room smaller than furniture)
  let stillOverlapping = false;
  const finalObb: OBB2D = {
    cx: curX,
    cz: curZ,
    hx: candidate.width * 0.5,
    hz: candidate.depth * 0.5,
    angle: candidate.rotation,
  };
  for (const obs of obstacles) {
    if (Math.min(yMax, obs.yMax) - Math.max(yMin, obs.yMin) <= 0.04) continue;
    // Use slightly negative shrink so touching face doesn't count as overlap
    const mtv = computeObbMtv2D(finalObb, obs, -0.025);
    if (mtv && mtv.overlap > 0.02) {
      stillOverlapping = true;
      break;
    }
  }

  return {
    x: Number(curX.toFixed(4)),
    z: Number(curZ.toFixed(4)),
    slid,
    stillOverlapping,
    pushedBy,
  };
}

/**
 * Mesh collider auto-slide resolver for structural columns/pillars:
 * Prevents two columns from overlapping or merging on the same story.
 */
export function resolvePillarColliderPose(
  candidate: {
    id?: string;
    x: number;
    z: number;
    width: number;
    depth: number;
    rotation: number;
  },
  story: Story,
  options?: { excludePillarId?: string | null; bypass?: boolean }
): ColliderResolutionResult {
  if (options?.bypass) {
    return {
      x: candidate.x,
      z: candidate.z,
      slid: false,
      stillOverlapping: false,
      pushedBy: null,
    };
  }

  const others = buildPillarColliders(story, options?.excludePillarId ?? candidate.id);
  let curX = candidate.x;
  let curZ = candidate.z;
  let slid = false;
  let pushedBy: string | null = null;

  for (let iter = 0; iter < 5; iter++) {
    const curObb: OBB2D = {
      cx: curX,
      cz: curZ,
      hx: candidate.width * 0.5,
      hz: candidate.depth * 0.5,
      angle: candidate.rotation,
    };
    let deepest: { dx: number; dz: number; overlap: number; label: string } | null = null;
    for (const obs of others) {
      const mtv = computeObbMtv2D(curObb, obs, 0.04);
      if (mtv && (!deepest || mtv.overlap > deepest.overlap)) {
        deepest = { ...mtv, label: obs.label };
      }
    }
    if (!deepest) break;
    curX += deepest.dx;
    curZ += deepest.dz;
    slid = true;
    if (!pushedBy) pushedBy = deepest.label;
  }

  return {
    x: Number(curX.toFixed(4)),
    z: Number(curZ.toFixed(4)),
    slid,
    stillOverlapping: false,
    pushedBy,
  };
}

/**
 * Opening-along-wall collider resolver:
 * Ensures doors and windows cleanly avoid colliding with structural columns sitting on the wall
 * AND never overlap sibling openings on the same wall (enforcing a clean minimum jamb pier).
 */
export function resolveOpeningOffsetOnWall(
  wall: Wall,
  desiredOffset: number,
  openingWidth: number,
  pillars: Pillar[],
  options?: { excludeOpeningId?: string | null; minGapM?: number; bypass?: boolean }
): { offset: number; adjusted: boolean; blocked: boolean } {
  const wallLen = getWallArcLength(wall);
  const edgeMargin = 0.06;
  const maxOff = Math.max(edgeMargin, wallLen - openingWidth - edgeMargin);
  const clamped = Math.max(edgeMargin, Math.min(maxOff, desiredOffset));

  if (options?.bypass || isCurvedWall(wall)) {
    return { offset: Number(clamped.toFixed(3)), adjusted: Math.abs(clamped - desiredOffset) > 0.002, blocked: false };
  }

  const gap = options?.minGapM ?? 0.08;

  // 1. Start with clear runs between columns intersecting this wall
  const clearFromPillars = subtractPillarIntervals(wall, edgeMargin, wallLen - edgeMargin, pillars);

  // 2. Subtract sibling openings from those clear runs
  const siblingIntervals = wall.openings
    .filter((o) => o.id !== options?.excludeOpeningId)
    .map((o): [number, number] => [o.offset - gap, o.offset + o.width + gap])
    .sort((a, b) => a[0] - b[0]);

  const validSpans: Array<[number, number]> = [];
  for (const [r0, r1] of clearFromPillars) {
    let cursor = r0;
    for (const [b0, b1] of siblingIntervals) {
      if (b1 <= cursor) continue;
      if (b0 >= r1) break;
      if (b0 > cursor) {
        validSpans.push([cursor, Math.min(r1, b0)]);
      }
      cursor = Math.max(cursor, b1);
    }
    if (r1 > cursor) {
      validSpans.push([cursor, r1]);
    }
  }

  // 3. Find closest valid offset across all spans wide enough to hold `openingWidth`
  let bestOff: number | null = null;
  let bestDist = Infinity;

  for (const [s0, s1] of validSpans) {
    if (s1 - s0 < openingWidth - 0.005) continue;
    const minStart = s0;
    const maxStart = Math.max(s0, s1 - openingWidth);
    const candidateOff = Math.max(minStart, Math.min(maxStart, clamped));
    const dist = Math.abs(candidateOff - desiredOffset);
    if (dist < bestDist) {
      bestDist = dist;
      bestOff = candidateOff;
    }
  }

  if (bestOff === null) {
    return { offset: Number(clamped.toFixed(3)), adjusted: false, blocked: true };
  }

  return {
    offset: Number(bestOff.toFixed(3)),
    adjusted: Math.abs(bestOff - desiredOffset) > 0.004,
    blocked: false,
  };
}

/**
 * Filter / sanitize openings along a straight wall strictly for 3D rendering so even legacy
 * overlapping openings never produce broken negative-width masonry fragments.
 */
export function getNonOverlappingOpeningRuns(
  openings: WallOpening[],
  runStart: number,
  runEnd: number
): WallOpening[] {
  const sorted = [...openings].sort((a, b) => a.offset - b.offset);
  const accepted: WallOpening[] = [];
  let cursor = runStart;
  for (const op of sorted) {
    const o0 = op.offset;
    const o1 = op.offset + op.width;
    if (o1 <= runStart + 0.02 || o0 >= runEnd - 0.02) continue;
    if (o0 < cursor - 0.005) continue; // skip overlapping duplicate opening inside same run
    accepted.push(op);
    cursor = o1;
  }
  return accepted;
}
