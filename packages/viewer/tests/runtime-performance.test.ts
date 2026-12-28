import { afterEach, beforeEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import * as THREE from 'three/webgpu';
import { buildHouse, type BuiltHouse } from '../src/build/house.ts';
import { BUILTIN, MaterialLibrary } from '../src/build/materials.ts';
import { addFurniture, NO_EDITS, paintSurfaces } from '../src/plan/edits.ts';
import { add, dot, scale, sub, wallDir, wallLeft, wallLength, wallThickness } from '../src/plan/geom.ts';
import { levelOf, levelPlan } from '../src/plan/levels.ts';
import { shownInOption } from '../src/plan/options.ts';
import { footprint, nearestFreeSpot, placementProblem, SNAP_GRID, snapPlacement, WALL_SNAP, type Placed } from '../src/plan/placement.ts';
import { withDefaults, type Furniture, type Plan, type Vec2 } from '../src/plan/schema.ts';
import { createEditor } from '../src/viewer/editor.ts';
import { PlanOverlay } from '../src/viewer/overlay.ts';
import { Stage } from '../src/viewer/stage.ts';

if (!globalThis.ProgressEvent) {
  globalThis.ProgressEvent = class extends Event {
    readonly lengthComputable: boolean;
    readonly loaded: number;
    readonly total: number;
    constructor(type: string, init: ProgressEventInit = {}) {
      super(type);
      this.lengthComputable = init.lengthComputable ?? false;
      this.loaded = init.loaded ?? 0;
      this.total = init.total ?? 0;
    }
  } as typeof ProgressEvent;
}

const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
beforeEach(() => {
  for (const name of ['document', 'window']) {
    savedGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  }
  const fakeDoc = Object.assign(new EventTarget(), {
    createElement(tag: string) {
      if (tag === 'canvas') {
        let width = 0;
        let height = 0;
        const ctx = {
          fillStyle: '',
          strokeStyle: '',
          lineWidth: 1,
          globalAlpha: 1,
          fillRect() {},
          beginPath() {},
          moveTo() {},
          lineTo() {},
          stroke() {},
          fill() {},
          save() {},
          restore() {},
          clip() {},
          createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
          putImageData() {},
        };
        return {
          get width() { return width; },
          set width(v: number) { width = v; },
          get height() { return height; },
          set height(v: number) { height = v; },
          getContext: () => ctx,
        };
      }
      class FakeElement {
        className = '';
        style: Record<string, string> = {};
        textContent = '';
        parentNode: null = null;
        ownerDocument = { defaultView: { Element: FakeElement } };
        setAttribute() {}
        remove() {}
      }
      return new FakeElement();
    },
  });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: fakeDoc });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { devicePixelRatio: 2 }) });
});

afterEach(() => {
  for (const [name, descriptor] of savedGlobals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  savedGlobals.clear();
});

function sampleGlbUrl() {
  const positions = new THREE.BoxGeometry(1, 1, 1).toNonIndexed().attributes.position.array;
  const binary = Buffer.from(positions.buffer, positions.byteOffset, positions.byteLength);
  const json = JSON.stringify({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [0.8, 0.7, 0.6, 1] } }],
    buffers: [{ byteLength: binary.length }],
    bufferViews: [{ buffer: 0, byteLength: binary.length }],
    accessors: [{ bufferView: 0, componentType: 5126, count: positions.length / 3, type: 'VEC3', min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] }],
  });
  const padded = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4));
  const header = Buffer.alloc(20);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + padded.length + binary.length, 8);
  header.writeUInt32LE(padded.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const chunk = Buffer.alloc(8);
  chunk.writeUInt32LE(binary.length, 0);
  chunk.writeUInt32LE(0x004e4942, 4);
  return `data:model/gltf-binary;base64,${Buffer.concat([header, padded, chunk, binary]).toString('base64')}`;
}

