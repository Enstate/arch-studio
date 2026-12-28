const { spawn, spawnSync } = require('node:child_process');
const { launchablePath } = require('../../packages/agent/src/shared/executable.ts');
const { chmod, mkdtemp, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

// Official installers. The renderer names a provider, never a command.
const installers = {
  codex: platform => platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://chatgpt.com/codex/install.ps1 | iex']]
    : ['/bin/bash', ['-c', 'set -o pipefail; curl -fsSL https://chatgpt.com/codex/install.sh | sh']],
  claude: platform => platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://claude.ai/install.ps1 | iex']]
    // pipefail keeps a failed download from looking like a finished install.
    : ['/bin/bash', ['-c', 'set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash']],
};
const signInHosts = {
  claude: new Set(['claude.com', 'claude.ai', 'platform.claude.com']),
  codex: new Set(['auth.openai.com']),
};
const loginArgs = { claude: ['auth', 'login', '--claudeai'], codex: ['login'] };
// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the CLI's terminal escape codes to strip.
const terminalCodes = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;
const outputLines = text => text.replace(terminalCodes, '').split(/\r\n|\r|\n/).map(line => line.trim()).filter(Boolean);
/** Only reopen a vendor's own page, never an arbitrary URL from CLI output. */
function signInUrl(output, provider = 'claude') {
  for (const match of output.replace(terminalCodes, '').matchAll(/https:\/\/[^\s"'<>]+/g)) {
    try {
      const url = new URL(match[0]);
      if (url.protocol === 'https:' && signInHosts[provider].has(url.hostname) && !url.username && !url.password && !url.port) return url.href;
    } catch {}
  }
  return null;
}
const validCode = value => typeof value === 'string' && /^[\x21-\x7e]{1,4096}$/.test(value.trim());

/** Installs an agent and signs it in from Studio. One operation runs at a time. */
function createAgentSetup({ environment, publish, openExternal, openPath, platform = process.platform, timers = globalThis }) {
  const windows = platform === 'win32';
  let state = { provider: 'claude', status: 'idle', lines: [] };
  let child;
  // The running CLI’s sign-in page, kept here so the renderer never holds it.
  let signInPage = null;
  let cancelled = false;
  let finished;
  let disposed = false;
  let progressTimer;
  const clearProgressTimer = () => {
    if (!progressTimer) return;
    timers.clearTimeout(progressTimer);
    progressTimer = undefined;
  };
  const emit = patch => {
    if (disposed) return;
    state = { provider: state.provider, lines: [], ...patch };
    publish(state);
  };
  const agentPath = (provider, env) => launchablePath(provider, platform, env)?.executable;
  const busy = () => disposed || child || finished || state.status === 'installing' || state.status === 'signing-in';
  const stop = () => {
    const running = child;
    if (!running?.pid) return;
    if (windows) spawnSync('taskkill', ['/pid', String(running.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else try { process.kill(-running.pid, 'SIGTERM'); } catch { running.kill('SIGTERM'); }
  };
  const run = (command, args, env, stdin) => spawn(command, args, { env, stdio: [stdin, 'pipe', 'pipe'], detached: !windows, windowsHide: true });

  async function install(provider) {
    if (busy() || !Object.hasOwn(installers, provider)) return state;
    emit({ provider, status: 'installing' });
    const env = await environment().catch(() => null);
    if (disposed) return state;
    if (!env) { emit({ status: 'install-failed' }); return state; }
    const [command, args] = installers[provider](platform);
    let recent = [];
    const code = await new Promise(resolve => {
      const installer = run(command, args, env, 'ignore');
      child = installer;
      const timer = timers.setTimeout(stop, 10 * 60_000);
      let dirty = false;
      let lastPublishedAt = 0;
      const flushProgress = () => {
        clearProgressTimer();
        if (!dirty) return;
        dirty = false;
        lastPublishedAt = Date.now();
        emit({ status: 'installing', lines: recent });
      };
      const receive = data => {
        const nextLines = outputLines(String(data));
        if (!nextLines.length) return;
        recent = [...recent, ...nextLines].slice(-4).map(line => line.slice(0, 200));
        // Keep state current for getState(), while coalescing noisy installer chunks over IPC.
        state = { provider, status: 'installing', lines: recent };
        dirty = true;
        const elapsed = Date.now() - lastPublishedAt;
        if (elapsed >= 100) flushProgress();
        else if (!progressTimer) progressTimer = timers.setTimeout(flushProgress, 100 - elapsed);
      };
      const done = exitCode => {
        timers.clearTimeout(timer);
        clearProgressTimer();
        dirty = false;
        resolve(exitCode);
      };
      installer.stdout.on('data', receive);
      installer.stderr.on('data', receive);
      installer.once('error', () => done(-1));
      installer.once('close', done);
    });
    child = undefined;
    emit(code === 0 && agentPath(provider, env) ? { status: 'installed' } : { status: 'install-failed', lines: recent });
    return state;
  }

  // A Terminal or PowerShell window with the sign-in command typed, for when the browser flow can't run here.
  async function openTerminal(binary, args, env) {
    try {
      if (platform === 'darwin') {
        // Terminal opens .command files through Launch Services, without Apple Events permission.
        const directory = await mkdtemp(path.join(os.tmpdir(), 'arch-agent-sign-in-'));
        const script = path.join(directory, 'Agent sign-in.command');
        await writeFile(script, `#!/bin/bash\n'${binary.replaceAll("'", "'\\''")}' ${args.join(' ')}\n`, { mode: 0o700 });
        await chmod(script, 0o700);
        const failure = await openPath(script);
        const cleanup = timers.setTimeout(() => { void rm(directory, { recursive: true, force: true }); }, 60_000);
        cleanup.unref?.();
        return !failure;
      }
      if (windows) {
        // A detached console process gets its own visible window.
        spawn('powershell.exe', ['-NoExit', '-Command', `& '${binary.replaceAll("'", "''")}' ${args.join(' ')}`], { env, detached: true, stdio: 'ignore' }).unref();
        return true;
      }
    } catch {}
    return false;
  }

  async function signIn(provider) {
    if (busy() || !Object.hasOwn(loginArgs, provider)) return state;
    cancelled = false;
    emit({ provider, status: 'signing-in' });
    const env = await environment().catch(() => null);
    if (disposed || cancelled) { emit({ status: 'idle' }); return state; }
    const binary = env && agentPath(provider, env);
    if (!binary) { emit({ status: 'sign-in-failed' }); return state; }
    const args = loginArgs[provider];
    finished = new Promise(resolve => {
      const login = run(binary, args, env, 'pipe');
      child = login;
      // The output carries the sign-in link only. The code goes to stdin and is never echoed or kept.
      let output = '';
      let opened = false;
      // No link within 15 seconds means this CLI version wants a terminal.
      const linkTimer = timers.setTimeout(stop, 15_000);
      const abandonTimer = timers.setTimeout(() => { cancelled = true; stop(); }, 15 * 60_000);
      const receive = data => {
        if (opened) return;
        output = (output + String(data)).slice(-16_384);
        // Chunks can split the OAuth URL anywhere, including just after the host.
        const end = Math.max(output.lastIndexOf('\n'), output.lastIndexOf('\r'));
        if (end < 0) return;
        const url = signInUrl(output.slice(0, end), provider);
        if (!url) return;
        opened = true;
        timers.clearTimeout(linkTimer);
        // The CLI opens the browser itself. Studio reopens the page only when asked.
        signInPage = url;
        emit({ status: provider === 'codex' ? 'waiting-for-browser' : 'waiting-for-code' });
      };
      login.stdout.on('data', receive);
      login.stderr.on('data', receive);
      login.stdin.on('error', () => {});
      let settled = false;
      const settle = async exitCode => {
        if (settled) return;
        settled = true;
        timers.clearTimeout(linkTimer); timers.clearTimeout(abandonTimer);
        child = undefined;
        signInPage = null;
        if (cancelled) emit({ status: 'idle' });
        else if (exitCode === 0) emit({ status: 'signed-in' });
        else emit({ status: await openTerminal(binary, args, env) ? 'terminal' : 'sign-in-failed' });
        finished = undefined;
        resolve(state);
      };
      login.once('error', () => void settle(-1));
      login.once('close', exitCode => void settle(exitCode));
    });
    return finished;
  }

  function submitCode(code) {
    if (state.status !== 'waiting-for-code' || !child?.stdin?.writable || !validCode(code)) return state;
    child.stdin.write(`${code.trim()}\n`);
    emit({ status: 'signing-in' });
    return finished ?? state;
  }

  function openSignInPage() {
    if (signInPage && (state.status === 'waiting-for-code' || state.status === 'waiting-for-browser')) void Promise.resolve(openExternal(signInPage)).catch(() => {});
    return state;
  }

  function cancelSignIn() {
    if (!finished && state.status !== 'signing-in') return state;
    cancelled = true;
    stop();
    return finished ?? state;
  }

  function dispose() {
    cancelled = true;
    clearProgressTimer();
    stop();
    disposed = true;
  }

  return { getState: () => state, install, signIn, submitCode, openSignInPage, cancelSignIn, dispose };
}

module.exports = { createAgentSetup, signInUrl };
