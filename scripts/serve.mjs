import studio from '../apps/studio/dist/server/server.js';
import shellEnv from '../apps/desktop/shell-env.cjs';
import { join, resolve, sep } from 'node:path';
import { readdir, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
const client = await realpath(resolve(process.env.ARCH_CLIENT_ROOT ?? fileURLToPath(new URL('../apps/studio/dist/client', import.meta.url))));
// Pre-index static client files at startup so API and serverFn requests never hit realpath() misses.
const staticFiles = new Map();
async function indexClient(directory, prefix = '') {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name.includes('\\') || entry.name.includes('\0') || entry.isSymbolicLink()) continue;
    const full = join(directory, entry.name);
    const real = await realpath(full);
    if (!real.startsWith(client + sep)) continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await indexClient(real, relative);
    else if (entry.isFile()) {
      staticFiles.set(`/${relative}`, {
        path: real,
        type: Bun.file(real).type,
        immutable: relative.startsWith('assets/'),
      });
    }
  }
}
await indexClient(client);
process.env.ARCH_STUDIO_BOOTSTRAP = randomBytes(32).toString('hex');
const rawPort = process.env.ARCH_STUDIO_PORT ?? '0';
if (!/^\d+$/.test(rawPort) || Number(rawPort) > 65535) throw new Error('Invalid ARCH_STUDIO_PORT');
const server = Bun.serve({
  hostname: '127.0.0.1', port: Number(rawPort),
  async fetch(request) {
    const url = new URL(request.url);
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { return new Response('Bad path', { status: 400 }); }
    const segments = pathname.split('/');
    if (segments.some(part => part.startsWith('.') || part.includes('\\') || part.includes('\0'))) return new Response('Not found', { status: 404 });
    if (request.method === 'GET' || request.method === 'HEAD') {
      const asset = staticFiles.get(pathname);
      if (asset) {
        const headers = asset.immutable
          ? { 'Content-Type': asset.type, 'Cache-Control': 'public, max-age=31536000, immutable' }
          : { 'Content-Type': asset.type };
        return new Response(request.method === 'HEAD' ? null : Bun.file(asset.path), { headers });
      }
    }
    return studio.fetch(request);
  },
});
console.log(JSON.stringify({ archStudioReady: true, origin: server.url.origin, bootstrapUrl: `${server.url.origin}/#studio=${process.env.ARCH_STUDIO_BOOTSTRAP}` }));
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  server.stop(true);
  process.exit(0);
}
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, shutdown);
if (process.env.ARCH_STUDIO_PARENT_PIPE === '1') {
  // Accept allowlisted live env updates ({ archStudioEnv: { set, unset } }) and exit when the desktop pipe closes.
  shellEnv.attachParentEnvPipe(process.stdin, shutdown, process.env);
}
