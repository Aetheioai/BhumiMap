import * as THREE from 'three';
import {
  BuildingProject,
  EnvironmentPreset,
  LandPlot,
  LightingPreset,
  RoadSide,
} from '../types/building';
import {
  computeActualPlotSetbacks,
  computeRequiredRajukRules,
  getBnbcConfig,
  GROUND_LEVEL_Y,
  ROAD_LEVEL_Y,
} from './geometryKernel';
import {
  cloneWithRepeat,
  getAsphaltTextures,
  getExposedBrickTextures,
  getGrassTextures,
  getPaverTextures,
  getSkyBackdropTexture,
} from './textures3D';

export interface BuiltEnvironmentScene {
  root: THREE.Group;
  ownedTextures: THREE.Texture[];
}

// Shared pooled unit geometries for ultra-fast low-draw-call environments (never disposed)
const ENV_UNIT_BOX = new THREE.BoxGeometry(1, 1, 1);
ENV_UNIT_BOX.userData.sharedGeo = true;

const ENV_UNIT_CYL = new THREE.CylinderGeometry(0.5, 0.5, 1, 8);
ENV_UNIT_CYL.userData.sharedGeo = true;

const ENV_UNIT_CONE = new THREE.ConeGeometry(0.5, 1, 7);
ENV_UNIT_CONE.userData.sharedGeo = true;

const _dummy = new THREE.Object3D();
const _whiteStudioBg = new THREE.Color(0xf8fafc);

let cachedContactShadowTex: THREE.CanvasTexture | null = null;

