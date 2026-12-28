import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSetup } from "./update-state";

const { createAgentSetup, signInUrl } = createRequire(import.meta.url)("./agent-setup.cjs");

test("a sign-in page belongs to the selected provider", () => {
  expect(signInUrl("https://auth.openai.com/authorize", "claude")).toBeNull();
  expect(signInUrl("https://claude.ai/oauth/authorize", "codex")).toBeNull();
  expect(signInUrl("https://auth.openai.com:8080/authorize", "codex")).toBeNull();
});

test.skipIf(process.platform === "win32")("Codex waits for the browser, Claude accepts a code, and only one login runs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "studio-login-"));
  const opened: string[] = [];
  const progress: AgentSetup[] = [];
  const browser = Promise.withResolvers<void>();
  const code = Promise.withResolvers<void>();
  const setup = createAgentSetup({
    environment: async () => ({ PATH: directory }),
    openExternal: (url: string) => opened.push(url),
    publish: (state: AgentSetup) => {
      progress.push(state);
      if (state.status === "waiting-for-browser") browser.resolve();
      if (state.status === "waiting-for-code") code.resolve();
    },
  });
  try {
    await writeFile(join(directory, "codex"), `#!/bin/sh
[ "$*" = "login" ] || exit 1
echo 'https://auth.openai.com/authorize?state=private'
read -r ignored
`, {mode: 0o755});
    await writeFile(join(directory, "claude"), `#!/bin/sh
[ "$*" = "auth login --claudeai" ] || exit 1
echo 'https://claude.ai/oauth/authorize'
read -r code
[ "$code" = "test-code" ]
`, {mode: 0o755});
    const login = setup.signIn("codex");
    expect((await setup.signIn("claude")).provider).toBe("codex");
    await browser.promise;
    setup.openSignInPage();
    expect(opened).toEqual(["https://auth.openai.com/authorize?state=private"]);
    expect(setup.submitCode("test-code").status).toBe("waiting-for-browser");
    await setup.cancelSignIn();
    expect((await login).status).toBe("idle");
    const subscription = setup.signIn("claude");
    await code.promise;
    await setup.submitCode("test-code");
    expect((await subscription).status).toBe("signed-in");
    expect(JSON.stringify(progress)).not.toMatch(/private|test-code|https:/);
  } finally {
    setup.dispose();
    await rm(directory, {recursive: true, force: true});
  }
});

test.skipIf(process.platform === "win32")("Codex standalone install needs no npm and checks the resulting executable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "studio-install-"));
  const setup = createAgentSetup({
    environment: async () => ({ PATH: directory, HOME: directory }),
    publish: () => {},
  });
  try {
    await symlink("/bin/sh", join(directory, "sh"));
    const download = (script: string) => writeFile(join(directory, "curl"), `#!/bin/sh
[ "$*" = "-fsSL https://chatgpt.com/codex/install.sh" ] || exit 2
${script}
`, {mode: 0o755});
    await download("exit 22");
    expect((await setup.install("codex")).status).toBe("install-failed");
    await download("echo 'exit 0'");
    expect((await setup.install("codex")).status).toBe("install-failed");
    await download(`echo '/bin/ln -s /bin/sh "$HOME/codex"'`);
    expect((await setup.install("codex")).status).toBe("installed");
  } finally {
    setup.dispose();
    await rm(directory, {recursive: true, force: true});
  }
});

test("cancelling before the shell environment resolves prevents login", async () => {
  const pending = Promise.withResolvers<{PATH: string}>();
  const setup = createAgentSetup({ environment: () => pending.promise, publish: () => {} });
  const login = setup.signIn("codex");
  setup.cancelSignIn();
  pending.resolve({PATH: ""});
  expect((await login).status).toBe("idle");
  setup.dispose();
});
