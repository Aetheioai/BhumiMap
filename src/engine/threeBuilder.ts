import * as THREE from 'three';
import {
  BuildingProject,
  PhysicsReport,
  PhysicsStatus,
  Pillar,
  SelectionTarget,
  Slab,
  Story,
  Wall,
  WallMaterial,
  WallOpening,
} from '../types/building';
import { buildAsset3DGroup } from './assetModels3D';
import { getAssetDefinition } from './assets';
import {
  BEAM_PROUD_EPS,
  COLUMN_PROUD_EPS,
  computeActualPlotSetbacks,
  computeWallCornerExtensions,
  GROUND_LEVEL_Y,
  isCurvedWall,
  PLINTH_HEIGHT_M,
  pointAtWallOffset,
  sampleWallPolyline,
  SLAB_INSET_EPS,
  subtractPillarIntervals,
} from './geometryKernel';
import { getNonOverlappingOpeningRuns } from './meshColliders';
import {
  getExposedBrickTextures,
  getFairConcreteTextures,
  getFloorTileTextures,
  getPlasterTextures,
  getWoodTextures,
} from './textures3D';

export interface BuildSceneOptions {
  heatmapMode: boolean;
  xrayStructural: boolean; // ETABS/Revit structural RCC frame X-Ray mode
  physics: PhysicsReport;
}

export interface BuiltStoryGroup {
  index: number;
  name: string;
  baseY: number;
  height: number;
  group: THREE.Group;
  clipPlane: THREE.Plane;
  /** World XZ center of this story's footprint */
  centerX: number;
  centerZ: number;
}

export interface BuiltBuildingScene {
  root: THREE.Group;
  storyGroups: BuiltStoryGroup[];
  roofGroup: THREE.Group | null;
  roofStoryIndex: number;
  plinthGroup: THREE.Group | null;
  footprintGuide: THREE.LineSegments | null;
  clickables: THREE.Object3D[];
  selectableMap: Map<string, THREE.Object3D>;
  assetObjectMap: Map<string, THREE.Object3D>;
  buildingBounds: { minX: number; maxX: number; minZ: number; maxZ: number };
  boundsCenter: THREE.Vector3;
  boundsRadius: number;
  ownedTextures: THREE.Texture[];
}

export function selectionKey(target: SelectionTarget): string {
  return `${target.type}:${target.storyIndex}:${target.id}`;
}

const HEATMAP_COLORS: Record<PhysicsStatus, number> = {
  ok: 0x16a34a,
  warning: 0xd97706,
  critical: 0xdc2626,
};

// Shared pooled unit geometries (never disposed per scene; slashes GPU buffer allocations)
const SHARED_UNIT_BOX = new THREE.BoxGeometry(1, 1, 1);
SHARED_UNIT_BOX.userData.sharedGeo = true;

const SHARED_UNIT_CYL_16 = new THREE.CylinderGeometry(1, 1, 1, 16);
SHARED_UNIT_CYL_16.userData.sharedGeo = true;

function tagClickable(
  obj: THREE.Object3D,
  type: SelectionTarget['type'],
  id: string,
  storyIndex: number,
  clickables: THREE.Object3D[],
  selectableMap: Map<string, THREE.Object3D>,
  extra?: { parentWallId?: string; isInteractiveDoor?: boolean; draggable?: boolean }
) {
  const selectTarget: SelectionTarget = {
    type,
    id,
    storyIndex,
    ...(extra?.parentWallId ? { parentWallId: extra.parentWallId } : {}),
  };
  const dragRoot = extra?.draggable ? obj : undefined;
  obj.traverse((child) => {
    child.userData = {
      ...child.userData,
      selectTarget,
      ...(dragRoot ? { dragRoot } : {}),
      ...(extra?.isInteractiveDoor ? { isInteractiveDoor: true } : {}),
    };
  });
  clickables.push(obj);
  selectableMap.set(selectionKey(selectTarget), obj);
}

/**
 * Create a BoxGeometry whose UVs are scaled to exact world meters so one shared material
 * renders crisp, unstretched brick/plaster/concrete across every wall piece with ZERO texture cloning.
 */
function createWorldUVBoxGeometry(
  w: number,
  h: number,
  d: number,
  uvScaleX: number,
  uvScaleY: number
): THREE.BoxGeometry {
  const geo = new THREE.BoxGeometry(w, h, d);
  const pos = geo.attributes.position;
  const norm = geo.attributes.normal;
  const uv = geo.attributes.uv;
  for (let i = 0; i < pos.count; i++) {
    const nx = Math.abs(norm.getX(i));
    const ny = Math.abs(norm.getY(i));
    const px = pos.getX(i) + w * 0.5;
    const py = pos.getY(i) + h * 0.5;
    const pz = pos.getZ(i) + d * 0.5;
    if (ny > 0.5) {
      uv.setXY(i, px * uvScaleX, pz * uvScaleX);
    } else if (nx > 0.5) {
      uv.setXY(i, pz * uvScaleX, py * uvScaleY);
    } else {
      uv.setXY(i, px * uvScaleX, py * uvScaleY);
    }
  }
  uv.needsUpdate = true;
  return geo;
}

/** Per-story pooled material bank — guarantees ~15 materials per story instead of 300+ */
interface StoryMaterialBank {
  getWallMat: (mat: WallMaterial, heatColor?: number) => THREE.MeshStandardMaterial;
  segunWood: THREE.MeshStandardMaterial;
  segunDark: THREE.MeshStandardMaterial;
  alumFrame: THREE.MeshStandardMaterial;
  brassMat: THREE.MeshStandardMaterial;
  glassMat: THREE.MeshStandardMaterial;
  chajjaMat: THREE.MeshStandardMaterial;
  shutterSlatMat: THREE.MeshStandardMaterial;
  railMetalMat: THREE.MeshStandardMaterial;
  railBalusterMat: THREE.MeshStandardMaterial;
  railGlassMat: THREE.MeshStandardMaterial;
  getSlabTopMat: (isBalcony: boolean, heatColor?: number) => THREE.MeshStandardMaterial;
  getSlabSideMat: (heatColor?: number) => THREE.MeshStandardMaterial;
  getColumnMat: (isSteel: boolean, heatColor?: number) => THREE.MeshStandardMaterial;
  getBeamMat: (isSteel: boolean, heatColor?: number) => THREE.MeshStandardMaterial;
}

