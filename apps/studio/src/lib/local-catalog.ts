import { promises as fs } from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { listProjects, studioStoreDirectory } from "@arch/project-tools";
import { z } from "zod";
import type { StudioCatalog, StudioProjectSummary } from "./model";

const schema = z.object({ clients: z.array(z.object({ id: z.string(), name: z.string() })), projects: z.array(z.object({ id: z.string(), clientId: z.string(), name: z.string(), sourceId: z.string().nullable(), createdAt: z.string() })) });

type CatalogDatabase = {
  file: string;
  database: DatabaseSync;
  selectCatalog: StatementSync;
  upsertCatalog: StatementSync;
  lastRaw?: string;
  lastParsed?: StudioCatalog;
};

let currentDb: CatalogDatabase | undefined;
let opening: { file: string; promise: Promise<CatalogDatabase> } | undefined;
let pending: Promise<unknown> = Promise.resolve();
let activeWriters = 0;
let completedWriters = 0;

function cloneCatalog(catalog: StudioCatalog): StudioCatalog {
  return {
    clients: catalog.clients.map(client => ({ ...client })),
    projects: catalog.projects.map(project => ({ ...project })),
  };
}

function readStoredCatalog(handle: CatalogDatabase): StudioCatalog {
  const stored = handle.selectCatalog.get();
  if (!stored) return { clients: [], projects: [] };
  const raw = String(stored.json);
  if (handle.lastRaw === raw && handle.lastParsed) return cloneCatalog(handle.lastParsed);
  const parsed = schema.parse(JSON.parse(raw));
  handle.lastRaw = raw;
  handle.lastParsed = parsed;
  return cloneCatalog(parsed);
}

async function openCatalogDatabase(fromWriter = false): Promise<CatalogDatabase> {
  while (true) {
    const directory = path.join(studioStoreDirectory(), "studio");
    const file = path.join(directory, "catalog.sqlite");
    if (currentDb && currentDb.file === file) return currentDb;
    if (opening) {
      if (opening.file === file) return opening.promise;
      await opening.promise.catch(() => {});
      continue;
    }
    if (!fromWriter && activeWriters > 0) {
      // Wait for in-flight writes before closing the previous store's connection on ARCH_HOME switch.
      while (activeWriters > 0) await pending;
      continue;
    }
    const promise = (async () => {
      if (currentDb && currentDb.file !== file) {
        const previousDb = currentDb;
        currentDb = undefined;
        try { previousDb.database.close(); } catch {}
      }
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const database = new DatabaseSync(file);
      await fs.chmod(file, 0o600);
      database.exec("PRAGMA busy_timeout=2500; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; CREATE TABLE IF NOT EXISTS catalog (id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL)");
      const handle: CatalogDatabase = {
        file,
        database,
        selectCatalog: database.prepare("SELECT json FROM catalog WHERE id=1"),
        upsertCatalog: database.prepare("INSERT INTO catalog(id,json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json"),
      };
      currentDb = handle;
      return handle;
    })().finally(() => {
      if (opening?.promise === promise) opening = undefined;
    });
    opening = { file, promise };
    return promise;
  }
}

function syncSources(catalog: StudioCatalog, sources: Awaited<ReturnType<typeof listProjects>>): boolean {
  const projectsBySource = new Map<string, StudioProjectSummary>();
  for (const project of catalog.projects) {
    if (project.sourceId) projectsBySource.set(project.sourceId, project);
  }
  const clientIds = new Set(catalog.clients.map(client => client.id));
  let changed = false;
  for (const source of sources) {
    const bound = projectsBySource.get(source.manifest.id);
    // A changed source identity affects its project, never the other clients
    // and projects in this catalog. Details/build validate the binding again.
    if (bound && bound.clientId !== source.manifest.client.id) continue;
    // The stable key owns the relationship. Display names can change locally.
    if (!clientIds.has(source.manifest.client.id)) {
      catalog.clients.push(source.manifest.client);
      clientIds.add(source.manifest.client.id);
      changed = true;
    }
    if (!bound) {
      const added: StudioProjectSummary = {
        id: `source:${source.manifest.id}`,
        clientId: source.manifest.client.id,
        name: source.manifest.name,
        sourceId: source.manifest.id,
        createdAt: source.updatedAt,
      };
      catalog.projects.push(added);
      projectsBySource.set(source.manifest.id, added);
      changed = true;
    }
  }
  return changed;
}

export function changeCatalog<T>(change: (catalog: StudioCatalog) => Promise<T> | T): Promise<T> {
  activeWriters++;
  const operation = pending
    .then(async () => {
      // SQLite owns cross-process locking and releases it after a crash. The local
      // queue keeps asynchronous changes on this process in transaction order.
      const handle = await openCatalogDatabase(true);
      handle.database.exec("BEGIN IMMEDIATE");
      try {
        const catalog = readStoredCatalog(handle);
        const result = await change(catalog);
        const serialized = JSON.stringify(catalog);
        handle.upsertCatalog.run(serialized);
        handle.database.exec("COMMIT");
        handle.lastRaw = serialized;
        handle.lastParsed = cloneCatalog(catalog);
        return result;
      } catch (error) {
        try { handle.database.exec("ROLLBACK"); } catch {}
        throw error;
      }
    })
    .finally(() => {
      activeWriters--;
      completedWriters++;
    });
  pending = operation.catch(() => {});
  return operation;
}

export async function localCatalog(): Promise<StudioCatalog> {
  while (true) {
    // Never read a torn snapshot while a catalog mutation (e.g. assignClient/createProject) is in flight.
    while (activeWriters > 0) await pending;
    const writerEpoch = completedWriters;
    const [handle, sources] = await Promise.all([openCatalogDatabase(), listProjects()]);
    if (activeWriters > 0 || completedWriters !== writerEpoch || currentDb !== handle) continue;
    const catalog = readStoredCatalog(handle);
    if (!syncSources(catalog, sources)) return catalog;
    return changeCatalog(async current => {
      const latestSources = await listProjects();
      syncSources(current, latestSources);
      return current;
    });
  }
}

export function requireProject(catalog: StudioCatalog, projectId: string): StudioProjectSummary {
  const project = catalog.projects.find(project => project.id === projectId);
  if (!project) throw new Error("Unknown local Studio project.");
  return project;
}