/** Reference copy of the original unoptimized placement algorithm for exactness checks. */
function referenceSnap(storey: Plan, position: Vec2, rotation: number, size: readonly number[]): Vec2 {
  let p: Vec2 = [Math.round(position[0] / SNAP_GRID) * SNAP_GRID, Math.round(position[1] / SNAP_GRID) * SNAP_GRID];
  let best: Vec2 | null = null;
  let bestGap = WALL_SNAP;
  for (const w of storey.walls) {
    const dir = wallDir(w);
    const L = wallLength(w);
    const half = wallThickness(storey, w) / 2;
    for (const side of [1, -1]) {
      const n = scale(wallLeft(w), side);
      const corners = footprint(p, rotation, size);
      const along = corners.map((c) => dot(sub(c, w.a), dir));
      if (Math.max(...along) < 0 || Math.min(...along) > L) continue;
      const gap = Math.min(...corners.map((c) => dot(sub(c, w.a), n))) - half;
      if (Math.abs(gap) < bestGap && Math.max(...corners.map((c) => dot(sub(c, w.a), n))) > half) {
        bestGap = Math.abs(gap);
        best = scale(n, -gap);
      }
    }
  }
  if (best) p = add(p, best);
  return [Math.round(p[0] * 1000) / 1000, Math.round(p[1] * 1000) / 1000];
}

function referenceOverlap(p: Vec2[], q: Vec2[]) {
  let least = Infinity;
  for (const poly of [p, q]) {
    for (let i = 0; i < poly.length; i++) {
      const e = sub(poly[(i + 1) % poly.length], poly[i]);
      const axis: Vec2 = [-e[1], e[0]];
      const l = Math.hypot(axis[0], axis[1]) || 1;
      const a = p.map((v) => dot(v, axis) / l);
      const b = q.map((v) => dot(v, axis) / l);
      least = Math.min(least, Math.min(Math.max(...a), Math.max(...b)) - Math.max(Math.min(...a), Math.min(...b)));
    }
  }
  return least;
}

const refRect = (a: Vec2, b: Vec2, n: Vec2, from: number, to: number): Vec2[] => [
  add(a, scale(n, from)),
  add(b, scale(n, from)),
  add(b, scale(n, to)),
  add(a, scale(n, to)),
];

function referenceProblem(storey: Plan, piece: Placed, sizeOf: (f: Furniture) => readonly number[], look: string | null) {
  const TOUCH = 0.01;
  const outline = footprint(piece.position, piece.rotation, piece.size);
  const low = piece.elevation ?? 0;
  const high = low + piece.size[2];
  const isFlat = piece.type === 'rug' || piece.size[2] <= 0.03;
  if (!isFlat) {
    for (const f of storey.furniture ?? []) {
      if (f.id === piece.id || f.roof || f.ground || !shownInOption(f, look)) continue;
      const size = sizeOf(f);
      const fLow = f.elevation ?? 0;
      if (f.type === 'rug' || size[2] <= 0.03 || fLow >= high - TOUCH || fLow + size[2] <= low + TOUCH) continue;
      if (referenceOverlap(outline, footprint(f.position, f.rotation ?? 0, size)) > TOUCH) return { kind: 'furniture' as const, id: f.id };
    }
  }
  const d = withDefaults(storey);
  for (const w of storey.walls) {
    const n = wallLeft(w);
    const half = wallThickness(storey, w) / 2;
    if (referenceOverlap(outline, refRect(w.a, w.b, n, -half, half)) > TOUCH) return { kind: 'wall' as const, id: w.id };
  }
  if (isFlat) return null;
  for (const o of storey.openings ?? []) {
    const w = storey.walls.find((wall) => wall.id === o.wall);
    if (!w) continue;
    const dir = wallDir(w);
    const n = wallLeft(w);
    const half = wallThickness(storey, w) / 2;
    const a = add(w.a, scale(dir, o.offset - o.width / 2));
    const b = add(w.a, scale(dir, o.offset + o.width / 2));
    if (o.type === 'window') {
      const sill = o.sill ?? d.windowSill;
      const top = sill + (o.height ?? d.windowHeight);
      if (high <= sill + TOUCH || low >= top - TOUCH) continue;
      for (const side of [1, -1]) {
        if (referenceOverlap(outline, refRect(a, b, scale(n, side), half, half + 0.25)) > TOUCH) return { kind: 'window' as const, id: o.id };
      }
      continue;
    }
    if (o.type === 'door' || o.type === 'double-door') {
      const toward = scale(n, o.swing === 'left' ? 1 : -1);
      const reach = o.type === 'double-door' ? o.width / 2 : o.width;
      if (referenceOverlap(outline, refRect(a, b, toward, half, half + reach)) > TOUCH) return { kind: 'door' as const, id: o.id };
      continue;
    }
    for (const side of [1, -1]) {
      if (referenceOverlap(outline, refRect(a, b, scale(n, side), half, half + 0.5)) > TOUCH) return { kind: 'door' as const, id: o.id };
    }
  }
  return null;
}

