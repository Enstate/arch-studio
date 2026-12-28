import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { executablePath, launchablePath } from "./executable.ts";

export { executablePath, launchablePath };

export const SpawnExecutableResolution = Context.Reference<typeof executablePath>(
  "arch/agent/ExecutableResolution",
  { defaultValue: () => executablePath },
);

export const resolveSpawnCommand = (
  command: string,
  args: ReadonlyArray<string>,
  options: { env?: NodeJS.ProcessEnv; extendEnv?: boolean } = {},
) => Effect.sync(() => {
  const resolved = launchablePath(command, process.platform, options.env ?? process.env);
  // Native binaries and JavaScript entry points can be spawned without a shell.
  // Reject Windows shell launchers instead of interpolating agent input into cmd.exe.
  if (resolved && !resolved.executable)
    throw new Error(`Use a native executable for ${command}. Shell launchers are unsupported.`);
  return { command: resolved?.executable ?? command, args: [...args], shell: false };
});