function createStoryMaterialBank(
  clipPlanes: THREE.Plane[],
  xrayStructural: boolean
): StoryMaterialBank {
  const wallCache = new Map<string, THREE.MeshStandardMaterial>();
  const slabTopCache = new Map<string, THREE.MeshStandardMaterial>();
  const slabSideCache = new Map<string, THREE.MeshStandardMaterial>();
  const colCache = new Map<string, THREE.MeshStandardMaterial>();
  const beamCache = new Map<string, THREE.MeshStandardMaterial>();

  const brickTex = getExposedBrickTextures();
  const concreteTex = getFairConcreteTextures();
  const woodTex = getWoodTextures();
  const plasterTex = getPlasterTextures();
  const tileTex = getFloorTileTextures();

  const baseClip = {
    clippingPlanes: clipPlanes,
    clipShadows: true,
  };

  const getWallMat = (mat: WallMaterial, heatColor?: number) => {
    const key = `${mat}:${heatColor ?? ''}`;
    const existing = wallCache.get(key);
    if (existing) return existing;

    let m: THREE.MeshStandardMaterial;
    if (heatColor !== undefined) {
      m = new THREE.MeshStandardMaterial({
        color: heatColor,
        roughness: 0.72,
        metalness: 0.05,
        ...baseClip,
      });
    } else if (mat === 'exposed-brick' || mat === 'jala-brick') {
      m = new THREE.MeshStandardMaterial({
        map: brickTex.map,
        bumpMap: brickTex.bumpMap,
        bumpScale: 0.016,
        roughness: 0.88,
        metalness: 0.02,
        ...baseClip,
      });
    } else if (mat === 'fair-concrete' || mat === 'rcc') {
      m = new THREE.MeshStandardMaterial({
        map: concreteTex.map,
        bumpMap: concreteTex.bumpMap,
        bumpScale: 0.011,
        roughness: 0.82,
        metalness: 0.04,
        ...baseClip,
      });
    } else if (mat === 'timber-louver') {
      m = new THREE.MeshStandardMaterial({
        map: woodTex.map,
        roughness: 0.62,
        metalness: 0.05,
        ...baseClip,
      });
    } else {
      const tint = mat === 'hollow-block' ? 0xe7ebef : mat === 'gypsum-board' ? 0xf6f7f9 : 0xf4f0e8;
      m = new THREE.MeshStandardMaterial({
        color: tint,
        map: plasterTex.map,
        bumpMap: plasterTex.bumpMap,
        bumpScale: 0.004,
        roughness: 0.9,
        metalness: 0.01,
        ...baseClip,
      });
    }
    wallCache.set(key, m);
    return m;
  };

  const getSlabTopMat = (isBalcony: boolean, heatColor?: number) => {
    const key = `${isBalcony ? 'b' : 'f'}:${heatColor ?? ''}`;
    const existing = slabTopCache.get(key);
    if (existing) return existing;
    const m = new THREE.MeshStandardMaterial({
      color: heatColor ?? (isBalcony ? 0xe7e3db : 0xf4f2ed),
      map: heatColor ? undefined : tileTex.map,
      roughness: 0.62,
      metalness: 0.04,
      transparent: xrayStructural,
      opacity: xrayStructural ? 0.46 : 1.0,
      ...baseClip,
    });
    slabTopCache.set(key, m);
    return m;
  };

  const getSlabSideMat = (heatColor?: number) => {
    const key = `${heatColor ?? ''}`;
    const existing = slabSideCache.get(key);
    if (existing) return existing;
    const m = new THREE.MeshStandardMaterial({
      color: heatColor ?? 0xd7dce2,
      roughness: 0.85,
      metalness: 0.02,
      ...baseClip,
    });
    slabSideCache.set(key, m);
    return m;
  };

  const getColumnMat = (isSteel: boolean, heatColor?: number) => {
    const key = `${isSteel ? 's' : 'c'}:${heatColor ?? ''}`;
    const existing = colCache.get(key);
    if (existing) return existing;
    const m = new THREE.MeshStandardMaterial({
      color: heatColor ?? (isSteel ? 0x475569 : 0xcbd2da),
      map: heatColor || isSteel ? undefined : concreteTex.map,
      roughness: isSteel ? 0.35 : 0.78,
      metalness: isSteel ? 0.68 : 0.05,
      ...baseClip,
    });
    colCache.set(key, m);
    return m;
  };

  const getBeamMat = (isSteel: boolean, heatColor?: number) => {
    const key = `${isSteel ? 's' : 'c'}:${heatColor ?? ''}`;
    const existing = beamCache.get(key);
    if (existing) return existing;
    const m = new THREE.MeshStandardMaterial({
      color: heatColor ?? (isSteel ? 0x475569 : 0xcfd5dc),
      roughness: isSteel ? 0.35 : 0.8,
      metalness: isSteel ? 0.65 : 0.04,
      ...baseClip,
    });
    beamCache.set(key, m);
    return m;
  };

  return {
    getWallMat,
    segunWood: new THREE.MeshStandardMaterial({ color: 0x6b3e22, roughness: 0.48, metalness: 0.05, ...baseClip }),
    segunDark: new THREE.MeshStandardMaterial({ color: 0x4b2a16, roughness: 0.55, metalness: 0.05, ...baseClip }),
    alumFrame: new THREE.MeshStandardMaterial({ color: 0x263240, roughness: 0.34, metalness: 0.58, ...baseClip }),
    brassMat: new THREE.MeshStandardMaterial({ color: 0xd4a44a, roughness: 0.28, metalness: 0.85, ...baseClip }),
    glassMat: new THREE.MeshStandardMaterial({
      color: 0xb7d6ec,
      roughness: 0.08,
      metalness: 0.15,
      transparent: true,
      opacity: 0.42,
      ...baseClip,
    }),
    chajjaMat: new THREE.MeshStandardMaterial({ color: 0xe6e8ec, roughness: 0.85, metalness: 0.02, ...baseClip }),
    shutterSlatMat: new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.45, metalness: 0.55, ...baseClip }),
    railMetalMat: new THREE.MeshStandardMaterial({ color: 0x263240, roughness: 0.35, metalness: 0.65, ...baseClip }),
    railBalusterMat: new THREE.MeshStandardMaterial({ color: 0xe8e4dc, roughness: 0.85, metalness: 0.02, ...baseClip }),
    railGlassMat: new THREE.MeshStandardMaterial({
      color: 0xb9d7ec,
      roughness: 0.1,
      metalness: 0.12,
      transparent: true,
      opacity: 0.4,
      ...baseClip,
    }),
    getSlabTopMat,
    getSlabSideMat,
    getColumnMat,
    getBeamMat,
  };
}

/** Subtract blocked 1D intervals from [start, end] and return clean positive sub-spans */
function subtractIntervals1D(
  start: number,
  end: number,
  blocked: Array<[number, number]>,
  minSpan = 0.08
): Array<[number, number]> {
  if (end - start < minSpan) return [];
  const sorted = blocked
    .filter(([a, b]) => b > start && a < end)
    .sort((a, b) => a[0] - b[0]);

  const out: Array<[number, number]> = [];
  let cursor = start;
  for (const [b0, b1] of sorted) {
    if (b0 > cursor + minSpan) {
      out.push([cursor, Math.min(end, b0)]);
    }
    cursor = Math.max(cursor, b1);
    if (cursor >= end) break;
  }
  if (end - cursor >= minSpan) {
    out.push([cursor, end]);
  }
  return out;
}

/** Build a true extruded floor/roof slab with exact rectangular cutouts (stairwells, lifts, duplex voids) */
function buildSlabMeshWithCutouts(
  slab: Slab,
  yBottom: number,
  thickness: number,
  topMat: THREE.Material,
  sideMat: THREE.Material
): THREE.Mesh {
  const inset = SLAB_INSET_EPS;
  const x0 = slab.x + inset;
  const z0 = slab.z + inset;
  const w = Math.max(0.1, slab.width - inset * 2);
  const d = Math.max(0.1, slab.depth - inset * 2);

  // Shape lives in XY plane; rotated -PI/2 around X so shape X -> world +X, shape Y -> world -Z
  const shape = new THREE.Shape();
  shape.moveTo(x0, -z0);
  shape.lineTo(x0 + w, -z0);
  shape.lineTo(x0 + w, -(z0 + d));
  shape.lineTo(x0, -(z0 + d));
  shape.closePath();

  for (const c of slab.cutouts ?? []) {
    const cx0 = Math.max(x0 + 0.04, c.x);
    const cx1 = Math.min(x0 + w - 0.04, c.x + c.width);
    const cz0 = Math.max(z0 + 0.04, c.z);
    const cz1 = Math.min(z0 + d - 0.04, c.z + c.depth);
    if (cx1 - cx0 > 0.12 && cz1 - cz0 > 0.12) {
      const hole = new THREE.Path();
      hole.moveTo(cx0, -cz0);
      hole.lineTo(cx0, -cz1);
      hole.lineTo(cx1, -cz1);
      hole.lineTo(cx1, -cz0);
      hole.closePath();
      shape.holes.push(hole);
    }
  }

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: thickness,
    bevelEnabled: false,
    curveSegments: 1,
  });
  geo.rotateX(-Math.PI * 0.5);

  const pos = geo.attributes.position;
  const norm = geo.attributes.normal;
  const uv = geo.attributes.uv;
  for (let i = 0; i < pos.count; i++) {
    const ny = Math.abs(norm.getY(i));
    if (ny > 0.5) {
      uv.setXY(i, pos.getX(i) * 0.42, pos.getZ(i) * 0.42);
    } else {
      uv.setXY(i, (pos.getX(i) + pos.getZ(i)) * 0.5, pos.getY(i));
    }
  }
  uv.needsUpdate = true;

  const mesh = new THREE.Mesh(geo, [topMat, sideMat]);
  mesh.position.y = yBottom;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