function referenceNearestFreeSpot(near: Vec2, snap: (p: Vec2) => Vec2, free: (p: Vec2) => boolean): Vec2 | null {
  for (let r = 0; r <= 15; r++) {
    const ring = r === 0
      ? [[0, 0]]
      : Array.from({ length: 8 * r }, (_, i) => {
          const a = (i / (8 * r)) * Math.PI * 2;
          return [Math.cos(a) * r * 0.1, Math.sin(a) * r * 0.1];
        });
    for (const [dx, dy] of ring) {
      const at = snap([near[0] + dx!, near[1] + dy!]);
      if (free(at)) return at;
    }
  }
  return null;
}

test('nearestFreeSpot is fast and returns identical spots to the reference algorithm on a crowded floor', () => {
  const sample = JSON.parse(readFileSync(new URL('../plans/sample-house/plan.json', import.meta.url), 'utf8')) as Plan;
  const crowded = structuredClone(sample);
  const baseFurniture = sample.furniture ?? [];
  for (let i = 0; i < 30; i++) {
    const b = baseFurniture[i % baseFurniture.length]!;
    crowded.furniture!.push({
      ...structuredClone(b),
      id: `crowd-${i}`,
      rotation: (i * 15) % 360,
      position: [2 + (i % 6) * 0.9, 2 + Math.floor(i / 6) * 0.9],
    });
  }
  const storey = levelPlan(crowded, levelOf(crowded, undefined));
  const sizeOf = (f: Furniture) => f.size ?? [0.8, 0.8, 0.8];

  for (const [near, rotation, size] of [
    [[3.5, 3.5], 0, [2.2, 0.95, 0.85]],
    [[2.4, 2.1], 30, [0.9, 0.9, 0.8]],
    [[5.2, 1.4], 45, [1.2, 0.6, 0.75]],
    [[4.0, 4.2], 90, [1.4, 0.8, 1.0]],
  ] as [Vec2, number, readonly number[]][]) {
    const probe: Placed = { id: 'probe', type: 'sofa', position: near, rotation, size };
    const fast = nearestFreeSpot(
      near,
      (at) => snapPlacement(storey, at, rotation, size),
      (at) => !placementProblem(storey, { ...probe, position: at }, sizeOf, null),
    );
    const ref = referenceNearestFreeSpot(
      near,
      (at) => referenceSnap(storey, at, rotation, size),
      (at) => !referenceProblem(storey, { ...probe, position: at }, sizeOf, null),
    );
    expect(fast).toEqual(ref);
  }

  // Timing guard on the crowded 70-item floor (was ~112-119ms before optimization).
  const probe: Placed = { id: 'bench-sofa', type: 'sofa', position: [3.5, 3.5], rotation: 0, size: [2.2, 0.95, 0.85] };
  const t0 = performance.now();
  nearestFreeSpot(
    probe.position,
    (at) => snapPlacement(storey, at, probe.rotation, probe.size),
    (at) => !placementProblem(storey, { ...probe, position: at }, sizeOf, null),
  );
  const elapsed = performance.now() - t0;
  expect(elapsed).toBeLessThan(25);
});

test('curtainMat is per-build and disposing the first house never disposes the second house materials', async () => {
  const makePlan = (): Plan => ({
    version: 1,
    name: 'Curtain ownership',
    walls: [
      { id: 'n', a: [0, 0], b: [6, 0], exterior: true },
      { id: 'e', a: [6, 0], b: [6, 4], exterior: true },
      { id: 's', a: [6, 4], b: [0, 4], exterior: true },
      { id: 'w', a: [0, 4], b: [0, 0], exterior: true },
    ],
    rooms: [{ id: 'living', name: 'Living', polygon: [[0, 0], [6, 0], [6, 4], [0, 4]] }],
    openings: [{ id: 'win', wall: 'n', type: 'window', offset: 3, width: 1.2 }],
    furniture: [{ id: 'bed-1', type: 'bed', position: [3, 2.8] }],
    materials: Object.fromEntries(Object.keys(BUILTIN).map((k) => [k, { color: '#ffffff' }])),
  });

  const findCurtainMat = (house: BuiltHouse) => {
    let found: THREE.MeshPhysicalMaterial | null = null;
    house.root.traverse((o) => {
      const m = (o as THREE.Mesh).material;
      for (const mat of Array.isArray(m) ? m : m ? [m] : []) {
        if ((mat as THREE.MeshPhysicalMaterial).isMeshPhysicalMaterial && mat.side === THREE.DoubleSide && (mat as THREE.MeshPhysicalMaterial).sheen === 0.8) {
          found = mat as THREE.MeshPhysicalMaterial;
        }
      }
    });
    return found;
  };

  const p1 = makePlan();
  const p2 = makePlan();
  const lib1 = new MaterialLibrary(p1, () => undefined);
  const lib2 = new MaterialLibrary(p2, () => undefined);
  const house1 = await buildHouse(p1, lib1, { resolveUrl: () => undefined });
  const house2 = await buildHouse(p2, lib2, { resolveUrl: () => undefined });
  try {
    const c1 = findCurtainMat(house1)!;
    const c2 = findCurtainMat(house2)!;
    expect(c1).toBeTruthy();
    expect(c2).toBeTruthy();
    expect(c1).not.toBe(c2);

    let c1Disposed = 0;
    let c2Disposed = 0;
    c1.addEventListener('dispose', () => c1Disposed++);
    c2.addEventListener('dispose', () => c2Disposed++);

    house1.dispose();
    lib1.dispose();
    expect(c1Disposed).toBe(1);
    expect(c2Disposed).toBe(0);
  } finally {
    house2.dispose();
    lib2.dispose();
  }
});

