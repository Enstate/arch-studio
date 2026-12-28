import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

const shellEnvModule = createRequire(import.meta.url)("./shell-env.cjs");
const {
  AGENT_KEYS,
  SHELL_KEYS,
  applyServerEnvMessage,
  attachParentEnvPipe,
  cacheableShellEnvironment,
  createShellEnvironment,
  hasProxyCredentials,
  markedShellEnvironment,
  probeInteractiveLoginShell,
  serverEnvDelta,
  shellProbeScript,
} = shellEnvModule;

const isPosix = process.platform !== "win32";
const interactiveShell = ["/bin/zsh", "/usr/bin/zsh", "/bin/bash"].find(shell => existsSync(shell)) ?? "/bin/bash";
const isZshShell = path.basename(interactiveShell) === "zsh";

async function writeInteractiveRc(homeDir: string, zdotdir: string, lines: string[]) {
  const script = `${lines.join("\n")}\n`;
  if (isZshShell) {
    await Bun.write(path.join(zdotdir, ".zshrc"), script);
  } else {
    // Interactive login bash reads ~/.bash_profile (which commonly sources ~/.bashrc).
    await Bun.write(path.join(homeDir, ".bashrc"), script);
    await Bun.write(path.join(homeDir, ".bash_profile"), '[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"\n');
  }
}

async function withTempDir(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "arch-shell-env-test-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function waitForFile(filePath: string, timeoutMs = 2000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = (await readFile(filePath, "utf8")).trim();
      if (content) return content;
    } catch {}
    await Bun.sleep(15);
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("markedShellEnvironment uses random markers, ignores banners, and discards newlines or NUL bytes", () => {
  const nonce = "0123456789abcdef";
  const script = shellProbeScript(nonce);
  expect(script).toContain(`echo __ARCH_${nonce}_PATH_START__; printenv PATH; echo __ARCH_${nonce}_PATH_END__`);
  expect(script).toContain(`echo __ARCH_${nonce}_CLAUDE_CONFIG_DIR_START__`);
  expect(script).not.toContain("ANTHROPIC_API_KEY");
  expect(script).not.toContain("OPENAI_API_KEY");

  const stdout = [
    "Welcome banner",
    "HTTPS_PROXY=http://spoofed-banner:9999",
    "__ARCH_wrongnonce_CODEX_HOME_START__",
    "/spoofed/codex",
    "__ARCH_wrongnonce_CODEX_HOME_END__",
    `no-newline-prefix__ARCH_${nonce}_PATH_START__`,
    "/custom/nvm/bin:/usr/bin:/bin",
    `__ARCH_${nonce}_PATH_END__`,
    `__ARCH_${nonce}_CLAUDE_CONFIG_DIR_START__`,
    "/Users/tester/.claude-custom",
    `__ARCH_${nonce}_CLAUDE_CONFIG_DIR_END__`,
    `__ARCH_${nonce}_CODEX_HOME_START__`,
    `__ARCH_${nonce}_CODEX_HOME_END__`,
    `__ARCH_${nonce}_HTTPS_PROXY_START__`,
    "http://line1:8080",
    "http://line2:8080",
    `__ARCH_${nonce}_HTTPS_PROXY_END__`,
    `__ARCH_${nonce}_HTTP_PROXY_START__`,
    "http://nul\0proxy:8080",
    `__ARCH_${nonce}_HTTP_PROXY_END__`,
    `__ARCH_${nonce}_NODE_EXTRA_CA_CERTS_START__`,
    "/etc/ssl/custom-ca.pem\r",
    `__ARCH_${nonce}_NODE_EXTRA_CA_CERTS_END__`,
    `__ARCH_${nonce}_SSL_CERT_DIR_START__`,
    "/etc/ssl/\rcarriage-return-dir",
    `__ARCH_${nonce}_SSL_CERT_DIR_END__`,
    `__ARCH_${nonce}_SSL_CERT_FILE_START__`,
    "",
    `__ARCH_${nonce}_SSL_CERT_FILE_END__`,
    `__ARCH_${nonce}_ANTHROPIC_API_KEY_START__`,
    "sk-ant-should-never-be-parsed",
    `__ARCH_${nonce}_ANTHROPIC_API_KEY_END__`,
  ].join("\n");

  const parsed = markedShellEnvironment(stdout, nonce, [...SHELL_KEYS, "ANTHROPIC_API_KEY"]);
  expect(parsed).toEqual({
    PATH: "/custom/nvm/bin:/usr/bin:/bin",
    CLAUDE_CONFIG_DIR: "/Users/tester/.claude-custom",
    // Single CRLF before END is normal line ending handling; internal CR/LF/NUL are rejected.
    NODE_EXTRA_CA_CERTS: "/etc/ssl/custom-ca.pem",
  });
  expect(parsed.CODEX_HOME).toBeUndefined();
  expect(parsed.HTTPS_PROXY).toBeUndefined();
  expect(parsed.HTTP_PROXY).toBeUndefined();
  expect(parsed.SSL_CERT_DIR).toBeUndefined();
  expect(parsed.SSL_CERT_FILE).toBeUndefined();
  expect(parsed.ANTHROPIC_API_KEY).toBeUndefined();
});

