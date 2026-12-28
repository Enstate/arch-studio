const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { existsSync, readFileSync, statSync } = require('node:fs');
const { chmod, mkdir, rename, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

// The user's own agent CLI configuration and network settings. API keys stay out: agents use local logins.
const AGENT_KEYS = [
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_GIT_BASH_PATH',
  'CODEX_HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
];
const SHELL_KEYS = ['PATH', ...AGENT_KEYS];
const ALLOWED_SHELL_KEYS = new Set(SHELL_KEYS);
const ALLOWED_UNSET_KEYS = new Set(AGENT_KEYS);
const PROXY_KEYS = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']);
const BASE_ENV_KEYS = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'TMPDIR', 'TMP', 'TEMP', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'windir',
  'USERPROFILE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH', 'PATHEXT', 'ComSpec',
  'SystemDrive', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', ...AGENT_KEYS,
];
const CACHE_VERSION = 1;
const MAX_PROBE_BYTES = 1024 * 1024;
const MAX_PIPE_LINE_BYTES = 65536;

const mergePaths = (separator, ...lists) =>
  [...new Set(lists.flatMap(list => (list ?? '').split(separator)).filter(Boolean))].join(separator);

function isValidEnvValue(value) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0') && !value.includes('\r') && !value.includes('\n');
}

function hasProxyCredentials(value) {
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password) return true;
  } catch {
    try {
      const parsed = new URL(`http://${value}`);
      if (parsed.username || parsed.password) return true;
    } catch {}
  }
  // Conservatively treat any '@' in a proxy URL as credential-bearing so userinfo never hits disk.
  return value.includes('@');
}

function allowedShellEnvironment(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const values = {};
  for (const key of SHELL_KEYS) {
    const value = raw[key];
    if (isValidEnvValue(value)) values[key] = value;
  }
  return values;
}

function cacheableShellEnvironment(raw) {
  const values = allowedShellEnvironment(raw);
  for (const key of PROXY_KEYS) {
    if (key in values && hasProxyCredentials(values[key])) delete values[key];
  }
  return values;
}