/** Build a smooth extruded curved arc wall with world-scale UVs */
function buildCurvedWallMesh(wall: Wall, wallH: number, mat: THREE.Material): THREE.Mesh {
  const pts = sampleWallPolyline(wall, 18);
  const halfT = wall.thickness * 0.5;
  const shape = new THREE.Shape();

  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const lx = p.x + p.nx * halfT;
    const lz = p.z + p.nz * halfT;
    if (i === 0) shape.moveTo(lx, -lz);
    else shape.lineTo(lx, -lz);
  }
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    const rx = p.x - p.nx * halfT;
    const rz = p.z - p.nz * halfT;
    shape.lineTo(rx, -rz);
  }
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: wallH,
    bevelEnabled: false,
    curveSegments: 1,
  });
  geo.rotateX(-Math.PI * 0.5);

  const pos = geo.attributes.position;
  const uv = geo.attributes.uv;
  for (let i = 0; i < pos.count; i++) {
    uv.setXY(i, (pos.getX(i) + pos.getZ(i)) * 0.45, pos.getY(i) * 0.45);
  }
  uv.needsUpdate = true;

  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

/**
 * Determine true outward normal sign (+1 or -1 in local opening Z space) for an exterior window chajja.
 * Local opening frame has +X along wall direction (cos a, sin a), +Z along (-sin a, cos a).
 */
function resolveOutwardChajjaSign(
  wall: Wall,
  pt: { x: number; z: number; angle: number },
  story: Story,
  centroidX: number,
  centroidZ: number
): 1 | -1 {
  const nzX = -Math.sin(pt.angle);
  const nzZ = Math.cos(pt.angle);
  const probe = wall.thickness * 0.5 + 0.45;
  const plusX = pt.x + nzX * probe;
  const plusZ = pt.z + nzZ * probe;
  const minusX = pt.x - nzX * probe;
  const minusZ = pt.z - nzZ * probe;

  const pointInsideFloor = (x: number, z: number) =>
    story.slabs.some(
      (s) =>
        s.type === 'floor' &&
        x >= s.x + 0.05 &&
        x <= s.x + s.width - 0.05 &&
        z >= s.z + 0.05 &&
        z <= s.z + s.depth - 0.05
    );

  const plusIn = pointInsideFloor(plusX, plusZ);
  const minusIn = pointInsideFloor(minusX, minusZ);
  if (plusIn && !minusIn) return -1;
  if (minusIn && !plusIn) return 1;

  // Fallback: pick side farther from building centroid
  const dPlus = Math.hypot(plusX - centroidX, plusZ - centroidZ);
  const dMinus = Math.hypot(minusX - centroidX, minusZ - centroidZ);
  return dPlus >= dMinus ? 1 : -1;
}

/** Build authentic Doors, Thai Aluminum + MS Grill Windows, Rolling Shutters & Outward Monsoon Chajjas using pooled unit boxes & shared materials */
function buildOpening3DGroup(
  wall: Wall,
  op: WallOpening,
  story: Story,
  centroidX: number,
  centroidZ: number,
  bank: StoryMaterialBank,
  clickables: THREE.Object3D[],
  selectableMap: Map<string, THREE.Object3D>
): THREE.Group {
  const g = new THREE.Group();
  const pt = pointAtWallOffset(wall, op.offset + op.width * 0.5);
  g.position.set(pt.x, op.sillHeight, pt.z);
  g.rotation.y = -pt.angle;

  const t = wall.thickness;
  const frameDepth = t + 0.024;
  const openRatio = op.openRatio ?? (op.kind.startsWith('door') ? 0.18 : 0);

  const addPart = (
    pw: number,
    ph: number,
    pd: number,
    px: number,
    py: number,
    pz: number,
    mat: THREE.Material,
    parent: THREE.Object3D = g,
    castShadow = true
  ) => {
    const sw = Math.max(0.008, pw);
    const sh = Math.max(0.008, ph);
    const sd = Math.max(0.008, pd);
    const m = new THREE.Mesh(SHARED_UNIT_BOX, mat);
    m.scale.set(sw, sh, sd);
    m.position.set(px, py, pz);
    // Keep shadow pass fast by skipping thin bars, mullions, glass panes & handles
    const substantial = Math.max(sw, sd) >= 0.055 && sh >= 0.05 && mat !== bank.glassMat;
    m.castShadow = castShadow && substantial;
    m.receiveShadow = mat !== bank.glassMat;
    parent.add(m);
    return m;
  };

  const isDoor = op.kind === 'door-single' || op.kind === 'door-double' || op.kind === 'door-sliding';

  if (op.kind === 'arch-opening') {
    addPart(0.06, op.height, frameDepth, -op.width * 0.5 + 0.03, op.height * 0.5, 0, bank.chajjaMat);
    addPart(0.06, op.height, frameDepth, op.width * 0.5 - 0.03, op.height * 0.5, 0, bank.chajjaMat);
    addPart(op.width, 0.08, frameDepth, 0, op.height - 0.04, 0, bank.chajjaMat);
  } else if (op.kind === 'shutter-shop') {
    addPart(0.07, op.height, frameDepth, -op.width * 0.5 + 0.035, op.height * 0.5, 0, bank.alumFrame);
    addPart(0.07, op.height, frameDepth, op.width * 0.5 - 0.035, op.height * 0.5, 0, bank.alumFrame);
    addPart(op.width + 0.14, 0.24, frameDepth + 0.16, 0, op.height - 0.12, 0.06, bank.alumFrame);
    const closedFrac = 1 - Math.min(0.85, openRatio > 0 ? openRatio : 0.72);
    const shutterH = Math.max(0.28, (op.height - 0.24) * closedFrac);
    addPart(op.width - 0.12, shutterH, 0.04, 0, op.height - 0.24 - shutterH * 0.5, 0, bank.shutterSlatMat);
  } else if (op.kind === 'door-single' || op.kind === 'door-double') {
    const jW = 0.055;
    addPart(jW, op.height, frameDepth, -op.width * 0.5 + jW * 0.5, op.height * 0.5, 0, bank.segunDark);
    addPart(jW, op.height, frameDepth, op.width * 0.5 - jW * 0.5, op.height * 0.5, 0, bank.segunDark);
    addPart(op.width, jW, frameDepth, 0, op.height - jW * 0.5, 0, bank.segunDark);

    const innerW = op.width - jW * 2;
    const innerH = op.height - jW - 0.015;
    const maxAngle = Math.PI * 0.48 * openRatio;

    const buildLeaf = (leafW: number, hingeX: number, dir: 1 | -1) => {
      const pivot = new THREE.Group();
      pivot.position.set(hingeX, 0.01, op.swing * (t * 0.42));
      pivot.rotation.y = dir * -op.swing * maxAngle;
      addPart(leafW, innerH, 0.044, dir * leafW * 0.5, innerH * 0.5, 0, bank.segunWood, pivot, true);
      addPart(leafW * 0.68, innerH * 0.36, 0.054, dir * leafW * 0.5, innerH * 0.72, 0, bank.segunDark, pivot, false);
      addPart(leafW * 0.68, innerH * 0.32, 0.054, dir * leafW * 0.5, innerH * 0.26, 0, bank.segunDark, pivot, false);
      addPart(0.03, 0.14, 0.09, dir * (leafW - 0.085), 1.0, 0, bank.brassMat, pivot, false);
      g.add(pivot);
    };

    if (op.kind === 'door-single') {
      buildLeaf(innerW - 0.008, -innerW * 0.5, 1);
    } else {
      const halfW = innerW * 0.5 - 0.006;
      buildLeaf(halfW, -innerW * 0.5, 1);
      buildLeaf(halfW, innerW * 0.5, -1);
    }
  } else if (op.kind === 'door-sliding') {
    const fW = 0.05;
    addPart(fW, op.height, frameDepth, -op.width * 0.5 + fW * 0.5, op.height * 0.5, 0, bank.alumFrame);
    addPart(fW, op.height, frameDepth, op.width * 0.5 - fW * 0.5, op.height * 0.5, 0, bank.alumFrame);
    addPart(op.width, fW, frameDepth, 0, op.height - fW * 0.5, 0, bank.alumFrame);
    addPart(op.width, 0.03, frameDepth, 0, 0.015, 0, bank.alumFrame, g, false);

    const sashW = (op.width - fW * 2) * 0.52;
    const sashH = op.height - fW - 0.04;
    const slideShift = openRatio * (sashW * 0.78);
    addPart(sashW, sashH, 0.018, -op.width * 0.25 + fW * 0.5, sashH * 0.5 + 0.03, -0.025, bank.glassMat, g, false);
    addPart(0.035, sashH, 0.035, -op.width * 0.25 + sashW * 0.5, sashH * 0.5 + 0.03, -0.025, bank.alumFrame, g, false);
    addPart(sashW, sashH, 0.018, op.width * 0.25 - fW * 0.5 - slideShift, sashH * 0.5 + 0.03, 0.025, bank.glassMat, g, false);
    addPart(0.035, sashH, 0.035, op.width * 0.25 - sashW * 0.5 - slideShift, sashH * 0.5 + 0.03, 0.025, bank.alumFrame, g, false);
  } else {
    const fW = 0.045;
    addPart(fW, op.height, frameDepth, -op.width * 0.5 + fW * 0.5, op.height * 0.5, 0, bank.alumFrame);
    addPart(fW, op.height, frameDepth, op.width * 0.5 - fW * 0.5, op.height * 0.5, 0, bank.alumFrame);
    addPart(op.width, fW, frameDepth, 0, op.height - fW * 0.5, 0, bank.alumFrame);
    addPart(op.width + 0.06, 0.04, frameDepth + 0.04, 0, 0.02, 0, bank.chajjaMat, g, false);
    addPart(0.035, op.height - fW * 2, 0.045, 0, op.height * 0.5, 0, bank.alumFrame, g, false);
    addPart(op.width - fW * 2, op.height - fW * 2, 0.016, 0, op.height * 0.5, 0, bank.glassMat, g, false);

    // Lightweight MS security grill bars (zero shadow-cast cost!)
    if (op.hasGrill !== false) {
      const barCount = Math.max(3, Math.round((op.height - 0.12) / 0.28));
      for (let i = 1; i < barCount; i++) {
        const by = (op.height * i) / barCount;
        addPart(op.width - fW * 2, 0.013, 0.013, 0, by, -t * 0.22, bank.alumFrame, g, false);
      }
      const vBars = Math.max(2, Math.round(op.width / 0.42));
      for (let i = 1; i < vBars; i++) {
        const bx = -op.width * 0.5 + (op.width * i) / vBars;
        addPart(0.013, op.height - fW * 2, 0.013, bx, op.height * 0.5, -t * 0.22, bank.alumFrame, g, false);
      }
    }

    // Exterior Monsoon RCC Chajja — guaranteed to project OUTWARD away from building interior
    if (op.hasChajja !== false && wall.thickness >= 0.19) {
      const outSign = resolveOutwardChajjaSign(wall, pt, story, centroidX, centroidZ);
      const chajjaDepth = 0.44;
      addPart(
        op.width + 0.26,
        0.072,
        chajjaDepth,
        0,
        op.height + 0.038,
        outSign * (t * 0.5 + chajjaDepth * 0.5 - 0.02),
        bank.chajjaMat,
        g,
        true
      );
    }
  }

  tagClickable(g, 'opening', op.id, story.index, clickables, selectableMap, {
    parentWallId: wall.id,
    isInteractiveDoor: isDoor || op.kind === 'shutter-shop',
  });
  return g;
}