test("hasProxyCredentials and cacheableShellEnvironment strip credentialed proxies while keeping plain proxies", () => {
  expect(hasProxyCredentials("http://user:pass@proxy.local:8080")).toBe(true);
  expect(hasProxyCredentials("https://token@proxy.local:8443")).toBe(true);
  expect(hasProxyCredentials("socks5://:secret@proxy.local:1080")).toBe(true);
  expect(hasProxyCredentials("user:pass@proxy.local:8080")).toBe(true);
  expect(hasProxyCredentials("http://proxy.local:8080")).toBe(false);
  expect(hasProxyCredentials("https://proxy.local:8443")).toBe(false);

  const sanitized = cacheableShellEnvironment({
    PATH: "/usr/local/bin:/usr/bin",
    CLAUDE_CONFIG_DIR: "/tmp/claude",
    HTTPS_PROXY: "http://user:pass@proxy.local:8080",
    HTTP_PROXY: "http://proxy.local:3128",
    http_proxy: "token@proxy.local:3128",
    https_proxy: "https://clean.proxy.local:443",
    NO_PROXY: "localhost,127.0.0.1",
    ANTHROPIC_API_KEY: "sk-ant-secret",
    OPENAI_API_KEY: "sk-openai-secret",
  });

  expect(sanitized).toEqual({
    PATH: "/usr/local/bin:/usr/bin",
    CLAUDE_CONFIG_DIR: "/tmp/claude",
    HTTP_PROXY: "http://proxy.local:3128",
    https_proxy: "https://clean.proxy.local:443",
    NO_PROXY: "localhost,127.0.0.1",
  });
  expect(sanitized.HTTPS_PROXY).toBeUndefined();
  expect(sanitized.http_proxy).toBeUndefined();
  expect(sanitized.ANTHROPIC_API_KEY).toBeUndefined();
  expect(sanitized.OPENAI_API_KEY).toBeUndefined();
});

