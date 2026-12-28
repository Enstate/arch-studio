import { expect, test } from "bun:test";
import type { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServerEntry } from "@tanstack/react-start/server";
import { studioSessionHeader } from "./browser-session";
import { changeCatalog } from "./local-catalog";
import { session } from "./local-session";
import type { RoundEvent } from "./model";
import { rounds, runningBranches, threadActivities, waitingRequests } from "./rounds.server";

const { archStudioRounds: state } = globalThis as typeof globalThis & {
  archStudioRounds: {
    active: Map<string, { turn: null; events: RoundEvent[]; interrupted: boolean }>;
    activeBranches: Set<string>;
    database?: DatabaseSync;
    schema?: number;
    stmts?: unknown;
  };
};

test("live requests advance once and late or duplicate events stay resolved", () => {
  const { active } = state;
  const approval = { type: "approval", requestId: "a", title: "Read", detail: null, kind: "file-read" } as const;
  const events: RoundEvent[] = [approval, approval, { type: "question", requestId: "q", questions: [] }];
  let firstEventReads = 0;
  Object.defineProperty(events, 0, { get() { firstEventReads++; return approval; } });
  active.set("waiting", { turn: null, events, interrupted: false });
  try {
    expect(waitingRequests("waiting")).toBe(3);
    expect(waitingRequests("waiting")).toBe(3);
    events.push({ type: "approval-resolved", requestId: "a", decision: "accept" }, approval);
    expect(waitingRequests("waiting")).toBe(1);
    events.push({ type: "question-answered", requestId: "q", answers: {} });
    expect(waitingRequests("waiting")).toBe(0);
    expect(firstEventReads).toBe(1);
  } finally {
    active.delete("waiting");
  }
});

test("thread history keeps orphaned and empty rounds while branch holds include pending starts", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "arch-rounds-"));
  const prior = { home: process.env.ARCH_HOME, token: process.env.ARCH_STUDIO_BOOTSTRAP };
  process.env.ARCH_HOME = home;
  const token = randomBytes(32).toString("hex");
  process.env.ARCH_STUDIO_BOOTSTRAP = token;
  try {
    await changeCatalog(async catalog => {
      catalog.projects.push({ id: "project", clientId: "client", sourceId: "source", name: "Test", createdAt: "now" });
    });
    const db = rounds();
    const thread = db.prepare("INSERT INTO threads(id,source_id,branch,title,created_at) VALUES(?,?,?,'test','now')");
    thread.run("current", "source", "main");
    thread.run("starting", "source", "variant");
    thread.run("other", "elsewhere", "unrelated");
    state.activeBranches.add("starting");
    state.activeBranches.add("other");
    state.active.set("live", { turn: null, events: [], interrupted: false });
    const insert = db.prepare("INSERT INTO rounds(id,source_id,thread_id,branch,kind,status,attachments,started_at) VALUES(?,'source','current',?,'request',?,'[]','now')");
    insert.run("live", "main", "running");
    insert.run("orphan", "old", "running");
    insert.run("empty", "main", "failed");
    const event = db.prepare("INSERT INTO round_events VALUES(?,?,?)");
    const line = (text: string) => ({ type: "steer", text });
    event.run("live", 0, JSON.stringify(line("in progress")));
    event.run("orphan", 1, JSON.stringify(line("second")));
    event.run("orphan", 0, JSON.stringify(line("first")));
    expect(runningBranches("source")).toEqual(new Set(["main", "variant"]));

    const url = "http://127.0.0.1/";
    const bootstrap = createServerEntry({ fetch: async () => Response.json(await session({ token })) });
    const { secret } = await (await bootstrap.fetch(new Request(url))).json();
    const history = createServerEntry({ fetch: async () =>
      Response.json(await threadActivities({ data: { projectId: "project", threadId: "current" } })) });
    const read = async () => (await history.fetch(new Request(url, { headers: { [studioSessionHeader]: secret } }))).json();
    const settled = { empty: [], orphan: [line("first"), line("second")] };
    expect(await read()).toEqual(settled);
    state.active.delete("live");
    expect(await read()).toEqual({ ...settled, live: [line("in progress")] });
  } finally {
    state.active.delete("live");
    state.activeBranches.delete("starting");
    state.activeBranches.delete("other");
    state.database?.close();
    delete state.database;
    delete state.schema;
    delete state.stmts;
    if (prior.home === undefined) delete process.env.ARCH_HOME; else process.env.ARCH_HOME = prior.home;
    if (prior.token === undefined) delete process.env.ARCH_STUDIO_BOOTSTRAP; else process.env.ARCH_STUDIO_BOOTSTRAP = prior.token;
    await rm(home, { recursive: true, force: true });
  }
});
