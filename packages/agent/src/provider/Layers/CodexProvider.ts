import type { ServerNotificationMethod } from "../../codex-app-server/rpc.ts";
import type { V1InitializeParams } from "../../codex-app-server/schema.ts";
export function buildCodexInitializeParams(): V1InitializeParams {
  return {
    clientInfo: { name: "arch_studio", title: "Arch Studio", version: "0.1.0" },
    capabilities: {
      experimentalApi: true,
      // TurnEvents consumes assistant text and tool lifecycle events, never these streams.
      optOutNotificationMethods: [
        "turn/diff/updated",
        "item/commandExecution/outputDelta",
        "item/fileChange/outputDelta",
        "item/fileChange/patchUpdated",
        "item/reasoning/summaryTextDelta",
        "item/reasoning/textDelta",
        "item/plan/delta",
      ] satisfies ServerNotificationMethod[],
    },
  };
}