test.if(isPosix)("first launch awaits -ilc, captures interactive rc vars, writes 0600 cache, and excludes API keys", () =>
  withTempDir(async dir => {
    const zdotdir = path.join(dir, "zdot");
    const homeDir = path.join(dir, "home");
    const cachePath = path.join(dir, "userData", "shell-env.json");
    await writeInteractiveRc(homeDir, zdotdir, [
      'echo "Interactive banner: HTTPS_PROXY=http://banner:1"',
      'export PATH="/custom/nvm/v22/bin:$PATH"',
      'export CLAUDE_CONFIG_DIR="/tmp/zshrc-claude"',
      'export CODEX_HOME="/tmp/zshrc-codex"',
      'export HTTPS_PROXY="http://proxy.internal:8080"',
      'export NODE_EXTRA_CA_CERTS="/tmp/zshrc-ca.pem"',
      'export ANTHROPIC_API_KEY="sk-ant-never-forward"',
      'export OPENAI_API_KEY="sk-openai-never-forward"',
    ]);

    const manager = createShellEnvironment({
      cachePath,
      platform: "darwin",
      homeDir,
      shells: [interactiveShell],
      existsSync: () => false,
      processEnv: {
        HOME: homeDir,
        ZDOTDIR: zdotdir,
        PATH: "/usr/bin:/bin",
        SHELL: interactiveShell,
        ANTHROPIC_API_KEY: "sk-ant-process-env-never-forward",
        OPENAI_API_KEY: "sk-openai-process-env-never-forward",
      },
    });
    try {
      const env = await manager.userEnvironment();
      expect(env.CLAUDE_CONFIG_DIR).toBe("/tmp/zshrc-claude");
      expect(env.CODEX_HOME).toBe("/tmp/zshrc-codex");
      expect(env.HTTPS_PROXY).toBe("http://proxy.internal:8080");
      expect(env.NODE_EXTRA_CA_CERTS).toBe("/tmp/zshrc-ca.pem");
      expect(env.PATH.split(":")).toContain("/custom/nvm/v22/bin");
      expect(env.PATH.split(":")).toContain(path.join(homeDir, ".local", "bin"));
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.OPENAI_API_KEY).toBeUndefined();

      const cacheStats = await stat(cachePath);
      expect(cacheStats.mode & 0o777).toBe(0o600);
      const saved = JSON.parse(await readFile(cachePath, "utf8"));
      expect(saved.version).toBe(1);
      expect(saved.shell).toBe(interactiveShell);
      expect(saved.env.CLAUDE_CONFIG_DIR).toBe("/tmp/zshrc-claude");
      expect(saved.env.CODEX_HOME).toBe("/tmp/zshrc-codex");
      expect(saved.env.HTTPS_PROXY).toBe("http://proxy.internal:8080");
      expect(saved.env.NODE_EXTRA_CA_CERTS).toBe("/tmp/zshrc-ca.pem");
      expect(saved.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(saved.env.OPENAI_API_KEY).toBeUndefined();
    } finally {
      manager.dispose();
    }
  }),
);

test("cached repeat launch returns immediately, replaces cache completely, and emits unset delta for removed vars", () =>
  withTempDir(async dir => {
    const homeDir = path.join(dir, "home");
    const cachePath = path.join(dir, "userData", "shell-env.json");
    await Bun.write(
      cachePath,
      JSON.stringify({
        version: 1,
        shell: "/bin/zsh",
        env: {
          PATH: "/stale/nvm/bin:/usr/bin:/bin",
          CODEX_HOME: "/stale/codex",
          HTTPS_PROXY: "http://removed-proxy.local:8080",
          NODE_EXTRA_CA_CERTS: "/removed/ca.pem",
        },
      }),
    );

    let resolveProbe!: (value: { shell: string; values: Record<string, string> }) => void;
    const probeGate = new Promise<{ shell: string; values: Record<string, string> }>(resolve => {
      resolveProbe = resolve;
    });
    const refreshes: Array<{ env: Record<string, string>; delta: { set: Record<string, string>; unset: string[] } }> = [];

    const manager = createShellEnvironment({
      cachePath,
      platform: "darwin",
      homeDir,
      shells: ["/bin/zsh"],
      existsSync: () => false,
      processEnv: {
        HOME: homeDir,
        PATH: "/usr/bin:/bin",
        SHELL: "/bin/zsh",
      },
      probe: () => probeGate,
      onRefresh: (env: Record<string, string>, delta: { set: Record<string, string>; unset: string[] }) => {
        refreshes.push({ env, delta });
      },
    });

    try {
      // Must return immediately from cache while the background -ilc probe is still pending.
      const startedAt = performance.now();
      const initial = await manager.userEnvironment();
      const elapsedMs = performance.now() - startedAt;
      expect(elapsedMs).toBeLessThan(100);
      expect(initial.CODEX_HOME).toBe("/stale/codex");
      expect(initial.HTTPS_PROXY).toBe("http://removed-proxy.local:8080");
      expect(initial.NODE_EXTRA_CA_CERTS).toBe("/removed/ca.pem");
      expect(initial.PATH.split(":")).toContain("/stale/nvm/bin");
      expect(refreshes).toHaveLength(0);

      // Now background -ilc completes with HTTPS_PROXY & NODE_EXTRA_CA_CERTS removed, CODEX_HOME updated, SSL_CERT_FILE added.
      resolveProbe({
        shell: "/bin/zsh",
        values: {
          PATH: "/fresh/nvm/bin:/usr/bin:/bin",
          CODEX_HOME: "/fresh/codex",
          SSL_CERT_FILE: "/fresh/cert.pem",
        },
      });
      await manager.waitForRefresh();

      expect(refreshes).toHaveLength(1);
      const { env: refreshed, delta } = refreshes[0]!;
      expect(refreshed.CODEX_HOME).toBe("/fresh/codex");
      expect(refreshed.SSL_CERT_FILE).toBe("/fresh/cert.pem");
      expect(refreshed.HTTPS_PROXY).toBeUndefined();
      expect(refreshed.NODE_EXTRA_CA_CERTS).toBeUndefined();
      expect(refreshed.PATH.split(":")).toContain("/fresh/nvm/bin");
      expect(refreshed.PATH.split(":")).not.toContain("/stale/nvm/bin");

      expect(delta.set.CODEX_HOME).toBe("/fresh/codex");
      expect(delta.set.SSL_CERT_FILE).toBe("/fresh/cert.pem");
      expect(delta.set.PATH).toBe(refreshed.PATH);
      expect(delta.set.HTTPS_PROXY).toBeUndefined();
      expect(delta.unset.sort()).toEqual(["HTTPS_PROXY", "NODE_EXTRA_CA_CERTS"]);

      // Later callers (such as agentSetup) receive the refreshed in-memory env.
      const afterRefresh = await manager.userEnvironment();
      expect(afterRefresh.CODEX_HOME).toBe("/fresh/codex");
      expect(afterRefresh.SSL_CERT_FILE).toBe("/fresh/cert.pem");
      expect(afterRefresh.HTTPS_PROXY).toBeUndefined();

      // Disk cache is replaced completely (no old deleted keys merged in) with mode 0600.
      const saved = JSON.parse(await readFile(cachePath, "utf8"));
      expect(saved.env).toEqual({
        PATH: "/fresh/nvm/bin:/usr/bin:/bin",
        CODEX_HOME: "/fresh/codex",
        SSL_CERT_FILE: "/fresh/cert.pem",
      });
      if (isPosix) {
        expect((await stat(cachePath)).mode & 0o777).toBe(0o600);
      }
    } finally {
      manager.dispose();
    }
  }),
);