/**
 * Compute exact symmetrical beam trim offsets at endpoints where structural columns sit,
 * so beams butt cleanly to column faces with ZERO interior clipping or Z-fighting.
 */
function computeBeamTrim(
  x1: number,
  z1: number,
  x2: number,
  z2: number,
  pillars: Pillar[]
): { trimStart: number; trimEnd: number } {
  const dx = x2 - x1;
  const dz = z2 - z1;
  const len = Math.hypot(dx, dz);
  if (len < 0.1) return { trimStart: 0, trimEnd: 0 };
  const ux = dx / len;
  const uz = dz / len;

  let trimStart = 0.008;
  let trimEnd = 0.008;

  for (const p of pillars) {
    // Project column half-extent onto beam axis
    const cos = Math.cos(p.rotation);
    const sin = Math.sin(p.rotation);
    const axisProj =
      Math.abs(ux * cos + uz * sin) * (p.width * 0.5) +
      Math.abs(ux * -sin + uz * cos) * (p.depth * 0.5) +
      COLUMN_PROUD_EPS;

    const d1 = Math.hypot(p.x - x1, p.z - z1);
    if (d1 < axisProj + 0.14) {
      const along1 = (p.x - x1) * ux + (p.z - z1) * uz;
      trimStart = Math.max(trimStart, along1 + axisProj);
    }

    const d2 = Math.hypot(p.x - x2, p.z - z2);
    if (d2 < axisProj + 0.14) {
      const along2 = (x2 - p.x) * ux + (z2 - p.z) * uz;
      trimEnd = Math.max(trimEnd, along2 + axisProj);
    }
  }

  return { trimStart, trimEnd };
}

/**
 * Find the exact maximum drop-beam soffit depth directly overhead a straight wall segment.
 * Returns 0 if no beam runs collinearly along this wall.
 */
function findExactOverheadBeamDrop(wall: Wall, story: Story): number {
  if (isCurvedWall(wall)) return 0;
  const wdx = wall.x2 - wall.x1;
  const wdz = wall.z2 - wall.z1;
  const wLen = Math.hypot(wdx, wdz);
  if (wLen < 0.05) return 0;
  const wux = wdx / wLen;
  const wuz = wdz / wLen;

  let maxDrop = 0;
  for (const b of story.beams) {
    const bdx = b.x2 - b.x1;
    const bdz = b.z2 - b.z1;
    const bLen = Math.hypot(bdx, bdz);
    if (bLen < 0.08) continue;
    const bux = bdx / bLen;
    const buz = bdz / bLen;

    // Must be collinear (parallel + within 12 cm laterally)
    if (Math.abs(wux * bux + wuz * buz) < 0.96) continue;
    const perp = Math.abs((b.x1 - wall.x1) * -wuz + (b.z1 - wall.z1) * wux);
    if (perp > Math.max(wall.thickness, b.width) * 0.6 + 0.06) continue;

    // Must actually overlap along the wall axis
    const t1 = (b.x1 - wall.x1) * wux + (b.z1 - wall.z1) * wuz;
    const t2 = (b.x2 - wall.x1) * wux + (b.z2 - wall.z1) * wuz;
    const lo = Math.min(t1, t2);
    const hi = Math.max(t1, t2);
    const overlap = Math.min(wLen, hi) - Math.max(0, lo);
    if (overlap > 0.2) {
      const dropH = Math.max(0.12, b.depth - story.slabThickness);
      if (dropH > maxDrop) maxDrop = dropH;
    }
  }
  return maxDrop;
}

/**
 * Build a clean balcony railing along only the genuinely open outer spans of a balcony slab,
 * subtracting adjacent slabs, collinear walls, AND columns so railings never clip through anything!
 */
