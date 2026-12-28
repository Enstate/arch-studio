import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { userInfo } from "node:os";
import { promises as fs } from "node:fs";
import path from "node:path";
import { addReviewNote, artifactDetails, artifactFileHandle, buildProjectArtifact, droppedHandEdits, handEdits, inspectArtifact, inspectProject, listProjects, registerProject, inspectSource, viewerRuntimeHash, exportCheckpoint, importCheckpoint, restoreCheckpoint, checkpointBrief, referenceFileHandle, readProjectIntake, readCheckpointIntake, studioStoreDirectory, projectBranches, createBranch as forkBranch, makePrimaryBranch, archiveBranch as archiveProjectBranch, discardBranchChanges, compareCheckpoints } from "@arch/project-tools";
import { initializeProject } from "@arch/project-tools/intake";
import { z } from "zod";
import { relativeProjectPath, viewerSupportsRuntime, type ProjectFacts } from "@arch/project";
import { spawn } from "node:child_process";
import { changeCatalog, localCatalog, requireProject } from "./local-catalog";
import { requireStudio, studioOrigin } from "./local-session";
import { referenceHeaders } from "./reference-headers";
import { VIEWER_MISMATCH, type StudioBranch, type StudioCatalog, type StudioProjectDetails, type StudioVersion } from "./model";
import { recordFailure } from "./studio-log.server";
export { session } from "./local-session";
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const previewKey = randomBytes(32);
async function capability(checkpointId: string, kind: "artifact" | "reference") {
  return createHmac("sha256", previewKey).update(`${kind}:${checkpointId}`).digest("hex");
}
async function location(checkpointId: string, origin: string) {
  const base = `${origin}/api/artifacts/${checkpointId}/${await capability(checkpointId, "artifact")}/`;
  return { planUrl: `${base}plan.json`, assetBase: `${base}library/`, base };
}
function referenceLocation(checkpointId: string, token: string, relative: string, origin: string) {
  return `${origin}/api/references/${checkpointId}/${token}/${relative.split("/").map(encodeURIComponent).join("/")}`;
}
export async function catalog() { requireStudio(); return localCatalog(); }
/** The permanent client key is derived from the name. People only ever type the name. */
export async function createClient({ data }: { data: { name: string } }) {
  requireStudio();
  return changeCatalog(catalog => {
    const id = clientKey(catalog, data.name);
    catalog.clients.push({ id, name: data.name }); return id;
  });
}
const localClient = { id: "local", name: "Local" };
/**
 * A name and the facts the user confirmed become a registered source in a managed folder.
 * References, the brief and the client follow on the project's overview.
 */
export async function createProject({ data }: { data: { name: string; clientId?: string; facts: ProjectFacts } }) {
  requireStudio();
  const id = `source-${randomBytes(12).toString("hex")}`;
  const branches = path.join(studioStoreDirectory(), "projects", id, "branches");
  await fs.mkdir(branches, { recursive: true, mode: 0o700 });
  return changeCatalog(async catalog => {
    const client = data.clientId === undefined ? catalog.clients.find(item => item.id === localClient.id) ?? localClient : catalog.clients.find(item => item.id === data.clientId);
    if (!client) throw new Error("ARCH_CLIENT_MISSING");
    const initialized = await initializeProject({ directory: path.join(await fs.realpath(branches), "main"), id, name: data.name, client, facts: data.facts });
    if (!catalog.clients.some(item => item.id === client.id)) catalog.clients.push(client);
    const projectId = randomUUID();
    catalog.projects.push({ id: projectId, clientId: client.id, name: data.name, sourceId: initialized.project.manifest.id, createdAt: new Date().toISOString() });
    return { clientId: client.id, projectId };
  });
}
export function clientKey(catalog: StudioCatalog, name: string) {
  const base = name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 70) || "client";
  let key = base;
  for (let copy = 2; catalog.clients.some(client => client.id === key); copy++) key = `${base}-${copy}`;
  return key;
}
export type StudioProjectDetailsResponse =
  | { unchanged: true; revision: string }
  | { unchanged: false; revision: string; details: StudioProjectDetails };