test('house.dispose() cleans house-owned materials and textures, while editor.remove() preserves shared glTF templates', async () => {
  const glb = sampleGlbUrl();
  const p: Plan = {
    version: 1,
    name: 'Disposal ownership',
    walls: [
      { id: 'n', a: [0, 0], b: [6, 0], exterior: true },
      { id: 'e', a: [6, 0], b: [6, 4], exterior: true },
      { id: 's', a: [6, 4], b: [0, 4], exterior: true },
      { id: 'w', a: [0, 4], b: [0, 0], exterior: true },
    ],
    rooms: [{ id: 'living', name: 'Living', polygon: [[0, 0], [6, 0], [6, 4], [0, 4]] }],
    openings: [
      { id: 'door-1', wall: 's', type: 'door', offset: 2, width: 0.9 },
      { id: 'win-1', wall: 'n', type: 'window', offset: 3, width: 1.2 },
    ],
    furniture: [
      { id: 'chair-a', type: 'chair', position: [1.5, 2], model: './chair.glb' },
      { id: 'chair-b', type: 'chair', position: [2.5, 2], model: './chair.glb' },
      { id: 'bed-1', type: 'bed', position: [4.5, 2.6] },
      { id: 'shelf-1', type: 'bookshelf', position: [1, 0.5] },
    ],
    materials: {
      ...Object.fromEntries(Object.keys(BUILTIN).map((k) => [k, { color: '#ffffff' }])),
      custom: { color: '#aabbcc', pattern: 'tiles' },
    },
  };

  const lib = new MaterialLibrary(p, () => undefined);
  const house = (await buildHouse(p, lib, { resolveUrl: () => glb, editable: true })) as BuiltHouse & { editor: NonNullable<BuiltHouse['editor']> };
  house.editor.unmerge();

  // Shared glTF geometry/material between chair-a and chair-b.
  const firstMeshOf = (root: THREE.Object3D) => {
    let found: THREE.Mesh | null = null;
    root.traverse((o) => {
      if (!found && (o as THREE.Mesh).isMesh) found = o as THREE.Mesh;
    });
    return found!;
  };
  const chairA = firstMeshOf(house.editor.pieces.get('chair-a')!);
  const chairB = firstMeshOf(house.editor.pieces.get('chair-b')!);
  expect(chairA.geometry).toBe(chairB.geometry);
  expect(chairA.material).toBe(chairB.material);

  let sharedGltfGeoDisposed = 0;
  let sharedGltfMatDisposed = 0;
  chairA.geometry.addEventListener('dispose', () => sharedGltfGeoDisposed++);
  (chairA.material as THREE.Material).addEventListener('dispose', () => sharedGltfMatDisposed++);

  const shelfMesh = firstMeshOf(house.editor.pieces.get('shelf-1')!);
  let localShelfGeoDisposed = 0;
  shelfMesh.geometry.addEventListener('dispose', () => localShelfGeoDisposed++);

  // Removing chair-a must NOT dispose the shared glTF geometry or material used by chair-b.
  house.editor.remove('chair-a');
  expect(sharedGltfGeoDisposed).toBe(0);
  expect(sharedGltfMatDisposed).toBe(0);

  // Removing procedural shelf-1 MUST dispose its piece-local geometry.
  house.editor.remove('shelf-1');
  expect(localShelfGeoDisposed).toBe(1);

  // Track house-owned framed-art CanvasTexture, capMat, and panelLine.
  const trackedTex = new Set<THREE.Texture>();
  const trackedHouseMats = new Set<THREE.Material>();
  house.root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      const map = (mat as THREE.MeshStandardMaterial).map;
      if (map instanceof THREE.CanvasTexture) {
        trackedTex.add(map);
        trackedHouseMats.add(mat);
      }
    }
  });
  expect(trackedTex.size).toBeGreaterThan(0);

  let texDisposed = 0;
  for (const tex of trackedTex) tex.addEventListener('dispose', () => texDisposed++);

  // Also test MaterialLibrary evicted custom finish disposal on lib.dispose().
  const customMat = lib.get('custom');
  const customTex = customMat.map!;
  let evictedMatDisposed = 0;
  let evictedTexDisposed = 0;
  customMat.addEventListener('dispose', () => evictedMatDisposed++);
  customTex.addEventListener('dispose', () => evictedTexDisposed++);
  lib.updateFinishes({ ...p, materials: { ...p.materials, custom: { color: '#112233', pattern: 'tiles' } } });
  expect(evictedMatDisposed).toBe(0);

  // Full disposal cleans everything once.
  house.dispose();
  expect(sharedGltfGeoDisposed).toBe(1);
  expect(sharedGltfMatDisposed).toBe(1);
  expect(texDisposed).toBe(trackedTex.size);

  lib.dispose();
  expect(evictedMatDisposed).toBe(1);
  expect(evictedTexDisposed).toBe(1);
});

