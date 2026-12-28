import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  allProjectBranches,
  allProjectCheckpoints,
  artifactDetails,
  artifactFile,
  artifactFileSnapshot,
  buildProjectArtifact,
  compareCheckpoints,
  inspectArtifact,
  inspectProject,
  listProjects,
  projectBranches,
  projectRounds,
  readCheckpointIntake,
  referenceFile,
  referenceFileSnapshot,
  registerProject,
  saveCheckpoint,
  saveRound,
  viewerRuntimeHash,
} from "../src/index.ts";
import { compressArtifactModels, readGlbJsonHeader, requireReadableModels } from "../src/compress.ts";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

function makeGlb(gltf: Record<string, unknown>, binLength: number): Buffer {
  const raw = JSON.stringify(gltf);
  const padded = raw + " ".repeat((4 - (raw.length % 4)) % 4);
  const jsonBuf = Buffer.from(padded, "utf8");
  const binBuf = Buffer.alloc(binLength, 0x11);
  const total = 12 + 8 + jsonBuf.length + 8 + binBuf.length;
  const glb = Buffer.alloc(total);
  glb.writeUInt32LE(0x46546c67, 0);
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(total, 8);
  glb.writeUInt32LE(jsonBuf.length, 12);
  glb.writeUInt32LE(0x4e4f534a, 16);
  jsonBuf.copy(glb, 20);
  glb.writeUInt32LE(binBuf.length, 20 + jsonBuf.length);
  glb.writeUInt32LE(0x004e4942, 24 + jsonBuf.length);
  binBuf.copy(glb, 28 + jsonBuf.length);
  return glb;
}

