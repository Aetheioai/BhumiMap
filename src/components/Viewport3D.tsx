import React, { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
  ChevronDown,
  ChevronUp,
  Layers,
  Maximize2,
  MoveHorizontal,
  SlidersHorizontal,
} from 'lucide-react';
import {
  BuildingProject,
  EnvironmentPreset,
  FloorInspectMode,
  LightingPreset,
  PhysicsReport,
  SelectionTarget,
} from '../types/building';
import { getAssetDefinition } from '../engine/assets';
import { solveAssetPlacement } from '../engine/assetHarmony';
import { resolvePillarColliderPose } from '../engine/meshColliders';
import {
  applyEnvironmentAtmosphere,
  buildEnvironmentScene,
  BuiltEnvironmentScene,
  disposeEnvironmentScene,
} from '../engine/environment3D';
import {
  buildBuildingScene,
  BuiltBuildingScene,
  disposeBuiltScene,
  selectionKey,
} from '../engine/threeBuilder';

export type CameraPreset = 'exterior' | 'street' | 'isometric' | 'front' | 'top' | 'corner';

export interface Viewport3DHandle {
  applyCameraPreset: (preset: CameraPreset) => void;
  exportSnapshotPng: () => string | null;
}

interface Viewport3DProps {
  project: BuildingProject;
  physics: PhysicsReport;
  viewMode: '2.5d' | '3d';
  lightingPreset: LightingPreset;
  environmentPreset: EnvironmentPreset;
  floorInspectMode: FloorInspectMode;
  activeStoryIndex: number;
  showAllStories: boolean;
  showCeilingRoof: boolean;
  cutawayRatio: number;
  explodeGap: number; // meters between stories (0 = stacked normal)
  heatmapMode: boolean;
  xrayStructural: boolean;
  showSetbacks: boolean;
  snapEnabled?: boolean;
  isDragging2D?: boolean;
  selection: SelectionTarget | null;
  compact?: boolean;
  onSelect: (target: SelectionTarget | null) => void;
  onSelectStory?: (index: number) => void;
  onChangeFloorInspectMode?: (mode: FloorInspectMode) => void;
  onChangeExplodeGap?: (gap: number) => void;
  onChangeCutawayRatio?: (ratio: number) => void;
  onChangeEnvironmentPreset?: (preset: EnvironmentPreset) => void;
  onToggleOpening?: (storyIndex: number, wallId: string, openingId: string) => void;
  onMoveAsset?: (
    storyIndex: number,
    assetId: string,
    x: number,
    z: number,
    rotation?: number
  ) => void;
  onMovePillar?: (storyIndex: number, pillarId: string, x: number, z: number) => void;
}

const _targetPos = new THREE.Vector3();
const _targetLook = new THREE.Vector3();
const _selEmissive = new THREE.Color(0x1d4ed8);
const DRAG_DEADZONE_PX = 6;

const ENV_OPTIONS: { id: EnvironmentPreset; label: string }[] = [
  { id: 'road-front', label: 'Road' },
  { id: 'roads-all', label: '4 Roads' },
  { id: 'urban-neighbors', label: 'Neighbors' },
  { id: 'white-studio', label: 'White' },
];

const INSPECT_OPTIONS: { id: FloorInspectMode; label: string }[] = [
  { id: 'stack', label: 'Stack' },
  { id: 'solo', label: 'Solo' },
  { id: 'slide', label: 'Slide out' },
];

function detectSoftwareWebGL(): boolean {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param) || '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * Compute deterministic outward slide vector for Floor Slide-Out mode
 * so the active floor pulls cleanly into open visual space beside the building.
 */
function computeSlideOffset(
  project: BuildingProject,
  buildingBounds: { minX: number; maxX: number; minZ: number; maxZ: number }
): { x: number; z: number } {
  const bw = Math.max(5, buildingBounds.maxX - buildingBounds.minX);
  const bd = Math.max(5, buildingBounds.maxZ - buildingBounds.minZ);
  const roadSide = project.plot?.roadSide ?? 'south';
  // Slide toward the road-facing front side (always clear even in urban-neighbors mode!)
  if (roadSide === 'south') return { x: 0, z: bd + 2.6 };
  if (roadSide === 'north') return { x: 0, z: -(bd + 2.6) };
  if (roadSide === 'east') return { x: bw + 2.6, z: 0 };
  return { x: -(bw + 2.6), z: 0 };
}