test('PlanOverlay.clear() disposes its LineBasicMaterials', async () => {
  const overlay = new PlanOverlay();
  await overlay.build(
    {
      version: 1,
      name: 'Overlay disposal',
      north: 15,
      walls: [{ id: 'w', a: [0, 0], b: [4, 0] }],
    },
    undefined,
    { minX: 0, minY: 0, maxX: 4, maxY: 4 },
  );
  const lineMats: THREE.Material[] = [];
  overlay.group.traverse((o) => {
    if ((o as THREE.LineSegments).isLineSegments) {
      const m = (o as THREE.LineSegments).material;
      lineMats.push(...(Array.isArray(m) ? m : [m]));
    }
  });
  expect(lineMats.length).toBeGreaterThanOrEqual(3);
  let disposed = 0;
  for (const m of lineMats) m.addEventListener('dispose', () => disposed++);
  overlay.clear();
  expect(disposed).toBe(lineMats.length);
});

test('editor.select() redraws outline without triggering shadow invalidation, while setEdits() invalidates shadows', async () => {
  const p: Plan = {
    version: 1,
    name: 'Shadow decouple',
    walls: [
      { id: 'n', a: [0, 0], b: [6, 0], exterior: true },
      { id: 'e', a: [6, 0], b: [6, 4], exterior: true },
      { id: 's', a: [6, 4], b: [0, 4], exterior: true },
      { id: 'w', a: [0, 4], b: [0, 0], exterior: true },
    ],
    rooms: [{ id: 'living', name: 'Living', polygon: [[0, 0], [6, 0], [6, 4], [0, 4]] }],
    furniture: [{ id: 'table', type: 'box', position: [3, 2], size: [1, 1, 0.75] }],
    materials: Object.fromEntries(Object.keys(BUILTIN).map((k) => [k, { color: '#ffffff' }])),
  };
  const lib = new MaterialLibrary(p, () => undefined);
  const house = (await buildHouse(p, lib, { resolveUrl: () => undefined, editable: true })) as BuiltHouse & { editor: NonNullable<BuiltHouse['editor']> };
  const abort = new AbortController();
  let redraws = 0;
  let shadowChanges = 0;
  const editor = createEditor({
    house,
    plan: p,
    canvas: new EventTarget() as HTMLCanvasElement,
    scene: new THREE.Scene(),
    camera: () => new THREE.PerspectiveCamera(),
    allowed: () => true,
    floorHeight: () => 0,
    designOption: () => null,
    aim: () => undefined,
    holdCamera: () => undefined,
    redraw: () => { redraws++; },
    changed: () => { shadowChanges++; },
    report: () => undefined,
    catalog: () => ({ models: [], textures: [] }),
    reloadCatalog: async () => undefined,
    picture: async () => '',
    signal: abort.signal,
  });
  try {
    await editor.start();
    redraws = 0;
    shadowChanges = 0;

    editor.select('table');
    editor.select(null);
    expect(redraws).toBe(2);
    expect(shadowChanges).toBe(0);

    await editor.setEdits(addFurniture(paintSurfaces(NO_EDITS, editor.plan(), ['floor:living'], { color: '#cccccc' }, null), { id: 'box-2', type: 'box', position: [1, 1], size: [0.5, 0.5, 0.5] }));
    expect(shadowChanges).toBeGreaterThan(0);
  } finally {
    abort.abort();
    house.dispose();
    lib.dispose();
  }
});