// Common macOS/Linux CLI locations that launchd's minimal PATH omits.
function posixCliDirectories(homeDir = os.homedir(), checkExists = existsSync) {
  return [
    path.join(homeDir, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    path.join(homeDir, '.bun', 'bin'),
    path.join(homeDir, '.npm-global', 'bin'),
    path.join(homeDir, '.volta', 'bin'),
    path.join(homeDir, '.asdf', 'shims'),
    path.join(homeDir, '.local', 'share', 'mise', 'shims'),
    path.join(homeDir, '.nvm', 'current', 'bin'),
    path.join(homeDir, '.cargo', 'bin'),
  ].filter(directory => checkExists(directory)).join(':');
}

// Per-user installers that a stale Explorer PATH can miss.
function windowsCliDirectories(processEnv = process.env, checkExists = existsSync) {
  const { APPDATA, LOCALAPPDATA, USERPROFILE } = processEnv;
  return [
    APPDATA && path.join(APPDATA, 'npm'),
    LOCALAPPDATA && path.join(LOCALAPPDATA, 'pnpm'),
    LOCALAPPDATA && path.join(LOCALAPPDATA, 'Volta', 'bin'),
    LOCALAPPDATA && path.join(LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'),
    USERPROFILE && path.join(USERPROFILE, '.local', 'bin'),
    USERPROFILE && path.join(USERPROFILE, '.bun', 'bin'),
    USERPROFILE && path.join(USERPROFILE, 'scoop', 'shims'),
  ].filter(directory => directory && checkExists(directory)).join(';');
}

// Claude Code's native installer puts `claude` here. It stays on PATH even before it exists,
// so an install from Settings is found by the running server without a restart.
const claudeInstallDirectory = (homeDir = os.homedir()) => path.join(homeDir, '.local', 'bin');

// printenv and `;` work in zsh, bash, sh, fish and nushell; per-invocation random markers prevent spoofing.
function shellProbeScript(nonce, keys = SHELL_KEYS) {
  return keys
    .map(key => `echo __ARCH_${nonce}_${key}_START__; printenv ${key}; echo __ARCH_${nonce}_${key}_END__`)
    .join('; ');
}

function markedShellEnvironment(stdout, nonce, keys = SHELL_KEYS) {
  if (typeof stdout !== 'string' || !nonce) return {};
  const values = {};
  for (const key of keys) {
    if (!ALLOWED_SHELL_KEYS.has(key)) continue;
    const startToken = `__ARCH_${nonce}_${key}_START__`;
    const endToken = `__ARCH_${nonce}_${key}_END__`;
    let startContent = -1;
    let searchFrom = 0;
    while (searchFrom < stdout.length) {
      const idx = stdout.indexOf(startToken, searchFrom);
      if (idx === -1) break;
      const after = idx + startToken.length;
      if (stdout[after] === '\n') {
        startContent = after + 1;
        break;
      }
      if (stdout[after] === '\r' && stdout[after + 1] === '\n') {
        startContent = after + 2;
        break;
      }
      searchFrom = after;
    }
    if (startContent === -1) continue;
    let endIdx = -1;
    let endSearch = startContent;
    while (endSearch < stdout.length) {
      const idx = stdout.indexOf(endToken, endSearch);
      if (idx === -1) break;
      const after = idx + endToken.length;
      const precededByBoundary = idx === startContent || stdout[idx - 1] === '\n';
      const followedByBoundary = after === stdout.length || stdout[after] === '\n' || (stdout[after] === '\r' && stdout[after + 1] === '\n');
      if (precededByBoundary && followedByBoundary) {
        endIdx = idx;
        break;
      }
      endSearch = after;
    }
    if (endIdx === -1 || endIdx === startContent) continue;
    let valueEnd = endIdx;
    if (valueEnd > startContent && stdout[valueEnd - 1] === '\n') valueEnd--;
    if (valueEnd > startContent && stdout[valueEnd - 1] === '\r') valueEnd--;
    const value = stdout.slice(startContent, valueEnd);
    if (isValidEnvValue(value)) values[key] = value;
  }
  return values;
}

function candidateShells(processEnv = process.env, platform = process.platform) {
  let userShell;
  try { userShell = os.userInfo().shell; } catch {}
  return [...new Set([
    processEnv.SHELL,
    userShell,
    platform === 'darwin' ? '/bin/zsh' : '/bin/bash',
  ])].filter(value => typeof value === 'string' && value.length > 0 && path.isAbsolute(value));
}

function killProbeProcess(child) {
  if (!child?.pid) return;
  if (process.platform !== 'win32') {
    // Interactive shells ignore SIGTERM; kill the detached process group so child helpers do not linger.
    try { process.kill(-child.pid, 'SIGKILL'); return; } catch {}
  }
  try { child.kill('SIGKILL'); } catch {}
}

function probeChildEnvironment(processEnv) {
  const env = { ...processEnv };
  // Omit explicit agent overrides from the probe shell so we observe only what the shell itself configures.
  for (const key of AGENT_KEYS) delete env[key];
  delete env.ANTHROPIC_API_KEY;
  delete env.OPENAI_API_KEY;
  return env;
}

function runSingleShellProbe(shellPath, script, { timeoutMs = 5000, signal, env, maxBuffer = MAX_PROBE_BYTES }) {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(null); return; }
    let child;
    try {
      child = spawn(shellPath, ['-ilc', script], {
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: process.platform !== 'win32',
        env,
      });
    } catch {
      resolve(null);
      return;
    }
    let settled = false;
    let timedOut = false;
    let overflowed = false;
    const chunks = [];
    let totalBytes = 0;

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const terminate = () => {
      killProbeProcess(child);
      try { child.stdout?.destroy(); } catch {}
    };
    const finish = value => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const onAbort = () => {
      terminate();
      finish(null);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', chunk => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBuffer) {
        overflowed = true;
        terminate();
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    child.once('error', () => finish(null));
    child.once('close', (code, termSignal) => {
      if (settled) return;
      if (timedOut || overflowed || signal?.aborted || termSignal || code !== 0) {
        finish(null);
        return;
      }
      finish(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

async function probeInteractiveLoginShell({ shells, timeoutMs = 5000, signal, processEnv = process.env } = {}) {
  const candidates = shells ?? candidateShells(processEnv);
  const env = probeChildEnvironment(processEnv);
  for (const shellPath of candidates) {
    if (signal?.aborted) return null;
    const nonce = randomBytes(8).toString('hex');
    const script = shellProbeScript(nonce, SHELL_KEYS);
    const stdout = await runSingleShellProbe(shellPath, script, { timeoutMs, signal, env });
    if (stdout === null) continue;
    const values = markedShellEnvironment(stdout, nonce, SHELL_KEYS);
    if (values.PATH) return { shell: shellPath, values };
  }
  return null;
}

function cachedShellEnvironment(cachePath, expectedShell) {
  if (!cachePath) return null;
  try {
    const raw = readFileSync(cachePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.version !== CACHE_VERSION) return null;
    if (typeof parsed.shell !== 'string' || !parsed.shell) return null;
    if (expectedShell && parsed.shell !== expectedShell) return null;
    const env = allowedShellEnvironment(parsed.env);
    if (!env.PATH) return null;
    let mode;
    try { mode = statSync(cachePath).mode & 0o777; } catch {}
    return { env, shell: parsed.shell, raw, mode };
  } catch {
    return null;
  }
}

async function saveShellEnvironmentCache(cachePath, shellPath, env, previousCache = null) {
  if (!cachePath) return false;
  const sanitized = cacheableShellEnvironment(env);
  if (!sanitized.PATH) return false;
  const payload = JSON.stringify({ version: CACHE_VERSION, shell: shellPath, env: sanitized });
  if (previousCache && previousCache.raw === payload && previousCache.mode === 0o600) {
    return false;
  }
  const tempPath = `${cachePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await mkdir(path.dirname(cachePath), { recursive: true });
    await writeFile(tempPath, payload, { mode: 0o600, flag: 'wx' });
    await chmod(tempPath, 0o600);
    await rename(tempPath, cachePath);
    return true;
  } catch {
    await rm(tempPath, { force: true }).catch(() => {});
    return false;
  }
}

function userEnvironment({
  processEnv = process.env,
  shellEnv = {},
  platform = process.platform,
  homeDir = os.homedir(),
  existsSync: checkExists = existsSync,
} = {}) {
  const env = {};
  for (const key of BASE_ENV_KEYS) {
    const value = processEnv[key];
    if (typeof value === 'string' && value.length > 0) env[key] = value;
  }
  const allowed = allowedShellEnvironment(shellEnv);
  if (platform === 'win32') {
    // The standalone Codex installer creates this path after Studio starts.
    const codexBin = env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin');
    env.PATH = mergePaths(';', env.PATH, windowsCliDirectories(processEnv, checkExists), claudeInstallDirectory(homeDir), codexBin);
  } else {
    // Explicit process.env values always take precedence over cached or probed shell settings.
    for (const key of AGENT_KEYS) {
      if (!env[key] && allowed[key]) env[key] = allowed[key];
    }
    env.PATH = mergePaths(':', allowed.PATH, env.PATH, posixCliDirectories(homeDir, checkExists), claudeInstallDirectory(homeDir));
  }
  return env;
}

function serverEnvDelta(previousEnv, freshEnv, explicitProcessEnv = {}) {
  const set = {};
  for (const key of SHELL_KEYS) {
    const value = freshEnv?.[key];
    if (isValidEnvValue(value)) set[key] = value;
  }
  const unset = [];
  for (const key of AGENT_KEYS) {
    const explicit = explicitProcessEnv?.[key];
    if (typeof explicit === 'string' && explicit.length > 0) continue;
    if (previousEnv?.[key] && !freshEnv?.[key]) unset.push(key);
  }
  return { set, unset };
}

function applyServerEnvMessage(line, targetEnv = process.env) {
  if (typeof line !== 'string' || !line) return false;
  let parsed;
  try { parsed = JSON.parse(line); } catch { return false; }
  const update = parsed?.archStudioEnv;
  if (!update || typeof update !== 'object' || Array.isArray(update)) return false;
  let applied = false;
  if (update.set && typeof update.set === 'object' && !Array.isArray(update.set)) {
    for (const [key, value] of Object.entries(update.set)) {
      if (!ALLOWED_SHELL_KEYS.has(key)) continue;
      if (!isValidEnvValue(value)) continue;
      targetEnv[key] = value;
      applied = true;
    }
  }
  if (Array.isArray(update.unset)) {
    for (const key of update.unset) {
      if (typeof key === 'string' && ALLOWED_UNSET_KEYS.has(key)) {
        delete targetEnv[key];
        applied = true;
      }
    }
  }
  return applied;
}

function attachParentEnvPipe(stdin, onClose, targetEnv = process.env) {
  let pending = '';
  let discardingLine = false;
  let closed = false;
  const closeOnce = () => {
    if (closed) return;
    closed = true;
    onClose?.();
  };
  if (typeof stdin.setEncoding === 'function') stdin.setEncoding('utf8');
  stdin.on('data', chunk => {
    pending += typeof chunk === 'string' ? chunk : String(chunk);
    while (true) {
      const newline = pending.indexOf('\n');
      if (newline === -1) {
        if (pending.length > MAX_PIPE_LINE_BYTES) {
          pending = '';
          discardingLine = true;
        }
        break;
      }
      const line = pending.slice(0, newline).replace(/\r$/, '');
      pending = pending.slice(newline + 1);
      if (discardingLine) {
        discardingLine = false;
        continue;
      }
      if (line.length > MAX_PIPE_LINE_BYTES || !line) continue;
      applyServerEnvMessage(line, targetEnv);
    }
  });
  stdin.once('end', closeOnce);
  stdin.once('close', closeOnce);
  stdin.resume();
}

function createShellEnvironment({
  cachePath,
  platform = process.platform,
  processEnv = process.env,
  homeDir = os.homedir(),
  shells,
  timeoutMs = 5000,
  existsSync: checkExists = existsSync,
  probe = probeInteractiveLoginShell,
  onRefresh,
} = {}) {
  let initialPromise;
  let currentEnv;
  let lastServerEnv;
  let refreshPromise = null;
  let activeAbort;
  let disposed = false;

  async function refreshInBackground(candidates, cached) {
    if (disposed) return null;
    const controller = new AbortController();
    activeAbort = controller;
    try {
      const probed = await probe({ shells: candidates, timeoutMs, signal: controller.signal, processEnv });
      if (disposed || controller.signal.aborted || !probed || !probed.values?.PATH) return null;
      await saveShellEnvironmentCache(cachePath, probed.shell, probed.values, cached);
      if (disposed) return null;
      const freshEnv = userEnvironment({
        processEnv,
        shellEnv: probed.values,
        platform,
        homeDir,
        existsSync: checkExists,
      });
      const previousEnv = lastServerEnv ?? currentEnv ?? {};
      const delta = serverEnvDelta(previousEnv, freshEnv, processEnv);
      currentEnv = freshEnv;
      lastServerEnv = freshEnv;
      if (typeof onRefresh === 'function') {
        try { await onRefresh({ ...freshEnv }, delta); } catch {}
      }
      return { env: { ...freshEnv }, delta };
    } catch {
      return null;
    } finally {
      if (activeAbort === controller) activeAbort = undefined;
    }
  }

  async function resolveInitial() {
    if (platform === 'win32') {
      currentEnv = userEnvironment({ processEnv, shellEnv: {}, platform, homeDir, existsSync: checkExists });
      lastServerEnv = currentEnv;
      return { ...currentEnv };
    }
    const candidates = shells ?? candidateShells(processEnv, platform);
    const primaryShell = candidates[0] ?? '';
    const cached = cachedShellEnvironment(cachePath, primaryShell);
    if (cached) {
      currentEnv = userEnvironment({ processEnv, shellEnv: cached.env, platform, homeDir, existsSync: checkExists });
      lastServerEnv = currentEnv;
      if (!disposed) {
        refreshPromise = refreshInBackground(candidates, cached);
      }
      return { ...currentEnv };
    }
    const controller = new AbortController();
    activeAbort = controller;
    let probed = null;
    try {
      probed = await probe({ shells: candidates, timeoutMs, signal: controller.signal, processEnv });
    } catch {
      probed = null;
    } finally {
      if (activeAbort === controller) activeAbort = undefined;
    }
    if (probed?.values?.PATH) {
      currentEnv = userEnvironment({ processEnv, shellEnv: probed.values, platform, homeDir, existsSync: checkExists });
      lastServerEnv = currentEnv;
      if (!disposed) {
        await saveShellEnvironmentCache(cachePath, probed.shell, probed.values);
      }
      return { ...currentEnv };
    }
    // Probe failed or timed out on first launch: fall back gracefully without writing a partial cache.
    currentEnv = userEnvironment({ processEnv, shellEnv: {}, platform, homeDir, existsSync: checkExists });
    lastServerEnv = currentEnv;
    return { ...currentEnv };
  }

  async function resolveUserEnvironment() {
    if (currentEnv) return { ...currentEnv };
    initialPromise ??= resolveInitial();
    const resolved = await initialPromise;
    return currentEnv ? { ...currentEnv } : resolved;
  }

  function waitForRefresh() {
    return refreshPromise ?? Promise.resolve(null);
  }

  function dispose() {
    disposed = true;
    activeAbort?.abort();
    activeAbort = undefined;
  }

  return {
    userEnvironment: resolveUserEnvironment,
    waitForRefresh,
    dispose,
  };
}

module.exports = {
  AGENT_KEYS,
  SHELL_KEYS,
  ALLOWED_SHELL_KEYS,
  ALLOWED_UNSET_KEYS,
  PROXY_KEYS,
  mergePaths,
  isValidEnvValue,
  hasProxyCredentials,
  allowedShellEnvironment,
  cacheableShellEnvironment,
  posixCliDirectories,
  windowsCliDirectories,
  claudeInstallDirectory,
  shellProbeScript,
  markedShellEnvironment,
  candidateShells,
  probeInteractiveLoginShell,
  cachedShellEnvironment,
  saveShellEnvironmentCache,
  userEnvironment,
  serverEnvDelta,
  applyServerEnvMessage,
  attachParentEnvPipe,
  createShellEnvironment,
};