export async function projectDetails({ data }: { data: { projectId: string; revision?: string } }): Promise<StudioProjectDetailsResponse> {
  const origin = requireStudio();
  const project = requireProject(await localCatalog(), data.projectId);
  let details: StudioProjectDetails;
  if (!project.sourceId) {
    details = { project, source: null, intake: null, intakeError: null, versions: [], notes: [], branches: [] };
  } else {
    const inspection = await inspectProject(project.sourceId);
    const current = await inspectSource(inspection.project.directory);
    requireSourceIdentity(project, current);
    const [versions, intakeResult, lines] = await Promise.all([
      Promise.all(inspection.checkpoints.map(async checkpoint => {
        let hasArtifact = false;
        let artifactHash: string | null = null;
        let outputs: StudioVersion["outputs"] = [];
        // A version saved when a round stopped keeps the previous build's model next to sources the
        // agent had already changed. That model no longer belongs to the version, so it counts as
        // saved changes, not built yet, and never blocks the rest of the project.
        const [verified, intakeState] = await Promise.all([
          checkpoint.project.schemaVersion === 2 && checkpoint.files.some(file => file.path === "outputs/artifact.json")
            ? artifactDetails({ checkpointId: checkpoint.id, checkpoint }).catch(() => null) : Promise.resolve(null),
          readCheckpointIntake(checkpoint.id, checkpoint)
            .then(value => ({ value, error: null as string | null }))
            .catch(error => ({ value: null, error: error instanceof Error ? error.message : "Invalid saved project intake." })),
        ]);
        if (verified) {
          hasArtifact = true;
          artifactHash = verified.artifactHash;
          const urls = await location(checkpoint.id, origin);
          outputs = verified.artifact.outputs.map((output, index) => ({ id: `${output.kind}-${index}`, kind: output.kind === "video" ? "film" : "still", label: path.basename(output.path), url: `${urls.base}${output.path.replace(/^outputs\/artifact\//, "").split("/").map(encodeURIComponent).join("/")}` }));
        }
        const token = await capability(checkpoint.id, "reference");
        return { id: checkpoint.id, checkpointId: checkpoint.id, parentId: checkpoint.parentId, createdAt: checkpoint.createdAt, hasArtifact, artifactHash, intake: intakeState.value, intakeError: intakeState.error, outputs, references: checkpoint.project.references.map(reference => ({ ...reference, url: referenceLocation(checkpoint.id, token, reference.path, origin) })) };
      })),
      readProjectIntake(current.directory)
        .then(value => ({ value, error: null as string | null }))
        .catch(error => ({ value: null, error: error instanceof Error ? error.message : "Invalid project intake." })),
      projectBranches(project.sourceId),
    ]);
    const intake = intakeResult.value;
    const intakeError = intakeResult.error;
    const branches: StudioBranch[] = lines.branches.map(line => ({ ...line, primary: line.name === lines.primary }));
    details = { project, source: { ...inspection.project, manifest: current.manifest }, intake, intakeError, versions, notes: inspection.notes, branches };
  }
  const revision = createHash("sha256").update(JSON.stringify(details)).digest("hex");
  if (data.revision && data.revision === revision) return { unchanged: true, revision };
  return { unchanged: false, revision, details };
}
function requireSourceIdentity(project: StudioProjectDetails["project"], source: Pick<Awaited<ReturnType<typeof inspectSource>>, "manifest">) {
  if (project.sourceId && source.manifest.id !== project.sourceId) throw new Error("ARCH_SOURCE_CHANGED");
  if (source.manifest.client.id !== project.clientId) throw new Error("ARCH_CLIENT_CHANGED");
}
function attachSource(catalog: StudioCatalog, projectId: string, source: Awaited<ReturnType<typeof registerProject>>) {
  const project = requireProject(catalog, projectId);
  requireSourceIdentity(project, source);
  if (project.sourceId && project.sourceId !== source.manifest.id) throw new Error("ARCH_SOURCE_ATTACHED");
  if (catalog.projects.some(other => other.id !== project.id && other.sourceId === source.manifest.id)) throw new Error("ARCH_SOURCE_IN_USE");
  project.sourceId = source.manifest.id;
  return source;
}
export async function openProjectFolder({ data }: { data: { directory: string } }): Promise<{ clientId: string; projectId: string }> {
  requireStudio();
  const source = await changeCatalog(async catalog => {
    const inspected = await inspectSource(data.directory);
    const bound = catalog.projects.find(project => project.sourceId === inspected.manifest.id);
    if (bound) requireSourceIdentity(bound, inspected);
    const registered = await registerProject(data.directory);
    if (bound) requireSourceIdentity(bound, registered);
    return registered;
  });
  const catalog = await localCatalog();
  const project = catalog.projects.find(project => project.sourceId === source.manifest.id);
  if (!project) throw new Error("ARCH_SOURCE_IMPORT");
  requireSourceIdentity(project, source);
  return { clientId: project.clientId, projectId: project.id };
}
export async function registerSource({ data }: { data: { directory: string; projectId: string } }) {
  requireStudio();
  return changeCatalog(async catalog => {
    const source = await inspectSource(data.directory);
    attachSource(catalog, data.projectId, source);
    const registered = await registerProject(data.directory);
    return attachSource(catalog, data.projectId, registered);
  });
}
export async function initializeSource({ data }: { data: { inputsDirectory: string; directory: string; projectId: string } }) {
  requireStudio();
  return changeCatalog(async catalog => {
    const project = requireProject(catalog, data.projectId);
    if (project.sourceId) throw new Error("ARCH_SOURCE_ATTACHED");
    const client = catalog.clients.find(client => client.id === project.clientId);
    if (!client) throw new Error("ARCH_CLIENT_MISSING");
    const id = `source-${randomBytes(12).toString("hex")}`;
    // Initialization creates this exact identity from catalog values; no existing
    // source is registered before the selected project's binding is validated.
    const initialized = await initializeProject({ inputsDirectory: data.inputsDirectory, directory: data.directory, id, name: project.name, client });
    return attachSource(catalog, project.id, initialized.project);
  });
}
async function requireSourceBinding(projectId: string, sourceId: string) {
  return changeCatalog(async catalog => {
    const project = requireProject(catalog, projectId);
    if (project.sourceId !== sourceId) throw new Error("ARCH_SOURCE_CHANGED");
    const source = (await listProjects()).find(source => source.manifest.id === sourceId);
    if (!source) throw new Error("ARCH_SOURCE_REQUIRED");
    const current = await inspectSource(source.directory);
    if (current.manifest.id !== sourceId) throw new Error("ARCH_SOURCE_CHANGED");
    attachSource(catalog, projectId, current);
    const registered = await registerProject(source.directory);
    attachSource(catalog, projectId, registered);
    return project;
  });
}
export async function buildVersion({ data }: { data: { sourceId: string; projectId: string; branch: string; authorizeSourceExecution: true } }) {
  requireStudio();
  if (data.authorizeSourceExecution !== true) throw new Error("ARCH_BUILDS_REQUIRED");
  const project = await requireSourceBinding(data.projectId, data.sourceId);
  const built = await buildProjectArtifact(data.sourceId, { authorizeSourceExecution: true, branch: data.branch });
  if (built.checkpoint.project.id !== data.sourceId || built.checkpoint.project.client.id !== project.clientId) throw new Error("ARCH_SOURCE_CHANGED");
  return { versionId: built.checkpoint.id, checkpointId: built.checkpoint.id, artifactHash: built.artifactHash };
}
async function boundSource(projectId: string) {
  const project = requireProject(await localCatalog(), projectId);
  if (!project.sourceId) throw new Error("ARCH_SOURCE_REQUIRED");
  return project.sourceId;
}
export async function createBranch({ data }: { data: { projectId: string; name: string; from: string } }) {
  requireStudio(); return forkBranch(await boundSource(data.projectId), { name: data.name, from: data.from });
}
export async function makePrimary({ data }: { data: { projectId: string; name: string } }) {
  requireStudio(); return makePrimaryBranch(await boundSource(data.projectId), data.name);
}
export async function archiveBranch({ data }: { data: { projectId: string; name: string; archived: boolean } }) {
  requireStudio(); return archiveProjectBranch(await boundSource(data.projectId), data.name, data.archived);
}
/**
 * Return a branch folder, the primary one without a name, to its last saved version. It reads
 * only the catalog and the saved checkpoint, never the folder, so it also repairs a folder
 * that no longer validates. Never while a round or a queued build works in that folder.
 */
