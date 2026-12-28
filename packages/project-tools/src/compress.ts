import { Logger, NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { dedup, meshopt, prune, weld } from "@gltf-transform/functions";
import { MeshoptDecoder, MeshoptEncoder } from "meshoptimizer";
import { promises as fs } from "node:fs";
import path from "node:path";

/** What compressing an artifact's models saved. */
export interface ModelCompression {
  files: number;
  before: number;
  after: number;
}

/** glTF extensions the build cannot decode, with what they compress. */
const unreadableExtensions: Record<string, string> = {
  KHR_draco_mesh_compression: "Draco mesh compression",
  KHR_texture_basisu: "Basis Universal (KTX2) textures",
};

/** Reads only the JSON header chunk of a binary .glb file, throwing when the header or JSON is invalid. */
export async function readGlbJsonHeaderStrict(file: string): Promise<Record<string, unknown>> {
  const handle = await fs.open(file, "r");
  try {
    const header = Buffer.allocUnsafe(20);
    const { bytesRead } = await handle.read(header, 0, 20, 0);
    if (bytesRead < 20 || header.readUInt32LE(0) !== 0x46546c67 || header.readUInt32LE(16) !== 0x4e4f534a) {
      throw new Error(`Invalid GLB header: ${path.basename(file)}`);
    }
    const jsonLength = header.readUInt32LE(12);
    if (jsonLength === 0 || jsonLength > 32 * 1024 * 1024) {
      throw new Error(`Invalid GLB JSON chunk length: ${path.basename(file)}`);
    }
    const jsonBuffer = Buffer.allocUnsafe(jsonLength);
    let offset = 0;
    while (offset < jsonLength) {
      const read = await handle.read(jsonBuffer, offset, jsonLength - offset, 20 + offset);
      if (read.bytesRead === 0) throw new Error(`Truncated GLB JSON chunk: ${path.basename(file)}`);
      offset += read.bytesRead;
    }
    const parsed: unknown = JSON.parse(jsonBuffer.toString("utf8"));
    if (!parsed || typeof parsed !== "object") throw new Error(`Invalid GLB JSON object: ${path.basename(file)}`);
    return parsed as Record<string, unknown>;
  } finally {
    await handle.close();
  }
}

/** Reads only the JSON header chunk of a binary .glb file, or null if unreadable. */
export async function readGlbJsonHeader(file: string): Promise<Record<string, unknown> | null> {
  try {
    return await readGlbJsonHeaderStrict(file);
  } catch {
    return null;
  }
}

/** The extensions a parsed glTF JSON header declares. */
function extensionsInHeader(json: unknown): string[] {
  if (!json || typeof json !== "object") return [];
  const { extensionsUsed, extensionsRequired } = json as { extensionsUsed?: unknown; extensionsRequired?: unknown };
  return [...(Array.isArray(extensionsUsed) ? extensionsUsed : []), ...(Array.isArray(extensionsRequired) ? extensionsRequired : [])].filter((name): name is string => typeof name === "string");
}

/** The extensions a .glb or .gltf file declares, read from its JSON header alone. */
async function declaredExtensionsOf(file: string, binary: boolean): Promise<string[]> {
  if (binary) return extensionsInHeader(await readGlbJsonHeader(file));
  try {
    return extensionsInHeader(JSON.parse(await fs.readFile(file, "utf8")));
  } catch {
    return [];
  }
}

/**
 * Rejects models in an artifact folder that use Draco or Basis compression, naming each file and
 * the fix. The build cannot read them, and it compresses plain models itself.
 */
export async function requireReadableModels(artifact: string): Promise<void> {
  const candidates: { file: string; binary: boolean }[] = [];
  const walk = async (directory: string) => {
    for (const entry of (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile() && /\.(glb|gltf)$/i.test(entry.name)) {
        candidates.push({ file, binary: /\.glb$/i.test(entry.name) });
      }
    }
  };
  await walk(artifact);
  if (!candidates.length) return;
  const checked = await Promise.all(
    candidates.map(async ({ file, binary }) => ({
      file,
      used: [...new Set(await declaredExtensionsOf(file, binary))].filter(name => name in unreadableExtensions),
    })),
  );
  const problems: string[] = [];
  for (const { file, used } of checked) {
    if (used.length) problems.push(`${path.relative(artifact, file).split(path.sep).join("/")} uses ${used.map(name => `${unreadableExtensions[name]} (${name})`).join(" and ")}`);
  }
  if (problems.length)
    throw new Error(`The build cannot read compressed models: ${problems.join("; ")}. Export each one again without Draco or KTX2/Basis compression, as a plain GLB with PNG, JPEG or WebP textures, and keep it uncompressed in assets/. The build compresses models with meshopt itself.`);
}

/**
 * Compresses the binary glTF models a generator wrote into an artifact folder: shared data merged,
 * unused data dropped, vertices welded and the geometry meshopt-compressed, which the viewer decodes.
 * Models already compressed, such as the shared library's, are left as they are, and a model is only
 * replaced when the result is smaller. Textures are untouched, so nothing changes how a model looks
 * beyond vertex precision the eye cannot see at room scale.
 */
export async function compressArtifactModels(artifact: string): Promise<ModelCompression> {
  const models: string[] = [];
  const walk = async (directory: string) => {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      // Links are never followed: the artifact's own files only.
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".glb")) models.push(file);
    }
  };
  await walk(artifact);
  const result: ModelCompression = { files: 0, before: 0, after: 0 };
  if (!models.length) return result;
  // Inspect only each GLB's JSON header chunk first so already-compressed library models never
  // pay for Meshopt WASM initialization or full binary decoding.
  const pending: string[] = [];
  const headers = await Promise.all(models.map(async file => ({ file, extensions: extensionsInHeader(await readGlbJsonHeader(file)) })));
  for (const { file, extensions } of headers) {
    if (!extensions.includes("EXT_meshopt_compression")) pending.push(file);
  }
  if (!pending.length) return result;
  await MeshoptEncoder.ready;
  await MeshoptDecoder.ready;
  const io = new NodeIO().setLogger(new Logger(Logger.Verbosity.ERROR)).registerExtensions(ALL_EXTENSIONS).registerDependencies({ "meshopt.encoder": MeshoptEncoder, "meshopt.decoder": MeshoptDecoder });
  for (const file of pending) {
    const bytes = await fs.readFile(file);
    const document = await io.readBinary(new Uint8Array(bytes));
    if (document.getRoot().listExtensionsUsed().some((extension) => extension.extensionName === "EXT_meshopt_compression")) continue;
    await document.transform(dedup(), prune(), weld(), meshopt({ encoder: MeshoptEncoder, level: "medium" }));
    const compressed = await io.writeBinary(document);
    if (compressed.byteLength >= bytes.length) continue;
    const temporary = `${file}.${process.pid}.tmp`;
    await fs.writeFile(temporary, compressed, { flag: "wx" });
    await fs.rename(temporary, file);
    result.files++;
    result.before += bytes.length;
    result.after += compressed.byteLength;
  }
  return result;
}