function buildCleanBalconyRailings(
  slab: Slab,
  story: Story,
  bank: StoryMaterialBank,
  targetGroup: THREE.Group
): void {
  const railH = 0.96;
  const inset = 0.06;
  const isBaluster = slab.railingStyle === 'baluster';
  const railMat = isBaluster ? bank.railBalusterMat : bank.railMetalMat;

  const edges: Array<{
    x1: number;
    z1: number;
    x2: number;
    z2: number;
    outX: number;
    outZ: number;
  }> = [
    { x1: slab.x + inset, z1: slab.z + slab.depth - inset, x2: slab.x + slab.width - inset, z2: slab.z + slab.depth - inset, outX: 0, outZ: 1 }, // South
    { x1: slab.x + inset, z1: slab.z + inset, x2: slab.x + slab.width - inset, z2: slab.z + inset, outX: 0, outZ: -1 }, // North
    { x1: slab.x + inset, z1: slab.z + inset, x2: slab.x + inset, z2: slab.z + slab.depth - inset, outX: -1, outZ: 0 }, // West
    { x1: slab.x + slab.width - inset, z1: slab.z + inset, x2: slab.x + slab.width - inset, z2: slab.z + slab.depth - inset, outX: 1, outZ: 0 }, // East
  ];

  for (const edge of edges) {
    const edx = edge.x2 - edge.x1;
    const edz = edge.z2 - edge.z1;
    const edgeLen = Math.hypot(edx, edz);
    if (edgeLen < 0.25) continue;
    const eux = edx / edgeLen;
    const euz = edz / edgeLen;
    const ang = Math.atan2(edz, edx);

    const blocked: Array<[number, number]> = [];

    // 1. Subtract intervals where another slab abuts the outward side of this edge
    for (const other of story.slabs) {
      if (other.id === slab.id) continue;
      // Check if `other` covers a strip just outside this edge
      const probeX = edge.x1 + eux * (edgeLen * 0.5) + edge.outX * 0.14;
      const probeZ = edge.z1 + euz * (edgeLen * 0.5) + edge.outZ * 0.14;
      // For horizontal edge (euz ~ 0), check Z band overlap then project X
      if (Math.abs(euz) < 0.1) {
        if (probeZ >= other.z - 0.18 && probeZ <= other.z + other.depth + 0.18) {
          const s0 = (other.x - edge.x1) * eux;
          const s1 = (other.x + other.width - edge.x1) * eux;
          blocked.push([Math.min(s0, s1) - 0.04, Math.max(s0, s1) + 0.04]);
        }
      } else {
        if (probeX >= other.x - 0.18 && probeX <= other.x + other.width + 0.18) {
          const s0 = (other.z - edge.z1) * euz;
          const s1 = (other.z + other.depth - edge.z1) * euz;
          blocked.push([Math.min(s0, s1) - 0.04, Math.max(s0, s1) + 0.04]);
        }
      }
    }

    // 2. Subtract collinear walls lying along this balcony edge
    for (const w of story.walls) {
      if (isCurvedWall(w)) continue;
      const wdx = w.x2 - w.x1;
      const wdz = w.z2 - w.z1;
      const wLen = Math.hypot(wdx, wdz);
      if (wLen < 0.1) continue;
      const wux = wdx / wLen;
      const wuz = wdz / wLen;
      if (Math.abs(eux * wux + euz * wuz) < 0.94) continue;
      const perp = Math.abs((w.x1 - edge.x1) * -euz + (w.z1 - edge.z1) * eux);
      if (perp > w.thickness * 0.5 + 0.2) continue;
      const t1 = (w.x1 - edge.x1) * eux + (w.z1 - edge.z1) * euz;
      const t2 = (w.x2 - edge.x1) * eux + (w.z2 - edge.z1) * euz;
      blocked.push([Math.min(t1, t2) - 0.05, Math.max(t1, t2) + 0.05]);
    }

    // 3. Subtract structural columns sitting along this edge so handrails terminate crisply at column faces
    for (const p of story.pillars) {
      const perp = Math.abs((p.x - edge.x1) * -euz + (p.z - edge.z1) * eux);
      const halfExtent = Math.max(p.width, p.depth) * 0.5 + 0.06;
      if (perp > halfExtent + 0.08) continue;
      const along = (p.x - edge.x1) * eux + (p.z - edge.z1) * euz;
      blocked.push([along - halfExtent, along + halfExtent]);
    }

    const openSpans = subtractIntervals1D(0, edgeLen, blocked, 0.22);
    for (const [s0, s1] of openSpans) {
      const spanLen = s1 - s0;
      const midS = (s0 + s1) * 0.5;
      const mx = edge.x1 + eux * midS;
      const mz = edge.z1 + euz * midS;

      const railGroup = new THREE.Group();
      railGroup.position.set(mx, 0, mz);
      railGroup.rotation.y = -ang;

      // Top handrail
      const topBar = new THREE.Mesh(SHARED_UNIT_BOX, railMat);
      topBar.scale.set(spanLen, 0.045, 0.05);
      topBar.position.set(0, railH, 0);
      topBar.castShadow = false;
      topBar.receiveShadow = true;
      railGroup.add(topBar);

      // Bottom curb
      const botBar = new THREE.Mesh(SHARED_UNIT_BOX, railMat);
      botBar.scale.set(spanLen, 0.075, 0.075);
      botBar.position.set(0, 0.0375, 0);
      botBar.receiveShadow = true;
      railGroup.add(botBar);

      if (slab.railingStyle === 'glass-ms') {
        const pane = new THREE.Mesh(SHARED_UNIT_BOX, bank.railGlassMat);
        pane.scale.set(Math.max(0.06, spanLen - 0.06), railH - 0.14, 0.016);
        pane.position.set(0, 0.075 + (railH - 0.14) * 0.5, 0);
        railGroup.add(pane);
      }

      const postStep = isBaluster ? 0.28 : 1.05;
      const count = Math.max(2, Math.floor(spanLen / postStep));
      const postW = isBaluster ? 0.052 : 0.032;
      for (let i = 0; i <= count; i++) {
        const px = -spanLen * 0.5 + 0.025 + (i / count) * Math.max(0.01, spanLen - 0.05);
        const post = new THREE.Mesh(SHARED_UNIT_BOX, railMat);
        post.scale.set(postW, railH - 0.06, 0.036);
        post.position.set(px, railH * 0.5, 0);
        post.castShadow = false;
        post.receiveShadow = true;
        railGroup.add(post);
      }

      targetGroup.add(railGroup);
    }
  }
}

/**
 * Build exact roof slab + true outer-perimeter parapet (no floating across L-shaped voids,
 * zero corner coping Z-fighting) + Chilerkotha stairhead + Gazi water tank.
 */