export async function discardChanges({ data }: { data: { projectId: string; name?: string } }) {
  requireStudio();
  const sourceId = await boundSource(data.projectId);
  const lines = await projectBranches(sourceId);
  const name = data.name ?? lines.primary;
  if (!lines.branches.find(line => line.name === name)?.headId) throw new Error("ARCH_NO_SAVED_VERSION");
  const { holdProject } = await import("./rounds.server");
  return holdProject(sourceId, [name], running => {
    if (running.has(name)) throw new Error("ARCH_RESTORE_BUSY");
    return discardBranchChanges(sourceId, name);
  });
}
/** The hand edits saved in a branch folder, laid over its plan on every build. */
export async function projectEdits({ data }: { data: { projectId: string; branch: string } }) {
  requireStudio();
  const line = (await projectBranches(await boundSource(data.projectId))).branches.find(item => item.name === data.branch);
  if (!line) throw new Error("ARCH_ITEM_MISSING");
  return handEdits(line.directory);
}
/** Show a branch folder, or one file in it, in Finder or the platform file manager. */
export async function revealInFolder({ data }: { data: { projectId: string; branch: string; path?: string } }) {
  requireStudio();
  const line = (await projectBranches(await boundSource(data.projectId))).branches.find(item => item.name === data.branch);
  if (!line) throw new Error("ARCH_ITEM_MISSING");
  let target = line.directory;
  if (data.path) {
    relativeProjectPath.parse(data.path);
    const file = path.join(line.directory, data.path);
    // A file from an older version may no longer exist in the folder. Show the folder then.
    if (await fs.access(file).then(() => true, () => false)) target = file;
  }
  const reveal = target !== line.directory;
  const [command, args] = process.platform === "darwin" ? ["open", reveal ? ["-R", target] : [target]]
    : process.platform === "win32" ? ["explorer", [reveal ? `/select,${target}` : target]]
    : ["xdg-open", [reveal ? path.dirname(target) : target]];
  spawn(command, args, { detached: true, stdio: "ignore" }).on("error", () => undefined).unref();
  return { revealed: target };
}
export async function compareVersions({ data }: { data: { projectId: string; base: string; target: string } }) {
  requireStudio();
  const sourceId = await boundSource(data.projectId);
  return compareCheckpoints(data.base, data.target, { projectId: sourceId });
}
export async function openVersion({ data }: { data: { checkpointId: string } }) {
  const origin = requireStudio();
  const verified = await inspectArtifact(data);
  if (!viewerSupportsRuntime(await viewerRuntimeHash(), verified.artifact.runtimeHash)) throw new Error(VIEWER_MISMATCH);
  return { ...await location(data.checkpointId, origin), artifactHash: verified.artifactHash, handEditsDropped: await droppedHandEdits(verified.artifact) };
}
export async function handoff({ data }: { data: { checkpointId: string; directory: string } }) { requireStudio(); return exportCheckpoint(data.checkpointId, data.directory); }
export async function brief({ data }: { data: { checkpointId: string } }) { requireStudio(); return checkpointBrief(data.checkpointId); }
export async function restoreSource({ data }: { data: { bundle: string; directory: string; activate?: boolean } }) {
  requireStudio();
  return changeCatalog(async catalog => {
    const checkpoint = await importCheckpoint(data.bundle);
    const bound = catalog.projects.find(project => project.sourceId === checkpoint.projectId);
    if (bound) requireSourceIdentity(bound, { manifest: checkpoint.project });
    // Switching an existing active folder requires a separate user choice.
    return restoreCheckpoint(checkpoint.id, data.directory, { activate: data.activate === true });
  });
}
export async function saveNote({ data }: { data: { projectId: string; checkpointId: string; body: string } }) {
  requireStudio(); const project = requireProject(await localCatalog(), data.projectId);
  if (!project.sourceId) throw new Error("ARCH_SOURCE_REQUIRED");
  return addReviewNote(project.sourceId, { checkpointId: data.checkpointId, body: data.body, author: userInfo().username });
}
const bufferView = (buffer: Buffer, start = 0, length = buffer.byteLength - start): Uint8Array<ArrayBuffer> =>
  new Uint8Array(buffer.buffer as ArrayBuffer, buffer.byteOffset + start, length);

