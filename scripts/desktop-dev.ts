import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
const root = fileURLToPath(new URL('..', import.meta.url));
// One development store for every checkout, so worktrees open the same projects.
const archHome = process.env.ARCH_HOME ?? join(homedir(), '.arch-studio', 'dev-store');
if (!isAbsolute(archHome)) throw new Error('ARCH_HOME must be absolute');
const port = process.env.ARCH_STUDIO_PORT ?? '3101';
if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('Invalid Studio port');
const origin = `http://127.0.0.1:${port}`;
const children: ReturnType<typeof spawn>[] = [];
let stopping = false;
function cleanup() { stopping = true; for (const child of children) { try { process.kill(-child.pid!, 'SIGTERM'); } catch {} } }
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { cleanup(); process.exit(0); });
process.on('exit', cleanup);
try {
  try { await fetch(origin); throw new Error(`Port ${port} is occupied. Choose a free ARCH_STUDIO_PORT.`); } catch (error) { if (!(error instanceof TypeError)) throw error; }
  const studio = spawn(process.execPath, ['run', 'dev'], { cwd: root, env: { ...process.env, ARCH_HOME: archHome, ARCH_STUDIO_PORT: port }, stdio: ['inherit', 'pipe', 'inherit'], detached: true });
  children.push(studio);
  const bootstrapPattern = new RegExp(`Open Arch Studio:\\s*(http:\\/\\/127\\.0\\.0\\.1:${port}\\/#studio=[a-f0-9]{64})`);
  const bootstrapUrl = await new Promise<string>((resolveReady, rejectReady) => {
    let output = '';
    let settled = false;
    const detach = () => {
      studio.stdout!.off('data', onData);
      studio.stdout!.resume();
    };
    const timer = setTimeout(() => fail(new Error('Studio did not become ready')), 60_000);
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detach();
      rejectReady(error);
    };
    const onData = (data: Buffer) => {
      if (settled) return;
      output = (output + String(data)).slice(-65536);
      const match = output.match(bootstrapPattern);
      if (!match?.[1]) return;
      settled = true;
      clearTimeout(timer);
      detach();
      resolveReady(match[1]);
    };
    studio.stdout!.on('data', onData);
    studio.once('error', fail);
    studio.once('exit', () => {
      if (!settled) fail(new Error('Studio did not become ready'));
      if (!stopping) { cleanup(); process.exitCode = 1; }
    });
  });
  const require = createRequire(resolve(root, 'apps/desktop/package.json'));
  const electronEnvironment: NodeJS.ProcessEnv = { ...process.env, ARCH_HOME: archHome, ARCH_STUDIO_DEV_URL: bootstrapUrl };
  delete electronEnvironment.ELECTRON_RUN_AS_NODE;
  const electron = spawn(require('electron'), [resolve(root, 'apps/desktop'), `--user-data-dir=${resolve(root, '.arch/desktop-profile')}`], { cwd: root, env: electronEnvironment, stdio: 'inherit', detached: true });
  children.push(electron);
  await new Promise<void>((done, reject) => { electron.once('exit', () => done()); electron.once('error', reject); });
} finally { cleanup(); }