export const Viewport3D = forwardRef<Viewport3DHandle, Viewport3DProps>(function Viewport3D(
  {
    project,
    physics,
    viewMode,
    lightingPreset,
    environmentPreset,
    floorInspectMode,
    activeStoryIndex,
    showAllStories,
    showCeilingRoof,
    cutawayRatio,
    explodeGap,
    heatmapMode,
    xrayStructural,
    showSetbacks,
    snapEnabled = true,
    isDragging2D = false,
    selection,
    compact = false,
    onSelect,
    onSelectStory,
    onChangeFloorInspectMode,
    onChangeExplodeGap,
    onChangeCutawayRatio,
    onChangeEnvironmentPreset,
    onToggleOpening,
    onMoveAsset,
    onMovePillar,
  },
  ref
) {
  const mountRef = useRef<HTMLDivElement>(null);
  const [contextLost, setContextLost] = useState(false);
  const [dockExpanded, setDockExpanded] = useState(!compact);
  const [slidersOpen, setSlidersOpen] = useState(false);

  useEffect(() => {
    setDockExpanded(!compact);
  }, [compact]);
  const [dragHud, setDragHud] = useState<{
    text: string;
    tone: 'blue' | 'emerald' | 'amber' | 'red';
  } | null>(null);

  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onToggleOpeningRef = useRef(onToggleOpening);
  onToggleOpeningRef.current = onToggleOpening;
  const onMoveAssetRef = useRef(onMoveAsset);
  onMoveAssetRef.current = onMoveAsset;
  const onMovePillarRef = useRef(onMovePillar);
  onMovePillarRef.current = onMovePillar;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const projectRef = useRef(project);
  projectRef.current = project;
  const explodeGapRef = useRef(explodeGap);
  explodeGapRef.current = explodeGap;
  const cutawayRatioRef = useRef(cutawayRatio);
  cutawayRatioRef.current = cutawayRatio;
  const activeStoryIndexRef = useRef(activeStoryIndex);
  activeStoryIndexRef.current = activeStoryIndex;
  const floorInspectModeRef = useRef(floorInspectMode);
  floorInspectModeRef.current = floorInspectMode;
  const showAllStoriesRef = useRef(showAllStories);
  showAllStoriesRef.current = showAllStories;
  const showCeilingRoofRef = useRef(showCeilingRoof);
  showCeilingRoofRef.current = showCeilingRoof;
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;
  const snapEnabledRef = useRef(snapEnabled);
  snapEnabledRef.current = snapEnabled;

  // Shared-material-safe selection highlight state
  const highlightedObjRef = useRef<THREE.Object3D | null>(null);
  const originalMatsRef = useRef<Map<THREE.Mesh, THREE.Material | THREE.Material[]>>(new Map());
  const tempClonedMatsRef = useRef<THREE.Material[]>([]);
  const selectionBoxHelperRef = useRef<THREE.Box3Helper | null>(null);

  const engineRef = useRef<{
    renderer: THREE.WebGLRenderer;
    scene: THREE.Scene;
    hemi: THREE.HemisphereLight;
    keyLight: THREE.DirectionalLight;
    rimLight: THREE.DirectionalLight;
    ground: THREE.Mesh;
    gridHelper: THREE.GridHelper;
    perspCamera: THREE.PerspectiveCamera;
    orthoCamera: THREE.OrthographicCamera;
    activeCamera: THREE.PerspectiveCamera | THREE.OrthographicCamera;
    controls: OrbitControls;
    building: BuiltBuildingScene | null;
    environment: BuiltEnvironmentScene | null;
    isSoftwareGl: boolean;
    requestRender: () => void;
    setCameraGoal: (pos: THREE.Vector3, look: THREE.Vector3, orthoZoom?: number) => void;
    frustumSize: number;
  } | null>(null);

  // Keyboard shortcut `H` toggles the collapsible inspection dock cleanly
  useEffect(() => {
    if (compact) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'h' || e.key === 'H') {
        setDockExpanded((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [compact]);

  /** Restore original shared materials on previously selected object and dispose temporary highlight clones */
  const clearSelectionHighlight = () => {
    for (const [mesh, origMat] of originalMatsRef.current.entries()) {
      mesh.material = origMat;
    }
    originalMatsRef.current.clear();
    for (const m of tempClonedMatsRef.current) {
      m.dispose();
    }
    tempClonedMatsRef.current = [];
    highlightedObjRef.current = null;
  };

  /** Apply isolated blue emissive tint to a single selected object without mutating shared pooled materials */
  const applySelectionHighlight = (obj: THREE.Object3D) => {
    clearSelectionHighlight();
    highlightedObjRef.current = obj;
    obj.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (!mesh.isMesh || !mesh.material) return;
      originalMatsRef.current.set(mesh, mesh.material);
      if (Array.isArray(mesh.material)) {
        const clonedArr = mesh.material.map((m) => {
          const c = m.clone();
          const std = c as THREE.MeshStandardMaterial;
          if (std.emissive) {
            std.emissive.copy(_selEmissive);
            std.emissiveIntensity = 0.22;
          }
          tempClonedMatsRef.current.push(c);
          return c;
        });
        mesh.material = clonedArr;
      } else {
        const c = mesh.material.clone();
        const std = c as THREE.MeshStandardMaterial;
        if (std.emissive) {
          std.emissive.copy(_selEmissive);
          std.emissiveIntensity = 0.22;
        }
        tempClonedMatsRef.current.push(c);
        mesh.material = c;
      }
    });
  };

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const isSoftwareGl = detectSoftwareWebGL();
    const width = Math.max(100, container.clientWidth);
    const height = Math.max(100, container.clientHeight);
    const aspect = width / height;

    // Always ultra-fast lightweight rendering profile on every device
    const renderer = new THREE.WebGLRenderer({
      antialias: !isSoftwareGl,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    });
    renderer.setSize(width, height);
    const maxDpr = isSoftwareGl ? 1 : 1.35;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxDpr));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.localClippingEnabled = true;
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = true;

    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();

    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;
    pmrem.dispose();

    const hemi = new THREE.HemisphereLight(0xf0f8ff, 0x94a3b8, 0.92);
    hemi.position.set(0, 42, 0);
    scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xfffaf0, 1.68);
    keyLight.position.set(24, 36, 24);
    keyLight.castShadow = !isSoftwareGl;
    // Fast 1024x1024 shadow map with tight dynamic building bounds
    keyLight.shadow.mapSize.width = 1024;
    keyLight.shadow.mapSize.height = 1024;
    keyLight.shadow.camera.near = 2;
    keyLight.shadow.camera.far = 125;
    keyLight.shadow.camera.left = -26;
    keyLight.shadow.camera.right = 26;
    keyLight.shadow.camera.top = 26;
    keyLight.shadow.camera.bottom = -26;
    keyLight.shadow.bias = -0.0005;
    keyLight.shadow.normalBias = 0.022;
    scene.add(keyLight);
    scene.add(keyLight.target);

    const rimLight = new THREE.DirectionalLight(0xcfe4ff, 0.52);
    rimLight.position.set(-22, 18, -20);
    scene.add(rimLight);

    // Lightweight fallback ground + architectural grid (used in White Studio mode)
    const groundGeo = new THREE.PlaneGeometry(240, 240);
    const groundMat = new THREE.MeshStandardMaterial({
      color: 0xf8fafc,
      roughness: 0.96,
      metalness: 0.0,
    });
    const ground = new THREE.Mesh(groundGeo, groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.46;
    ground.receiveShadow = true;
    scene.add(ground);

    const gridHelper = new THREE.GridHelper(80, 80, 0xcbd5e1, 0xe2e8f0);
    gridHelper.position.set(6, -0.45, 6);
    const gridMats = Array.isArray(gridHelper.material) ? gridHelper.material : [gridHelper.material];
    gridMats.forEach((m) => {
      m.transparent = true;
      m.opacity = 0.45;
      m.polygonOffset = true;
      m.polygonOffsetFactor = -1;
      m.polygonOffsetUnits = -1;
    });
    scene.add(gridHelper);

    const perspCamera = new THREE.PerspectiveCamera(42, aspect, 0.15, 320);
    perspCamera.position.set(18, 14, 19);

    const frustumSize = 22;
    const orthoCamera = new THREE.OrthographicCamera(
      (-frustumSize * aspect) / 2,
      (frustumSize * aspect) / 2,
      frustumSize / 2,
      -frustumSize / 2,
      -140,
      360
    );
    orthoCamera.position.set(24, 20, 24);
    orthoCamera.zoom = 1.0;
    orthoCamera.updateProjectionMatrix();

    const initialCamera = viewModeRef.current === '2.5d' ? orthoCamera : perspCamera;
    const controls = new OrbitControls(initialCamera, renderer.domElement);
    controls.target.set(5, 2.5, 5);
    controls.enableDamping = !isSoftwareGl && !prefersReducedMotion();
    controls.dampingFactor = 0.085;
    controls.screenSpacePanning = true;
    controls.maxPolarAngle = Math.PI / 2 - 0.015;
    controls.minDistance = 2.5;
    controls.maxDistance = 120;
    controls.update();

    let goalPos: THREE.Vector3 | null = null;
    let goalLook: THREE.Vector3 | null = null;
    let goalOrthoZoom: number | null = null;
    let lastTime = performance.now();
    let frameId = 0;
    let renderBusy = false;
    let renderDirty = false;
    let disposed = false;
    let wasStoryMoving = false;

    const afterDraw = (cb: () => void) => {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      if (!gl || typeof gl.fenceSync !== 'function') {
        frameId = window.setTimeout(cb, 65);
        return;
      }
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      const poll = () => {
        if (disposed) return;
        const st = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (st === gl.UNSIGNALED) {
          frameId = window.setTimeout(poll, 5);
        } else {
          if (sync) gl.deleteSync(sync);
          frameId = window.setTimeout(cb, 65);
        }
      };
      frameId = window.setTimeout(poll, 5);
    };

    const requestRender = () => {
      if (disposed) return;
      if (renderBusy) {
        renderDirty = true;
        return;
      }
      renderBusy = true;
      frameId = requestAnimationFrame(() => {
        if (disposed) return;
        renderDirty = false;
        const now = performance.now();
        const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
        lastTime = now;

        const eng = engineRef.current;
        let stillAnimating = false;
        let storyMovedThisFrame = false;

        if (eng) {
          if (eng.building) {
            const mode = floorInspectModeRef.current;
            const activeIdx = activeStoryIndexRef.current;
            const showAll = showAllStoriesRef.current;
            const gap = mode === 'solo' ? 0 : explodeGapRef.current;
            const ratio = cutawayRatioRef.current;
            const instant = isSoftwareGl || prefersReducedMotion();
            const slideVec = computeSlideOffset(projectRef.current, eng.building.buildingBounds);

            // Plinth & solo footprint guide visibility (zero rebuild!)
            if (eng.building.plinthGroup) {
              eng.building.plinthGroup.visible = mode !== 'solo' || activeIdx === 0;
            }
            if (eng.building.footprintGuide) {
              eng.building.footprintGuide.visible = mode === 'solo' && activeIdx > 0;
            }

            // Determine which story receives the active cutaway clip plane
            const visibleMaxIdx =
              mode === 'solo'
                ? activeIdx
                : showAll
                ? eng.building.storyGroups[eng.building.storyGroups.length - 1]?.index ?? 0
                : activeIdx;
            const cutTargetIdx =
              mode === 'solo' || mode === 'slide' ? activeIdx : visibleMaxIdx;

            for (const sg of eng.building.storyGroups) {
              const shouldBeVisible =
                mode === 'solo'
                  ? sg.index === activeIdx
                  : showAll || sg.index <= activeIdx;
              sg.group.visible = shouldBeVisible;

              const targetY = sg.baseY + sg.index * gap;
              const targetX = mode === 'slide' && sg.index === activeIdx ? slideVec.x : 0;
              const targetZ = mode === 'slide' && sg.index === activeIdx ? slideVec.z : 0;

              if (instant) {
                if (
                  Math.abs(sg.group.position.x - targetX) > 0.001 ||
                  Math.abs(sg.group.position.y - targetY) > 0.001 ||
                  Math.abs(sg.group.position.z - targetZ) > 0.001
                ) {
                  sg.group.position.set(targetX, targetY, targetZ);
                  storyMovedThisFrame = true;
                }
              } else {
                const dx = Math.abs(sg.group.position.x - targetX);
                const dy = Math.abs(sg.group.position.y - targetY);
                const dz = Math.abs(sg.group.position.z - targetZ);
                if (dx > 0.004 || dy > 0.004 || dz > 0.004) {
                  sg.group.position.x = THREE.MathUtils.damp(sg.group.position.x, targetX, 10, dt);
                  sg.group.position.y = THREE.MathUtils.damp(sg.group.position.y, targetY, 10, dt);
                  sg.group.position.z = THREE.MathUtils.damp(sg.group.position.z, targetZ, 10, dt);
                  stillAnimating = true;
                  storyMovedThisFrame = true;
                } else {
                  sg.group.position.set(targetX, targetY, targetZ);
                }
              }

              // Update per-story GPU cutaway plane in-place (works during Stack, Solo, Slide, AND Explode!)
              if (sg.index === cutTargetIdx && ratio < 0.985) {
                sg.clipPlane.constant =
                  sg.group.position.y + Math.max(0.35, (sg.height - 0.12) * ratio);
              } else {
                sg.clipPlane.constant = 1000;
              }
            }

            // Toggle roof visibility cleanly without rebuilding!
            if (eng.building.roofGroup) {
              const roofStoryVisible =
                mode === 'solo'
                  ? activeIdx === eng.building.roofStoryIndex
                  : showAll || activeIdx === eng.building.roofStoryIndex;
              const topCutaway = cutTargetIdx === eng.building.roofStoryIndex && ratio < 0.985;
              eng.building.roofGroup.visible =
                showCeilingRoofRef.current && roofStoryVisible && !topCutaway;
            }

            // Recompute shadow map ONCE when a story finishes sliding/exploding (not every animation frame!)
            if (wasStoryMoving && !storyMovedThisFrame) {
              renderer.shadowMap.needsUpdate = true;
            }
            wasStoryMoving = storyMovedThisFrame;

            if (selectionBoxHelperRef.current && highlightedObjRef.current) {
              selectionBoxHelperRef.current.box
                .setFromObject(highlightedObjRef.current)
                .expandByScalar(0.03);
              selectionBoxHelperRef.current.updateMatrixWorld(true);
            }
          }

          if (goalPos && goalLook) {
            const cam = eng.activeCamera;
            cam.position.x = THREE.MathUtils.damp(cam.position.x, goalPos.x, 8, dt);
            cam.position.y = THREE.MathUtils.damp(cam.position.y, goalPos.y, 8, dt);
            cam.position.z = THREE.MathUtils.damp(cam.position.z, goalPos.z, 8, dt);
            controls.target.x = THREE.MathUtils.damp(controls.target.x, goalLook.x, 8, dt);
            controls.target.y = THREE.MathUtils.damp(controls.target.y, goalLook.y, 8, dt);
            controls.target.z = THREE.MathUtils.damp(controls.target.z, goalLook.z, 8, dt);

            if (goalOrthoZoom !== null && cam instanceof THREE.OrthographicCamera) {
              cam.zoom = THREE.MathUtils.damp(cam.zoom, goalOrthoZoom, 8, dt);
              cam.updateProjectionMatrix();
            }

            if (
              cam.position.distanceTo(goalPos) < 0.05 &&
              controls.target.distanceTo(goalLook) < 0.05
            ) {
              cam.position.copy(goalPos);
              controls.target.copy(goalLook);
              if (goalOrthoZoom !== null && cam instanceof THREE.OrthographicCamera) {
                cam.zoom = goalOrthoZoom;
                cam.updateProjectionMatrix();
              }
              goalPos = null;
              goalLook = null;
              goalOrthoZoom = null;
            } else {
              stillAnimating = true;
            }
          }

          const damped = controls.update();
          if (damped && controls.enableDamping) stillAnimating = true;

          renderer.render(scene, eng.activeCamera);
        }

        const done = () => {
          renderBusy = false;
          if (stillAnimating || renderDirty) requestRender();
        };
        if (isSoftwareGl) afterDraw(done);
        else done();
      });
    };

    const setCameraGoal = (pos: THREE.Vector3, look: THREE.Vector3, orthoZoom?: number) => {
      if (isSoftwareGl || prefersReducedMotion()) {
        const eng = engineRef.current;
        if (eng) {
          eng.activeCamera.position.copy(pos);
          controls.target.copy(look);
          if (orthoZoom !== undefined && eng.activeCamera instanceof THREE.OrthographicCamera) {
            eng.activeCamera.zoom = orthoZoom;
            eng.activeCamera.updateProjectionMatrix();
          }
          controls.update();
        }
        goalPos = null;
        goalLook = null;
        goalOrthoZoom = null;
        requestRender();
        return;
      }
      goalPos = pos.clone();
      goalLook = look.clone();
      goalOrthoZoom = orthoZoom ?? null;
      requestRender();
    };

    const onControlStart = () => {
      goalPos = null;
      goalLook = null;
      goalOrthoZoom = null;
    };
    controls.addEventListener('start', onControlStart);
    controls.addEventListener('change', requestRender);

    // 3D Raycasting, Selection, Hover Feedback & Collider-Aware Floor-Plane Dragging
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    const dragPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const dragHitPt = new THREE.Vector3();
    let downX = 0;
    let downY = 0;
    let pointerDownOnCanvas = false;
    let lastHoverCheck = 0;
    let pendingDrag: {
      target: SelectionTarget;
      root: THREE.Object3D;
      storyOffsetX: number;
      storyOffsetZ: number;
      offsetX: number;
      offsetZ: number;
      baseRotation: number;
      lastRotation: number;
      active: boolean;
      moved: boolean;
    } | null = null;

    const isElementLocked = (target: SelectionTarget): boolean => {
      const proj = projectRef.current;
      const st = proj.stories.find((s) => s.index === target.storyIndex);
      if (!st) return true;
      if (target.type === 'pillar') {
        if (proj.lockedLayers?.pillars) return true;
        return Boolean(st.pillars.find((p) => p.id === target.id)?.locked);
      }
      if (target.type === 'asset') {
        return Boolean(st.assets.find((a) => a.id === target.id)?.locked);
      }
      return false;
    };

    const getVisibleClickables = (built: BuiltBuildingScene): THREE.Object3D[] => {
      return built.clickables.filter((obj) => {
        let cur: THREE.Object3D | null = obj;
        while (cur) {
          if (!cur.visible) return false;
          cur = cur.parent;
        }
        return true;
      });
    };

    const setPointerFromEvent = (e: PointerEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return false;
      pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      return true;
    };

    const cancelActiveDrag = () => {
      if (pendingDrag) {
        pendingDrag = null;
        controls.enabled = true;
        renderer.domElement.style.cursor = '';
        setDragHud(null);
      }
      pointerDownOnCanvas = false;
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      pointerDownOnCanvas = true;
      downX = e.clientX;
      downY = e.clientY;
      pendingDrag = null;

      const sel = selectionRef.current;
      const eng = engineRef.current;
      if (!sel || !eng || !eng.building) return;
      if (sel.type !== 'asset' && sel.type !== 'pillar') return;
      if (isElementLocked(sel)) return;

      if (!setPointerFromEvent(e)) return;
      raycaster.setFromCamera(pointer, eng.activeCamera);
      const hits = raycaster.intersectObjects(getVisibleClickables(eng.building), true);
      if (hits.length === 0) return;

      const hitTarget = hits[0].object.userData.selectTarget as SelectionTarget | undefined;
      const dragRoot = hits[0].object.userData.dragRoot as THREE.Object3D | undefined;
      if (
        hitTarget &&
        dragRoot &&
        hitTarget.type === sel.type &&
        hitTarget.id === sel.id &&
        hitTarget.storyIndex === sel.storyIndex
      ) {
        const sg = eng.building.storyGroups.find((s) => s.index === sel.storyIndex);
        const storyOffX = sg ? sg.group.position.x : 0;
        const storyOffY = sg ? sg.group.position.y : 0;
        const storyOffZ = sg ? sg.group.position.z : 0;
        dragPlane.constant = -storyOffY;
        if (raycaster.ray.intersectPlane(dragPlane, dragHitPt)) {
          const localHitX = dragHitPt.x - storyOffX;
          const localHitZ = dragHitPt.z - storyOffZ;
          const baseRot = -dragRoot.rotation.y;
          pendingDrag = {
            target: hitTarget,
            root: dragRoot,
            storyOffsetX: storyOffX,
            storyOffsetZ: storyOffZ,
            offsetX: dragRoot.position.x - localHitX,
            offsetZ: dragRoot.position.z - localHitZ,
            baseRotation: baseRot,
            lastRotation: baseRot,
            active: false,
            moved: false,
          };
          controls.enabled = false;
        }
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const eng = engineRef.current;
      if (!eng || !eng.building) return;

      if (pendingDrag) {
        const distPx = Math.hypot(e.clientX - downX, e.clientY - downY);
        if (!pendingDrag.active) {
          if (distPx < DRAG_DEADZONE_PX) return;
          pendingDrag.active = true;
          renderer.domElement.style.cursor = 'grabbing';
        }

        if (!setPointerFromEvent(e)) return;
        raycaster.setFromCamera(pointer, eng.activeCamera);
        if (raycaster.ray.intersectPlane(dragPlane, dragHitPt)) {
          const rawX = dragHitPt.x - pendingDrag.storyOffsetX + pendingDrag.offsetX;
          const rawZ = dragHitPt.z - pendingDrag.storyOffsetZ + pendingDrag.offsetZ;
          const bypass = e.altKey;
          const useSnap = snapEnabledRef.current && !bypass;
          const snap = Math.max(0.05, projectRef.current.gridSnap || 0.1524);

          if (pendingDrag.target.type === 'asset') {
            const st = projectRef.current.stories.find(
              (s) => s.index === pendingDrag!.target.storyIndex
            );
            const asset = st?.assets.find((a) => a.id === pendingDrag!.target.id);
            if (st && asset) {
              const harmony = solveAssetPlacement(
                {
                  id: asset.id,
                  assetId: asset.assetId,
                  x: rawX,
                  z: rawZ,
                  width: asset.width,
                  depth: asset.depth,
                  height: asset.height,
                  rotation: pendingDrag.baseRotation,
                  elevationY: asset.elevationY,
                },
                st,
                {
                  snapEnabled: useSnap,
                  gridStepM: snap,
                  excludeAssetId: asset.id,
                  enforceColliders: !bypass,
                }
              );

              pendingDrag.root.position.x = harmony.x;
              pendingDrag.root.position.z = harmony.z;
              pendingDrag.root.rotation.y = -harmony.rotation;
              pendingDrag.lastRotation = harmony.rotation;
              pendingDrag.moved = true;

              if (selectionBoxHelperRef.current) {
                selectionBoxHelperRef.current.box
                  .setFromObject(pendingDrag.root)
                  .expandByScalar(0.03);
                const mat = selectionBoxHelperRef.current.material as THREE.LineBasicMaterial;
                if (harmony.conflicts.hasConflict) {
                  mat.color.setHex(
                    harmony.conflicts.severity === 'critical' ? 0xdc2626 : 0xd97706
                  );
                } else if (harmony.colliderAdjusted || harmony.snapKind === 'companion') {
                  mat.color.setHex(0x059669);
                } else {
                  mat.color.setHex(0x2563eb);
                }
              }

              if (bypass && harmony.conflicts.hasConflict && harmony.conflicts.primaryMessage) {
                setDragHud({
                  text: `Alt bypass: ${harmony.conflicts.primaryMessage}`,
                  tone: harmony.conflicts.severity === 'critical' ? 'red' : 'amber',
                });
              } else if (harmony.conflicts.hasConflict && harmony.conflicts.primaryMessage) {
                setDragHud({
                  text: harmony.conflicts.primaryMessage,
                  tone: harmony.conflicts.severity === 'critical' ? 'red' : 'amber',
                });
              } else if (harmony.colliderMessage) {
                setDragHud({ text: harmony.colliderMessage, tone: 'emerald' });
              } else if (harmony.snapLabel) {
                setDragHud({
                  text: harmony.snapLabel,
                  tone: harmony.snapKind === 'companion' ? 'emerald' : 'blue',
                });
              } else if (bypass) {
                setDragHud({ text: 'Alt: Free overlap', tone: 'amber' });
              } else {
                setDragHud(null);
              }

              requestRender();
              return;
            }
          }

          if (pendingDrag.target.type === 'pillar') {
            const st = projectRef.current.stories.find(
              (s) => s.index === pendingDrag!.target.storyIndex
            );
            const pillar = st?.pillars.find((p) => p.id === pendingDrag!.target.id);
            const snappedX = useSnap ? Math.round(rawX / snap) * snap : Number(rawX.toFixed(3));
            const snappedZ = useSnap ? Math.round(rawZ / snap) * snap : Number(rawZ.toFixed(3));
            const resolved =
              st && pillar
                ? resolvePillarColliderPose(
                    {
                      id: pillar.id,
                      x: snappedX,
                      z: snappedZ,
                      width: pillar.width,
                      depth: pillar.depth,
                      rotation: pillar.rotation,
                    },
                    st,
                    { excludePillarId: pillar.id, bypass }
                  )
                : { x: snappedX, z: snappedZ, slid: false, pushedBy: null };

            if (
              Math.abs(resolved.x - pendingDrag.root.position.x) > 0.001 ||
              Math.abs(resolved.z - pendingDrag.root.position.z) > 0.001
            ) {
              pendingDrag.root.position.x = resolved.x;
              pendingDrag.root.position.z = resolved.z;
              pendingDrag.moved = true;
              if (selectionBoxHelperRef.current) {
                selectionBoxHelperRef.current.box
                  .setFromObject(pendingDrag.root)
                  .expandByScalar(0.03);
              }
              if (resolved.slid && resolved.pushedBy) {
                setDragHud({ text: `Cleared ${resolved.pushedBy}`, tone: 'emerald' });
              } else if (bypass) {
                setDragHud({ text: 'Alt: Free overlap', tone: 'amber' });
              } else {
                setDragHud(null);
              }
              requestRender();
            }
          }
        }
        return;
      }

      // Throttled hover cursor feedback
      if (pointerDownOnCanvas || e.target !== renderer.domElement) return;
      const now = performance.now();
      if (now - lastHoverCheck < 50) return;
      lastHoverCheck = now;

      if (!setPointerFromEvent(e)) return;
      raycaster.setFromCamera(pointer, eng.activeCamera);
      const hits = raycaster.intersectObjects(getVisibleClickables(eng.building), true);
      if (hits.length > 0) {
        const hitTarget = hits[0].object.userData.selectTarget as SelectionTarget | undefined;
        const sel = selectionRef.current;
        const isSelectedDraggable =
          hitTarget &&
          sel &&
          hitTarget.type === sel.type &&
          hitTarget.id === sel.id &&
          hitTarget.storyIndex === sel.storyIndex &&
          (hitTarget.type === 'asset' || hitTarget.type === 'pillar') &&
          !isElementLocked(hitTarget);
        renderer.domElement.style.cursor = isSelectedDraggable ? 'grab' : 'pointer';
      } else {
        renderer.domElement.style.cursor = '';
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      const startedOnCanvas = pointerDownOnCanvas;
      pointerDownOnCanvas = false;

      if (pendingDrag) {
        const finished = pendingDrag;
        pendingDrag = null;
        controls.enabled = true;
        renderer.domElement.style.cursor = '';
        setDragHud(null);
        if (selectionBoxHelperRef.current) {
          const mat = selectionBoxHelperRef.current.material as THREE.LineBasicMaterial;
          mat.color.setHex(0x2563eb);
        }
        if (finished.moved) {
          const finalX = Number(finished.root.position.x.toFixed(4));
          const finalZ = Number(finished.root.position.z.toFixed(4));
          if (finished.target.type === 'asset') {
            onMoveAssetRef.current?.(
              finished.target.storyIndex,
              finished.target.id,
              finalX,
              finalZ,
              Number(finished.lastRotation.toFixed(4))
            );
          } else if (finished.target.type === 'pillar') {
            onMovePillarRef.current?.(finished.target.storyIndex, finished.target.id, finalX, finalZ);
          }
          return;
        }
      }

      if (!startedOnCanvas || e.button !== 0) return;
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 6) return;

      const eng = engineRef.current;
      if (!eng || !eng.building) return;
      if (!setPointerFromEvent(e)) return;
      raycaster.setFromCamera(pointer, eng.activeCamera);
      const hits = raycaster.intersectObjects(getVisibleClickables(eng.building), true);
      if (hits.length > 0) {
        const hitObj = hits[0].object;
        const target = hitObj.userData.selectTarget as SelectionTarget | undefined;
        if (hitObj.userData.isInteractiveDoor && target?.parentWallId) {
          const curSel = selectionRef.current;
          const alreadySelected =
            curSel?.type === 'opening' &&
            curSel.id === target.id &&
            curSel.storyIndex === target.storyIndex;
          if (alreadySelected || e.detail >= 2) {
            onToggleOpeningRef.current?.(target.storyIndex, target.parentWallId, target.id);
          } else {
            onSelectRef.current(target);
          }
          return;
        }
        if (target) {
          onSelectRef.current(target);
          return;
        }
      }
      onSelectRef.current(null);
    };

    const onContextMenu = (e: MouseEvent) => e.preventDefault();

    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', cancelActiveDrag);
    window.addEventListener('blur', cancelActiveDrag);

    const onContextLost = (e: Event) => {
      e.preventDefault();
      cancelActiveDrag();
      setContextLost(true);
    };
    const onContextRestored = () => {
      setContextLost(false);
      requestRender();
    };
    renderer.domElement.addEventListener('webglcontextlost', onContextLost);
    renderer.domElement.addEventListener('webglcontextrestored', onContextRestored);

    const ro = new ResizeObserver(() => {
      const w = Math.max(100, container.clientWidth);
      const h = Math.max(100, container.clientHeight);
      const asp = w / h;
      perspCamera.aspect = asp;
      perspCamera.updateProjectionMatrix();
      orthoCamera.left = (-frustumSize * asp) / 2;
      orthoCamera.right = (frustumSize * asp) / 2;
      orthoCamera.top = frustumSize / 2;
      orthoCamera.bottom = -frustumSize / 2;
      orthoCamera.updateProjectionMatrix();
      renderer.setSize(w, h);
      requestRender();
    });
    ro.observe(container);

    engineRef.current = {
      renderer,
      scene,
      hemi,
      keyLight,
      rimLight,
      ground,
      gridHelper,
      perspCamera,
      orthoCamera,
      activeCamera: initialCamera,
      controls,
      building: null,
      environment: null,
      isSoftwareGl,
      requestRender,
      setCameraGoal,
      frustumSize,
    };

    requestRender();

    return () => {
      disposed = true;
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      ro.disconnect();
      controls.removeEventListener('start', onControlStart);
      controls.removeEventListener('change', requestRender);
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('contextmenu', onContextMenu);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', cancelActiveDrag);
      window.removeEventListener('blur', cancelActiveDrag);
      renderer.domElement.removeEventListener('webglcontextlost', onContextLost);
      renderer.domElement.removeEventListener('webglcontextrestored', onContextRestored);
      clearSelectionHighlight();
      controls.dispose();
      envTex.dispose();
      groundGeo.dispose();
      groundMat.dispose();
      if (selectionBoxHelperRef.current) {
        scene.remove(selectionBoxHelperRef.current);
        selectionBoxHelperRef.current.dispose();
        selectionBoxHelperRef.current = null;
      }
      if (engineRef.current?.environment) {
        disposeEnvironmentScene(engineRef.current.environment);
      }
      if (engineRef.current?.building) {
        disposeBuiltScene(engineRef.current.building);
      }
      renderer.dispose();
      engineRef.current = null;
    };
  }, []);

  // 1. Lighting & Atmosphere updates (zero geometry rebuild!)
  useEffect(() => {
    const eng = engineRef.current;
    if (!eng) return;
    applyEnvironmentAtmosphere(
      eng.scene,
      eng.hemi,
      eng.keyLight,
      eng.rimLight,
      eng.ground,
      eng.gridHelper,
      eng.renderer,
      lightingPreset,
      environmentPreset
    );
    eng.renderer.shadowMap.needsUpdate = true;
    eng.requestRender();
  }, [lightingPreset, environmentPreset]);

  // 2. Decoupled Environment Subtree rebuild (only runs when preset, plot, setbacks, or story count changes!)
  const envSignature = useMemo(
    () =>
      JSON.stringify({
        environmentPreset,
        showSetbacks,
        plot: project.plot ?? null,
        bnbc: project.bnbc ?? null,
        storyCount: project.stories.length,
        footprint: project.stories[0]?.slabs.map((s) => [s.x, s.z, s.width, s.depth]) ?? [],
      }),
    [environmentPreset, showSetbacks, project.plot, project.bnbc, project.stories]
  );

  useEffect(() => {
    const eng = engineRef.current;
    if (!eng) return;
    if (eng.environment) {
      eng.scene.remove(eng.environment.root);
      disposeEnvironmentScene(eng.environment);
      eng.environment = null;
    }
    const builtEnv = buildEnvironmentScene(project, environmentPreset, showSetbacks);
    eng.environment = builtEnv;
    eng.scene.add(builtEnv.root);
    eng.renderer.shadowMap.needsUpdate = true;
    eng.requestRender();
  }, [envSignature]);

  const computeFramingDistance = (
    radius: number,
    cam: THREE.PerspectiveCamera | THREE.OrthographicCamera
  ): number => {
    if (cam instanceof THREE.PerspectiveCamera) {
      const vFov = THREE.MathUtils.degToRad(cam.fov);
      const hFov = 2 * Math.atan(Math.tan(vFov / 2) * Math.max(0.45, cam.aspect));
      const limitingFov = Math.min(vFov, hFov);
      return (radius / Math.sin(limitingFov / 2)) * 1.12;
    }
    return radius * 2.2;
  };

  // Sync in-place 3D selection highlight & crisp bounding box (ZERO scene rebuild!)
  const syncSelectionVisuals = (
    eng: NonNullable<typeof engineRef.current>,
    sel: SelectionTarget | null
  ) => {
    clearSelectionHighlight();
    if (selectionBoxHelperRef.current) {
      eng.scene.remove(selectionBoxHelperRef.current);
      selectionBoxHelperRef.current.dispose();
      selectionBoxHelperRef.current = null;
    }

    if (sel && eng.building) {
      const obj = eng.building.selectableMap.get(selectionKey(sel));
      if (obj) {
        applySelectionHighlight(obj);
        const box = new THREE.Box3().setFromObject(obj);
        if (!box.isEmpty()) {
          box.expandByScalar(0.03);
          const helper = new THREE.Box3Helper(box, new THREE.Color(0x2563eb));
          eng.scene.add(helper);
          selectionBoxHelperRef.current = helper;
        }
      }
    }
    eng.requestRender();
  };

  useEffect(() => {
    const eng = engineRef.current;
    if (!eng) return;
    syncSelectionVisuals(eng, selection);
  }, [selection]);

  // 3. Structural Building Signature — completely excludes cutaway, explode, solo/slide, roof toggle, & environment!
  const sceneStructureKey = useMemo(() => {
    const storiesSig = project.stories.map((st) => ({
      index: st.index,
      height: st.height,
      slabThickness: st.slabThickness,
      walls: st.walls,
      pillars: st.pillars,
      beams: st.beams,
      slabs: st.slabs,
      rooms: st.rooms,
      assets: st.assets.map((a) => {
        const def = getAssetDefinition(a.assetId);
        const trackPos = Boolean(def?.isStair);
        const stStatus = physics.elements[a.id]?.status;
        return [
          a.id,
          a.assetId,
          a.width,
          a.depth,
          a.height,
          a.colorOverride ?? '',
          trackPos ? `${a.x.toFixed(2)},${a.z.toFixed(2)}` : '',
          heatmapMode || stStatus === 'critical' ? stStatus ?? '' : '',
        ];
      }),
    }));
    return JSON.stringify({
      id: project.id,
      heatmapMode,
      xrayStructural,
      storiesSig,
    });
  }, [project.id, project.stories, physics.elements, heatmapMode, xrayStructural]);

  const lastProjectIdRef = useRef<string>('');
  const lastStructureKeyRef = useRef<string>('');
  const rebuildTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const eng = engineRef.current;

    // Fast path: ONLY asset transforms changed -> update in-place in < 0.1ms!
    if (eng?.building && lastStructureKeyRef.current === sceneStructureKey) {
      let updatedAny = false;
      for (const story of project.stories) {
        for (const asset of story.assets) {
          const obj = eng.building.assetObjectMap.get(`${story.index}:${asset.id}`);
          if (!obj) continue;
          const def = getAssetDefinition(asset.assetId);
          const yPos = def?.isExterior
            ? -0.45
            : Math.max(0.002, asset.elevationY ?? def?.defaultElevationY ?? 0.002);
          obj.position.set(asset.x, yPos, asset.z);
          obj.rotation.y = -asset.rotation;
          obj.scale.x = asset.flipX ? -1 : 1;
          updatedAny = true;
        }
      }
      if (updatedAny) {
        const sel = selectionRef.current;
        if (sel?.type === 'asset' && selectionBoxHelperRef.current) {
          const obj = eng.building.assetObjectMap.get(`${sel.storyIndex}:${sel.id}`);
          if (obj) {
            selectionBoxHelperRef.current.box.setFromObject(obj).expandByScalar(0.03);
          }
        }
        eng.renderer.shadowMap.needsUpdate = true;
        eng.requestRender();
      }
      return;
    }

    const performRebuild = () => {
      const e2 = engineRef.current;
      if (!e2) return;

      clearSelectionHighlight();
      if (selectionBoxHelperRef.current) {
        e2.scene.remove(selectionBoxHelperRef.current);
        selectionBoxHelperRef.current.dispose();
        selectionBoxHelperRef.current = null;
      }

      if (e2.building) {
        e2.scene.remove(e2.building.root);
        disposeBuiltScene(e2.building);
        e2.building = null;
      }

      const built = buildBuildingScene(project, {
        heatmapMode,
        xrayStructural,
        physics,
      });

      // Initialize story group transforms directly to current inspect state (no jump on rebuild)
      const mode = floorInspectModeRef.current;
      const activeIdx = activeStoryIndexRef.current;
      const gap = mode === 'solo' ? 0 : explodeGapRef.current;
      const slideVec = computeSlideOffset(project, built.buildingBounds);
      for (const sg of built.storyGroups) {
        sg.group.position.set(
          mode === 'slide' && sg.index === activeIdx ? slideVec.x : 0,
          sg.baseY + sg.index * gap,
          mode === 'slide' && sg.index === activeIdx ? slideVec.z : 0
        );
      }

      e2.building = built;
      e2.scene.add(built.root);
      lastStructureKeyRef.current = sceneStructureKey;

      const c = built.boundsCenter;
      const r = built.boundsRadius;
      e2.keyLight.target.position.copy(c);
      e2.keyLight.target.updateMatrixWorld();
      const sBound = Math.max(22, r * 1.9);
      e2.keyLight.shadow.camera.left = -sBound;
      e2.keyLight.shadow.camera.right = sBound;
      e2.keyLight.shadow.camera.top = sBound;
      e2.keyLight.shadow.camera.bottom = -sBound;
      e2.keyLight.shadow.camera.updateProjectionMatrix();

      // Adaptive 2.5D orthographic clip planes so tall/exploded structures never slice
      e2.orthoCamera.near = -Math.max(140, r * 6);
      e2.orthoCamera.far = Math.max(360, r * 14);
      e2.orthoCamera.updateProjectionMatrix();

      if (lastProjectIdRef.current !== project.id) {
        lastProjectIdRef.current = project.id;
        const d = computeFramingDistance(r, e2.activeCamera);
        const orthoZoom = Math.max(0.42, Math.min(1.22, 10.2 / r));
        _targetPos.set(c.x + d * 0.62, c.y + d * 0.44, c.z + d * 0.72);
        _targetLook.copy(c);
        e2.setCameraGoal(_targetPos, _targetLook, orthoZoom);
      }

      syncSelectionVisuals(e2, selectionRef.current);
      e2.renderer.shadowMap.needsUpdate = true;
      e2.requestRender();
    };

    if (rebuildTimerRef.current !== null) {
      window.clearTimeout(rebuildTimerRef.current);
      rebuildTimerRef.current = null;
    }

    if (isDragging2D) {
      rebuildTimerRef.current = window.setTimeout(() => {
        rebuildTimerRef.current = null;
        performRebuild();
      }, 130);
    } else {
      performRebuild();
    }

    return () => {
      if (rebuildTimerRef.current !== null) {
        window.clearTimeout(rebuildTimerRef.current);
        rebuildTimerRef.current = null;
      }
    };
  }, [project, physics, sceneStructureKey, heatmapMode, xrayStructural, isDragging2D]);

  // 4. Instant zero-rebuild updates for cutaway, explode, roof, & showAllStories
  useEffect(() => {
    const eng = engineRef.current;
    if (!eng) return;
    eng.renderer.shadowMap.needsUpdate = true;
    eng.requestRender();
  }, [explodeGap, cutawayRatio, showCeilingRoof, showAllStories]);

  // 5. Smart camera re-targeting when user switches Active Floor or Floor Inspect Mode (Solo / Slide / Stack)
  const prevInspectKeyRef = useRef<string>(`${activeStoryIndex}:${floorInspectMode}`);
  useEffect(() => {
    const eng = engineRef.current;
    const key = `${activeStoryIndex}:${floorInspectMode}`;
    if (!eng || !eng.building) {
      prevInspectKeyRef.current = key;
      return;
    }

    eng.renderer.shadowMap.needsUpdate = true;
    eng.requestRender();

    if (prevInspectKeyRef.current === key) return;
    prevInspectKeyRef.current = key;

    const sg = eng.building.storyGroups.find((s) => s.index === activeStoryIndex);
    if (!sg) return;

    const gap = floorInspectMode === 'solo' ? 0 : explodeGapRef.current;
    const slideVec = computeSlideOffset(projectRef.current, eng.building.buildingBounds);
    const targetX = sg.centerX + (floorInspectMode === 'slide' ? slideVec.x : 0);
    const targetY =
      floorInspectMode === 'stack' && showAllStoriesRef.current && gap < 0.05
        ? eng.building.boundsCenter.y
        : sg.baseY + sg.index * gap + sg.height * 0.42;
    const targetZ = sg.centerZ + (floorInspectMode === 'slide' ? slideVec.z : 0);

    // Preserve the user's current viewing angle by translating camera with the exact target delta
    const offset = eng.activeCamera.position.clone().sub(eng.controls.target);
    _targetLook.set(targetX, targetY, targetZ);
    _targetPos.copy(_targetLook).add(offset);
    eng.setCameraGoal(_targetPos, _targetLook);
  }, [activeStoryIndex, floorInspectMode]);

  // 6. Switch between 2.5D Orthographic & 3D Perspective camera cleanly
  useEffect(() => {
    const eng = engineRef.current;
    if (!eng) return;

    const c = eng.building?.boundsCenter ?? new THREE.Vector3(5, 2.5, 5);
    const r = eng.building?.boundsRadius ?? 10;

    if (viewMode === '2.5d') {
      eng.activeCamera = eng.orthoCamera;
      eng.controls.object = eng.orthoCamera;
      const dist = r * 2.35;
      _targetPos.set(c.x + dist, c.y + dist * 0.85, c.z + dist);
      _targetLook.copy(c);
      const minSpan = Math.min(
        eng.orthoCamera.right - eng.orthoCamera.left,
        eng.orthoCamera.top - eng.orthoCamera.bottom
      );
      const zoom = Math.max(0.4, Math.min(1.22, (minSpan * 0.42) / Math.max(4, r)));
      eng.setCameraGoal(_targetPos, _targetLook, zoom);
    } else {
      eng.activeCamera = eng.perspCamera;
      eng.controls.object = eng.perspCamera;
      const d = computeFramingDistance(r, eng.perspCamera);
      _targetPos.set(c.x + d * 0.62, c.y + d * 0.44, c.z + d * 0.72);
      _targetLook.copy(c);
      eng.setCameraGoal(_targetPos, _targetLook);
    }
  }, [viewMode, compact]);

  const applyCameraPresetInternal = (preset: CameraPreset) => {
    const eng = engineRef.current;
    if (!eng) return;
    const activeSg = eng.building?.storyGroups.find((s) => s.index === activeStoryIndexRef.current);
    const useActiveFocus =
      activeSg && (floorInspectModeRef.current === 'solo' || floorInspectModeRef.current === 'slide');

    const c = useActiveFocus
      ? new THREE.Vector3(
          activeSg.centerX + activeSg.group.position.x,
          activeSg.group.position.y + activeSg.height * 0.45,
          activeSg.centerZ + activeSg.group.position.z
        )
      : eng.building?.boundsCenter ?? new THREE.Vector3(5, 2.5, 5);
    const r = eng.building?.boundsRadius ?? 10;

    switch (preset) {
      case 'street':
        _targetPos.set(c.x + r * 0.68, 2.2, c.z + r * 1.95);
        _targetLook.set(c.x, Math.max(2.4, c.y * 0.85), c.z);
        break;
      case 'isometric':
        _targetPos.set(c.x + r * 2.0, c.y + r * 1.65, c.z + r * 2.0);
        _targetLook.copy(c);
        break;
      case 'front':
        _targetPos.set(c.x, c.y + r * 0.25, c.z + r * 2.15);
        _targetLook.copy(c);
        break;
      case 'top':
        _targetPos.set(c.x, c.y + r * 2.45, c.z + 0.05);
        _targetLook.copy(c);
        break;
      case 'corner':
        _targetPos.set(c.x - r * 1.45, c.y + r * 0.68, c.z + r * 1.5);
        _targetLook.copy(c);
        break;
      case 'exterior':
      default:
        _targetPos.set(c.x + r * 1.5, c.y + r * 1.0, c.z + r * 1.75);
        _targetLook.copy(c);
        break;
    }
    eng.setCameraGoal(_targetPos, _targetLook, 1.0);
  };

  useImperativeHandle(ref, () => ({
    applyCameraPreset: applyCameraPresetInternal,
    exportSnapshotPng: () => {
      const eng = engineRef.current;
      if (!eng) return null;
      eng.renderer.render(eng.scene, eng.activeCamera);
      return eng.renderer.domElement.toDataURL('image/png');
    },
  }));

  const multiStory = project.stories.length > 1;

  return (
    <div className="relative w-full h-full overflow-hidden bg-[#f8fafc]">
      <div ref={mountRef} className="w-full h-full" />

      {/* Live 3D Mesh Collider & Asset Harmony HUD */}
      {dragHud && (
        <div
          className={`pointer-events-none absolute top-3 left-1/2 -translate-x-1/2 z-20 px-2.5 py-1 rounded-md text-xs font-medium text-white shadow-sm ${
            dragHud.tone === 'red'
              ? 'bg-red-600'
              : dragHud.tone === 'amber'
              ? 'bg-amber-600'
              : dragHud.tone === 'emerald'
              ? 'bg-emerald-600'
              : 'bg-blue-700'
          }`}
        >
          {dragHud.text}
        </div>
      )}

      {/* Collapsible On-Canvas 2.5D / 3D Inspection & Environment Dock (solid white, zero backdrop-filter) */}
      <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10 flex flex-col items-center max-w-[calc(100%-20px)]">
          {dockExpanded ? (
            <div className="bg-white border border-slate-200 rounded-lg shadow-sm text-slate-800">
              {/* Optional Explode & Cutaway Slider Strip */}
              {slidersOpen && (
                <div className="flex flex-wrap items-center gap-4 px-3 py-2 border-b border-slate-200 bg-slate-50 rounded-t-lg text-xs">
                  {multiStory && onChangeExplodeGap && (
                    <label className="flex items-center gap-2">
                      <span className="font-medium text-slate-600">Explode</span>
                      <input
                        type="range"
                        min={0}
                        max={4.5}
                        step={0.1}
                        value={explodeGap}
                        onChange={(e) => onChangeExplodeGap(Number(e.target.value))}
                        className="w-24 accent-blue-700"
                      />
                      <span className="w-10 text-right tabular-nums text-slate-700 font-medium">
                        {explodeGap < 0.05 ? 'Off' : `${explodeGap.toFixed(1)}m`}
                      </span>
                    </label>
                  )}

                  {onChangeCutawayRatio && (
                    <label className="flex items-center gap-2">
                      <span className="font-medium text-slate-600">Cutaway</span>
                      <input
                        type="range"
                        min={25}
                        max={100}
                        step={5}
                        value={Math.round(cutawayRatio * 100)}
                        onChange={(e) => onChangeCutawayRatio(Number(e.target.value) / 100)}
                        className="w-24 accent-blue-700"
                      />
                      <span className="w-10 text-right tabular-nums text-slate-700 font-medium">
                        {cutawayRatio >= 0.99 ? 'Full' : `${Math.round(cutawayRatio * 100)}%`}
                      </span>
                    </label>
                  )}

                  <div className="flex items-center gap-1 ml-auto">
                    {(['isometric', 'front', 'top'] as CameraPreset[]).map((cam) => (
                      <button
                        key={cam}
                        type="button"
                        onClick={() => applyCameraPresetInternal(cam)}
                        className="px-2 py-0.5 rounded border border-slate-200 bg-white text-[11px] font-medium text-slate-700 hover:bg-slate-100 capitalize transition-colors"
                      >
                        {cam === 'isometric' ? 'Iso' : cam}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Main Single-Row Compact Inspection Bar */}
              <div className="flex flex-wrap items-center gap-2 px-2.5 py-1.5 text-xs">
                {/* Floor Selector Buttons */}
                {onSelectStory && (
                  <div className="flex items-center gap-1" role="group" aria-label="Select floor">
                    <Layers size={13} className="text-slate-400 mr-0.5 shrink-0" />
                    {project.stories.map((st) => {
                      const active = st.index === activeStoryIndex;
                      const shortLabel = st.index === 0 ? 'G' : `F${st.index + 1}`;
                      return (
                        <button
                          key={st.id}
                          type="button"
                          onClick={() => onSelectStory(st.index)}
                          title={`Inspect ${st.name}`}
                          className={`px-2 py-1 rounded text-[11px] font-semibold tabular-nums transition-colors ${
                            active
                              ? 'bg-blue-700 text-white'
                              : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                          }`}
                        >
                          {shortLabel}
                        </button>
                      );
                    })}
                  </div>
                )}

                {onSelectStory && onChangeFloorInspectMode && (
                  <div className="w-px h-4 bg-slate-200 shrink-0" />
                )}

                {/* Floor Inspection Mode Segmented Control */}
                {onChangeFloorInspectMode && (
                  <div
                    className="flex items-center bg-slate-100 p-0.5 rounded-md"
                    role="group"
                    aria-label="Floor view mode"
                  >
                    {INSPECT_OPTIONS.map((opt) => {
                      const active = floorInspectMode === opt.id;
                      const disabled = !multiStory && opt.id === 'slide';
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={disabled}
                          onClick={() => onChangeFloorInspectMode(opt.id)}
                          className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors ${
                            active
                              ? 'bg-white text-slate-900 shadow-xs'
                              : disabled
                              ? 'text-slate-300 cursor-not-allowed'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                )}

                {onChangeEnvironmentPreset && (
                  <>
                    <div className="w-px h-4 bg-slate-200 shrink-0" />
                    {/* 4-Mode Environment Switcher */}
                    <div
                      className="flex items-center bg-slate-100 p-0.5 rounded-md"
                      role="group"
                      aria-label="3D environment"
                    >
                      {ENV_OPTIONS.map((env) => {
                        const active = environmentPreset === env.id;
                        return (
                          <button
                            key={env.id}
                            type="button"
                            onClick={() => onChangeEnvironmentPreset(env.id)}
                            className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors ${
                              active
                                ? 'bg-white text-slate-900 shadow-xs'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            {env.label}
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}

                <div className="w-px h-4 bg-slate-200 shrink-0" />

                {/* Quick Explode & Cutaway Drawer Toggle */}
                <button
                  type="button"
                  onClick={() => setSlidersOpen((v) => !v)}
                  title="Explode & cutaway sliders"
                  className={`flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium transition-colors ${
                    slidersOpen || explodeGap > 0.05 || cutawayRatio < 0.99
                      ? 'bg-blue-50 text-blue-700 border border-blue-200'
                      : 'text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  <SlidersHorizontal size={12} />
                  <span className="hidden md:inline">Cut &amp; Explode</span>
                </button>

                {/* Collapse Dock Toggle */}
                <button
                  type="button"
                  onClick={() => setDockExpanded(false)}
                  title="Minimize controls (H)"
                  className="p-1 rounded text-slate-500 hover:bg-slate-100 hover:text-slate-800 transition-colors"
                >
                  <ChevronDown size={14} />
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setDockExpanded(true)}
              title="Show floor & environment controls (H)"
              className="flex items-center gap-1.5 px-2.5 py-1 bg-white border border-slate-200 rounded-md shadow-xs text-[11px] font-medium text-slate-700 hover:bg-slate-50 transition-colors"
            >
              <MoveHorizontal size={12} className="text-blue-700" />
              <span>
                {activeStoryIndex === 0 ? 'G' : `F${activeStoryIndex + 1}`} ·{' '}
                {INSPECT_OPTIONS.find((o) => o.id === floorInspectMode)?.label} ·{' '}
                {ENV_OPTIONS.find((e) => e.id === environmentPreset)?.label}
              </span>
              <ChevronUp size={13} className="text-slate-400" />
            </button>
          )}
      </div>

      {/* Quiet contextual 3D interaction hint (solid white, zero backdrop blur) */}
      <div className="pointer-events-none hidden lg:flex items-center gap-1.5 absolute top-3 left-3 bg-white border border-slate-200 rounded-md px-2 py-1 text-[11px] text-slate-600">
        <Maximize2 size={11} className="text-slate-400" />
        {selection && (selection.type === 'asset' || selection.type === 'pillar')
          ? 'Drag to move with collider guard · Hold Alt to overlap · R rotates'
          : selection?.type === 'opening'
          ? 'Click door again to swing · Drag empty space to orbit'
          : 'Drag to orbit · Right-drag to pan · Click to select'}
      </div>

      {contextLost && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#f1f5f9] text-slate-700 p-6">
          <p className="text-sm font-semibold text-slate-900">3D graphics context paused</p>
          <p className="mt-1 text-xs text-slate-600">
            Switch back to 2D Plan or wait for WebGL to restore.
          </p>
        </div>
      )}
    </div>
  );
});