test("stat-validated snapshots and caches serve immutable verified slices and catch tampering immediately", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "arch-handles-")));
  const prior = process.env.ARCH_HOME;
  try {
    process.env.ARCH_HOME = path.join(temp, "store");
    const directory = path.join(temp, "project");
    await fs.mkdir(path.join(directory, "source"), { recursive: true });
    await fs.mkdir(path.join(directory, "reference"), { recursive: true });
    const bigPdf = Buffer.concat([
      Buffer.from("%PDF-1.7\n%synthetic-large\n"),
      Buffer.alloc(256 * 1024, 0x20),
    ]);
    await fs.writeFile(path.join(directory, "reference/survey.pdf"), bigPdf);
    await fs.writeFile(
      path.join(directory, "source/generate.ts"),
      `import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const out = process.env.ARCH_ARTIFACT_OUTPUT!;
mkdirSync(path.join(out, "videos"), { recursive: true });
writeFileSync(path.join(out, "plan.json"), JSON.stringify({ version: 1, name: "Handle Test", walls: [{ id: "w1", a: [0, 0], b: [4, 0] }] }));
writeFileSync(path.join(out, "videos/tour.mp4"), Buffer.alloc(128 * 1024, 0x5a));
`,
    );
    await fs.writeFile(
      path.join(directory, "arch.project.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "handle-house",
        name: "Handle House",
        client: { id: "internal", name: "Internal" },
        description: "",
        entry: "source/generate.ts",
        runtime: { name: "arch-viewer", version: "0.1.0", threeVersion: "0.186.1" },
        views: [],
        assumptions: [],
        references: [{ path: "reference/survey.pdf", label: "Survey", kind: "floorplan" }],
        artifacts: [],
      }),
    );
    await fs.writeFile(
      path.join(directory, "arch.context.json"),
      JSON.stringify({ goal: "Test", driver: "Test", decisions: [], unresolved: [], nextAction: "Test", instructionVersion: "1" }),
    );
    await fs.writeFile(path.join(directory, "package.json"), JSON.stringify({ dependencies: { three: "0.186.1" } }));
    await fs.writeFile(
      path.join(directory, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { dependencies: { three: "0.186.1" } },
          "node_modules/three": { version: "0.186.1", resolved: "https://registry.npmjs.org/three/-/three-0.186.1.tgz", integrity: "sha512-test" },
        },
      }),
    );
    await registerProject(directory);
    const built = await buildProjectArtifact("handle-house", { authorizeSourceExecution: true });
    const cpId = built.checkpoint.id;

    // Indexed helpers match single-project queries and accept pre-verified checkpoint manifests.
    const [inspection, allCps, branches, allBranches] = await Promise.all([
      inspectProject("handle-house"),
      allProjectCheckpoints(),
      projectBranches("handle-house"),
      allProjectBranches(),
    ]);
    expect(allCps.get("handle-house")?.map(cp => cp.id)).toEqual(inspection.checkpoints.map(cp => cp.id));
    expect(allBranches.get("handle-house")).toEqual(branches);
    expect((await artifactDetails({ checkpointId: cpId, checkpoint: built.checkpoint })).artifactHash).toBe(built.artifactHash);
    expect(await readCheckpointIntake(cpId, built.checkpoint)).toBeNull();

    // compareCheckpoints project ownership guard.
    await expect(compareCheckpoints(cpId, cpId, { projectId: "other-project" })).rejects.toThrow("another project");
    expect((await compareCheckpoints(cpId, cpId, { projectId: "handle-house" })).files).toEqual([]);

    // Artifact snapshots return verified immutable bytes without exposing raw paths or live mutable FDs.
    const smallSnap = await artifactFileSnapshot(cpId, "outputs/artifact/plan.json");
    expect(smallSnap.slice().length).toBe(smallSnap.size);
    expect("path" in smallSnap).toBe(false);
    expect("handle" in smallSnap).toBe(false);

    const largeSnap = await artifactFileSnapshot(cpId, "outputs/artifact/videos/tour.mp4");
    const videoSha = largeSnap.sha256;
    expect(largeSnap.size).toBe(128 * 1024);
    expect("path" in largeSnap).toBe(false);
    expect("handle" in largeSnap).toBe(false);
    expect(Buffer.from(largeSnap.slice(0, 15))).toEqual(Buffer.alloc(16, 0x5a));
    expect((await artifactFile(cpId, "outputs/artifact/videos/tour.mp4")).length).toBe(128 * 1024);

    // Reference snapshot reads <= 1024 head bytes for inline header checks, zero head bytes for attachments.
    const refAttachment = await referenceFileSnapshot({ checkpointId: cpId, path: "reference/survey.pdf", readHead: false });
    expect(refAttachment.size).toBe(bigPdf.length);
    expect(refAttachment.head.length).toBe(0);
    expect("path" in refAttachment).toBe(false);
    expect("handle" in refAttachment).toBe(false);

    const refInline = await referenceFileSnapshot({ checkpointId: cpId, path: "reference/survey.pdf", readHead: true });
    const refSha = refInline.sha256;
    expect(refInline.size).toBe(bigPdf.length);
    expect(refInline.head.length).toBe(1024);
    expect(refInline.head.subarray(0, 8).toString("latin1")).toBe("%PDF-1.7");
    expect(Buffer.from(refInline.slice(0, 7)).toString("latin1")).toBe("%PDF-1.7");

    // projectRounds excludeIds filters sidecars without breaking ordering.
    const r1 = {
      schemaVersion: 1 as const,
      id: randomUUID(),
      projectId: "handle-house",
      branch: "main",
      kind: "request" as const,
      checkpointId: cpId,
      parentCheckpointId: null,
      request: "Round 1",
      attachments: [],
      provider: "claude" as const,
      model: "claude-opus-5-6",
      summary: "Done 1",
      startedAt: "2026-10-01T00:00:00.000Z",
      completedAt: "2026-10-01T00:01:00.000Z",
    };
    const r2 = { ...r1, id: randomUUID(), request: "Round 2", completedAt: "2026-10-01T00:02:00.000Z" };
    await saveRound(r1);
    await saveRound(r2);
    expect((await projectRounds("handle-house", { excludeIds: new Set([r1.id]) })).map(r => r.id)).toEqual([r2.id]);
    expect(await projectRounds("handle-house", { excludeIds: new Set([r1.id, r2.id]) })).toEqual([]);

    // Tampering with a cached large (> 64 KiB) blob MUST invalidate the snapshot cache and throw immediately.
    const videoBlobPath = path.join(process.env.ARCH_HOME, "blobs/sha256", videoSha);
    const tamperedVideo = Buffer.alloc(128 * 1024, 0x00);
    await fs.writeFile(videoBlobPath, tamperedVideo);
    await expect(artifactFileSnapshot(cpId, "outputs/artifact/videos/tour.mp4")).rejects.toThrow("integrity");
    await expect(artifactFile(cpId, "outputs/artifact/videos/tour.mp4")).rejects.toThrow("integrity");
    await expect(inspectArtifact({ checkpointId: cpId })).rejects.toThrow("integrity");

    const refBlobPath = path.join(process.env.ARCH_HOME, "blobs/sha256", refSha);
    await fs.writeFile(refBlobPath, Buffer.alloc(bigPdf.length, 0x00));
    await expect(referenceFileSnapshot({ checkpointId: cpId, path: "reference/survey.pdf", readHead: true })).rejects.toThrow("integrity");
    await expect(referenceFile({ checkpointId: cpId, path: "reference/survey.pdf" })).rejects.toThrow("integrity");
  } finally {
    if (prior === undefined) delete process.env.ARCH_HOME;
    else process.env.ARCH_HOME = prior;
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("GLB header-only inspection detects unreadable extensions and skips meshopt-compressed models", async () => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "arch-glb-hdr-")));
  try {
    const meshoptPath = path.join(dir, "compressed.glb");
    await fs.writeFile(meshoptPath, makeGlb({ asset: { version: "2.0" }, extensionsUsed: ["EXT_meshopt_compression"] }, 128 * 1024));
    const header = await readGlbJsonHeader(meshoptPath);
    expect(header?.extensionsUsed).toEqual(["EXT_meshopt_compression"]);
    await expect(requireReadableModels(dir)).resolves.toBeUndefined();
    expect((await compressArtifactModels(dir)).files).toBe(0);

    await fs.writeFile(path.join(dir, "draco.glb"), makeGlb({ asset: { version: "2.0" }, extensionsRequired: ["KHR_draco_mesh_compression"] }, 64));
    await expect(requireReadableModels(dir)).rejects.toThrow("KHR_draco_mesh_compression");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("saveCheckpoint deduplicates concurrent duplicate-content blobs across 25 iterations at 1 KiB and 40 KiB", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "arch-dup-race-")));
  const prior = process.env.ARCH_HOME;
  try {
    process.env.ARCH_HOME = path.join(temp, "store");
    const directory = path.join(temp, "project");
    await fs.mkdir(path.join(directory, "source"), { recursive: true });
    await fs.mkdir(path.join(directory, "assets"), { recursive: true });
    await fs.writeFile(path.join(directory, "source/generate.ts"), "export {};\n");
    await fs.writeFile(
      path.join(directory, "arch.project.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "dup-race-house",
        name: "Dup Race House",
        client: { id: "internal", name: "Internal" },
        description: "",
        entry: "source/generate.ts",
        runtime: { name: "arch-viewer", version: "0.1.0", threeVersion: "0.186.1" },
        views: [],
        assumptions: [],
        references: [],
        artifacts: [],
      }),
    );
    await fs.writeFile(
      path.join(directory, "arch.context.json"),
      JSON.stringify({ goal: "Race test", driver: "Race test", decisions: [], unresolved: [], nextAction: "Test", instructionVersion: "1" }),
    );
    await fs.writeFile(path.join(directory, "package.json"), JSON.stringify({ dependencies: { three: "0.186.1" } }));
    await fs.writeFile(
      path.join(directory, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { dependencies: { three: "0.186.1" } },
          "node_modules/three": { version: "0.186.1", resolved: "https://registry.npmjs.org/three/-/three-0.186.1.tgz", integrity: "sha512-test" },
        },
      }),
    );
    await registerProject(directory);

    for (const size of [1024, 40 * 1024]) {
      for (let iter = 0; iter < 25; iter++) {
        const payload = Buffer.alloc(size, (iter + 1) & 0xff);
        payload.writeUInt32LE(size, 0);
        payload.writeUInt32LE(iter, 4);
        await Promise.all(
          Array.from({ length: 8 }, (_, index) =>
            fs.writeFile(path.join(directory, `assets/dup-${index}.bin`), payload),
          ),
        );
        const saved = await saveCheckpoint("dup-race-house");
        const dupEntries = saved.files.filter(f => f.path.startsWith("assets/dup-"));
        expect(dupEntries).toHaveLength(8);
        expect(new Set(dupEntries.map(f => f.sha256)).size).toBe(1);
      }
    }
  } finally {
    if (prior === undefined) delete process.env.ARCH_HOME;
    else process.env.ARCH_HOME = prior;
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("adversarial blob symlinks, restored-mtime tampering, manifest tampering, cache mutation, and forged shortcuts all fail safely", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "arch-adversarial-")));
  const prior = process.env.ARCH_HOME;
  try {
    process.env.ARCH_HOME = path.join(temp, "store");
    const directory = path.join(temp, "project");
    await fs.mkdir(path.join(directory, "source"), { recursive: true });
    await fs.mkdir(path.join(directory, "reference"), { recursive: true });
    const bigPdf = Buffer.concat([
      Buffer.from("%PDF-1.7\n%adversarial\n"),
      Buffer.alloc(128 * 1024, 0x20),
    ]);
    await fs.writeFile(path.join(directory, "reference/survey.pdf"), bigPdf);
    await fs.writeFile(
      path.join(directory, "source/intake.json"),
      JSON.stringify({
        version: 1,
        brief: "Original intake brief",
        style: "",
        documents: [{ id: "doc-1", path: "reference/survey.pdf", page: 1, label: "Survey", role: "primary" }],
        pieces: [],
      }),
    );
    await fs.writeFile(
      path.join(directory, "source/generate.ts"),
      `import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const out = process.env.ARCH_ARTIFACT_OUTPUT!;
mkdirSync(path.join(out, "videos"), { recursive: true });
writeFileSync(path.join(out, "plan.json"), JSON.stringify({ version: 1, name: "Adversarial", walls: [{ id: "w1", a: [0, 0], b: [4, 0] }] }));
writeFileSync(path.join(out, "videos/tour.mp4"), Buffer.alloc(128 * 1024, 0x5a));
`,
    );
    await fs.writeFile(
      path.join(directory, "arch.project.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "adv-house",
        name: "Adversarial House",
        client: { id: "internal", name: "Internal" },
        description: "",
        entry: "source/generate.ts",
        runtime: { name: "arch-viewer", version: "0.1.0", threeVersion: "0.186.1" },
        views: [],
        assumptions: [],
        references: [{ path: "reference/survey.pdf", label: "Survey", kind: "floorplan" }],
        artifacts: [],
      }),
    );
    await fs.writeFile(
      path.join(directory, "arch.context.json"),
      JSON.stringify({ goal: "Test", driver: "Test", decisions: [], unresolved: [], nextAction: "Test", instructionVersion: "1" }),
    );
    await fs.writeFile(path.join(directory, "package.json"), JSON.stringify({ dependencies: { three: "0.186.1" } }));
    await fs.writeFile(
      path.join(directory, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { dependencies: { three: "0.186.1" } },
          "node_modules/three": { version: "0.186.1", resolved: "https://registry.npmjs.org/three/-/three-0.186.1.tgz", integrity: "sha512-test" },
        },
      }),
    );
    await registerProject(directory);
    const built = await buildProjectArtifact("adv-house", { authorizeSourceExecution: true });
    const cpId = built.checkpoint.id;

    // Wait past the 50ms receipt/cache stability window so caches and blob receipts are actively populated.
    await sleep(70);

    // Warm caches and snapshots.
    const warmArt = await artifactFileSnapshot(cpId, "outputs/artifact/videos/tour.mp4");
    const videoSha = warmArt.sha256;
    const warmRef = await referenceFileSnapshot({ checkpointId: cpId, path: "reference/survey.pdf", readHead: true });
    const refSha = warmRef.sha256;

    // 1. Cache mutation isolation: mutating returned objects or individual entries must NOT poison in-process caches.
    const projects1 = await listProjects();
    projects1[0]!.manifest.name = "POISONED_CATALOG";
    const projects2 = await listProjects();
    expect(projects2[0]!.manifest.name).toBe("Adversarial House");

    const inspect1 = await inspectProject("adv-house");
    inspect1.project.manifest.name = "POISONED_INSPECT";
    inspect1.checkpoints[0]!.files = [];
    const inspect2 = await inspectProject("adv-house");
    expect(inspect2.project.manifest.name).toBe("Adversarial House");
    expect(inspect2.checkpoints[0]!.files.length).toBeGreaterThan(0);

    const allCps1 = await allProjectCheckpoints();
    allCps1.get("adv-house")![0]!.project.name = "POISONED_ALL_CP";
    const allCps2 = await allProjectCheckpoints();
    expect(allCps2.get("adv-house")![0]!.project.name).toBe("Adversarial House");

    const details1 = await artifactDetails({ checkpointId: cpId });
    details1.artifact.files = [];
    const details2 = await artifactDetails({ checkpointId: cpId });
    expect(details2.artifact.files.length).toBeGreaterThan(0);

    // Mutating an individual file entry returned by inspectArtifact() must NOT corrupt artifactManifests.
    const inspectedArt = await inspectArtifact({ checkpointId: cpId });
    const videoEntry = inspectedArt.artifact.files.find(f => f.path === "outputs/artifact/videos/tour.mp4")!;
    videoEntry.sha256 = "0".repeat(64);
    videoEntry.size = 1;
    expect((await artifactFile(cpId, "outputs/artifact/videos/tour.mp4")).length).toBe(128 * 1024);
    const snapAfterMutate = await artifactFileSnapshot(cpId, "outputs/artifact/videos/tour.mp4");
    expect(snapAfterMutate.size).toBe(128 * 1024);
    expect(snapAfterMutate.sha256).toBe(videoSha);
    // Mutating a returned slice must NOT corrupt the cached verified buffer.
    const sliceCopy = snapAfterMutate.slice(0, 15);
    sliceCopy.fill(0xff);
    expect(Buffer.from(snapAfterMutate.slice(0, 15))).toEqual(Buffer.alloc(16, 0x5a));

    const intake1 = await readCheckpointIntake(cpId);
    expect(intake1?.brief).toBe("Original intake brief");
    intake1!.brief = "POISONED_INTAKE";
    const intake2 = await readCheckpointIntake(cpId);
    expect(intake2?.brief).toBe("Original intake brief");

    // 2. External forged checkpoint objects MUST NOT bypass verification in artifactDetails or readCheckpointIntake.
    const forgedTampered = { ...structuredClone(built.checkpoint), files: [] };
    await expect(artifactDetails({ checkpointId: cpId, checkpoint: forgedTampered })).rejects.toThrow("integrity");
    await expect(readCheckpointIntake(cpId, forgedTampered)).rejects.toThrow("integrity");

    // Even a self-consistent forged checkpoint that was never saved to checkpoints/ must fail.
    const { id: _ignored, ...baseContent } = structuredClone(built.checkpoint);
    const forgedContent = { ...baseContent, createdAt: "2020-01-01T00:00:00.000Z" };
    const forgedId = createHash("sha256").update(canonical(forgedContent)).digest("hex");
    const forgedSelfConsistent = { ...forgedContent, id: forgedId };
    await expect(artifactDetails({ checkpointId: forgedId, checkpoint: forgedSelfConsistent })).rejects.toThrow();
    await expect(readCheckpointIntake(forgedId, forgedSelfConsistent)).rejects.toThrow();

    // 3. In-place modification AFTER verification and BEFORE consumption / delayed Range read:
    // the already-verified snapshot MUST serve exact verified bytes, and a subsequent delayed Range lookup MUST fail!
    const videoBlobPath = path.join(process.env.ARCH_HOME, "blobs/sha256", videoSha);
    const origVideoStat = await fs.lstat(videoBlobPath);
    const origVideoBytes = await fs.readFile(videoBlobPath);
    const inFlightSnap = await artifactFileSnapshot(cpId, "outputs/artifact/videos/tour.mp4");
    const inPlaceHandle = await fs.open(videoBlobPath, "r+");
    try {
      await inPlaceHandle.write(Buffer.alloc(128 * 1024, 0x33), 0, 128 * 1024, 0);
    } finally {
      await inPlaceHandle.close();
    }
    await fs.utimes(videoBlobPath, origVideoStat.atime, origVideoStat.mtime);
    // Consuming the previously verified snapshot (initial + delayed second Range slice) MUST still return verified original bytes.
    expect(Buffer.from(inFlightSnap.slice(0, 64 * 1024 - 1))).toEqual(Buffer.alloc(64 * 1024, 0x5a));
    expect(Buffer.from(inFlightSnap.slice(64 * 1024, 128 * 1024 - 1))).toEqual(Buffer.alloc(64 * 1024, 0x5a));
    // A delayed Range request opening a fresh snapshot after in-place modification (even with restored mtime) MUST fail via ctimeNs.
    await sleep(70);
    await expect(artifactFileSnapshot(cpId, "outputs/artifact/videos/tour.mp4")).rejects.toThrow("integrity");
    // Restore original video blob for the next test.
    await fs.writeFile(videoBlobPath, origVideoBytes);
    await sleep(70);
    expect((await artifactFileSnapshot(cpId, "outputs/artifact/videos/tour.mp4")).size).toBe(128 * 1024);

    // 4. Symlink replacement of cached > 64 KiB blobs MUST be rejected atomically by O_NOFOLLOW.
    const decoyVideo = path.join(temp, "decoy-video.bin");
    await fs.writeFile(decoyVideo, origVideoBytes);
    await fs.unlink(videoBlobPath);
    await fs.symlink(decoyVideo, videoBlobPath);
    await expect(artifactFileSnapshot(cpId, "outputs/artifact/videos/tour.mp4")).rejects.toThrow("Symlink");

    const refBlobPath = path.join(process.env.ARCH_HOME, "blobs/sha256", refSha);
    const decoyRef = path.join(temp, "decoy-ref.pdf");
    await fs.writeFile(decoyRef, bigPdf);
    await fs.unlink(refBlobPath);
    await fs.symlink(decoyRef, refBlobPath);
    await expect(referenceFileSnapshot({ checkpointId: cpId, path: "reference/survey.pdf", readHead: true })).rejects.toThrow("Symlink");

    // 5. Tampered checkpoint manifest on disk MUST be rejected by inspectProject & artifactDetails.
    const cpFile = path.join(process.env.ARCH_HOME, "checkpoints", `${cpId}.json`);
    const origCpStat = await fs.lstat(cpFile);
    const cpData = JSON.parse(await fs.readFile(cpFile, "utf8")) as Record<string, unknown>;
    cpData.parentId = "f".repeat(64);
    await fs.writeFile(cpFile, JSON.stringify(cpData, null, 2));
    await fs.utimes(cpFile, origCpStat.atime, origCpStat.mtime);
    await sleep(70);
    await expect(inspectProject("adv-house")).rejects.toThrow("integrity");
    await expect(artifactDetails({ checkpointId: cpId })).rejects.toThrow("integrity");
  } finally {
    if (prior === undefined) delete process.env.ARCH_HOME;
    else process.env.ARCH_HOME = prior;
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("viewerRuntimeHash detects edits even when ARCH_VIEWER_ROOT is set", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "arch-viewer-root-")));
  const prior = process.env.ARCH_VIEWER_ROOT;
  try {
    await fs.mkdir(path.join(temp, "src"), { recursive: true });
    await fs.writeFile(path.join(temp, "package.json"), JSON.stringify({ name: "@arch/viewer", version: "0.1.0" }));
    await fs.writeFile(path.join(temp, "src/index.ts"), "export const v = 1;\n");
    process.env.ARCH_VIEWER_ROOT = temp;
    await sleep(70);
    const first = await viewerRuntimeHash();
    const second = await viewerRuntimeHash();
    expect(second).toBe(first);
    await fs.writeFile(path.join(temp, "src/index.ts"), "export const v = 2;\n");
    const edited = await viewerRuntimeHash();
    expect(edited).not.toBe(first);
  } finally {
    if (prior === undefined) delete process.env.ARCH_VIEWER_ROOT;
    else process.env.ARCH_VIEWER_ROOT = prior;
    await fs.rm(temp, { recursive: true, force: true });
  }
});