function getContactShadowTexture(): THREE.CanvasTexture {
  if (cachedContactShadowTex) return cachedContactShadowTex;
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(
    size * 0.5,
    size * 0.5,
    size * 0.14,
    size * 0.5,
    size * 0.5,
    size * 0.5
  );
  grad.addColorStop(0, 'rgba(15, 23, 42, 0.24)');
  grad.addColorStop(0.55, 'rgba(15, 23, 42, 0.10)');
  grad.addColorStop(1, 'rgba(15, 23, 42, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  cachedContactShadowTex = tex;
  return tex;
}

function trackTex(list: THREE.Texture[], tex: THREE.Texture): THREE.Texture {
  list.push(tex);
  return tex;
}

function addBox(
  parent: THREE.Object3D,
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
  mat: THREE.Material,
  castShadow = false,
  receiveShadow = true
): THREE.Mesh {
  const m = new THREE.Mesh(ENV_UNIT_BOX, mat);
  m.scale.set(Math.max(0.01, w), Math.max(0.01, h), Math.max(0.01, d));
  m.position.set(x, y, z);
  m.castShadow = castShadow;
  m.receiveShadow = receiveShadow;
  parent.add(m);
  return m;
}

/** Resolve an effective site plot rectangle (falls back symmetrically around building bounds if no plot set) */
function resolveEffectivePlot(project: BuildingProject): {
  plot: LandPlot;
  isVirtual: boolean;
} {
  if (project.plot) {
    return { plot: project.plot, isVirtual: false };
  }
  const { buildingBounds } = computeActualPlotSetbacks(project);
  const bw = Math.max(8, buildingBounds.maxX - buildingBounds.minX);
  const bd = Math.max(8, buildingBounds.maxZ - buildingBounds.minZ);
  const padX = 2.6;
  const padZ = 2.8;
  return {
    isVirtual: true,
    plot: {
      originX: buildingBounds.minX - padX,
      originZ: buildingBounds.minZ - padZ,
      width: bw + padX * 2,
      depth: bd + padZ * 2,
      roadSide: 'south',
      setbacks: { front: 1.5, rear: 1.2, left: 1.0, right: 1.0 },
      hasBoundaryWall: false,
      hasGate: false,
      hasLandscaping: false,
      landContext: 'urban',
      roadWidthM: 6.4,
    },
  };
}

function getRoadRotationY(roadSide: RoadSide): number {
  switch (roadSide) {
    case 'east':
      return Math.PI * 0.5;
    case 'north':
      return Math.PI;
    case 'west':
      return -Math.PI * 0.5;
    case 'south':
    default:
      return 0;
  }
}

/** Build instanced lane markings along a straight road strip (1 draw call for all dashes + crosswalk bars!) */
function addInstancedRoadMarkings(
  parent: THREE.Object3D,
  strips: Array<{
    cx: number;
    cz: number;
    len: number;
    axis: 'x' | 'z';
    withCrosswalkAt?: number[];
    roadW?: number;
  }>,
  mat: THREE.Material
): void {
  const transforms: Array<{ x: number; y: number; z: number; sx: number; sy: number; sz: number }> = [];
  const markY = ROAD_LEVEL_Y + 0.012;

  for (const s of strips) {
    const count = Math.max(3, Math.floor(s.len / 3.4));
    for (let i = 0; i < count; i++) {
      const t = count === 1 ? 0 : -0.45 + (i / (count - 1)) * 0.9;
      const along = t * s.len;
      if (s.axis === 'x') {
        transforms.push({ x: s.cx + along, y: markY, z: s.cz, sx: 1.45, sy: 0.012, sz: 0.14 });
      } else {
        transforms.push({ x: s.cx, y: markY, z: s.cz + along, sx: 0.14, sy: 0.012, sz: 1.45 });
      }
    }

    // Subtle crisp crosswalk stripes
    if (s.withCrosswalkAt && s.roadW) {
      const stripes = 5;
      const stripeSpan = s.roadW * 0.68;
      for (const pos of s.withCrosswalkAt) {
        for (let k = 0; k < stripes; k++) {
          const frac = -0.5 + (k + 0.5) / stripes;
          const off = frac * stripeSpan;
          if (s.axis === 'x') {
            transforms.push({ x: s.cx + pos, y: markY, z: s.cz + off, sx: 1.9, sy: 0.012, sz: 0.34 });
          } else {
            transforms.push({ x: s.cx + off, y: markY, z: s.cz + pos, sx: 0.34, sy: 0.012, sz: 1.9 });
          }
        }
      }
    }
  }

  if (transforms.length === 0) return;
  const inst = new THREE.InstancedMesh(ENV_UNIT_BOX, mat, transforms.length);
  inst.castShadow = false;
  inst.receiveShadow = true;
  for (let i = 0; i < transforms.length; i++) {
    const t = transforms[i];
    _dummy.position.set(t.x, t.y, t.z);
    _dummy.rotation.set(0, 0, 0);
    _dummy.scale.set(t.sx, t.sy, t.sz);
    _dummy.updateMatrix();
    inst.setMatrixAt(i, _dummy.matrix);
  }
  inst.instanceMatrix.needsUpdate = true;
  inst.computeBoundingSphere();
  parent.add(inst);
}

/** Build instanced lightweight sidewalk trees (2 draw calls total: trunks + crowns) */
function addInstancedStreetTrees(
  parent: THREE.Object3D,
  positions: Array<{ x: number; z: number; scale: number }>,
  trunkMat: THREE.Material,
  crownMat: THREE.Material
): void {
  if (positions.length === 0) return;
  const trunks = new THREE.InstancedMesh(ENV_UNIT_CYL, trunkMat, positions.length);
  const crowns = new THREE.InstancedMesh(ENV_UNIT_CONE, crownMat, positions.length);
  trunks.castShadow = false;
  trunks.receiveShadow = true;
  crowns.castShadow = true;
  crowns.receiveShadow = true;

  for (let i = 0; i < positions.length; i++) {
    const p = positions[i];
    const hTrunk = 1.65 * p.scale;
    const hCrown = 2.6 * p.scale;
    const rCrown = 1.45 * p.scale;

    _dummy.position.set(p.x, GROUND_LEVEL_Y + hTrunk * 0.5, p.z);
    _dummy.rotation.set(0, 0, 0);
    _dummy.scale.set(0.22 * p.scale, hTrunk, 0.22 * p.scale);
    _dummy.updateMatrix();
    trunks.setMatrixAt(i, _dummy.matrix);

    _dummy.position.set(p.x, GROUND_LEVEL_Y + hTrunk + hCrown * 0.42, p.z);
    _dummy.scale.set(rCrown, hCrown, rCrown);
    _dummy.updateMatrix();
    crowns.setMatrixAt(i, _dummy.matrix);
  }
  trunks.instanceMatrix.needsUpdate = true;
  crowns.instanceMatrix.needsUpdate = true;
  trunks.computeBoundingSphere();
  crowns.computeBoundingSphere();
  parent.add(trunks, crowns);
}

/** Build clean architectural massing neighbor buildings on left, right, and rear (single instanced window draw call!) */
function addUrbanNeighborMassing(
  oriented: THREE.Object3D,
  frontLen: number,
  sideLen: number,
  userTotalH: number
): void {
  const massMatA = new THREE.MeshStandardMaterial({
    color: 0xe3e8ee,
    roughness: 0.9,
    metalness: 0.02,
  });
  const massMatB = new THREE.MeshStandardMaterial({
    color: 0xdbe2ea,
    roughness: 0.9,
    metalness: 0.02,
  });
  const massMatC = new THREE.MeshStandardMaterial({
    color: 0xe7e4dd,
    roughness: 0.92,
    metalness: 0.01,
  });
  const copingMat = new THREE.MeshStandardMaterial({
    color: 0xbac4d0,
    roughness: 0.82,
    metalness: 0.04,
  });
  const revealMat = new THREE.MeshStandardMaterial({
    color: 0x94a3b8,
    roughness: 0.48,
    metalness: 0.14,
  });
  const neighborLotMat = new THREE.MeshStandardMaterial({
    color: 0xd9e0e7,
    roughness: 0.94,
    metalness: 0.0,
  });

  const baseStories = Math.max(2, Math.round(userTotalH / 3.05));
  const floorH = 3.05;
  const alleyGap = 2.4; // Respectful architectural setback gap outside plot line

  interface NeighborSpec {
    cx: number;
    cz: number;
    w: number;
    d: number;
    stories: number;
    mat: THREE.Material;
    faceAxis: 'front' | 'left' | 'right';
  }

  const leftW = Math.max(8.5, Math.min(13, frontLen * 0.78));
  const rightW = Math.max(8.5, Math.min(13, frontLen * 0.82));
  const flankD = Math.max(9.5, Math.min(16, sideLen * 0.86));
  const rearD = Math.max(8.5, Math.min(13, sideLen * 0.72));

  const specs: NeighborSpec[] = [
    // Left neighbor
    {
      cx: -(frontLen * 0.5 + alleyGap + leftW * 0.5),
      cz: -sideLen * 0.04,
      w: leftW,
      d: flankD,
      stories: Math.max(2, Math.min(7, baseStories + (baseStories <= 2 ? 1 : 0))),
      mat: massMatA,
      faceAxis: 'front',
    },
    // Second far-left urban block for street continuity
    {
      cx: -(frontLen * 0.5 + alleyGap + leftW + 2.6 + leftW * 0.45),
      cz: -sideLen * 0.08,
      w: leftW * 0.9,
      d: flankD * 0.92,
      stories: Math.max(2, Math.min(6, baseStories)),
      mat: massMatC,
      faceAxis: 'front',
    },
    // Right neighbor
    {
      cx: frontLen * 0.5 + alleyGap + rightW * 0.5,
      cz: -sideLen * 0.02,
      w: rightW,
      d: flankD * 0.96,
      stories: Math.max(2, Math.min(7, Math.max(2, baseStories - 1) + 1)),
      mat: massMatC,
      faceAxis: 'front',
    },
    // Second far-right urban block
    {
      cx: frontLen * 0.5 + alleyGap + rightW + 2.6 + rightW * 0.45,
      cz: -sideLen * 0.06,
      w: rightW * 0.9,
      d: flankD * 0.9,
      stories: Math.max(2, Math.min(6, baseStories + 1)),
      mat: massMatB,
      faceAxis: 'front',
    },
    // Rear-left & Rear-right neighbors behind the plot (clean balanced backdrop)
    {
      cx: -frontLen * 0.28,
      cz: -(sideLen * 0.5 + alleyGap + rearD * 0.5),
      w: Math.max(7.5, frontLen * 0.52),
      d: rearD,
      stories: Math.max(2, Math.min(7, baseStories + 1)),
      mat: massMatB,
      faceAxis: 'front',
    },
    {
      cx: frontLen * 0.3,
      cz: -(sideLen * 0.5 + alleyGap + rearD * 0.5 + 0.4),
      w: Math.max(7.5, frontLen * 0.48),
      d: rearD * 0.92,
      stories: Math.max(2, Math.min(6, baseStories)),
      mat: massMatA,
      faceAxis: 'front',
    },
  ];

  // Collect all recessed window reveal bands across every neighbor into ONE InstancedMesh!
  const windowBands: Array<{ x: number; y: number; z: number; sx: number; sy: number; sz: number }> = [];

  for (const n of specs) {
    const totalH = n.stories * floorH;
    // Neighbor ground apron pad
    addBox(oriented, n.w + 1.4, 0.14, n.d + 1.4, n.cx, GROUND_LEVEL_Y - 0.08, n.cz, neighborLotMat, false, true);

    // Main architectural massing volume
    addBox(oriented, n.w, totalH, n.d, n.cx, GROUND_LEVEL_Y + totalH * 0.5, n.cz, n.mat, true, true);

    // Roof parapet rim (clean recessed cornice look)
    const paraH = 0.72;
    const pt = 0.26;
    const topY = GROUND_LEVEL_Y + totalH;
    addBox(oriented, n.w, paraH, pt, n.cx, topY + paraH * 0.5, n.cz + n.d * 0.5 - pt * 0.5, copingMat, false, true);
    addBox(oriented, n.w, paraH, pt, n.cx, topY + paraH * 0.5, n.cz - n.d * 0.5 + pt * 0.5, copingMat, false, true);
    addBox(oriented, pt, paraH, n.d - pt * 2, n.cx - n.w * 0.5 + pt * 0.5, topY + paraH * 0.5, n.cz, copingMat, false, true);
    addBox(oriented, pt, paraH, n.d - pt * 2, n.cx + n.w * 0.5 - pt * 0.5, topY + paraH * 0.5, n.cz, copingMat, false, true);

    // Clean recessed architectural ribbon window bands on front + inward-facing facades
    for (let fl = 0; fl < n.stories; fl++) {
      const wy = GROUND_LEVEL_Y + fl * floorH + 1.65;
      const bandH = 1.05;
      // Front (+Z) facade windows (split into 2 clean bays)
      const bayW = (n.w - 2.2) * 0.44;
      if (bayW > 1.2) {
        windowBands.push(
          { x: n.cx - n.w * 0.24, y: wy, z: n.cz + n.d * 0.5 + 0.02, sx: bayW, sy: bandH, sz: 0.04 },
          { x: n.cx + n.w * 0.24, y: wy, z: n.cz + n.d * 0.5 + 0.02, sx: bayW, sy: bandH, sz: 0.04 }
        );
      }
      // Side face windows facing the user's building
      const sideX = n.cx < 0 ? n.cx + n.w * 0.5 + 0.02 : n.cx - n.w * 0.5 - 0.02;
      if (Math.abs(n.cx) > frontLen * 0.5) {
        const sBayD = (n.d - 2.4) * 0.42;
        if (sBayD > 1.2) {
          windowBands.push(
            { x: sideX, y: wy, z: n.cz - n.d * 0.23, sx: 0.04, sy: bandH, sz: sBayD },
            { x: sideX, y: wy, z: n.cz + n.d * 0.23, sx: 0.04, sy: bandH, sz: sBayD }
          );
        }
      }
    }
  }

  if (windowBands.length > 0) {
    const winInst = new THREE.InstancedMesh(ENV_UNIT_BOX, revealMat, windowBands.length);
    winInst.castShadow = false;
    winInst.receiveShadow = true;
    for (let i = 0; i < windowBands.length; i++) {
      const b = windowBands[i];
      _dummy.position.set(b.x, b.y, b.z);
      _dummy.rotation.set(0, 0, 0);
      _dummy.scale.set(b.sx, b.sy, b.sz);
      _dummy.updateMatrix();
      winInst.setMatrixAt(i, _dummy.matrix);
    }
    winInst.instanceMatrix.needsUpdate = true;
    winInst.computeBoundingSphere();
    oriented.add(winInst);
  }
}

/** Add perimeter boundary wall + front gate cleanly aligned to road edge */
function addBoundaryWallAndGate(
  oriented: THREE.Object3D,
  plot: LandPlot,
  frontLen: number,
  sideLen: number,
  isVillage: boolean,
  footW: number,
  curbMat: THREE.Material,
  ownedTextures: THREE.Texture[]
): void {
  if (!plot.hasBoundaryWall) return;

  const wallH = 1.65;
  const wallT = 0.16;
  const plasterMat = new THREE.MeshStandardMaterial({ color: 0xebe6dd, roughness: 0.9, metalness: 0.01 });
  const brickTex = getExposedBrickTextures();
  const pierMat = new THREE.MeshStandardMaterial({
    map: trackTex(ownedTextures, cloneWithRepeat(brickTex.map, 0.6, 1.2)),
    roughness: 0.88,
  });
  const gateMat = new THREE.MeshStandardMaterial({ color: 0x2c3847, roughness: 0.36, metalness: 0.62 });

  const addSeg = (bw: number, bd: number, bx: number, bz: number) => {
    addBox(oriented, bw, wallH, bd, bx, GROUND_LEVEL_Y + wallH * 0.5, bz, plasterMat, true, true);
  };
  const addPier = (px: number, pz: number) => {
    addBox(oriented, 0.3, wallH + 0.2, 0.3, px, GROUND_LEVEL_Y + (wallH + 0.2) * 0.5, pz, pierMat, true, true);
  };

  // Trim left/right walls strictly inside corner piers so zero corner Z-fighting occurs!
  addSeg(Math.max(0.2, frontLen - 0.32), wallT, 0, -sideLen * 0.5 + wallT * 0.5);
  addSeg(wallT, Math.max(0.2, sideLen - 0.32), -frontLen * 0.5 + wallT * 0.5, 0);
  addSeg(wallT, Math.max(0.2, sideLen - 0.32), frontLen * 0.5 - wallT * 0.5, 0);

  addPier(-frontLen * 0.5 + 0.15, -sideLen * 0.5 + 0.15);
  addPier(frontLen * 0.5 - 0.15, -sideLen * 0.5 + 0.15);
  addPier(-frontLen * 0.5 + 0.15, sideLen * 0.5 - 0.15);
  addPier(frontLen * 0.5 - 0.15, sideLen * 0.5 - 0.15);

  const gateW = Math.min(3.6, Math.max(2.4, frontLen * 0.3));
  const gateCenterX = isVillage ? 0 : Math.min(frontLen * 0.2, frontLen * 0.5 - gateW * 0.5 - 1.1);
  const leftSegW = gateCenterX - gateW * 0.5 - (-frontLen * 0.5 + 0.15);
  const rightSegW = frontLen * 0.5 - 0.15 - (gateCenterX + gateW * 0.5);

  if (plot.hasGate) {
    if (leftSegW > 0.25) {
      addSeg(leftSegW - 0.14, wallT, -frontLen * 0.5 + 0.15 + leftSegW * 0.5, sideLen * 0.5 - wallT * 0.5);
    }
    if (rightSegW > 0.25) {
      addSeg(rightSegW - 0.14, wallT, frontLen * 0.5 - 0.15 - rightSegW * 0.5, sideLen * 0.5 - wallT * 0.5);
    }
    addPier(gateCenterX - gateW * 0.5, sideLen * 0.5 - 0.15);
    addPier(gateCenterX + gateW * 0.5, sideLen * 0.5 - 0.15);

    const gateH = 1.6;
    addBox(oriented, gateW - 0.32, gateH, 0.06, gateCenterX, GROUND_LEVEL_Y + gateH * 0.5 + 0.04, sideLen * 0.5 - 0.15, gateMat, true, true);

    // Concrete driveway apron ramp across footpath (offset +0.006m above footpath to avoid Z-fighting)
    addBox(oriented, gateW + 0.36, 0.14, footW + 0.12, gateCenterX, GROUND_LEVEL_Y - 0.064, sideLen * 0.5 + footW * 0.5, curbMat, false, true);
  } else {
    addSeg(Math.max(0.2, frontLen - 0.32), wallT, 0, sideLen * 0.5 - wallT * 0.5);
  }
}

/**
 * Build one of the 4 decoupled 2.5D/3D environments:
 *  1. 'road-front'       — Clean plot apron + single road ahead (Default)
 *  2. 'roads-all'        — Multiple roads symmetrically surrounding all 4 sides
 *  3. 'urban-neighbors'  — Clean architectural neighbor buildings on left, right, back + road ahead
 *  4. 'white-studio'     — Pure distraction-free white studio space with soft contact shadow
 */
export function buildEnvironmentScene(
  project: BuildingProject,
  preset: EnvironmentPreset,
  showSetbacks: boolean
): BuiltEnvironmentScene {
  const root = new THREE.Group();
  const ownedTextures: THREE.Texture[] = [];

  const { plot, isVirtual } = resolveEffectivePlot(project);
  const { buildingBounds } = computeActualPlotSetbacks(project);
  const bw = Math.max(4, buildingBounds.maxX - buildingBounds.minX);
  const bd = Math.max(4, buildingBounds.maxZ - buildingBounds.minZ);
  const bcx = (buildingBounds.minX + buildingBounds.maxX) * 0.5;
  const bcz = (buildingBounds.minZ + buildingBounds.maxZ) * 0.5;

  // Mode 4: Pure White Studio Space (ultra-clean focus mode!)
  if (preset === 'white-studio') {
    const shadowW = Math.max(8, bw * 1.45);
    const shadowD = Math.max(8, bd * 1.45);
    const contactMat = new THREE.MeshBasicMaterial({
      map: getContactShadowTexture(),
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const shadowPlane = new THREE.Mesh(new THREE.PlaneGeometry(shadowW, shadowD), contactMat);
    shadowPlane.rotation.x = -Math.PI * 0.5;
    shadowPlane.position.set(bcx, GROUND_LEVEL_Y + 0.004, bcz);
    root.add(shadowPlane);
    return { root, ownedTextures };
  }

  const bnbc = getBnbcConfig(project);
  const isVillage = (plot.landContext ?? bnbc.landContext) === 'village';

  const isNS = plot.roadSide === 'south' || plot.roadSide === 'north';
  const frontLen = isNS ? plot.width : plot.depth;
  const sideLen = isNS ? plot.depth : plot.width;
  const roadRotY = getRoadRotationY(plot.roadSide);

  const oriented = new THREE.Group();
  oriented.position.set(plot.originX + plot.width * 0.5, 0, plot.originZ + plot.depth * 0.5);
  oriented.rotation.y = roadRotY;
  root.add(oriented);

  // Subtle neutral drafting ground apron outside the plot (well below road surface — zero Z-fighting)
  const horizonMat = new THREE.MeshStandardMaterial({
    color: preset === 'urban-neighbors' ? 0xe4eaf0 : 0xe9eef3,
    roughness: 0.96,
    metalness: 0.0,
  });
  const horizon = new THREE.Mesh(new THREE.PlaneGeometry(240, 240), horizonMat);
  horizon.rotation.x = -Math.PI * 0.5;
  horizon.position.set(0, ROAD_LEVEL_Y - 0.09, 0);
  horizon.receiveShadow = true;
  oriented.add(horizon);

  // Plot ground surface cleanly at GL (-0.45m)
  const plotTex = isVillage ? getGrassTextures() : getPaverTextures();
  const plotGroundMat = new THREE.MeshStandardMaterial({
    map: trackTex(
      ownedTextures,
      cloneWithRepeat(plotTex.map, Math.max(2, frontLen * 0.38), Math.max(2, sideLen * 0.38))
    ),
    color: isVillage ? 0x769f58 : 0xdbe0e6,
    roughness: 0.92,
    metalness: 0.01,
  });
  addBox(oriented, frontLen, 0.16, sideLen, 0, GROUND_LEVEL_Y - 0.08, 0, plotGroundMat, false, true);

  const roadW = Math.max(4.8, Math.min(9.5, plot.roadWidthM ?? bnbc.roadWidthM ?? 6.2));
  const footW = 1.35;
  const asphaltTex = getAsphaltTextures();
  const asphaltMat = new THREE.MeshStandardMaterial({
    map: trackTex(ownedTextures, cloneWithRepeat(asphaltTex.map, 6, 2)),
    color: 0x525b68,
    roughness: 0.9,
    metalness: 0.02,
  });
  const curbMat = new THREE.MeshStandardMaterial({
    color: 0xcbd2da,
    roughness: 0.85,
    metalness: 0.02,
  });
  const curbLipMat = new THREE.MeshStandardMaterial({
    color: 0xb6c0cb,
    roughness: 0.84,
    metalness: 0.02,
  });
  const dashMat = new THREE.MeshStandardMaterial({
    color: 0xf8fafc,
    roughness: 0.72,
    metalness: 0.0,
  });
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x6b5340, roughness: 0.9 });
  const crownMat = new THREE.MeshStandardMaterial({ color: 0x5b8a57, roughness: 0.86 });

  if (preset === 'roads-all') {
    // Mode 2: Multiple Roads on EVERY Side (Symmetrical 4-way island block!)
    const blockW = frontLen + footW * 2;
    const blockD = sideLen + footW * 2;
    const spanX = blockW + roadW * 2 + 26;
    const spanZ = blockD + roadW * 2 + 26;

    // Symmetrical 4-sided raised footpath apron framing the plot (zero overlap with plotSlab!)
    // Front (+Z) & Rear (-Z) sidewalks
    addBox(oriented, blockW, 0.14, footW, 0, GROUND_LEVEL_Y - 0.072, sideLen * 0.5 + footW * 0.5, curbMat, false, true);
    addBox(oriented, blockW, 0.14, footW, 0, GROUND_LEVEL_Y - 0.072, -(sideLen * 0.5 + footW * 0.5), curbMat, false, true);
    // Left (-X) & Right (+X) sidewalks strictly between front/rear sidewalks
    addBox(oriented, footW, 0.14, sideLen, -(frontLen * 0.5 + footW * 0.5), GROUND_LEVEL_Y - 0.072, 0, curbMat, false, true);
    addBox(oriented, footW, 0.14, sideLen, frontLen * 0.5 + footW * 0.5, GROUND_LEVEL_Y - 0.072, 0, curbMat, false, true);

    // Asphalt roads on all 4 sides (North/South bands continuous; East/West bands sit 1mm lower at intersections to eliminate ALL Z-fighting!)
    const zFrontRoad = sideLen * 0.5 + footW + roadW * 0.5;
    const zRearRoad = -(sideLen * 0.5 + footW + roadW * 0.5);
    const xLeftRoad = -(frontLen * 0.5 + footW + roadW * 0.5);
    const xRightRoad = frontLen * 0.5 + footW + roadW * 0.5;

    addBox(oriented, spanX, 0.1, roadW, 0, ROAD_LEVEL_Y - 0.05, zFrontRoad, asphaltMat, false, true);
    addBox(oriented, spanX, 0.1, roadW, 0, ROAD_LEVEL_Y - 0.05, zRearRoad, asphaltMat, false, true);
    addBox(oriented, roadW, 0.096, spanZ, xLeftRoad, ROAD_LEVEL_Y - 0.052, 0, asphaltMat, false, true);
    addBox(oriented, roadW, 0.096, spanZ, xRightRoad, ROAD_LEVEL_Y - 0.052, 0, asphaltMat, false, true);

    // Clean instanced lane dashes + crosswalks on all 4 streets (1 draw call!)
    addInstancedRoadMarkings(
      oriented,
      [
        { cx: 0, cz: zFrontRoad, len: frontLen + 1.5, axis: 'x', withCrosswalkAt: [-frontLen * 0.5 - footW * 0.6, frontLen * 0.5 + footW * 0.6], roadW },
        { cx: 0, cz: zRearRoad, len: frontLen + 1.5, axis: 'x' },
        { cx: xLeftRoad, cz: 0, len: sideLen + 1.5, axis: 'z' },
        { cx: xRightRoad, cz: 0, len: sideLen + 1.5, axis: 'z' },
      ],
      dashMat
    );

    // Outer corner pedestrian plaza pads across the 4 intersections for crisp urban framing
    const outerCornerW = 10;
    const outerCornerD = 10;
    for (const sx of [-1, 1] as const) {
      for (const sz of [-1, 1] as const) {
        addBox(
          oriented,
          outerCornerW,
          0.12,
          outerCornerD,
          sx * (blockW * 0.5 + roadW + outerCornerW * 0.5),
          GROUND_LEVEL_Y - 0.08,
          sz * (blockD * 0.5 + roadW + outerCornerD * 0.5),
          curbLipMat,
          false,
          true
        );
      }
    }

    // Subtle corner sidewalk trees outside intersections
    addInstancedStreetTrees(
      oriented,
      [
        { x: -(blockW * 0.5 + roadW + 2.4), z: blockD * 0.5 + roadW + 2.4, scale: 0.95 },
        { x: blockW * 0.5 + roadW + 2.4, z: blockD * 0.5 + roadW + 2.4, scale: 1.02 },
        { x: -(blockW * 0.5 + roadW + 2.4), z: -(blockD * 0.5 + roadW + 2.4), scale: 0.9 },
        { x: blockW * 0.5 + roadW + 2.4, z: -(blockD * 0.5 + roadW + 2.4), scale: 0.98 },
      ],
      trunkMat,
      crownMat
    );
  } else {
    // Mode 1 ('road-front') AND Mode 3 ('urban-neighbors'): Clean road + footpath ahead!
    const extraRoadSpan = preset === 'urban-neighbors' ? 46 : 26;
    const roadLen = frontLen + extraRoadSpan;
    const zFoot = sideLen * 0.5 + footW * 0.5;
    const zRoad = sideLen * 0.5 + footW + roadW * 0.5;

    // Front footpath + opposite curb strip
    addBox(oriented, roadLen, 0.14, footW, 0, GROUND_LEVEL_Y - 0.072, zFoot, curbMat, false, true);
    addBox(oriented, roadLen, 0.12, 1.1, 0, GROUND_LEVEL_Y - 0.082, zRoad + roadW * 0.5 + 0.55, curbLipMat, false, true);

    // Front asphalt road
    addBox(oriented, roadLen, 0.1, roadW, 0, ROAD_LEVEL_Y - 0.05, zRoad, asphaltMat, false, true);

    // Centerline dashes + crisp front crosswalk
    addInstancedRoadMarkings(
      oriented,
      [
        {
          cx: 0,
          cz: zRoad,
          len: roadLen - 4,
          axis: 'x',
          withCrosswalkAt: [-frontLen * 0.42],
          roadW,
        },
      ],
      dashMat
    );

    if (preset === 'urban-neighbors') {
      // Mode 3: Clean architectural neighbor buildings on left, right, and rear + road in front
      const userTotalH = Math.max(3.2, project.stories.reduce((s, st) => s + st.height, 0));
      addUrbanNeighborMassing(oriented, frontLen, sideLen, userTotalH);

      // Clean front sidewalk trees spaced symmetrically outside plot frontage
      addInstancedStreetTrees(
        oriented,
        [
          { x: -(frontLen * 0.5 + 2.0), z: zFoot, scale: 0.92 },
          { x: frontLen * 0.5 + 2.0, z: zFoot, scale: 0.98 },
        ],
        trunkMat,
        crownMat
      );
    } else {
      // Mode 1 ('road-front'): Quiet tree accents along the far curb to frame the road cleanly
      addInstancedStreetTrees(
        oriented,
        [
          { x: -(frontLen * 0.5 + 3.2), z: zFoot, scale: 0.95 },
          { x: frontLen * 0.5 + 3.2, z: zFoot, scale: 1.0 },
        ],
        trunkMat,
        crownMat
      );
    }
  }

  // Perimeter boundary wall + gate (when plot is user-configured and hasBoundaryWall is enabled)
  if (!isVirtual) {
    addBoundaryWallAndGate(oriented, plot, frontLen, sideLen, isVillage, footW, curbMat, ownedTextures);
  }

  // Optional RAJUK legal setback wireframe envelope
  if (showSetbacks && !isVirtual) {
    const rules = computeRequiredRajukRules(plot, bnbc, project.stories.length);
    const req = rules.requiredSetbacks;
    const legalW = Math.max(1, frontLen - req.left - req.right);
    const legalD = Math.max(1, sideLen - req.front - req.rear);
    const totalH = Math.max(3.2, project.stories.reduce((s, st) => s + st.height, 0) + 1.0);
    const boxGeo = new THREE.BoxGeometry(legalW, totalH, legalD);
    const edges = new THREE.EdgesGeometry(boxGeo);
    boxGeo.dispose();
    const lineMat = new THREE.LineBasicMaterial({
      color: 0x1d4ed8,
      transparent: true,
      opacity: 0.65,
    });
    const wire = new THREE.LineSegments(edges, lineMat);
    const offsetX = (req.left - req.right) * 0.5;
    const offsetZ = (req.rear - req.front) * 0.5;
    wire.position.set(offsetX, GROUND_LEVEL_Y + totalH * 0.5, offsetZ);
    oriented.add(wire);
  }

  return { root, ownedTextures };
}

/** Dispose an environment subtree cleanly with zero GPU memory leaks */
export function disposeEnvironmentScene(env: BuiltEnvironmentScene): void {
  const disposedMats = new Set<THREE.Material>();
  env.root.traverse((child) => {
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
  for (const t of env.ownedTextures) {
    t.dispose();
  }
}

/** Synchronize sky backdrop, horizon fog, lighting temperatures, ground plane & studio grid across all 4 environments */
export function applyEnvironmentAtmosphere(
  scene: THREE.Scene,
  hemi: THREE.HemisphereLight,
  keyLight: THREE.DirectionalLight,
  rimLight: THREE.DirectionalLight,
  ground: THREE.Mesh,
  gridHelper: THREE.GridHelper,
  renderer: THREE.WebGLRenderer,
  lightingPreset: LightingPreset,
  envPreset: EnvironmentPreset
): void {
  const groundMat = ground.material as THREE.MeshStandardMaterial;

  // White Studio mode always delivers a crisp, pure architectural white focus space
  if (envPreset === 'white-studio') {
    scene.background = _whiteStudioBg;
    scene.fog = new THREE.Fog(0xf8fafc, 75, 190);
    hemi.color.setHex(0xffffff);
    hemi.groundColor.setHex(0xdce3ec);
    hemi.intensity = 1.08;
    keyLight.color.setHex(lightingPreset === 'golden' ? 0xffe4c4 : 0xffffff);
    keyLight.intensity = lightingPreset === 'golden' ? 1.65 : 1.42;
    keyLight.position.set(22, 34, 22);
    rimLight.color.setHex(0xe2edff);
    rimLight.intensity = 0.48;
    renderer.toneMappingExposure = 1.06;
    ground.visible = true;
    ground.position.y = GROUND_LEVEL_Y - 0.005;
    groundMat.color.setHex(0xf8fafc);
    gridHelper.visible = true;
    gridHelper.position.y = GROUND_LEVEL_Y + 0.001;
    return;
  }

  scene.background = getSkyBackdropTexture(lightingPreset);
  ground.visible = false; // Environment horizon plane provides exact road-cleared ground
  gridHelper.visible = false;

  if (lightingPreset === 'daylight') {
    scene.fog = new THREE.Fog(0xdbe8f5, 68, 175);
    hemi.color.setHex(0xebf5ff);
    hemi.groundColor.setHex(0x9ea9b5);
    hemi.intensity = 0.92;
    keyLight.color.setHex(0xfff9ee);
    keyLight.intensity = 1.68;
    keyLight.position.set(24, 36, 24);
    rimLight.color.setHex(0xbfe0ff);
    rimLight.intensity = 0.52;
    renderer.toneMappingExposure = 1.05;
  } else if (lightingPreset === 'golden') {
    scene.fog = new THREE.Fog(0xf0d6bc, 62, 165);
    hemi.color.setHex(0xffe1c2);
    hemi.groundColor.setHex(0x8c7b6b);
    hemi.intensity = 0.84;
    keyLight.color.setHex(0xffb870);
    keyLight.intensity = 1.95;
    keyLight.position.set(34, 16, 22);
    rimLight.color.setHex(0x9ab8e8);
    rimLight.intensity = 0.55;
    renderer.toneMappingExposure = 1.04;
  } else {
    scene.fog = new THREE.Fog(0xf0f4f8, 65, 165);
    hemi.color.setHex(0xf8fafc);
    hemi.groundColor.setHex(0xcbd5e1);
    hemi.intensity = 1.06;
    keyLight.color.setHex(0xffffff);
    keyLight.intensity = 1.4;
    keyLight.position.set(20, 30, 20);
    rimLight.color.setHex(0xdbeafe);
    rimLight.intensity = 0.46;
    renderer.toneMappingExposure = 1.07;
  }
}