test("credentialed proxy URLs stay in memory during session and are never written to shell-env.json", () =>
  withTempDir(async dir => {
    const homeDir = path.join(dir, "home");
    const cachePath = path.join(dir, "userData", "shell-env.json");
    const manager = createShellEnvironment({
      cachePath,
      platform: "darwin",
      homeDir,
      shells: ["/bin/zsh"],
      existsSync: () => false,
      processEnv: { HOME: homeDir, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
      probe: async () => ({
        shell: "/bin/zsh",
        values: {
          PATH: "/opt/homebrew/bin:/usr/bin:/bin",
          HTTPS_PROXY: "http://user:pass@proxy.local:8080",
          HTTP_PROXY: "http://plain-proxy.local:3128",
          NO_PROXY: "localhost,127.0.0.1",
        },
      }),
    });

    try {
      const env = await manager.userEnvironment();
      expect(env.HTTPS_PROXY).toBe("http://user:pass@proxy.local:8080");
      expect(env.HTTP_PROXY).toBe("http://plain-proxy.local:3128");
      expect(env.NO_PROXY).toBe("localhost,127.0.0.1");

      const rawDisk = await readFile(cachePath, "utf8");
      expect(rawDisk).not.toContain("user:pass");
      expect(rawDisk).not.toContain("proxy.local:8080");
      const saved = JSON.parse(rawDisk);
      expect(saved.env.HTTPS_PROXY).toBeUndefined();
      expect(saved.env.HTTP_PROXY).toBe("http://plain-proxy.local:3128");
      expect(saved.env.NO_PROXY).toBe("localhost,127.0.0.1");
    } finally {
      manager.dispose();
    }

    // Second launch from cache still delivers the credentialed proxy via background refresh without saving it.
    const updates: Array<{ delta: { set: Record<string, string>; unset: string[] } }> = [];
    const secondLaunch = createShellEnvironment({
      cachePath,
      platform: "darwin",
      homeDir,
      shells: ["/bin/zsh"],
      existsSync: () => false,
      processEnv: { HOME: homeDir, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
      probe: async () => ({
        shell: "/bin/zsh",
        values: {
          PATH: "/opt/homebrew/bin:/usr/bin:/bin",
          HTTPS_PROXY: "http://user:pass@proxy.local:8080",
          HTTP_PROXY: "http://plain-proxy.local:3128",
          NO_PROXY: "localhost,127.0.0.1",
        },
      }),
      onRefresh: (_env: Record<string, string>, delta: { set: Record<string, string>; unset: string[] }) => {
        updates.push({ delta });
      },
    });
    try {
      const initial = await secondLaunch.userEnvironment();
      expect(initial.HTTPS_PROXY).toBeUndefined();
      await secondLaunch.waitForRefresh();
      expect(updates).toHaveLength(1);
      expect(updates[0]!.delta.set.HTTPS_PROXY).toBe("http://user:pass@proxy.local:8080");
      const refreshed = await secondLaunch.userEnvironment();
      expect(refreshed.HTTPS_PROXY).toBe("http://user:pass@proxy.local:8080");
      const rawDisk = await readFile(cachePath, "utf8");
      expect(rawDisk).not.toContain("user:pass");
    } finally {
      secondLaunch.dispose();
    }
  }),
);

test("explicit process.env takes precedence over cached and shell values and is never unset when absent from shell", () =>
  withTempDir(async dir => {
    const homeDir = path.join(dir, "home");
    const cachePath = path.join(dir, "userData", "shell-env.json");
    await Bun.write(
      cachePath,
      JSON.stringify({
        version: 1,
        shell: "/bin/zsh",
        env: {
          PATH: "/cached/bin:/usr/bin",
          CLAUDE_CONFIG_DIR: "/cached/claude",
          HTTPS_PROXY: "http://cached-proxy:8080",
          CODEX_HOME: "/cached/codex",
        },
      }),
    );

    const deltas: Array<{ set: Record<string, string>; unset: string[] }> = [];
    const manager = createShellEnvironment({
      cachePath,
      platform: "darwin",
      homeDir,
      shells: ["/bin/zsh"],
      existsSync: () => false,
      processEnv: {
        HOME: homeDir,
        PATH: "/explicit/bin:/usr/bin",
        SHELL: "/bin/zsh",
        CLAUDE_CONFIG_DIR: "/explicit/claude",
        HTTPS_PROXY: "http://explicit-proxy:9090",
      },
      probe: async () => ({
        shell: "/bin/zsh",
        values: {
          PATH: "/shell/bin:/usr/bin",
          CLAUDE_CONFIG_DIR: "/shell/claude",
          // Both HTTPS_PROXY and CODEX_HOME are absent from the fresh shell.
        },
      }),
      onRefresh: (_env: Record<string, string>, delta: { set: Record<string, string>; unset: string[] }) => {
        deltas.push(delta);
      },
    });

    try {
      const initial = await manager.userEnvironment();
      expect(initial.CLAUDE_CONFIG_DIR).toBe("/explicit/claude");
      expect(initial.HTTPS_PROXY).toBe("http://explicit-proxy:9090");
      expect(initial.CODEX_HOME).toBe("/cached/codex");
      expect(initial.PATH.split(":")).toContain("/explicit/bin");

      await manager.waitForRefresh();
      const refreshed = await manager.userEnvironment();
      expect(refreshed.CLAUDE_CONFIG_DIR).toBe("/explicit/claude");
      expect(refreshed.HTTPS_PROXY).toBe("http://explicit-proxy:9090");
      expect(refreshed.CODEX_HOME).toBeUndefined();

      expect(deltas).toHaveLength(1);
      expect(deltas[0]!.set.CLAUDE_CONFIG_DIR).toBe("/explicit/claude");
      expect(deltas[0]!.set.HTTPS_PROXY).toBe("http://explicit-proxy:9090");
      expect(deltas[0]!.unset).toEqual(["CODEX_HOME"]);
    } finally {
      manager.dispose();
    }
  }),
);

test.if(isPosix)("explicit process.env overrides do not leak into shell-env.json during real interactive shell probe", () =>
  withTempDir(async dir => {
    const zdotdir = path.join(dir, "zdot");
    const homeDir = path.join(dir, "home");
    const cachePath = path.join(dir, "userData", "shell-env.json");
    await writeInteractiveRc(homeDir, zdotdir, ['export PATH="/zshrc/bin:$PATH"']);

    const manager = createShellEnvironment({
      cachePath,
      platform: "darwin",
      homeDir,
      shells: [interactiveShell],
      existsSync: () => false,
      processEnv: {
        HOME: homeDir,
        ZDOTDIR: zdotdir,
        PATH: "/usr/bin:/bin",
        SHELL: interactiveShell,
        CLAUDE_CONFIG_DIR: "/one-off-terminal/claude",
        HTTPS_PROXY: "http://one-off-proxy:9090",
      },
    });
    try {
      const env = await manager.userEnvironment();
      expect(env.CLAUDE_CONFIG_DIR).toBe("/one-off-terminal/claude");
      expect(env.HTTPS_PROXY).toBe("http://one-off-proxy:9090");
      const saved = JSON.parse(await readFile(cachePath, "utf8"));
      expect(saved.env.CLAUDE_CONFIG_DIR).toBeUndefined();
      expect(saved.env.HTTPS_PROXY).toBeUndefined();
    } finally {
      manager.dispose();
    }
  }),
);

test.if(isPosix)("first launch shell timeout and error fall back cleanly without writing a partial cache", () =>
  withTempDir(async dir => {
    const homeDir = path.join(dir, "home");
    const cachePath = path.join(dir, "userData", "shell-env.json");
    const hangingShell = path.join(dir, "hang-shell.sh");
    const childPidFile = path.join(dir, "hang-child.pid");
    await writeFile(
      hangingShell,
      `#!/bin/sh\nsleep 30 &\necho $! > '${childPidFile}'\nwait\n`,
      { mode: 0o755 },
    );
    await chmod(hangingShell, 0o755);

    const existingDirs = new Set([path.join(homeDir, ".bun", "bin")]);
    const manager = createShellEnvironment({
      cachePath,
      platform: "darwin",
      homeDir,
      shells: [hangingShell],
      timeoutMs: 200,
      existsSync: (directory: string) => existingDirs.has(directory),
      processEnv: { HOME: homeDir, PATH: "/usr/bin:/bin", SHELL: hangingShell },
    });

    try {
      const env = await manager.userEnvironment();
      expect(env.PATH.split(":")).toContain("/usr/bin");
      expect(env.PATH.split(":")).toContain(path.join(homeDir, ".bun", "bin"));
      expect(env.PATH.split(":")).toContain(path.join(homeDir, ".local", "bin"));
      await expect(stat(cachePath)).rejects.toThrow();

      // Verify the spawned grandchild in the detached process group was terminated.
      try {
        const childPid = Number((await readFile(childPidFile, "utf8")).trim());
        if (Number.isInteger(childPid) && childPid > 0) {
          await Bun.sleep(50);
          expect(isPidAlive(childPid)).toBe(false);
        }
      } catch {}
    } finally {
      manager.dispose();
    }
  }),
);

test.if(isPosix)("dispose aborts in-flight background -ilc probe and kills its process group cleanly", () =>
  withTempDir(async dir => {
    const homeDir = path.join(dir, "home");
    const cachePath = path.join(dir, "userData", "shell-env.json");
    const childPidFile = path.join(dir, "bg-child.pid");
    const hangingShell = path.join(dir, "bg-hang-shell.sh");
    await writeFile(
      hangingShell,
      `#!/bin/sh\nsleep 30 &\necho $! > '${childPidFile}'\nwait\n`,
      { mode: 0o755 },
    );
    await chmod(hangingShell, 0o755);
    await Bun.write(
      cachePath,
      JSON.stringify({
        version: 1,
        shell: hangingShell,
        env: { PATH: "/cached/bin:/usr/bin:/bin" },
      }),
    );

    let refreshed = false;
    const manager = createShellEnvironment({
      cachePath,
      platform: "darwin",
      homeDir,
      shells: [hangingShell],
      timeoutMs: 10_000,
      existsSync: () => false,
      processEnv: { HOME: homeDir, PATH: "/usr/bin:/bin", SHELL: hangingShell },
      onRefresh: () => {
        refreshed = true;
      },
    });

    const initial = await manager.userEnvironment();
    expect(initial.PATH.split(":")).toContain("/cached/bin");

    const childPid = Number(await waitForFile(childPidFile));
    expect(isPidAlive(childPid)).toBe(true);

    manager.dispose();
    const refreshOutcome = await manager.waitForRefresh();
    expect(refreshOutcome).toBeNull();
    expect(refreshed).toBe(false);

    await Bun.sleep(50);
    expect(isPidAlive(childPid)).toBe(false);
  }),
);

test("applyServerEnvMessage and attachParentEnvPipe enforce allowlist, reject secrets/NULs, handle chunking, and exit on EOF", async () => {
  const env: Record<string, string | undefined> = {
    PATH: "/initial/bin",
    HTTPS_PROXY: "http://stale-proxy:8080",
    ARCH_STUDIO_BOOTSTRAP: "deadbeef",
    HOME: "/Users/tester",
  };
  let closeCalls = 0;
  const stdin = new PassThrough();
  attachParentEnvPipe(stdin, () => { closeCalls++; }, env);

  // Split a valid update across two chunks.
  const validLine = JSON.stringify({
    archStudioEnv: {
      set: {
        PATH: "/fresh/bin:/usr/bin",
        CODEX_HOME: "/fresh/codex",
        // Forbidden keys and malformed values must all be ignored.
        ANTHROPIC_API_KEY: "sk-ant-forbidden",
        OPENAI_API_KEY: "sk-openai-forbidden",
        NODE_OPTIONS: "--require /evil.js",
        LD_PRELOAD: "/evil.so",
        ARCH_STUDIO_BOOTSTRAP: "hijacked",
        ARCH_HOME: "/evil/home",
        HTTP_PROXY: "http://bad\0proxy:8080",
        CLAUDE_CONFIG_DIR: "/bad\nmultiline",
        SSL_CERT_FILE: "",
      },
      unset: ["HTTPS_PROXY", "PATH", "HOME", "ARCH_STUDIO_BOOTSTRAP"],
    },
  });
  stdin.write(validLine.slice(0, 40));
  stdin.write(`${validLine.slice(40)}\n`);

  // Malformed JSON and oversized lines should never break subsequent valid updates.
  stdin.write("not-valid-json\n");
  stdin.write(`${"x".repeat(70_000)}\n`);
  stdin.write(`${JSON.stringify({ archStudioEnv: { set: { NODE_EXTRA_CA_CERTS: "/fresh/ca.pem" }, unset: [] } })}\n`);

  expect(env.PATH).toBe("/fresh/bin:/usr/bin");
  expect(env.CODEX_HOME).toBe("/fresh/codex");
  expect(env.NODE_EXTRA_CA_CERTS).toBe("/fresh/ca.pem");
  expect(env.HTTPS_PROXY).toBeUndefined();
  expect(env.HOME).toBe("/Users/tester");
  expect(env.ARCH_STUDIO_BOOTSTRAP).toBe("deadbeef");
  expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  expect(env.OPENAI_API_KEY).toBeUndefined();
  expect(env.NODE_OPTIONS).toBeUndefined();
  expect(env.LD_PRELOAD).toBeUndefined();
  expect(env.ARCH_HOME).toBeUndefined();
  expect(env.HTTP_PROXY).toBeUndefined();
  expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
  expect(env.SSL_CERT_FILE).toBeUndefined();
  expect(closeCalls).toBe(0);

  stdin.end();
  await Bun.sleep(20);
  expect(closeCalls).toBe(1);

  // Direct unit check on helper return values.
  expect(applyServerEnvMessage("", env)).toBe(false);
  expect(applyServerEnvMessage("{\"other\":1}", env)).toBe(false);
  expect(serverEnvDelta({ PATH: "/a", HTTPS_PROXY: "http://old" }, { PATH: "/b" }, {})).toEqual({
    set: { PATH: "/b" },
    unset: ["HTTPS_PROXY"],
  });
  expect(AGENT_KEYS).toHaveLength(12);
});

test.if(isPosix)("attachParentEnvPipe works end-to-end over a real child process stdin pipe", async () => {
  const modulePath = path.resolve(import.meta.dir, "shell-env.cjs");
  const child = spawn(
    process.execPath,
    [
      "-e",
      [
        `const { attachParentEnvPipe } = require(${JSON.stringify(modulePath)});`,
        "const target = { PATH: '/old', HTTPS_PROXY: 'http://old:8080', HOME: '/safe' };",
        "attachParentEnvPipe(process.stdin, () => { console.log(JSON.stringify(target)); process.exit(0); }, target);",
      ].join(" "),
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );

  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => { stdout += chunk; });

  child.stdin.write(
    `${JSON.stringify({
      archStudioEnv: {
        set: {
          PATH: "/new/bin",
          CLAUDE_CONFIG_DIR: "/new/claude",
          ANTHROPIC_API_KEY: "sk-ant-rejected",
        },
        unset: ["HTTPS_PROXY", "PATH", "HOME"],
      },
    })}\n`,
  );
  child.stdin.end();

  const exitCode = await new Promise<number | null>(resolve => child.once("close", resolve));
  expect(exitCode).toBe(0);
  expect(JSON.parse(stdout.trim())).toEqual({
    PATH: "/new/bin",
    CLAUDE_CONFIG_DIR: "/new/claude",
    HOME: "/safe",
  });
});

test("probeInteractiveLoginShell returns null immediately when already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  const probed = await probeInteractiveLoginShell({
    shells: ["/bin/zsh"],
    signal: controller.signal,
  });
  expect(probed).toBeNull();
});