function buildRoofGroup(
  topStory: Story,
  clearH: number,
  xrayStructural: boolean
): THREE.Group | null {
  const roofableSlabs = topStory.slabs.filter((s) => s.type === 'floor' || s.hasRoofSlab);
  if (roofableSlabs.length === 0) return null;

  const roofGroup = new THREE.Group();
  const roofTopY = clearH + topStory.slabThickness;
  const concreteTex = getFairConcreteTextures();

  const roofMat = new THREE.MeshStandardMaterial({
    map: concreteTex.map,
    color: 0xe6ebf0,
    roughness: 0.84,
    metalness: 0.02,
    transparent: xrayStructural,
    opacity: xrayStructural ? 0.48 : 1.0,
  });
  const parapetMat = new THREE.MeshStandardMaterial({
    color: 0xf4f0e8,
    roughness: 0.88,
    metalness: 0.02,
  });
  const copingMat = new THREE.MeshStandardMaterial({
    color: 0x64748b,
    roughness: 0.72,
    metalness: 0.08,
  });

  const hasStair = topStory.assets.some((a) => getAssetDefinition(a.assetId)?.isStair);
  let mainSlab = roofableSlabs[0];
  let maxArea = 0;

  for (const s of roofableSlabs) {
    const area = s.width * s.depth;
    if (area > maxArea) {
      maxArea = area;
      mainSlab = s;
    }
    const roofSlabDef: Slab = {
      ...s,
      cutouts: hasStair ? s.cutouts : [],
    };
    const yOff = s.type === 'balcony' ? -0.002 : 0;
    const rMesh = buildSlabMeshWithCutouts(roofSlabDef, clearH + yOff, topStory.slabThickness, roofMat, copingMat);
    roofGroup.add(rMesh);
  }

  // Exact perimeter parapet per roofable slab edge (subtracts interior seams shared with adjacent roof slabs!)
  if (!xrayStructural) {
    const parapetH = 1.02;
    const pt = 0.14;
    const inset = SLAB_INSET_EPS;

    for (const s of roofableSlabs) {
      const x0 = s.x + inset;
      const x1 = s.x + s.width - inset;
      const z0 = s.z + inset;
      const z1 = s.z + s.depth - inset;
      if (x1 - x0 < 0.4 || z1 - z0 < 0.4) continue;

      const slabEdges: Array<{
        axis: 'x' | 'z';
        start: number;
        end: number;
        fixedCoord: number;
        outDir: -1 | 1;
      }> = [
        { axis: 'x', start: x0, end: x1, fixedCoord: z0 + pt * 0.5, outDir: -1 }, // North
        { axis: 'x', start: x0, end: x1, fixedCoord: z1 - pt * 0.5, outDir: 1 }, // South
        { axis: 'z', start: z0 + pt, end: z1 - pt, fixedCoord: x0 + pt * 0.5, outDir: -1 }, // West (butts inside N/S)
        { axis: 'z', start: z0 + pt, end: z1 - pt, fixedCoord: x1 - pt * 0.5, outDir: 1 }, // East (butts inside N/S)
      ];

      for (const e of slabEdges) {
        const blocked: Array<[number, number]> = [];
        for (const other of roofableSlabs) {
          if (other.id === s.id) continue;
          if (e.axis === 'x') {
            const probeZ = (e.outDir === -1 ? z0 : z1) + e.outDir * 0.12;
            if (probeZ >= other.z - 0.12 && probeZ <= other.z + other.depth + 0.12) {
              blocked.push([other.x - 0.02, other.x + other.width + 0.02]);
            }
          } else {
            const probeX = (e.outDir === -1 ? x0 : x1) + e.outDir * 0.12;
            if (probeX >= other.x - 0.12 && probeX <= other.x + other.width + 0.12) {
              blocked.push([other.z - 0.02, other.z + other.depth + 0.02]);
            }
          }
        }

        const spans = subtractIntervals1D(e.start, e.end, blocked, 0.16);
        for (const [a, b] of spans) {
          const spanLen = b - a;
          const mid = (a + b) * 0.5;
          const pw = e.axis === 'x' ? spanLen : pt;
          const pd = e.axis === 'x' ? pt : spanLen;
          const px = e.axis === 'x' ? mid : e.fixedCoord;
          const pz = e.axis === 'x' ? e.fixedCoord : mid;

          const wallP = new THREE.Mesh(SHARED_UNIT_BOX, parapetMat);
          wallP.scale.set(pw, parapetH, pd);
          wallP.position.set(px, roofTopY + parapetH * 0.5, pz);
          wallP.castShadow = true;
          wallP.receiveShadow = true;
          roofGroup.add(wallP);

          // Coping cap: X-edges carry full corner cap (+0.04m); Z-edges butt cleanly between them (-0.04m) -> ZERO corner Z-fighting!
          const capW = e.axis === 'x' ? spanLen + 0.04 : pt + 0.04;
          const capD = e.axis === 'x' ? pt + 0.04 : Math.max(0.06, spanLen - 0.04);
          const cap = new THREE.Mesh(SHARED_UNIT_BOX, copingMat);
          cap.scale.set(capW, 0.055, capD);
          cap.position.set(px, roofTopY + parapetH + 0.028, pz);
          cap.receiveShadow = true;
          roofGroup.add(cap);
        }
      }
    }

    // Authentic Bangladeshi Chilerkotha (stairhead room) + Gazi Overhead Water Tank
    const stairAsset = topStory.assets.find((a) => getAssetDefinition(a.assetId)?.isStair);
    if (stairAsset) {
      const hostSlab =
        roofableSlabs.find(
          (s) =>
            stairAsset.x >= s.x &&
            stairAsset.x <= s.x + s.width &&
            stairAsset.z >= s.z &&
            stairAsset.z <= s.z + s.depth
        ) ?? mainSlab;

      const chW = Math.min(hostSlab.width - 0.5, Math.max(2.2, stairAsset.width + 0.3));
      const chD = Math.min(hostSlab.depth - 0.5, Math.max(3.0, stairAsset.depth + 0.32));
      const chH = 2.52;
      const chX = Math.max(
        hostSlab.x + chW * 0.5 + 0.18,
        Math.min(hostSlab.x + hostSlab.width - chW * 0.5 - 0.18, stairAsset.x)
      );
      const chZ = Math.max(
        hostSlab.z + chD * 0.5 + 0.18,
        Math.min(hostSlab.z + hostSlab.depth - chD * 0.5 - 0.18, stairAsset.z)
      );

      const chRoom = new THREE.Mesh(SHARED_UNIT_BOX, parapetMat);
      chRoom.scale.set(chW, chH, chD);
      chRoom.position.set(chX, roofTopY + chH * 0.5, chZ);
      chRoom.castShadow = true;
      chRoom.receiveShadow = true;
      roofGroup.add(chRoom);

      const chRoof = new THREE.Mesh(SHARED_UNIT_BOX, copingMat);
      chRoof.scale.set(chW + 0.42, 0.14, chD + 0.42);
      chRoof.position.set(chX, roofTopY + chH + 0.07, chZ);
      chRoof.castShadow = true;
      chRoof.receiveShadow = true;
      roofGroup.add(chRoof);

      const chDoorMat = new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.45, metalness: 0.4 });
      const chDoor = new THREE.Mesh(SHARED_UNIT_BOX, chDoorMat);
      chDoor.scale.set(0.86, 2.04, 0.05);
      const slabMidZ = hostSlab.z + hostSlab.depth * 0.5;
      const doorSideZ = chZ > slabMidZ ? chZ - chD * 0.5 - 0.026 : chZ + chD * 0.5 + 0.026;
      chDoor.position.set(chX, roofTopY + 1.02, doorSideZ);
      roofGroup.add(chDoor);

      const tank = buildAsset3DGroup('water-tank-gazi', 1.32, 1.32, 1.56, {});
      tank.position.set(chX, roofTopY + chH + 0.14, chZ);
      roofGroup.add(tank);
    } else if (mainSlab) {
      const tank = buildAsset3DGroup('water-tank-gazi', 1.26, 1.26, 1.5, {});
      tank.position.set(
        mainSlab.x + Math.min(1.2, mainSlab.width * 0.25),
        roofTopY,
        mainSlab.z + Math.min(1.2, mainSlab.depth * 0.25)
      );
      roofGroup.add(tank);
    }
  }

  return roofGroup;
}

/**
 * Build the complete Three.js architectural building scene:
 * - Always builds ALL stories once; Viewport3D toggles Solo / Slide-Out / Explode / Cutaway / Roof in-place (< 0.05 ms)!
 * - Shared material banks + pooled unit geometries + world-UV wall boxes for blazing performance on low-end GPUs.
 * - Symmetrical, zero-Z-fighting joinery across slabs, plinths, beams, columns, walls, railings & roof parapets.
 */