function streamFromHandle(handle: fs.FileHandle, start: number, end: number): ReadableStream<Uint8Array> {
  const nodeStream = handle.createReadStream({ start, end, autoClose: true });
  let closed = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream.on("data", (chunk: Buffer | string) => {
        if (closed) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        controller.enqueue(new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, buf.byteLength));
        if (controller.desiredSize !== null && controller.desiredSize <= 0) nodeStream.pause();
      });
      nodeStream.on("end", () => {
        if (!closed) {
          closed = true;
          controller.close();
        }
      });
      nodeStream.on("error", (error) => {
        if (!closed) {
          closed = true;
          controller.error(error);
        }
      });
    },
    pull() {
      nodeStream.resume();
    },
    async cancel() {
      closed = true;
      nodeStream.destroy();
      await handle.close().catch(() => {});
    },
  });
}

function byteRange(range: string, total: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  const suffix = match && !match[1] && match[2] ? Number(match[2]) : null;
  const start = suffix !== null ? Math.max(0, total - suffix) : Number(match?.[1]);
  const end = suffix !== null || !match?.[2] ? total - 1 : Math.min(Number(match[2]), total - 1);
  if (!match || (!match[1] && !match[2]) || suffix === 0 || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= total) {
    return null;
  }
  return { start, end };
}