test('Stage demand loop wakes on requestRender, settles to idle once sharp and sampled, and guards no-op resize', () => {
  let setSizeCalls = 0;
  let pixelRatio = 2;
  const fakeStage = Object.create(Stage.prototype) as Stage & {
    owed: number;
    settled: boolean;
    outputKey: string;
    refreshSampled: boolean;
    rafSamples: number;
    rafTimes: number[];
    lastRaf: number;
    lastCssW: number;
    lastCssH: number;
    lastPixelRatio: number;
    lite: boolean;
    renderer: { setPixelRatio(r: number): void; getPixelRatio(): number; setSize(w: number, h: number, u: boolean): void; domElement: { style: { width: string; height: string } } };
    labels: { setSize(w: number, h: number): void };
    viewCam: THREE.PerspectiveCamera;
  };
  fakeStage.owed = 0;
  fakeStage.settled = false;
  fakeStage.outputKey = 'real';
  fakeStage.refreshSampled = false;
  fakeStage.rafSamples = 0;
  fakeStage.rafTimes = [];
  fakeStage.lastRaf = 0;
  fakeStage.lastCssW = 0;
  fakeStage.lastCssH = 0;
  fakeStage.lastPixelRatio = 0;
  fakeStage.lite = false;
  fakeStage.targetFps = 60;
  fakeStage.onRequestRender = null;
  fakeStage.viewCam = new THREE.PerspectiveCamera(60, 1, 0.05, 200);
  fakeStage.labels = { setSize() {} };
  fakeStage.renderer = {
    setPixelRatio(r) { pixelRatio = r; },
    getPixelRatio: () => pixelRatio,
    setSize() { setSizeCalls++; },
    domElement: { style: { width: '', height: '' } },
  };

  let wakes = 0;
  fakeStage.onRequestRender = () => { wakes++; };

  // Requesting render wakes host and marks wantsFrame true.
  fakeStage.requestRender(1);
  expect(wakes).toBe(1);
  expect(fakeStage.wantsFrame(100)).toBe(true);

  // Even after owed reaches 0, wantsFrame stays true until settled AND refresh-rate sampled.
  fakeStage.owed = 0;
  expect(fakeStage.wantsFrame(150)).toBe(true);

  fakeStage.settled = true;
  expect(fakeStage.wantsFrame(250)).toBe(true);

  // Feed 31 idle frames at 120 Hz (~8.33ms apart): targetFps snaps to 120 and wantsFrame turns false.
  for (let i = 0; i <= 30; i++) fakeStage.noteIdleFrame(1000 + i * (1000 / 120));
  expect(fakeStage.targetFps).toBe(120);
  expect(fakeStage.wantsFrame(1500)).toBe(false);

  // Guarded resize: first call resizes, identical repeat skips renderer.setSize().
  fakeStage.resize(1280, 800);
  fakeStage.resize(1280, 800);
  fakeStage.resize(1280, 800);
  expect(setSizeCalls).toBe(1);

  // Dimension change triggers resize once.
  fakeStage.resize(1440, 900);
  expect(setSizeCalls).toBe(2);

  // pauseLoop() stops Three.js WebGPURenderer's internal _animation loop.
  let stopCalls = 0;
  (fakeStage.renderer as unknown as { _animation?: { stop(): void } })._animation = {
    stop() { stopCalls++; },
  };
  fakeStage.pauseLoop();
  expect(stopCalls).toBe(1);

  // Guard against Three.js renaming WebGPURenderer._animation across upgrades (N12).
  const webgpuRenderer = new THREE.WebGPURenderer({ canvas: document.createElement('canvas') as unknown as HTMLCanvasElement });
  expect('_animation' in webgpuRenderer).toBe(true);
  expect(Function.prototype.toString.call(THREE.WebGPURenderer.prototype.init)).toContain('this._animation = new Animation');
});