export function buildBuildingScene(
  project: BuildingProject,
  options: BuildSceneOptions
): BuiltBuildingScene {
  const root = new THREE.Group();
  const storyGroups: BuiltStoryGroup[] = [];
  const clickables: THREE.Object3D[] = [];
  const selectableMap = new Map<string, THREE.Object3D>();
  const assetObjectMap = new Map<string, THREE.Object3D>();
  const ownedTextures: THREE.Texture[] = [];

  const { buildingBounds } = computeActualPlotSetbacks(project);
  const bCenterX = (buildingBounds.minX + buildingBounds.maxX) * 0.5;
  const bCenterZ = (buildingBounds.minZ + buildingBounds.maxZ) * 0.5;

  // 1. Plinth Foundation Apron & Isolated RCC Footings (separate group so Solo upper floors hide it cleanly)
  let plinthGroup: THREE.Group | null = null;
  const groundStory = project.stories[0];
  if (groundStory) {
    plinthGroup = new THREE.Group();
    const plinthMat = new THREE.MeshStandardMaterial({
      color: 0xcbd2da,
      roughness: 0.88,
      metalness: 0.02,
    });

    for (const s of groundStory.slabs) {
      const isBalcony = s.type === 'balcony';
      const plinthH = Math.max(0.1, PLINTH_HEIGHT_M - s.thickness - (isBalcony ? 0.004 : 0));
      const pad = isBalcony ? 0.028 : 0.02;
      const pMesh = new THREE.Mesh(SHARED_UNIT_BOX, plinthMat);
      pMesh.scale.set(Math.max(0.1, s.width - pad), plinthH, Math.max(0.1, s.depth - pad));
      pMesh.position.set(s.x + s.width * 0.5, GROUND_LEVEL_Y + plinthH * 0.5, s.z + s.depth * 0.5);
      pMesh.castShadow = true;
      pMesh.receiveShadow = true;
      plinthGroup.add(pMesh);
    }

    if (options.xrayStructural) {
      const footingMat = new THREE.MeshStandardMaterial({
        color: 0x94a3b8,
        roughness: 0.84,
        metalness: 0.04,
        transparent: true,
        opacity: 0.88,
      });
      for (const p of groundStory.pillars) {
        const phys = options.physics.elements[p.id];
        const fSize = phys?.footingSizeM ?? 1.5;
        const ped = new THREE.Mesh(SHARED_UNIT_BOX, footingMat);
        ped.scale.set(p.width + 0.04, 1.05, p.depth + 0.04);
        ped.position.set(p.x, GROUND_LEVEL_Y - 0.52, p.z);
        plinthGroup.add(ped);

        const pad = new THREE.Mesh(SHARED_UNIT_BOX, footingMat);
        pad.scale.set(fSize, 0.36, fSize);
        pad.position.set(p.x, GROUND_LEVEL_Y - 1.18, p.z);
        plinthGroup.add(pad);
      }
    }
    root.add(plinthGroup);
  }

  // Subtle architectural ground footprint guide (hidden at rest; shown in Solo mode on upper stories)
  const bw = Math.max(4, buildingBounds.maxX - buildingBounds.minX);
  const bd = Math.max(4, buildingBounds.maxZ - buildingBounds.minZ);
  const guideBox = new THREE.BoxGeometry(bw + 0.06, 0.02, bd + 0.06);
  const guideEdges = new THREE.EdgesGeometry(guideBox);
  guideBox.dispose();
  const guideMat = new THREE.LineBasicMaterial({
    color: 0x64748b,
    transparent: true,
    opacity: 0.42,
  });
  const footprintGuide = new THREE.LineSegments(guideEdges, guideMat);
  footprintGuide.position.set(bCenterX, GROUND_LEVEL_Y + 0.02, bCenterZ);
  footprintGuide.visible = false;
  root.add(footprintGuide);

  // 2. Build EVERY Story with its own independent GPU clipPlane (enables instant zero-rebuild Solo/Slide/Cutaway!)
  let accY = 0;
  let roofGroup: THREE.Group | null = null;
  const topStoryIndex = project.stories[project.stories.length - 1]?.index ?? 0;

  for (const story of project.stories) {
    const baseY = accY;
    accY += story.height;

    const storyGroup = new THREE.Group();
    storyGroup.position.y = baseY;
    const clearH = Math.max(2.2, story.height - story.slabThickness);

    // Every story gets a dedicated local clip plane initialized to unclipped (+1000)
    const clipPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 1000);
    const storyClips = [clipPlane];
    const bank = createStoryMaterialBank(storyClips, options.xrayStructural);

    // Compute this story's own center XZ for accurate solo/slide camera framing
    let sMinX = Infinity;
    let sMaxX = -Infinity;
    let sMinZ = Infinity;
    let sMaxZ = -Infinity;
    for (const s of story.slabs) {
      sMinX = Math.min(sMinX, s.x);
      sMaxX = Math.max(sMaxX, s.x + s.width);
      sMinZ = Math.min(sMinZ, s.z);
      sMaxZ = Math.max(sMaxZ, s.z + s.depth);
    }
    const storyCenterX = Number.isFinite(sMinX) ? (sMinX + sMaxX) * 0.5 : bCenterX;
    const storyCenterZ = Number.isFinite(sMinZ) ? (sMinZ + sMaxZ) * 0.5 : bCenterZ;

    // 2A. Floor & Balcony Slabs (Balconies offset -2mm vertically to prevent coplanar Z-fighting!)
    for (const slab of story.slabs) {
      const phys = options.physics.elements[slab.id];
      const heatColor = options.heatmapMode && phys ? HEATMAP_COLORS[phys.status] : undefined;
      const isBalcony = slab.type === 'balcony';

      const slabMesh = buildSlabMeshWithCutouts(
        slab,
        -slab.thickness - (isBalcony ? 0.002 : 0),
        slab.thickness,
        bank.getSlabTopMat(isBalcony, heatColor),
        bank.getSlabSideMat(heatColor)
      );
      tagClickable(slabMesh, 'slab', slab.id, story.index, clickables, selectableMap);
      storyGroup.add(slabMesh);

      if (isBalcony && !options.xrayStructural) {
        buildCleanBalconyRailings(slab, story, bank, storyGroup);
      }
    }

    // 2B. Structural Columns (Proud by +COLUMN_PROUD_EPS to eliminate wall/column coplanar flicker)
    for (const p of story.pillars) {
      const phys = options.physics.elements[p.id];
      const heatColor =
        options.heatmapMode && phys
          ? HEATMAP_COLORS[phys.status]
          : phys?.status === 'critical'
          ? HEATMAP_COLORS.critical
          : undefined;
      const pMat = bank.getColumnMat(p.grade === 'steel-a992', heatColor);
      const colH = story.height;

      let mesh: THREE.Mesh;
      if (p.shape === 'circular') {
        const r = p.width * 0.5 + COLUMN_PROUD_EPS;
        mesh = new THREE.Mesh(SHARED_UNIT_CYL_16, pMat);
        mesh.scale.set(r, colH, r);
      } else {
        mesh = new THREE.Mesh(SHARED_UNIT_BOX, pMat);
        mesh.scale.set(p.width + COLUMN_PROUD_EPS * 2, colH, p.depth + COLUMN_PROUD_EPS * 2);
      }
      mesh.position.set(p.x, colH * 0.5 - story.slabThickness, p.z);
      mesh.rotation.y = -p.rotation;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      tagClickable(mesh, 'pillar', p.id, story.index, clickables, selectableMap, { draggable: true });
      storyGroup.add(mesh);
    }

    // 2C. Structural Drop Beams (Symmetrically trimmed to column faces + 2mm soffit step on Z-beams)
    for (const b of story.beams) {
      const dx = b.x2 - b.x1;
      const dz = b.z2 - b.z1;
      const len = Math.hypot(dx, dz);
      if (len < 0.08) continue;

      const { trimStart, trimEnd } = computeBeamTrim(b.x1, b.z1, b.x2, b.z2, story.pillars);
      const effLen = len - trimStart - trimEnd;
      if (effLen < 0.06) continue;

      const ux = dx / len;
      const uz = dz / len;
      const midS = trimStart + effLen * 0.5;

      const phys = options.physics.elements[b.id];
      const heatColor =
        options.heatmapMode && phys
          ? HEATMAP_COLORS[phys.status]
          : phys?.status === 'critical'
          ? HEATMAP_COLORS.critical
          : undefined;
      const bMat = bank.getBeamMat(b.material === 'steel', heatColor);

      const isZBeam = Math.abs(dz) > Math.abs(dx);
      const rawDropH = Math.max(0.12, b.depth - story.slabThickness);
      const dropH = isZBeam ? rawDropH - 0.002 : rawDropH;

      const beamMesh = new THREE.Mesh(SHARED_UNIT_BOX, bMat);
      beamMesh.scale.set(effLen, dropH, b.width + BEAM_PROUD_EPS * 2);
      beamMesh.position.set(
        b.x1 + ux * midS,
        clearH - rawDropH * 0.5 + (isZBeam ? 0.001 : 0),
        b.z1 + uz * midS
      );
      beamMesh.rotation.y = -Math.atan2(dz, dx);
      beamMesh.castShadow = true;
      beamMesh.receiveShadow = true;
      tagClickable(beamMesh, 'beam', b.id, story.index, clickables, selectableMap);
      storyGroup.add(beamMesh);
    }

    // 2D. Straight & Curved Masonry Walls (World-UV shared materials + exact overhead beam clearance + sanitized openings)
    if (!options.xrayStructural) {
      const cornerExts = computeWallCornerExtensions(story.walls, story.pillars);

      for (const wall of story.walls) {
        const phys = options.physics.elements[wall.id];
        const heatColor = options.heatmapMode && phys ? HEATMAP_COLORS[phys.status] : undefined;

        const baseWallH = wall.height !== null ? Math.min(wall.height, clearH) : clearH;
        const overheadDropH = findExactOverheadBeamDrop(wall, story);
        const wallH =
          overheadDropH > 0
            ? Math.max(2.05, Math.min(baseWallH, clearH - overheadDropH - 0.002))
            : baseWallH;

        const wallMat = bank.getWallMat(wall.material, heatColor);
        const uvScale =
          wall.material === 'exposed-brick' || wall.material === 'jala-brick'
            ? 0.55
            : wall.material === 'fair-concrete' || wall.material === 'rcc'
            ? 0.35
            : 0.42;

        const wallGroup = new THREE.Group();

        if (isCurvedWall(wall)) {
          wallGroup.add(buildCurvedWallMesh(wall, wallH, wallMat));
        } else {
          const dx = wall.x2 - wall.x1;
          const dz = wall.z2 - wall.z1;
          const rawLen = Math.hypot(dx, dz);
          if (rawLen < 0.05) continue;

          const ux = dx / rawLen;
          const uz = dz / rawLen;
          const angle = Math.atan2(dz, dx);
          const ext = cornerExts.get(wall.id) ?? { extStart: 0, extEnd: 0 };

          const pillarClearRuns = subtractPillarIntervals(
            wall,
            -ext.extStart,
            rawLen + ext.extEnd,
            story.pillars
          );

          const addWallPiece = (s0: number, s1: number, y0: number, y1: number) => {
            const pLen = s1 - s0;
            const pH = y1 - y0;
            if (pLen < 0.02 || pH < 0.02) return;
            const midS = (s0 + s1) * 0.5;
            const geo = createWorldUVBoxGeometry(pLen, pH, wall.thickness, uvScale, uvScale);
            const piece = new THREE.Mesh(geo, wallMat);
            piece.position.set(wall.x1 + ux * midS, y0 + pH * 0.5, wall.z1 + uz * midS);
            piece.rotation.y = -angle;
            piece.castShadow = true;
            piece.receiveShadow = true;
            wallGroup.add(piece);
          };

          for (const [r0, r1] of pillarClearRuns) {
            const safeOps = getNonOverlappingOpeningRuns(wall.openings, r0, r1);
            let cursor = r0;
            for (const op of safeOps) {
              const o0 = Math.max(r0, op.offset);
              const o1 = Math.min(r1, op.offset + op.width);
              if (o1 <= o0 + 0.01) continue;
              if (o0 > cursor + 0.015) {
                addWallPiece(cursor, o0, 0, wallH);
              }
              if (op.sillHeight > 0.02) {
                addWallPiece(o0, o1, 0, Math.min(op.sillHeight, wallH));
              }
              const opTop = op.sillHeight + op.height;
              if (opTop < wallH - 0.02) {
                addWallPiece(o0, o1, opTop, wallH);
              }
              cursor = Math.max(cursor, o1);
            }
            if (r1 > cursor + 0.015) {
              addWallPiece(cursor, r1, 0, wallH);
            }
          }
        }

        tagClickable(wallGroup, 'wall', wall.id, story.index, clickables, selectableMap);
        storyGroup.add(wallGroup);

        for (const op of wall.openings) {
          const opGroup = buildOpening3DGroup(
            wall,
            op,
            story,
            storyCenterX,
            storyCenterZ,
            bank,
            clickables,
            selectableMap
          );
          storyGroup.add(opGroup);
        }
      }
    }

    // 2E. Functional Architectural Assets (Grounded cleanly at GL for exterior, FFL for interior)
    for (const asset of story.assets) {
      const def = getAssetDefinition(asset.assetId);
      if (options.xrayStructural && !def?.isStair && !def?.isCore) continue;

      const phys = options.physics.elements[asset.id];
      const heatColor =
        options.heatmapMode && phys
          ? HEATMAP_COLORS[phys.status]
          : phys?.status === 'critical'
          ? HEATMAP_COLORS.critical
          : undefined;

      const isExterior = Boolean(def?.isExterior);
      const yPos = isExterior
        ? GROUND_LEVEL_Y
        : Math.max(0.002, asset.elevationY ?? def?.defaultElevationY ?? 0.002);

      const assetClips = isExterior ? [] : storyClips;
      const aObj = buildAsset3DGroup(asset.assetId, asset.width, asset.depth, asset.height, {
        colorOverride: asset.colorOverride,
        heatmapColor: heatColor,
        selected: false,
        clippingPlanes: assetClips,
      });
      aObj.position.set(asset.x, yPos, asset.z);
      aObj.rotation.y = -asset.rotation;
      aObj.scale.x = asset.flipX ? -1 : 1;

      tagClickable(aObj, 'asset', asset.id, story.index, clickables, selectableMap, { draggable: true });
      assetObjectMap.set(`${story.index}:${asset.id}`, aObj);
      storyGroup.add(aObj);
    }

    // 2F. Attach Roof Group to Top Story (toggled in-place by Viewport3D without rebuilding!)
    if (story.index === topStoryIndex) {
      roofGroup = buildRoofGroup(story, clearH, options.xrayStructural);
      if (roofGroup) {
        storyGroup.add(roofGroup);
      }
    }

    root.add(storyGroup);
    storyGroups.push({
      index: story.index,
      name: story.name,
      baseY,
      height: story.height,
      group: storyGroup,
      clipPlane,
      centerX: storyCenterX,
      centerZ: storyCenterZ,
    });
  }

  const totalBuildingH = Math.max(3.2, accY);
  const boundsCenter = new THREE.Vector3(bCenterX, totalBuildingH * 0.44, bCenterZ);
  const boundsRadius = Math.max(5.5, Math.hypot(Math.max(6, bw), Math.max(6, bd), totalBuildingH) * 0.55);

  return {
    root,
    storyGroups,
    roofGroup,
    roofStoryIndex: topStoryIndex,
    plinthGroup,
    footprintGuide,
    clickables,
    selectableMap,
    assetObjectMap,
    buildingBounds,
    boundsCenter,
    boundsRadius,
    ownedTextures,
  };
}

/** Zero-leak strict disposal of geometries (excluding pooled shared geometries), materials, and cloned textures */
export function disposeBuiltScene(built: BuiltBuildingScene): void {
  const disposedMats = new Set<THREE.Material>();
  built.root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (mesh.geometry && !mesh.geometry.userData?.sharedGeo) {
      mesh.geometry.dispose();
    }
    if (mesh.material) {
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        if (!disposedMats.has(m)) {
          disposedMats.add(m);
          m.dispose();
        }
      }
    }
  });
  for (const tex of built.ownedTextures) {
    tex.dispose();
  }
}
