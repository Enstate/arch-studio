import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import { makeInMemoryStdio } from "../src/codex-app-server/_internal/stdio.ts";
import { make } from "../src/codex-app-server/client.ts";
import { makeCodexAppServerPatchedProtocol } from "../src/codex-app-server/protocol.ts";
import { ThreadId } from "../src/contracts/index.ts";
import { buildCodexInitializeParams } from "../src/provider/Layers/CodexProvider.ts";
import { openCodexThread } from "../src/provider/Layers/CodexSessionRuntime.ts";

test("Codex requests only session metadata on resume and keeps the round's instructions", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { stdio, output } = yield* makeInMemoryStdio();
    const client = yield* make(stdio);
    const open = (resumeThreadId?: string) => openCodexThread({
      client, threadId: ThreadId.make("local"), runtimeMode: "approval-required",
      cwd: "/project", requestedModel: undefined, serviceTier: undefined,
      resumeThreadId, instructions: "Inspect the model.",
    });
    yield* open().pipe(Effect.forkScoped);
    const start = JSON.parse(yield* Queue.take(output));
    expect(start.method).toBe("thread/start");
    expect(start.params).not.toHaveProperty("excludeTurns");
    yield* open("native").pipe(Effect.forkScoped);
    const resume = JSON.parse(yield* Queue.take(output));
    expect(resume.method).toBe("thread/resume");
    expect(resume.params).toMatchObject({
      threadId: "native", excludeTurns: true, developerInstructions: "Inspect the model.", sandbox: "read-only",
    });
    yield* client.request("initialize", buildCodexInitializeParams()).pipe(Effect.forkScoped);
    const { params } = JSON.parse(yield* Queue.take(output));
    expect(params.capabilities.optOutNotificationMethods.toSorted()).toEqual([
      "item/commandExecution/outputDelta",
      "item/fileChange/outputDelta",
      "item/fileChange/patchUpdated",
      "item/plan/delta",
      "item/reasoning/summaryTextDelta",
      "item/reasoning/textDelta",
      "turn/diff/updated",
    ]);
  })));
});

test("Codex routes split UTF-8 frames in order and fails pending requests on malformed JSON", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { stdio, input, output } = yield* makeInMemoryStdio();
    const seen: string[] = [];
    const transport = yield* makeCodexAppServerPatchedProtocol({
      stdio, onNotification: ({ method }) => Effect.sync(() => { seen.push(method); }),
    });
    const frames = new TextEncoder().encode('{"method":"一"}\n{"method":"two"}\ninvalid\n');
    yield* Queue.take(output).pipe(Effect.andThen(Queue.offer(input, frames.slice(0, 12))),
      Effect.andThen(Queue.offer(input, frames.slice(12))), Effect.forkScoped);
    const error = yield* Effect.flip(transport.request("test"));
    expect(error._tag).toBe("CodexAppServerProtocolParseError");
    expect(seen).toEqual(["一", "two"]);
  })));
});
