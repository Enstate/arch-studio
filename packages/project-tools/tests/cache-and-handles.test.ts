import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  allProjectBranches,
  allProjectCheckpoints,
  artifactDetails,
  artifactFile,
  artifactFileHandle,
  buildProjectArtifact,
  compareCheckpoints,
  inspectArtifact,
  inspectProject,
  projectBranches,
  projectRounds,
  readCheckpointIntake,
  referenceFile,
  referenceFileHandle,
  registerProject,
  saveRound,
} from "../src/index.ts";
import { compressArtifactModels, readGlbJsonHeader, requireReadableModels } from "../src/compress.ts";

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

test("stat-validated handles and caches serve large files without buffering and catch tampering immediately", async () => {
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

    // Small artifact file (<= 64 KiB) returns inline verified body; large (> 64 KiB) returns streamable path handle.
    const smallHandle = await artifactFileHandle(cpId, "outputs/artifact/plan.json");
    expect(smallHandle.body?.length).toBe(smallHandle.size);
    const largeHandle = await artifactFileHandle(cpId, "outputs/artifact/videos/tour.mp4");
    expect(largeHandle.size).toBe(128 * 1024);
    expect(largeHandle.body).toBeUndefined();
    expect((await artifactFile(cpId, "outputs/artifact/videos/tour.mp4")).length).toBe(128 * 1024);

    // Reference handle reads only <= 1024 bytes for inline header checks, zero bytes for attachments.
    const refAttachment = await referenceFileHandle({ checkpointId: cpId, path: "reference/survey.pdf", readHead: false });
    expect(refAttachment.size).toBe(bigPdf.length);
    expect(refAttachment.body).toBeUndefined();
    expect(refAttachment.head.length).toBe(0);
    const refInline = await referenceFileHandle({ checkpointId: cpId, path: "reference/survey.pdf", readHead: true });
    expect(refInline.size).toBe(bigPdf.length);
    expect(refInline.head.length).toBe(1024);
    expect(refInline.head.subarray(0, 8).toString("latin1")).toBe("%PDF-1.7");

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

    // Tampering with a cached large (> 64 KiB) blob MUST invalidate the receipt and throw immediately.
    const videoBlobPath = path.join(process.env.ARCH_HOME, "blobs/sha256", largeHandle.sha256);
    const tamperedVideo = Buffer.alloc(128 * 1024, 0x00);
    await fs.writeFile(videoBlobPath, tamperedVideo);
    await expect(artifactFileHandle(cpId, "outputs/artifact/videos/tour.mp4")).rejects.toThrow("integrity");
    await expect(artifactFile(cpId, "outputs/artifact/videos/tour.mp4")).rejects.toThrow("integrity");
    await expect(inspectArtifact({ checkpointId: cpId })).rejects.toThrow("integrity");

    const refBlobPath = path.join(process.env.ARCH_HOME, "blobs/sha256", refInline.sha256);
    await fs.writeFile(refBlobPath, Buffer.alloc(bigPdf.length, 0x00));
    await expect(referenceFileHandle({ checkpointId: cpId, path: "reference/survey.pdf", readHead: true })).rejects.toThrow("integrity");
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