test("corrupted or mismatched-shell cache falls back to one shared -ilc probe and replaces cache", () =>
  withTempDir(async dir => {
    const homeDir = path.join(dir, "home");
    const cachePath = path.join(dir, "userData", "shell-env.json");
    await Bun.write(
      cachePath,
      JSON.stringify({ version: 1, shell: "/bin/bash", env: { PATH: "/old-bash/bin" } }),
    );

    let probeCalls = 0;
    const manager = createShellEnvironment({
      cachePath,
      platform: "darwin",
      homeDir,
      shells: ["/bin/zsh"],
      existsSync: () => false,
      processEnv: { HOME: homeDir, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
      probe: async () => {
        probeCalls++;
        await Bun.sleep(20);
        return { shell: "/bin/zsh", values: { PATH: "/zsh-fresh/bin:/usr/bin:/bin", CODEX_HOME: "/zsh/codex" } };
      },
    });

    try {
      const [first, second] = await Promise.all([manager.userEnvironment(), manager.userEnvironment()]);
      expect(probeCalls).toBe(1);
      expect(first.CODEX_HOME).toBe("/zsh/codex");
      expect(second.CODEX_HOME).toBe("/zsh/codex");
      const saved = JSON.parse(await readFile(cachePath, "utf8"));
      expect(saved.shell).toBe("/bin/zsh");
      expect(saved.env.CODEX_HOME).toBe("/zsh/codex");
    } finally {
      manager.dispose();
    }
  }),
);

test("win32 skips POSIX shell probing, merges Windows CLI directories, and excludes API keys", async () => {
  let probeCalls = 0;
  const manager = createShellEnvironment({
    platform: "win32",
    homeDir: "C:\\Users\\tester",
    existsSync: () => true,
    processEnv: {
      PATH: "C:\\Windows\\System32",
      APPDATA: "C:\\Users\\tester\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
      USERPROFILE: "C:\\Users\\tester",
      CLAUDE_CONFIG_DIR: "C:\\Users\\tester\\.claude",
      ANTHROPIC_API_KEY: "sk-ant-forbidden",
      OPENAI_API_KEY: "sk-openai-forbidden",
    },
    probe: async () => {
      probeCalls++;
      return null;
    },
  });

  try {
    const env = await manager.userEnvironment();
    expect(probeCalls).toBe(0);
    expect(env.CLAUDE_CONFIG_DIR).toBe("C:\\Users\\tester\\.claude");
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.PATH).toContain("C:\\Windows\\System32");
    expect(env.PATH).toContain(path.join("Programs", "OpenAI", "Codex", "bin"));
    expect(env.PATH).toContain(".local");
  } finally {
    manager.dispose();
  }
});
