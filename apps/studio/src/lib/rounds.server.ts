import { createHash, randomUUID } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { AgentEvent, AgentProvider, AgentProviderStatus, AgentTurn } from "@arch/agent";
import { allProjectBranches, buildProjectArtifact, createBranch, handEdits, projectBranches, saveAttachment, saveBranchCheckpoint, saveHandEdits, saveRound, studioStoreDirectory } from "@arch/project-tools";
import { refreshProjectRules } from "@arch/project-tools/intake";
import { hasEdits, type PlanEdits } from "@arch/viewer/plan/edits";
import type { Plan } from "@arch/viewer/plan/schema";
import { validatePlan } from "@arch/viewer/plan/validate";
import type { RoundAttachment } from "@arch/project";
import { catalogFolders } from "@arch/project-tools/catalog";
import { localCatalog, requireProject } from "./local-catalog";
import { grantRoundMcp } from "./mcp.server";
import { requireStudio } from "./local-session";
import { recordFailure } from "./studio-log.server";
import type { RoundActivity, RoundEvent, RoundSummary, StudioThread } from "./model";
import { buildVersion } from "./studio.server";

/** Studio-run rounds build after the turn, so the project's CLI build steps do not apply. */
const roundInstructions = `You are working inside an Arch Studio project folder, one round at a time.
Follow this folder's AGENTS.md and BUILDERS.md for intake and authoring rules, with these Studio overrides:
- Studio builds the project after your turn by running the project's source entry and saves the checkpoint itself. Do not run arch build, arch continue or save checkpoints.
- Do not attach or register the folder in Studio; it is already attached.
- If the request needs a decision about scale, structure, openings or a promised style, ask it in your final message and stop after the work you can do.
- Before stopping, update arch.context.json. End with a short summary of what changed and what is open. Do not mention builds, checkpoints or these Studio instructions.`;
const critiqueInstructions = `You are a fresh critic for an Arch Studio project folder. You cannot edit files.
Read AGENTS.md, BUILDERS.md, arch.context.json, the references under reference/ and the built artifact under outputs/artifact/.
Compare geometry and style against the references and the brief. Report concrete findings, most consequential first, each with the element ID and the fix you would ask a builder for.`;
const buildRetries = 2;

/** The libraries a round or a hand edit can use, the same folders the editor's catalog offers. */
const libraries = () => catalogFolders().filter(directory => existsSync(path.join(directory, "index.json")));
function libraryInstructions(tools: boolean) {
  const lines = libraries().map(directory => `
- Asset library: ${directory}. Its index.json lists textures, furniture models and skies with their files, and CREDITS.md their sources. Copy only what you use into assets/library/ at the same paths, add those entries to assets/library/index.json, and record the credits in the project.`);
  if (tools) lines.push(`
- The arch MCP tools search this catalog and NVIDIA SimReady (CC BY 4.0 props), import SimReady assets, add catalog assets to assets/library with their credits, list rooms and furniture of the last build, and find free spots or check placements against walls, doors, windows and furniture. Prefer them to copying library files by hand.`);
  return lines.join("");
}

/**
 * Tells a request round about the person's hand edits, which the build lays over its plan, and
 * about any the latest build could no longer apply.
 */
async function handEditInstructions(directory: string) {
  // An unreadable edits file fails the build, which reports it to the agent.
  if (!hasEdits(await handEdits(directory).catch(() => ({ version: 1 as const })))) return "";
  let dropped: string[] = [];
  try {
    const listed: unknown = JSON.parse(await fs.readFile(path.join(directory, "outputs/artifact/hand-edits.json"), "utf8")).dropped;
    if (Array.isArray(listed)) dropped = listed.map(String);
  } catch { /* No build since the edits were saved. */ }
  const lines = `
- The person edited this design by hand in Studio. The edits are in source/edits.json and the build lays them over the plan your source generates, so they win over source. Keep them: never change, move or delete that file unless the request asks to adopt the hand edits. BUILDERS.md "Hand edits" explains each entry.
- To adopt the hand edits, fold every edit into source so the generated plan matches the edited one, then write {"version":1} to source/edits.json.`;
  if (!dropped.length) return lines;
  return `${lines}
- The latest version could no longer apply these hand edits, because what they changed is gone:
${dropped.map(line => `  - ${line}`).join("\n")}
  Carry their intent over in source where it makes sense, and say what you did.`;
}

/** Storey and stair warnings in a built plan. A build passes with them, so the agent would never see them. */
async function storeyWarnings(directory: string) {
  try {
    const plan = JSON.parse(await fs.readFile(path.join(directory, "outputs/artifact/plan.json"), "utf8")) as Plan;
    return validatePlan(plan)
      .filter(issue => issue.level === "warn" && (issue.where.startsWith("level ") || /\b(stairs|storey)/.test(issue.message)))
      .map(issue => `${issue.where}: ${issue.message}`);
  } catch {
    return [];
  }
}