export async function referenceResponse(request: Request, checkpointId: string, token: string, relative: string) {
  try {
    const origin = studioOrigin(request); sha.parse(checkpointId); sha.parse(token);
    const expected = await capability(checkpointId, "reference");
    if (!timingSafeEqual(Buffer.from(token), Buffer.from(expected))) return new Response(null, { status: 404 });
    if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
    // TanStack has already decoded the route splat once.
    const pathname = relative;
    if (!pathname || pathname.includes("\\") || pathname.split("/").some(part => !part || part === "." || part === "..")) return new Response(null, { status: 404 });
    const inline = new URL(request.url).searchParams.get("inline") === "1";
    const opened = await referenceFileHandle({ checkpointId, path: pathname, readHead: inline });
    let handleTransferred = false;
    try {
      const headers = referenceHeaders(pathname, opened.head, opened.contentType, origin, inline, opened.size);
      if (!headers) return new Response(null, { status: 415 });
      headers.set("Accept-Ranges", "bytes");
      const range = request.headers.get("range");
      if (range) {
        const parsed = byteRange(range, opened.size);
        if (!parsed) {
          headers.set("Content-Range", `bytes */${opened.size}`);
          headers.set("Content-Length", "0");
          return new Response(null, { status: 416, headers });
        }
        headers.set("Content-Range", `bytes ${parsed.start}-${parsed.end}/${opened.size}`);
        headers.set("Content-Length", String(parsed.end - parsed.start + 1));
        if (request.method === "HEAD") return new Response(null, { status: 206, headers });
        if (opened.body) return new Response(bufferView(opened.body, parsed.start, parsed.end - parsed.start + 1), { status: 206, headers });
        const response = new Response(streamFromHandle(opened.handle, parsed.start, parsed.end), { status: 206, headers });
        handleTransferred = true;
        return response;
      }
      if (request.method === "HEAD") return new Response(null, { headers });
      if (opened.body) return new Response(bufferView(opened.body), { headers });
      if (opened.size === 0) return new Response(new Uint8Array(0), { headers });
      const response = new Response(streamFromHandle(opened.handle, 0, opened.size - 1), { headers });
      handleTransferred = true;
      return response;
    } finally {
      if (!handleTransferred) await opened.handle.close().catch(() => {});
    }
  } catch { return new Response(null, { status: 404 }); }
}
export async function artifactResponse(request: Request, checkpointId: string, token: string, relative: string) {
  try {
    const exactOrigin = studioOrigin(request);
    sha.parse(checkpointId); sha.parse(token);
    const expected = await capability(checkpointId, "artifact");
    if (!timingSafeEqual(Buffer.from(token), Buffer.from(expected))) return new Response(null, { status: 404 });
    const pathname = relative;
    if (!pathname || pathname.split("/").some(part => !part || part === "." || part === "..") || pathname.includes("\\")) return new Response(null, { status: 404 });
    const ext = path.extname(pathname);
    const types: Record<string, string> = { ".json": "application/json", ".glb": "model/gltf-binary", ".gltf": "model/gltf+json", ".bin": "application/octet-stream", ".webp": "image/webp", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".hdr": "image/vnd.radiance", ".mp4": "video/mp4", ".webm": "video/webm" };
    if (!types[ext]) return new Response(null, { status: 404 });
    const opened = await artifactFileHandle(checkpointId, `outputs/artifact/${pathname}`);
    let handleTransferred = false;
    try {
      const headers = new Headers({ "Content-Type": types[ext], "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=31536000, immutable", "Vary": "Origin", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; sandbox", "Referrer-Policy": "no-referrer", "Accept-Ranges": "bytes", "Content-Length": String(opened.size), "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges" });
      const origin = request.headers.get("origin");
      if (origin === exactOrigin) { headers.set("Access-Control-Allow-Origin", origin); headers.set("Vary", "Origin"); }
      if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
      const range = request.headers.get("range");
      if (range) {
        const parsed = byteRange(range, opened.size);
        if (!parsed) {
          headers.set("Content-Range", `bytes */${opened.size}`);
          headers.set("Content-Length", "0");
          return new Response(null, { status: 416, headers });
        }
        headers.set("Content-Range", `bytes ${parsed.start}-${parsed.end}/${opened.size}`);
        headers.set("Content-Length", String(parsed.end - parsed.start + 1));
        if (request.method === "HEAD") return new Response(null, { status: 206, headers });
        if (opened.body) return new Response(bufferView(opened.body, parsed.start, parsed.end - parsed.start + 1), { status: 206, headers });
        const response = new Response(streamFromHandle(opened.handle, parsed.start, parsed.end), { status: 206, headers });
        handleTransferred = true;
        return response;
      }
      if (request.method === "HEAD") return new Response(null, { headers });
      if (opened.body) return new Response(bufferView(opened.body), { headers });
      if (opened.size === 0) return new Response(new Uint8Array(0), { headers });
      const response = new Response(streamFromHandle(opened.handle, 0, opened.size - 1), { headers });
      handleTransferred = true;
      return response;
    } finally {
      if (!handleTransferred) await opened.handle.close().catch(() => {});
    }
  } catch (error) {
    // Callers only learn "not found"; the local log keeps the reason.
    console.error(`Artifact request failed: ${error instanceof Error ? error.message : String(error)}`);
    void recordFailure("artifact request", error);
    return new Response(null, { status: 404 });
  }
}