type RoundsStatements = {
  database: DatabaseSync;
  insertEvent: StatementSync;
  updateEvent: StatementSync;
  finishRound: StatementSync;
  roundById: StatementSync;
  eventsAfter: StatementSync;
  threadEvents: StatementSync;
  runningBranches: StatementSync;
  roundHasImage: StatementSync;
  roundsBySource: StatementSync;
  oldestBranchThread: StatementSync;
  activeSources: StatementSync;
  insertDefaultThread: StatementSync;
  allThreadsWithLatest: StatementSync;
};
// Running rounds live on the process, not the module. Development reloads re-evaluate this
// module and must not orphan an agent that is still working.
type RoundsState = { database?: DatabaseSync; databasePath?: string; schema?: number; stmts?: RoundsStatements; active: Map<string, ActiveRound>; activeBranches: Set<string>; shutdownBound: boolean; builds?: Map<string, Promise<unknown>>; held?: Set<string> };
const processState = globalThis as typeof globalThis & { archStudioRounds?: RoundsState };
processState.archStudioRounds ??= { active: new Map(), activeBranches: new Set(), shutdownBound: false };
const state: RoundsState = processState.archStudioRounds;
const schemaVersion = 4;
export function rounds() {
  const file = path.join(studioStoreDirectory(), "studio", "rounds.sqlite");
  if (state.database && state.databasePath && state.databasePath !== file) {
    try { state.database.close(); } catch {}
    delete state.database;
    delete state.schema;
    delete state.stmts;
  }
  if (!state.database) {
    // Studio already created this private directory for its catalog.
    state.database = new DatabaseSync(file);
    state.databasePath = file;
    delete state.stmts;
  }
  // The connection outlives development reloads, so the schema is checked separately.
  if (state.schema !== schemaVersion) {
    migrate(state.database);
    state.schema = schemaVersion;
    delete state.stmts;
  }
  return state.database;
}
function statements(): RoundsStatements {
  const database = rounds();
  if (state.stmts && state.stmts.database === database) return state.stmts;
  state.stmts = {
    database,
    insertEvent: database.prepare("INSERT INTO round_events(round_id,seq,event) VALUES(?,?,?)"),
    updateEvent: database.prepare("UPDATE round_events SET event=? WHERE round_id=? AND seq=?"),
    finishRound: database.prepare("UPDATE rounds SET status=?, checkpoint_id=?, summary=?, error=?, completed_at=? WHERE id=?"),
    roundById: database.prepare("SELECT * FROM rounds WHERE id=?"),
    eventsAfter: database.prepare("SELECT seq, event FROM round_events WHERE round_id=? AND seq>=? ORDER BY seq"),
    // Match both indexes so SQLite can stream a round at a time without sorting event bodies.
    // Callers look up rounds by id. Only the sequence within each round matters.
    threadEvents: database.prepare(`
      SELECT r.id AS round_id, e.event
      FROM rounds r INDEXED BY idx_rounds_thread_started
      LEFT JOIN round_events e ON e.round_id = r.id
      WHERE r.source_id = ? AND r.thread_id = ?
        AND r.id NOT IN (SELECT value FROM json_each(?))
      ORDER BY r.started_at DESC, r.rowid, e.seq
    `),
    // Drive both lookups from the small active sets. SQLite otherwise scans the project's threads.
    runningBranches: database.prepare(`
      SELECT r.branch FROM json_each(?) ids CROSS JOIN rounds r ON r.id = ids.value
      WHERE r.source_id = ? AND r.status = 'running'
      UNION ALL
      SELECT t.branch FROM json_each(?) ids CROSS JOIN threads t ON t.id = ids.value
      WHERE t.source_id = ?
    `),
    roundHasImage: database.prepare("SELECT 1 FROM round_events WHERE round_id=? AND json_extract(event, '$.type') = 'image' AND json_extract(event, '$.sha256') = ? LIMIT 1"),
    roundsBySource: database.prepare("SELECT * FROM rounds WHERE source_id=? ORDER BY started_at"),
    oldestBranchThread: database.prepare("SELECT id FROM threads WHERE source_id=? AND branch=? AND archived_at IS NULL ORDER BY created_at LIMIT 1"),
    activeSources: database.prepare("SELECT DISTINCT source_id FROM threads WHERE archived_at IS NULL"),
    insertDefaultThread: database.prepare("INSERT INTO threads(id,source_id,branch,title,created_at) VALUES(?,?,?,?,?)"),
    allThreadsWithLatest: database.prepare(`
      SELECT
        t.id AS t_id,
        t.source_id AS t_source_id,
        t.branch AS t_branch,
        t.title AS t_title,
        t.created_at AS t_created_at,
        t.settled_override AS t_settled_override,
        t.settled_at AS t_settled_at,
        t.snoozed_until AS t_snoozed_until,
        t.snoozed_at AS t_snoozed_at,
        t.last_visited_at AS t_last_visited_at,
        t.archived_at AS t_archived_at,
        ta.provider AS ta_provider,
        ta.model AS ta_model,
        lr.id AS lr_id,
        lr.status AS lr_status,
        lr.started_at AS lr_started_at,
        lr.completed_at AS lr_completed_at
      FROM threads t
      LEFT JOIN thread_agents ta ON ta.thread_id = t.id
      LEFT JOIN rounds lr ON lr.rowid = (
        SELECT r.rowid FROM rounds r WHERE r.thread_id = t.id ORDER BY r.started_at DESC LIMIT 1
      )
    `),
  };
  return state.stmts;
}
function migrate(database: DatabaseSync) {
  database.exec(`PRAGMA busy_timeout=2500; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS rounds (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, branch TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, request TEXT, attachments TEXT NOT NULL, provider TEXT, model TEXT, parent_checkpoint_id TEXT, checkpoint_id TEXT, summary TEXT, error TEXT, started_at TEXT NOT NULL, completed_at TEXT);
    CREATE TABLE IF NOT EXISTS round_events (round_id TEXT NOT NULL, seq INTEGER NOT NULL, event TEXT NOT NULL, PRIMARY KEY(round_id, seq));
    CREATE TABLE IF NOT EXISTS agent_sessions (source_id TEXT NOT NULL, branch TEXT NOT NULL, provider TEXT NOT NULL, resume_cursor TEXT NOT NULL, PRIMARY KEY(source_id, branch, provider));
    CREATE TABLE IF NOT EXISTS branch_agents (source_id TEXT NOT NULL, branch TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, PRIMARY KEY(source_id, branch));
    CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, branch TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL, settled_override TEXT, settled_at TEXT, snoozed_until TEXT, snoozed_at TEXT, last_visited_at TEXT, archived_at TEXT);
    CREATE TABLE IF NOT EXISTS thread_sessions (thread_id TEXT NOT NULL, provider TEXT NOT NULL, resume_cursor TEXT NOT NULL, PRIMARY KEY(thread_id, provider));
    CREATE TABLE IF NOT EXISTS thread_agents (thread_id TEXT PRIMARY KEY, provider TEXT NOT NULL, model TEXT NOT NULL, settings TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE IF NOT EXISTS build_grants (source_id TEXT NOT NULL, fingerprint TEXT NOT NULL, granted_at TEXT NOT NULL, PRIMARY KEY(source_id, fingerprint));
    CREATE TABLE IF NOT EXISTS queued_requests (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, request TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, settings TEXT NOT NULL, created_at TEXT NOT NULL);`);
  // Columns added after the first release of these tables.
  for (const statement of ["ALTER TABLE branch_agents ADD COLUMN settings TEXT NOT NULL DEFAULT '{}'", "ALTER TABLE rounds ADD COLUMN thread_id TEXT"]) {
    try { database.exec(statement); }
    catch (error) { if (!String(error).includes("duplicate column")) throw error; }
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_rounds_thread_started ON rounds(thread_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_rounds_source_started ON rounds(source_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_rounds_source_status ON rounds(source_id, status);
    CREATE INDEX IF NOT EXISTS idx_threads_source_archived ON threads(source_id, archived_at);
    CREATE INDEX IF NOT EXISTS idx_queued_thread_created ON queued_requests(thread_id, created_at);
  `);
  // Rounds from before threads become one thread per branch, keeping each branch's session and agent.
  const orphans = database.prepare("SELECT source_id, branch, MIN(started_at) AS created_at FROM rounds WHERE thread_id IS NULL GROUP BY source_id, branch").all();
  for (const orphan of orphans) {
    const id = randomUUID();
    const first = database.prepare("SELECT request FROM rounds WHERE source_id=? AND branch=? AND kind='request' AND request IS NOT NULL ORDER BY started_at LIMIT 1").get(orphan.source_id, orphan.branch);
    database.prepare("INSERT INTO threads(id,source_id,branch,title,created_at) VALUES(?,?,?,?,?)").run(id, orphan.source_id, orphan.branch, first ? threadTitle(String(first.request)) : "New thread", String(orphan.created_at));
    database.prepare("UPDATE rounds SET thread_id=? WHERE source_id=? AND branch=? AND thread_id IS NULL").run(id, orphan.source_id, orphan.branch);
    database.prepare("INSERT OR IGNORE INTO thread_sessions(thread_id,provider,resume_cursor) SELECT ?, provider, resume_cursor FROM agent_sessions WHERE source_id=? AND branch=?").run(id, orphan.source_id, orphan.branch);
    database.prepare("INSERT OR IGNORE INTO thread_agents(thread_id,provider,model,settings) SELECT ?, provider, model, settings FROM branch_agents WHERE source_id=? AND branch=?").run(id, orphan.source_id, orphan.branch);
  }
}

// Only the newest text can change in place. Request events are append-only, even across reloads.
type RoundRequests = { next: number; waiting: number; counts: Map<string, number> };
type ActiveRound = { requests?: RoundRequests; turn: AgentTurn | null; events: RoundEvent[]; interrupted: boolean; pendingTextSeq?: number; flushTimer?: ReturnType<typeof setTimeout> };
const active = state.active;
// Thread IDs with a round in flight. One round per thread; threads on a branch run in parallel.
const activeThreads = state.activeBranches;
state.builds ??= new Map();
const builds = state.builds;
/** Builds and saves on one branch folder run one at a time, whichever thread finished first. */
function onBranch<T>(sourceId: string, branch: string, work: () => Promise<T>): Promise<T> {
  const key = `${sourceId}:${branch}`;
  const next = (builds.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
  const tail = next.then(() => undefined, () => undefined);
  builds.set(key, tail);
  void tail.finally(() => {
    if (builds.get(key) === tail) builds.delete(key);
  });
  return next;
}
state.held ??= new Set();
// Projects a whole-project operation holds. No round starts in them until it ends.
const held = state.held;
/** Branches of a project that a round is working in right now, including one still starting. */
export function runningBranches(sourceId: string): Set<string> {
  const result = new Set<string>();
  if (!active.size && !activeThreads.size) return result;
  const rows = statements().runningBranches.iterate(
    JSON.stringify([...active.keys()]), sourceId, JSON.stringify([...activeThreads]), sourceId,
  );
  for (const row of rows) result.add(String(row.branch));
  return result;
}
/**
 * Run work on a whole project while no round can start in it and no save or build runs in
 * these branch folders. `running` names the branches a round started earlier still works in;
 * their folders belong to that round. A second hold on the same project fails with ARCH_PROJECT_BUSY.
 */
export async function holdProject<T>(sourceId: string, branches: string[], work: (running: ReadonlySet<string>) => Promise<T>): Promise<T> {
  if (held.has(sourceId)) throw new Error("ARCH_PROJECT_BUSY");
  held.add(sourceId);
  try {
    // One fixed order, so two holds can never wait on each other's branches.
    const names = [...new Set(branches)].sort();
    const next = (index: number): Promise<T> => index === names.length ? work(runningBranches(sourceId)) : onBranch(sourceId, names[index]!, () => next(index + 1));
    return await next(0);
  } finally { held.delete(sourceId); }
}
type ThreadRow = { id: string; source_id: string; branch: string; title: string };
function requireThread(sourceId: string, threadId: string): ThreadRow {
  const row = rounds().prepare("SELECT id, source_id, branch, title FROM threads WHERE id=? AND source_id=?").get(threadId, sourceId);
  if (!row) throw new Error("ARCH_ITEM_MISSING");
  return row as unknown as ThreadRow;
}
/** Approvals and questions the running round is waiting on the person for. */
export function waitingRequests(roundId: string) {
  const round = active.get(roundId);
  if (!round) return 0;
  round.requests ??= { next: 0, waiting: 0, counts: new Map() };
  const requests = round.requests;
  while (requests.next < round.events.length) {
    const event = round.events[requests.next++]!;
    if (event.type === "approval" || event.type === "question") {
      const count = requests.counts.get(event.requestId);
      // A resolution closes all occurrences of this id, including late or replayed requests.
      if (count === 0) continue;
      requests.counts.set(event.requestId, (count ?? 0) + 1);
      requests.waiting++;
    } else if (event.type === "approval-resolved" || event.type === "question-answered") {
      requests.waiting -= requests.counts.get(event.requestId) ?? 0;
      requests.counts.set(event.requestId, 0);
    }
  }
  return requests.waiting;
}
/** Agent CLIs run as child processes. Stop them before the server's own shutdown listener exits. */
function bindShutdown() {
  if (state.shutdownBound) return;
  state.shutdownBound = true;
  const stop = () => { void stopRounds(); };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.prependOnceListener(signal, stop);
}

async function sourceOf(projectId: string) {
  const project = requireProject(await localCatalog(), projectId);
  if (!project.sourceId) throw new Error("ARCH_SOURCE_REQUIRED");
  return project.sourceId;
}
async function branchLine(sourceId: string, branch: string) {
  const branches = await projectBranches(sourceId);
  const line = branches.branches.find(item => item.name === branch);
  if (!line) throw new Error("ARCH_ITEM_MISSING");
  if (line.archived) throw new Error("ARCH_RESTORE_VARIANT");
  return line;
}

/** The grant covers what a build installs and runs first, not the source an agent edits each round. */
async function buildFingerprint(directory: string) {
  const hash = createHash("sha256");
  const manifest = JSON.parse(await fs.readFile(path.join(directory, "arch.project.json"), "utf8")) as { entry?: unknown };
  hash.update(`entry:${String(manifest.entry)}\n`);
  for (const name of ["package.json", "bun.lock", "package-lock.json"]) {
    try { hash.update(`${name}:`).update(await fs.readFile(path.join(directory, name))).update("\n"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return hash.digest("hex");
}
export async function buildGrant({ data }: { data: { projectId: string; branch: string } }) {
  requireStudio();
  return { granted: await buildsGranted(data.projectId, data.branch) };
}
async function buildsGranted(projectId: string, branch: string) {
  const sourceId = await sourceOf(projectId);
  const fingerprint = await buildFingerprint((await branchLine(sourceId, branch)).directory);
  return !!rounds().prepare("SELECT 1 FROM build_grants WHERE source_id=? AND fingerprint=?").get(sourceId, fingerprint);
}
export async function grantBuilds({ data }: { data: { projectId: string; branch: string } }) {
  requireStudio();
  const sourceId = await sourceOf(data.projectId);
  const fingerprint = await buildFingerprint((await branchLine(sourceId, data.branch)).directory);
  rounds().prepare("INSERT OR IGNORE INTO build_grants(source_id,fingerprint,granted_at) VALUES(?,?,?)").run(sourceId, fingerprint, new Date().toISOString());
  return { granted: true };
}
export async function revokeBuilds({ data }: { data: { projectId: string } }) {
  requireStudio();
  rounds().prepare("DELETE FROM build_grants WHERE source_id=?").run(await sourceOf(data.projectId));
  return { granted: false };
}

const providerEnvKeys = [
  "PATH",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_GIT_BASH_PATH",
  "CODEX_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;
const providerEnvKey = () => providerEnvKeys.map(key => `${key}=${process.env[key] ?? ""}`).join("\0");
let providers: { at: number; envKey: string; value: Promise<AgentProviderStatus[]> } | undefined;
/** Statuses are cached for 30 seconds per live agent environment. Settings can ask for a fresh check. */
export async function agentProviders({ data }: { data: { refresh: boolean } }) {
  requireStudio();
  const envKey = providerEnvKey();
  if (!providers || data.refresh || providers.envKey !== envKey || Date.now() - providers.at > 30_000) {
    const { providerStatuses } = await import("@arch/agent/statuses");
    providers = { at: Date.now(), envKey, value: providerStatuses() };
    void providers.value.catch(() => { providers = undefined; });
  }
  return providers.value;
}
/** A thread keeps the provider of its first request round, so its session can resume. */
export async function threadAgent({ data }: { data: { projectId: string; threadId: string } }) {
  requireStudio();
  const sourceId = await sourceOf(data.projectId);
  requireThread(sourceId, data.threadId);
  const own = rounds().prepare("SELECT provider, model, settings FROM thread_agents WHERE thread_id=?").get(data.threadId);
  if (own) return { provider: String(own.provider) as AgentProvider, model: String(own.model), settings: JSON.parse(String(own.settings)) as Record<string, string | boolean>, locked: true };
  const recent = rounds().prepare("SELECT provider, model FROM rounds WHERE source_id=? AND kind='request' AND provider IS NOT NULL ORDER BY started_at DESC LIMIT 1").get(sourceId);
  return recent ? { provider: String(recent.provider) as AgentProvider, model: String(recent.model), settings: {}, locked: false } : null;
}

const TEXT_FLUSH_MS = 200;
function flushPendingText(roundId: string) {
  const round = active.get(roundId);
  if (!round) return;
  if (round.flushTimer !== undefined) {
    clearTimeout(round.flushTimer);
    round.flushTimer = undefined;
  }
  if (round.pendingTextSeq !== undefined) {
    const seq = round.pendingTextSeq;
    round.pendingTextSeq = undefined;
    const event = round.events[seq];
    if (event) statements().updateEvent.run(JSON.stringify(event), roundId, seq);
  }
}
function append(roundId: string, event: RoundEvent) {
  const round = active.get(roundId);
  if (!round) return;
  // Text streams arrive in small deltas. Keep one growing event per assistant item and coalesce SQLite flushes.
  const last = round.events.at(-1);
  if (event.type === "text" && last?.type === "text" && last.itemId === event.itemId) {
    last.delta += event.delta;
    round.pendingTextSeq = round.events.length - 1;
    if (round.flushTimer === undefined) {
      round.flushTimer = setTimeout(() => {
        round.flushTimer = undefined;
        flushPendingText(roundId);
      }, TEXT_FLUSH_MS);
      round.flushTimer.unref?.();
    }
    return;
  }
  flushPendingText(roundId);
  round.events.push(event);
  statements().insertEvent.run(roundId, round.events.length - 1, JSON.stringify(event));
}
function finish(roundId: string, values: { status: RoundSummary["status"]; checkpointId?: string | null; summary?: string | null; error?: string | null }) {
  flushPendingText(roundId);
  if (values.error) void recordFailure(`${values.status} round`, values.error, { round: roundId });
  statements().finishRound.run(values.status, values.checkpointId ?? null, values.summary ?? null, values.error ?? null, new Date().toISOString(), roundId);
}
async function agentTurn(roundId: string, input: Parameters<typeof import("@arch/agent").startTurn>[0], threadId: string) {
  const { startTurn } = await import("@arch/agent");
  const round = active.get(roundId)!;
  const turn = await startTurn(input);
  round.turn = turn;
  let completed: Extract<AgentEvent, { type: "completed" }> | null = null;
  for await (const event of turn.events) {
    if (event.type === "session" && input.permission !== "read-only")
      rounds().prepare("INSERT INTO thread_sessions(thread_id,provider,resume_cursor) VALUES(?,?,?) ON CONFLICT(thread_id,provider) DO UPDATE SET resume_cursor=excluded.resume_cursor").run(threadId, input.provider, event.resumeCursor);
    if (event.type === "completed") completed = event;
    append(roundId, event);
    if (event.type === "tool" && event.status === "completed") await captureImage(roundId, event.itemId, event.detail);
  }
  round.turn = null;
  return completed ?? { type: "completed" as const, status: round.interrupted ? "interrupted" as const : "failed" as const, error: round.interrupted ? null : "The agent stopped without finishing the turn.", summary: null };
}

const viewedImage = /\.(png|jpe?g|webp|gif)$/i;
/**
 * Keep a copy of each image the agent looks at, as it was at that moment. Agents reuse
 * scratch names such as p1.png for different crops, so the file on disk changes later.
 */
async function captureImage(roundId: string, itemId: string, detail: string | null) {
  if (!detail?.startsWith("Read: ")) return;
  try {
    const target = (JSON.parse(detail.slice("Read: ".length)) as { file_path?: unknown }).file_path;
    if (typeof target !== "string" || !path.isAbsolute(target) || !viewedImage.test(target)) return;
    const stat = await fs.stat(target);
    if (!stat.isFile() || stat.size > 10 * 1024 * 1024) return;
    const saved = await saveAttachment(new Uint8Array(await fs.readFile(target)));
    append(roundId, { type: "image", itemId, sha256: saved.sha256, name: path.basename(target) });
  } catch { /* A vanished or unreadable scratch file only means no preview. */ }
}
/** Serve a captured image only to the round that recorded it. */
export async function roundImage({ data }: { data: { roundId: string; sha256: string } }) {
  requireStudio();
  const recorded = statements().roundHasImage.get(data.roundId, data.sha256);
  if (!recorded) throw new Error("Unknown image");
  const bytes = await fs.readFile(path.join(studioStoreDirectory(), "blobs", "sha256", data.sha256));
  if (createHash("sha256").update(bytes).digest("hex") !== data.sha256) throw new Error("Image integrity failure");
  const type = bytes[0] === 0x89 ? "image/png" : bytes[0] === 0xff ? "image/jpeg" : bytes.subarray(0, 4).toString() === "RIFF" ? "image/webp" : "image/gif";
  return `data:${type};base64,${bytes.toString("base64")}`;
}

export function threadTitle(request: string) {
  const line = request.split("\n").map(part => part.trim()).find(Boolean) ?? "New thread";
  return line.length > 50 ? `${line.slice(0, 49).trimEnd()}…` : line;
}

type RoundStart = { projectId: string; threadId: string; kind: "request" | "critique"; request: string; provider: AgentProvider; model: string; settings: Record<string, string | boolean>; attachments: File[] };
/** One request, one agent turn, then a build and checkpoint on the same branch. */
export async function startRound({ data }: { data: RoundStart }) {
  return beginRound(requireStudio(), data);
}
/** `origin` is where the round's agent reaches Studio's MCP: the page's own, or the finished round's for a queued one. */
async function beginRound(origin: string, data: RoundStart) {
  const sourceId = await sourceOf(data.projectId);
  const thread = requireThread(sourceId, data.threadId);
  const branch = thread.branch;
  let line = await branchLine(sourceId, branch);
  if (data.kind === "request" && !(await buildsGranted(data.projectId, branch))) throw new Error("ARCH_BUILDS_REQUIRED");
  if (data.kind === "critique" && !line.headId) throw new Error("ARCH_VERSION_REQUIRED");
  const key = thread.id;
  // Checked and claimed without an await in between, so a hold never misses a starting round.
  if (held.has(sourceId)) throw new Error("ARCH_PROJECT_BUSY");
  if (activeThreads.has(key)) throw new Error("ARCH_ROUND_RUNNING");
  const owner = rounds().prepare("SELECT provider FROM thread_agents WHERE thread_id=?").get(thread.id);
  if (data.kind === "request" && owner && owner.provider !== data.provider) throw new Error("ARCH_AGENT_LOCKED");
  activeThreads.add(key);
  bindShutdown();
  try {
    const attachments: (RoundAttachment & { path: string; image: boolean })[] = [];
    for (const file of data.attachments) {
      const saved = await saveAttachment(new Uint8Array(await file.arrayBuffer()));
      attachments.push({ name: path.basename(file.name).slice(0, 260), sha256: saved.sha256, size: saved.size, mimeType: file.type || "application/octet-stream", path: saved.path, image: /^image\/(png|jpeg|webp|gif)$/.test(file.type) });
    }
    // Documents become project references so the agent reads them where it reads every other input.
    const documents = data.kind === "request" ? data.attachments.filter((_file, index) => !attachments[index]!.image) : [];
    let request = data.request;
    if (documents.length) {
      const { addReferences: add } = await import("@arch/project-tools/intake");
      const files = await Promise.all(documents.map(async file => ({ name: file.name, data: new Uint8Array(await file.arrayBuffer()) })));
      const saved = await onBranch(sourceId, branch, () => add(sourceId, branch, files));
      const added = saved.project.references.slice(-documents.length).map(reference => reference.path);
      request = `${request}\n\nAttached files, saved as project references: ${added.join(", ")}`;
      line = await branchLine(sourceId, branch);
    }
    const id = randomUUID();
    const startedAt = new Date().toISOString();
    rounds().prepare("INSERT INTO rounds(id,source_id,branch,thread_id,kind,status,request,attachments,provider,model,parent_checkpoint_id,started_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(id, sourceId, branch, thread.id, data.kind, "running", data.request, JSON.stringify(attachments.map(({ path: _, image: _image, ...attachment }) => attachment)), data.provider, data.model, line.headId, startedAt);
    // Sending wakes and un-settles the thread. The first request names it, as in T3 Code.
    rounds().prepare("UPDATE threads SET settled_override=NULL, settled_at=NULL, snoozed_until=NULL, snoozed_at=NULL, title=CASE WHEN title='New thread' AND ?=1 THEN ? ELSE title END WHERE id=?").run(data.kind === "request" && !data.request.startsWith("Continue where you stopped.") ? 1 : 0, threadTitle(data.request), thread.id);
    if (data.kind === "request")
      rounds().prepare("INSERT INTO thread_agents(thread_id,provider,model,settings) VALUES(?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET provider=excluded.provider, model=excluded.model, settings=excluded.settings").run(thread.id, data.provider, data.model, JSON.stringify(data.settings));
    active.set(id, { turn: null, events: [], interrupted: false });
    // Request rounds reach the asset catalog and furniture tools through Studio's MCP until they end.
    const mcp = data.kind === "request" ? grantRoundMcp(origin, line.directory) : null;
    void runRound({ ...data, branch, threadId: thread.id, prompt: request, id, sourceId, line, startedAt, attachments, mcpUrl: mcp?.url ?? null }).finally(() => { flushPendingText(id); mcp?.revoke(); activeThreads.delete(key); active.delete(id); void sendNextQueued(origin, data.projectId, thread.id, id); });
    return { roundId: id };
  } catch (error) { activeThreads.delete(key); throw error; }
}
async function runRound(round: { id: string; sourceId: string; threadId: string; line: Awaited<ReturnType<typeof branchLine>>; startedAt: string; attachments: (RoundAttachment & { path: string; image: boolean })[]; kind: "request" | "critique"; branch: string; request: string; prompt: string; provider: AgentProvider; model: string; settings: Record<string, string | boolean>; mcpUrl: string | null }) {
  const state = active.get(round.id)!;
  const resume = round.kind === "request" ? rounds().prepare("SELECT resume_cursor FROM thread_sessions WHERE thread_id=? AND provider=?").get(round.threadId, round.provider) : undefined;
  const sidecar = (checkpointId: string, summary: string | null) => saveRound({ schemaVersion: 1, id: round.id, projectId: round.sourceId, branch: round.branch, kind: round.kind, checkpointId, parentCheckpointId: round.line.headId, request: round.request, attachments: round.attachments.map(({ path: _, image: _image, ...attachment }) => attachment), provider: round.provider, model: round.model, summary, startedAt: round.startedAt, completedAt: new Date().toISOString() });
  // A stopped request keeps its work: the folder becomes a version without a build.
  // The branch session stays saved, so Continue resumes the same conversation.
  const stopped = async (summary: string | null) => {
    flushPendingText(round.id);
    if (round.kind !== "request") return finish(round.id, { status: "interrupted", summary });
    try {
      const saved = await onBranch(round.sourceId, round.branch, () => saveBranchCheckpoint(round.sourceId, round.branch));
      append(round.id, { type: "build", status: "skipped", error: null, checkpointId: saved.id });
      await sidecar(saved.id, summary);
      return finish(round.id, { status: "interrupted", checkpointId: saved.id, summary });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return finish(round.id, { status: "interrupted", summary, error: `Stopped before the folder was valid, so no version was saved. The edits are still in the folder. ${reason}` });
    }
  };
  try {
    // Unedited stock rules from an older Studio are replaced, so the agent reads current guidance.
    // The refresh is saved with this round's version.
    if (round.kind === "request") await refreshProjectRules(round.line.directory);
    const handEditNote = round.kind === "request" ? await handEditInstructions(round.line.directory) : "";
    let input = { provider: round.provider, model: round.model, settings: round.settings, cwd: round.line.directory, resumeCursor: resume ? String(resume.resume_cursor) : null, prompt: round.prompt, attachments: round.attachments.filter(item => item.image).map(item => ({ path: item.path, mimeType: item.mimeType, name: item.name })), instructions: round.kind === "critique" ? critiqueInstructions : roundInstructions + libraryInstructions(!!round.mcpUrl) + handEditNote, permission: round.kind === "critique" ? "read-only" as const : "full" as const, ...(round.mcpUrl && { mcpServers: { arch: { url: round.mcpUrl } } }) };
    let warned = false;
    for (let attempt = 0; ; attempt++) {
      const turn = await agentTurn(round.id, input, round.threadId);
      if (turn.status === "interrupted") return stopped(turn.summary);
      if (turn.status !== "completed") return finish(round.id, { status: turn.status, error: turn.error, summary: turn.summary });
      if (round.kind === "critique") {
        await sidecar(round.line.headId!, turn.summary);
        return finish(round.id, { status: "completed", checkpointId: round.line.headId, summary: turn.summary });
      }
      if (state.interrupted) return stopped(turn.summary);
      append(round.id, { type: "build", status: "started", error: null, checkpointId: null });
      try {
        const built = await onBranch(round.sourceId, round.branch, () => buildProjectArtifact(round.sourceId, { authorizeSourceExecution: true, branch: round.branch }));
        append(round.id, { type: "build", status: "completed", error: null, checkpointId: built.checkpoint.id });
        const warnings = warned || state.interrupted ? [] : await storeyWarnings(round.line.directory);
        if (warnings.length) {
          // One follow-up only: the version is saved, and the agent gets one turn to fix its storeys.
          warned = true;
          const cursor = rounds().prepare("SELECT resume_cursor FROM thread_sessions WHERE thread_id=? AND provider=?").get(round.threadId, round.provider);
          const followUp = `Studio built and saved your change, but the plan's storeys need attention:\n\n${warnings.map(warning => `- ${warning}`).join("\n")}\n\nFix these in source, following BUILDERS.md "Storeys and stairs". Keep the requested change.`;
          append(round.id, { type: "retry", attempt: attempt + 1, prompt: followUp, reason: "storeys" });
          input = { ...input, resumeCursor: cursor ? String(cursor.resume_cursor) : input.resumeCursor, prompt: followUp, attachments: [] };
          continue;
        }
        await sidecar(built.checkpoint.id, turn.summary);
        return finish(round.id, { status: "completed", checkpointId: built.checkpoint.id, summary: turn.summary });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Intake rounds legitimately stop before a plan exists. Keep their source as a checkpoint.
        if (message.includes("Project needs authoring")) {
          const saved = await onBranch(round.sourceId, round.branch, () => saveBranchCheckpoint(round.sourceId, round.branch));
          append(round.id, { type: "build", status: "skipped", error: null, checkpointId: saved.id });
          await sidecar(saved.id, turn.summary);
          return finish(round.id, { status: "completed", checkpointId: saved.id, summary: turn.summary });
        }
        append(round.id, { type: "build", status: "failed", error: message, checkpointId: null });
        if (attempt >= buildRetries || state.interrupted) return finish(round.id, { status: "failed", error: message, summary: turn.summary });
        const cursor = rounds().prepare("SELECT resume_cursor FROM thread_sessions WHERE thread_id=? AND provider=?").get(round.threadId, round.provider);
        const retry = `Studio's build failed after your turn:\n\n${message}\n\nFix the source so the build succeeds. Keep the requested change.`;
        append(round.id, { type: "retry", attempt: attempt + 1, prompt: retry });
        input = { ...input, resumeCursor: cursor ? String(cursor.resume_cursor) : input.resumeCursor, prompt: retry, attachments: [] };
      }
    }
  } catch (error) {
    finish(round.id, { status: "failed", error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Saves hand edits from the viewer as a new version: the library assets they use join the
 * project, then the branch builds as Build does. Never while a round works on the branch.
 */
export async function saveEdits({ data }: { data: { projectId: string; branch: string; edits: PlanEdits } }) {
  requireStudio();
  const sourceId = await sourceOf(data.projectId);
  const line = await branchLine(sourceId, data.branch);
  if (!(await buildGrant({ data: { projectId: data.projectId, branch: data.branch } })).granted) throw new Error("ARCH_BUILDS_REQUIRED");
  const running = rounds().prepare("SELECT id FROM rounds WHERE source_id=? AND branch=? AND status='running'").all(sourceId, data.branch).some(row => active.has(String(row.id)));
  if (running) throw new Error("ARCH_EDITS_BUSY");
  return onBranch(sourceId, data.branch, async () => {
    await saveHandEdits(line.directory, data.edits, libraries());
    return buildVersion({ data: { sourceId, projectId: data.projectId, branch: data.branch, authorizeSourceExecution: true } });
  });
}

/** Files join the branch between rounds, never under an agent that is editing the folder. */
export async function addReferences({ data }: { data: { projectId: string; branch: string; files: File[] } }) {
  requireStudio();
  const sourceId = await sourceOf(data.projectId);
  await branchLine(sourceId, data.branch);
  const { addReferences: add } = await import("@arch/project-tools/intake");
  const files = await Promise.all(data.files.map(async file => ({ name: file.name, data: new Uint8Array(await file.arrayBuffer()) })));
  const saved = await onBranch(sourceId, data.branch, () => add(sourceId, data.branch, files));
  return { checkpointId: saved.id };
}
/**
 * Start the next round where a stopped one left off: same agent, model and settings, same
 * session. The original request travels along in case the provider cannot resume it.
 */
export async function resumeRound({ data }: { data: { projectId: string; roundId: string } }) {
  requireStudio();
  const sourceId = await sourceOf(data.projectId);
  const row = rounds().prepare("SELECT * FROM rounds WHERE id=? AND source_id=?").get(data.roundId, sourceId);
  if (row?.kind !== "request" || row.provider === null) throw new Error("ARCH_RESUME_STOPPED");
  const previous = summary(row);
  if (previous.status !== "interrupted" && previous.status !== "failed") throw new Error("ARCH_RESUME_STOPPED");
  const agent = rounds().prepare("SELECT settings FROM thread_agents WHERE thread_id=?").get(String(row.thread_id));
  const original = previous.request?.replace(/^Continue where you stopped\.[\s\S]*?Original request:\n\n/, "") ?? "";
  const request = `Continue where you stopped. The previous round ended before it finished, and its edits are still in the folder. Pick up from there.\n\nOriginal request:\n\n${original}`;
  return startRound({ data: { projectId: data.projectId, threadId: String(row.thread_id), kind: "request", request, provider: previous.provider!, model: previous.model!, settings: agent ? JSON.parse(String(agent.settings)) as Record<string, string | boolean> : {}, attachments: [] } });
}
type QueuedRow = { id: string; thread_id: string; request: string; provider: AgentProvider; model: string; settings: string; created_at: string };
/** Follow-ups typed while the agent works. Each starts as its own request once the one before it finishes. */
export async function queuedRequests({ data }: { data: { projectId: string; threadId: string } }) {
  requireStudio();
  requireThread(await sourceOf(data.projectId), data.threadId);
  return rounds().prepare("SELECT id, request, created_at FROM queued_requests WHERE thread_id=? ORDER BY created_at").all(data.threadId)
    .map(row => ({ id: String(row.id), request: String(row.request), createdAt: String(row.created_at) }));
}
export async function queueRequest({ data }: { data: { projectId: string; threadId: string; request: string; provider: AgentProvider; model: string; settings: Record<string, string | boolean> } }) {
  requireStudio();
  requireThread(await sourceOf(data.projectId), data.threadId);
  const id = randomUUID();
  rounds().prepare("INSERT INTO queued_requests(id,thread_id,request,provider,model,settings,created_at) VALUES(?,?,?,?,?,?,?)").run(id, data.threadId, data.request, data.provider, data.model, JSON.stringify(data.settings), new Date().toISOString());
  return { id };
}
export async function cancelQueuedRequest({ data }: { data: { projectId: string; threadId: string; id: string } }) {
  requireStudio();
  requireThread(await sourceOf(data.projectId), data.threadId);
  rounds().prepare("DELETE FROM queued_requests WHERE id=? AND thread_id=?").run(data.id, data.threadId);
  return { cancelled: true };
}
/** Sends a queued follow-up now, for when the round before it stopped or failed. */
export async function sendQueuedRequest({ data }: { data: { projectId: string; threadId: string; id: string } }) {
  const origin = requireStudio();
  requireThread(await sourceOf(data.projectId), data.threadId);
  const row = rounds().prepare("SELECT * FROM queued_requests WHERE id=? AND thread_id=?").get(data.id, data.threadId) as QueuedRow | undefined;
  if (!row) throw new Error("ARCH_ITEM_MISSING");
  return startQueued(origin, data.projectId, row);
}
async function startQueued(origin: string, projectId: string, row: QueuedRow) {
  const started = await beginRound(origin, { projectId, threadId: row.thread_id, kind: "request", request: row.request, provider: row.provider, model: row.model, settings: JSON.parse(row.settings) as Record<string, string | boolean>, attachments: [] });
  rounds().prepare("DELETE FROM queued_requests WHERE id=?").run(row.id);
  return started;
}
/** Only a round that finished well moves the queue. After a stop or failure the person decides. */
async function sendNextQueued(origin: string, projectId: string, threadId: string, finishedRound: string) {
  const status = rounds().prepare("SELECT status FROM rounds WHERE id=?").get(finishedRound)?.status;
  if (status !== "completed") return;
  const next = rounds().prepare("SELECT * FROM queued_requests WHERE thread_id=? ORDER BY created_at LIMIT 1").get(threadId) as QueuedRow | undefined;
  if (!next) return;
  // A revoked build grant or a busy project leaves it queued, where Send now asks again.
  try { await startQueued(origin, projectId, next); }
  catch (error) { void recordFailure("queued request", error instanceof Error ? error.message : String(error), { round: finishedRound }); }
}
export async function interruptRound({ data }: { data: { roundId: string } }) {
  requireStudio();
  const round = active.get(data.roundId);
  if (!round) throw new Error("ARCH_ROUND_STOPPED");
  round.interrupted = true;
  await round.turn?.interrupt();
  return { interrupted: true };
}
export async function answerApproval({ data }: { data: { roundId: string; requestId: string; decision: "accept" | "decline" } }) {
  requireStudio();
  const round = active.get(data.roundId);
  if (!round?.turn) throw new Error("ARCH_NO_APPROVAL");
  await round.turn.respond(data.requestId, data.decision);
  return { answered: true };
}
/**
 * Adds the person's message to the agent's running turn. Between turns, while Studio builds,
 * there is nothing to steer and the caller queues the message instead.
 */
export async function steerRound({ data }: { data: { roundId: string; request: string } }) {
  requireStudio();
  const round = active.get(data.roundId);
  if (!round?.turn) throw new Error("ARCH_STEER_UNAVAILABLE");
  try { await round.turn.steer(data.request); }
  catch { throw new Error("ARCH_STEER_UNAVAILABLE"); }
  append(data.roundId, { type: "steer", text: data.request });
  return { steered: true };
}
export async function answerQuestion({ data }: { data: { roundId: string; requestId: string; answers: Record<string, string> } }) {
  requireStudio();
  const round = active.get(data.roundId);
  if (!round?.turn) throw new Error("ARCH_NO_QUESTION");
  await round.turn.answer(data.requestId, data.answers);
  return { answered: true };
}

export function summary(row: Record<string, unknown>): RoundSummary {
  const running = active.has(String(row.id));
  // A round left running by a stopped Studio can never finish.
  const status = row.status === "running" && !running ? "interrupted" : String(row.status) as RoundSummary["status"];
  return { id: String(row.id), branch: String(row.branch), threadId: row.thread_id === null || row.thread_id === undefined ? null : String(row.thread_id), kind: String(row.kind) as RoundSummary["kind"], status, request: row.request === null ? null : String(row.request), attachments: JSON.parse(String(row.attachments)) as RoundAttachment[], provider: row.provider === null ? null : String(row.provider) as AgentProvider, model: row.model === null ? null : String(row.model), parentCheckpointId: row.parent_checkpoint_id === null ? null : String(row.parent_checkpoint_id), checkpointId: row.checkpoint_id === null ? null : String(row.checkpoint_id), summary: row.summary === null ? null : String(row.summary), error: row.error === null ? null : String(row.error), startedAt: String(row.started_at), completedAt: row.completed_at === null ? null : String(row.completed_at) };
}
export type RoundTimelineResponse =
  | { unchanged: true; revision: string }
  | { unchanged: false; revision: string; rounds: RoundSummary[] };
export async function roundTimeline({ data }: { data: { projectId: string; revision?: string } }): Promise<RoundTimelineResponse> {
  requireStudio();
  const sourceId = await sourceOf(data.projectId);
  const stmts = statements();
  const local = stmts.roundsBySource.all(sourceId).map(summary);
  // Imported or exported rounds exist only as sidecars on this machine.
  const { projectRounds } = await import("@arch/project-tools");
  const known = new Set(local.map(round => round.id));
  const rawImported = await projectRounds(sourceId, { excludeIds: known });
  let items = local;
  if (rawImported.length) {
    // They join the oldest thread on their branch.
    const threadCache = new Map<string, string | null>();
    const threadFor = (branch: string): string | null => {
      if (threadCache.has(branch)) return threadCache.get(branch)!;
      const found = stmts.oldestBranchThread.get(sourceId, branch)?.id;
      const threadId = found === undefined ? null : String(found);
      threadCache.set(branch, threadId);
      return threadId;
    };
    const imported = rawImported.map(round => ({ ...round, threadId: threadFor(round.branch), status: "completed" as const, error: null }));
    items = [...local, ...imported].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }
  const revision = createHash("sha256").update(JSON.stringify(items)).digest("hex");
  if (data.revision && data.revision === revision) return { unchanged: true, revision };
  return { unchanged: false, revision, rounds: items };
}
export async function roundActivity({ data }: { data: { roundId: string; after: number } }): Promise<RoundActivity> {
  requireStudio();
  const stmts = statements();
  const row = stmts.roundById.get(data.roundId);
  if (!row) throw new Error("ARCH_ITEM_MISSING");
  const live = active.get(data.roundId);
  if (live) {
    const events = live.events.slice(data.after).map(event => event.type === "text" ? { ...event } : event);
    return { round: summary(row), from: data.after, events };
  }
  const events = stmts.eventsAfter.all(data.roundId, data.after).map(item => JSON.parse(String(item.event)) as RoundEvent);
  return { round: summary(row), from: data.after, events };
}
/** All persisted events for every settled local round in one thread, fetched in a single query. */
export async function threadActivities({ data }: { data: { projectId: string; threadId: string } }): Promise<Record<string, RoundEvent[]>> {
  requireStudio();
  const sourceId = await sourceOf(data.projectId);
  requireThread(sourceId, data.threadId);
  const result: Record<string, RoundEvent[]> = {};
  // Filter before joining event payloads. A stale "running" row after a restart is history.
  const rows = statements().threadEvents.iterate(sourceId, data.threadId, JSON.stringify([...active.keys()]));
  for (const row of rows) {
    const roundId = String(row.round_id);
    let events = result[roundId];
    if (!events) {
      events = [];
      result[roundId] = events;
    }
    if (row.event !== null && row.event !== undefined) {
      events.push(JSON.parse(String(row.event)) as RoundEvent);
    }
  }
  return result;
}

export async function stopRounds() {
  for (const [roundId, round] of active) {
    round.interrupted = true;
    flushPendingText(roundId);
  }
  const { stopAgents } = await import("@arch/agent");
  await stopAgents();
}

export type ThreadListResponse =
  | { unchanged: true; revision: string }
  | { unchanged: false; revision: string; threads: StudioThread[] };
/** Every thread in every project, with what the sidebar needs to group and label it. */
export async function threadList({ data }: { data?: { revision?: string } } = {}): Promise<ThreadListResponse> {
  requireStudio();
  const [catalog, branchesByProject] = await Promise.all([
    localCatalog(),
    allProjectBranches({ skipInvalid: true }),
  ]);
  const clientsById = new Map(catalog.clients.map(client => [client.id, client]));
  const stmts = statements();
  const activeSourceIds = new Set(stmts.activeSources.all().map(row => String(row.source_id)));
  const validProjects: Array<{ project: typeof catalog.projects[number]; lines: NonNullable<ReturnType<typeof branchesByProject.get>> }> = [];
  for (const project of catalog.projects) {
    if (!project.sourceId) continue;
    const lines = branchesByProject.get(project.sourceId);
    if (!lines) continue;
    validProjects.push({ project, lines });
    // Each project keeps at least one thread on its primary branch.
    if (!activeSourceIds.has(project.sourceId)) {
      stmts.insertDefaultThread.run(randomUUID(), project.sourceId, lines.primary, "New thread", project.createdAt);
      activeSourceIds.add(project.sourceId);
    }
  }
  const result: StudioThread[] = [];
  if (validProjects.length) {
    // Archived threads come along so the sidebar can restore them.
    const rowsBySource = new Map<string, Record<string, unknown>[]>();
    for (const row of stmts.allThreadsWithLatest.all()) {
      const sourceId = String(row.t_source_id);
      let list = rowsBySource.get(sourceId);
      if (!list) {
        list = [];
        rowsBySource.set(sourceId, list);
      }
      list.push(row);
    }
    const text = (value: unknown) => value === null || value === undefined ? null : String(value);
    for (const { project, lines } of validProjects) {
      const client = clientsById.get(project.clientId);
      const branchByName = new Map(lines.branches.map(item => [item.name, item]));
      const rows = rowsBySource.get(project.sourceId!) ?? [];
      for (const row of rows) {
        const id = String(row.t_id);
        const branch = String(row.t_branch);
        const line = branchByName.get(branch);
        const lrId = text(row.lr_id);
        const rawStatus = text(row.lr_status);
        const effectiveStatus = lrId && rawStatus === "running" && !active.has(lrId) ? "interrupted" : rawStatus;
        const isRunning = lrId !== null && effectiveStatus === "running";
        const latestStartedAt = text(row.lr_started_at);
        const latestCompletedAt = text(row.lr_completed_at);
        result.push({
          id, projectId: project.id, projectName: project.name, clientId: project.clientId, clientName: client?.name ?? project.clientId,
          branch, branchMissing: !line || line.archived, primary: lines.primary === branch, headId: line?.headId ?? null,
          title: String(row.t_title), createdAt: String(row.t_created_at),
          status: isRunning ? (waitingRequests(lrId) ? "waiting" : "working") : effectiveStatus === "failed" ? "failed" : "ready",
          workingSince: isRunning ? latestStartedAt : null, latestRequestAt: latestStartedAt, latestCompletedAt,
          provider: row.ta_provider === null || row.ta_provider === undefined ? null : String(row.ta_provider) as AgentProvider,
          model: text(row.ta_model),
          settledOverride: text(row.t_settled_override) as StudioThread["settledOverride"], settledAt: text(row.t_settled_at),
          snoozedUntil: text(row.t_snoozed_until), snoozedAt: text(row.t_snoozed_at), lastVisitedAt: text(row.t_last_visited_at), archivedAt: text(row.t_archived_at),
        });
      }
    }
  }
  const revision = createHash("sha256").update(JSON.stringify(result)).digest("hex");
  if (data?.revision && data.revision === revision) return { unchanged: true, revision };
  return { unchanged: false, revision, threads: result };
}
/** A new thread works on an existing branch folder, or forks a new branch from a saved version. */
export async function createThread({ data }: { data: { projectId: string; branch?: string; fromCheckpoint?: string } }) {
  requireStudio();
  const sourceId = await sourceOf(data.projectId);
  const lines = await projectBranches(sourceId);
  let branch = data.branch ?? lines.primary;
  if (data.fromCheckpoint) {
    // Variants get readable names: variant-2, variant-3, …
    const taken = new Set(lines.branches.map(item => item.name));
    let number = 2;
    while (taken.has(`variant-${number}`)) number++;
    const created = await createBranch(sourceId, { name: `variant-${number}`, from: data.fromCheckpoint });
    branch = created.name;
  } else await branchLine(sourceId, branch);
  const id = randomUUID();
  rounds().prepare("INSERT INTO threads(id,source_id,branch,title,created_at,last_visited_at) VALUES(?,?,?,?,?,?)").run(id, sourceId, branch, "New thread", new Date().toISOString(), new Date().toISOString());
  return { threadId: id, branch };
}
export type ThreadAction = { kind: "rename"; title: string } | { kind: "settle" } | { kind: "unsettle" } | { kind: "snooze"; until: string } | { kind: "unsnooze" } | { kind: "visit" } | { kind: "unread" } | { kind: "archive" } | { kind: "unarchive" };
export async function updateThread({ data }: { data: { projectId: string; threadId: string; action: ThreadAction } }) {
  requireStudio();
  requireThread(await sourceOf(data.projectId), data.threadId);
  const now = new Date().toISOString();
  const action = data.action;
  const run = (sql: string, ...values: (string | null)[]) => rounds().prepare(sql).run(...values, data.threadId);
  if (action.kind === "rename") run("UPDATE threads SET title=? WHERE id=?", action.title);
  else if (action.kind === "settle") run("UPDATE threads SET settled_override='settled', settled_at=?, snoozed_until=NULL, snoozed_at=NULL WHERE id=?", now);
  else if (action.kind === "unsettle") run("UPDATE threads SET settled_override='active', settled_at=NULL WHERE id=?");
  else if (action.kind === "snooze") run("UPDATE threads SET snoozed_until=?, snoozed_at=? WHERE id=?", action.until, now);
  else if (action.kind === "unsnooze") run("UPDATE threads SET snoozed_until=NULL, snoozed_at=NULL WHERE id=?");
  else if (action.kind === "visit") run("UPDATE threads SET last_visited_at=? WHERE id=?", now);
  // Unread means the latest completion is newer than the last visit.
  else if (action.kind === "unread") run("UPDATE threads SET last_visited_at='1970-01-01T00:00:00.000Z' WHERE id=?");
  else if (action.kind === "unarchive") run("UPDATE threads SET archived_at=NULL WHERE id=?");
  else {
    if (activeThreads.has(data.threadId)) throw new Error("ARCH_STOP_TO_ARCHIVE");
    run("UPDATE threads SET archived_at=? WHERE id=?", now);
  }
  return { updated: true };
}
