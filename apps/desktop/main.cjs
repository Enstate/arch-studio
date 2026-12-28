const { app, BrowserWindow, session, shell, ipcMain, Menu, dialog, nativeTheme } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { createDesktopUpdates } = require('./updates.cjs');
const { menuLabels, menuLocale } = require('./menu-labels.cjs');
const { createAgentSetup } = require('./agent-setup.cjs');
const { createShellEnvironment } = require('./shell-env.cjs');
app.setName('Arch Studio');
let server;
let quitting = false;
let updates;
let agentSetup;
let shellEnv;
let pendingServerEnvDelta;
const windows = process.platform === 'win32';
const executable = name => windows ? `${name}.exe` : name;
function stopServer() {
  pendingServerEnvDelta = undefined;
  if (!server) return;
  // Windows has no process groups; taskkill /T stops the server and the builds it started.
  if (windows) spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else try { process.kill(-server.pid, 'SIGTERM'); } catch {}
  server = undefined;
}
function sendServerEnvDelta(delta) {
  if (quitting || !delta) return;
  if (!server) {
    pendingServerEnvDelta = delta;
    return;
  }
  if (!server.stdin || server.stdin.destroyed || !server.stdin.writable) return;
  try {
    server.stdin.write(`${JSON.stringify({ archStudioEnv: delta })}\n`);
  } catch {}
}
function desktopShellEnvironment() {
  if (!shellEnv) {
    let cachePath;
    try { cachePath = path.join(app.getPath('userData'), 'shell-env.json'); } catch {}
    shellEnv = createShellEnvironment({
      cachePath,
      onRefresh: (_freshEnv, delta) => {
        sendServerEnvDelta(delta);
      },
    });
  }
  return shellEnv;
}
const sharedUserEnvironment = () => desktopShellEnvironment().userEnvironment();
async function serverEnvironment(resources) {
  const env = await sharedUserEnvironment();
  if (process.env.ARCH_HOME && !path.isAbsolute(process.env.ARCH_HOME)) throw new Error('ARCH_HOME must be absolute');
  return { ...env, ...(process.env.ARCH_HOME ? { ARCH_HOME: process.env.ARCH_HOME } : {}), ARCH_VIEWER_ROOT: path.join(resources, 'viewer'), ARCH_BUN: path.join(resources, executable('bun')), ARCH_CLIENT_ROOT: path.join(resources, 'client'), ARCH_STUDIO_PORT: '0', ARCH_STUDIO_PARENT_PIPE: '1' };
}
function validBootstrapUrl(value) { return typeof value === 'string' && /^http:\/\/127\.0\.0\.1:\d+\/#studio=[a-f0-9]{64}$/.test(value); }
async function startServer() {
  const resources = process.resourcesPath;
  const env = await serverEnvironment(resources);
  if (quitting) throw new Error('Arch Studio is quitting');
  // A detached Windows child would open its own console window.
  server = spawn(path.join(resources, executable('arch-server')), [], { env, stdio: ['pipe', 'pipe', 'pipe'], detached: !windows, windowsHide: true });
  server.stdin?.on('error', () => {});
  if (pendingServerEnvDelta) {
    const delta = pendingServerEnvDelta;
    pendingServerEnvDelta = undefined;
    sendServerEnvDelta(delta);
  }
  return new Promise((resolve, reject) => {
    let pending = '';
    let settled = false;
    const child = server;
    const detachStdout = () => {
      child.stdout.off('data', onData);
      child.stdout.resume();
    };
    const timer = setTimeout(() => fail(new Error('Studio server startup timed out')), 30000);
    const fail = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detachStdout();
      reject(error);
    };
    const onData = data => {
      if (settled) return;
      pending += data.toString();
      if (pending.length > 65536) return fail(new Error('Invalid server readiness output'));
      while (pending.includes('\n')) {
        const index = pending.indexOf('\n');
        const line = pending.slice(0, index); pending = pending.slice(index + 1);
        try {
          const message = JSON.parse(line);
          if (message.archStudioReady && validBootstrapUrl(message.bootstrapUrl)) {
            settled = true;
            clearTimeout(timer);
            pending = '';
            detachStdout();
            resolve(message.bootstrapUrl);
            return;
          }
        } catch {}
      }
    };
    child.once('error', fail);
    child.once('exit', code => {
      if (!settled) fail(new Error(quitting ? 'Arch Studio is quitting' : `Studio server exited (${code})`));
      if (server === child && !quitting) app.quit();
    });
    child.stderr.on('data', data => process.stderr.write(data));
    child.stdout.on('data', onData);
  });
}
// Project files opened from Finder, Explorer or the command line wait here until Studio's page takes them.
const projectFiles = [];
let deliverProjectFile;
function receiveProjectFile(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !/\.archproject$/i.test(file)) return;
  if (deliverProjectFile) deliverProjectFile(file); else projectFiles.push(file);
}
// macOS reports opened documents through open-file, also before the app is ready.
app.on('open-file', (event, file) => { event.preventDefault(); receiveProjectFile(file); });
// Windows and Linux start a second process with the file. It hands the file to the first and quits.
if (process.platform !== 'darwin') {
  if (!app.requestSingleInstanceLock()) app.quit();
  app.on('second-instance', (_event, argv) => { for (const file of argv.slice(1)) receiveProjectFile(file); });
  for (const file of process.argv.slice(1)) receiveProjectFile(file);
}
app.on('before-quit', () => { quitting = true; shellEnv?.dispose(); updates?.dispose(); agentSetup?.dispose(); stopServer(); });
app.on('window-all-closed', () => app.quit());
app.whenReady().then(async () => {
  // Stay untrusted until the local Studio server finishes starting and reports its bootstrap URL.
  let origin;
  let studioBootstrapUrl;
  // Every permission is refused except pointer lock for Studio's own page: walk mode and the
  // dollhouse's free look keep the mouse inside the viewer while it turns the camera.
  const studioPage = url => { try { return !!origin && new URL(url).origin === origin; } catch { return false; } };
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback, details) => callback(permission === 'pointerLock' && studioPage(details.requestingUrl)));
  session.defaultSession.setPermissionCheckHandler((_contents, permission, requestingOrigin) => permission === 'pointerLock' && studioPage(requestingOrigin));
  const dev = !app.isPackaged && process.env.ARCH_STUDIO_DEV_URL;
  // Start the local server immediately so BrowserWindow creation and IPC wiring overlap with boot.
  const serverReady = dev ? Promise.resolve(dev) : startServer();
  serverReady.catch(() => {});
  const backgroundColor = () => nativeTheme.shouldUseDarkColors ? '#121212' : '#ffffff';
  const developmentIcon = !app.isPackaged ? path.join(app.getAppPath(), 'icon.png') : undefined;
  if (developmentIcon) app.dock?.setIcon(developmentIcon);
  const window = new BrowserWindow({
    width: 1440, height: 960, backgroundColor: backgroundColor(), icon: developmentIcon,
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 19 } } : {}),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, preload: path.join(app.getAppPath(), 'preload.cjs') },
  });
  const trustedFrame = event => {
    try { return !!origin && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame && new URL(event.senderFrame.url).origin === origin; }
    catch { return false; }
  };
  const windowState = () => ({ fullscreen: window.isFullScreen() });
  ipcMain.handle('desktop:window-state', event => {
    if (!trustedFrame(event)) throw new Error('Window state requires the local Studio main frame');
    return windowState();
  });
  ipcMain.handle('desktop:choose-project-directory', async (event, ...args) => {
    if (!trustedFrame(event) || args.length) throw new Error('Directory selection requires the local Studio main frame and no arguments');
    const selection = await dialog.showOpenDialog(window, { properties: ['openDirectory'] });
    if (!trustedFrame(event)) throw new Error('Directory selection requires the local Studio main frame');
    return selection.canceled ? null : selection.filePaths[0] ?? null;
  });
  ipcMain.handle('desktop:take-project-files', event => {
    if (!trustedFrame(event)) throw new Error('Project files require the local Studio main frame');
    return projectFiles.splice(0);
  });
  deliverProjectFile = file => {
    if (window.isDestroyed()) { projectFiles.push(file); return; }
    if (window.isMinimized()) window.restore();
    window.focus();
    try {
      if (origin && new URL(window.webContents.mainFrame.url).origin === origin) { window.webContents.send('desktop:project-file', file); return; }
    } catch {}
    projectFiles.push(file);
  };
  const publishWindowState = () => {
    if (window.isDestroyed()) return;
    try {
      if (origin && new URL(window.webContents.mainFrame.url).origin === origin) window.webContents.send('desktop:window-state', windowState());
    } catch {}
  };
  window.on('enter-full-screen', publishWindowState);
  window.on('leave-full-screen', () => {
    if (window.isDestroyed()) return;
    if (process.platform === 'darwin') window.setWindowButtonPosition({ x: 16, y: 19 });
    publishWindowState();
  });
  const syncAppearance = () => { if (!window.isDestroyed()) window.setBackgroundColor(backgroundColor()); };
  nativeTheme.on('updated', syncAppearance);
  window.once('closed', () => nativeTheme.removeListener('updated', syncAppearance));
  // Defer requiring electron-updater until after the window loads (and skip it entirely in dev/preview).
  const desktopUpdates = () => {
    if (updates) return updates;
    const enabled = app.isPackaged && !!process.resourcesPath && existsSync(path.join(process.resourcesPath, 'app-update.yml'));
    if (!enabled) {
      const state = { currentVersion: app.getVersion(), status: 'disabled', message: 'Updates require an installed release build.' };
      updates = {
        getState: () => state,
        check: async () => state,
        download: async () => state,
        install: async () => state,
        start: async () => {},
        dispose: () => {},
      };
      return updates;
    }
    const { autoUpdater } = require('electron-updater');
    updates = createDesktopUpdates({
      app, updater: autoUpdater,
      publish: state => { if (!window.isDestroyed()) window.webContents.send('desktop:update-state', state); },
      beforeInstall: () => {
        // Keep ownership of the loopback port until Squirrel actually quits us.
        // Block renderer commands while native installation is being prepared.
        origin = undefined;
        window.setEnabled(false);
      },
      recoverInstall: async () => {
        origin = new URL(studioBootstrapUrl).origin;
        window.setEnabled(true);
      },
    });
    return updates;
  };
  for (const [name, method] of [['state', 'getState'], ['check', 'check'], ['download', 'download'], ['install', 'install']]) {
    ipcMain.handle(`desktop:update-${name}`, event => {
      if (!trustedFrame(event)) throw new Error('Update request requires the local Studio main frame');
      return desktopUpdates()[method]();
    });
  }
  agentSetup = createAgentSetup({
    environment: sharedUserEnvironment,
    publish: state => {
      if (window.isDestroyed()) return;
      try { if (origin && new URL(window.webContents.mainFrame.url).origin === origin) window.webContents.send('desktop:agent-setup', state); } catch {}
    },
    openExternal: url => shell.openExternal(url),
    openPath: file => shell.openPath(file),
  });
  const agentRequest = (event, args, count, valid = () => true) => {
    if (!trustedFrame(event) || args.length !== count || !valid(...args)) throw new Error('Agent setup requires the local Studio main frame and valid arguments');
  };
  const supportedAgent = provider => provider === 'claude' || provider === 'codex';
  ipcMain.handle('desktop:agent-setup-state', (event, ...args) => { agentRequest(event, args, 0); return agentSetup.getState(); });
  ipcMain.handle('desktop:agent-install', (event, ...args) => { agentRequest(event, args, 1, supportedAgent); return agentSetup.install(args[0]); });
  ipcMain.handle('desktop:agent-sign-in', (event, ...args) => { agentRequest(event, args, 1, supportedAgent); return agentSetup.signIn(args[0]); });
  ipcMain.handle('desktop:agent-sign-in-code', (event, ...args) => { agentRequest(event, args, 1, code => typeof code === 'string' && code.length <= 4096); return agentSetup.submitCode(args[0]); });
  ipcMain.handle('desktop:agent-sign-in-open', (event, ...args) => { agentRequest(event, args, 0); return agentSetup.openSignInPage(); });
  ipcMain.handle('desktop:agent-sign-in-cancel', (event, ...args) => { agentRequest(event, args, 0); return agentSetup.cancelSignIn(); });
  const systemLanguages = [...app.getPreferredSystemLanguages(), app.getLocale()];
  // Windows and Linux spell-check in the chosen languages. macOS detects the language itself.
  const spellingLanguages = { en: ['en-US', 'en-GB', 'en'], de: ['de-DE', 'de'], es: ['es-ES', 'es-419', 'es-MX', 'es'], pt: ['pt-BR', 'pt-PT', 'pt'] };
  const applySpellingLanguage = locale => {
    if (process.platform === 'darwin') return;
    const available = new Set(session.defaultSession.availableSpellCheckerLanguages);
    const language = spellingLanguages[locale].find(code => available.has(code));
    if (language) session.defaultSession.setSpellCheckerLanguages([language]);
  };
  let currentLocale;
  let currentMenuLabels;
  const applyMenuLocale = locale => {
    if (locale === currentLocale || window.isDestroyed()) return;
    currentLocale = locale;
    currentMenuLabels = menuLabels(locale);
    const labels = currentMenuLabels;
    applySpellingLanguage(locale);
    const checkForUpdates = { label: labels.checkForUpdates, click: () => { void desktopUpdates().check(); } };
    const settings = { label: labels.settings, accelerator: 'CmdOrCtrl+,', click: () => { if (!window.isDestroyed()) window.webContents.send('desktop:open-settings'); } };
    const appMenu = process.platform === 'darwin' ? [
      { label: labels.about, role: 'about' },
      checkForUpdates,
      { type: 'separator' },
      settings,
      { type: 'separator' },
      { role: 'services' },
      { type: 'separator' },
      { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
      { type: 'separator' },
      { role: 'quit' },
    ] : [settings, checkForUpdates, { type: 'separator' }, { role: 'quit' }];
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: 'Arch Studio', submenu: appMenu },
      { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
    ]));
  };
  let localeUrl;
  let localeHost;
  const cookies = session.defaultSession.cookies;
  let localeRevision = 0;
  const refreshMenuLocale = async () => {
    if (!localeUrl) return;
    const revision = ++localeRevision;
    const preferences = await cookies.get({ url: `${localeUrl}/`, name: 'arch-locale' }).catch(() => []);
    if (revision === localeRevision) applyMenuLocale(menuLocale(preferences[0]?.value, systemLanguages));
  };
  const localeChanged = (_event, cookie) => {
    if (localeHost && cookie.name === 'arch-locale' && cookie.domain.replace(/^\./, '') === localeHost && cookie.path === '/') {
      void refreshMenuLocale();
    }
  };
  cookies.on('changed', localeChanged);
  window.once('closed', () => { ++localeRevision; cookies.removeListener('changed', localeChanged); });
  applyMenuLocale(menuLocale(undefined, systemLanguages));
  // Spelling suggestions and editing commands for Studio's own page. Other frames, such as the
  // PDF viewer, keep no menu. A page that handles right-click itself never reaches this.
  window.webContents.on('context-menu', (_event, params) => {
    try { if (!origin || new URL(params.pageURL).origin !== origin || new URL(params.frameURL || params.pageURL).origin !== origin) return; }
    catch { return; }
    const labels = currentMenuLabels;
    const { editFlags } = params;
    const items = [];
    if (params.isEditable && params.misspelledWord) {
      for (const suggestion of params.dictionarySuggestions.slice(0, 6)) items.push({ label: suggestion, click: () => { if (!window.isDestroyed()) window.webContents.replaceMisspelling(suggestion); } });
      if (!items.length) items.push({ label: labels.noSuggestions, enabled: false });
      items.push({ type: 'separator' }, { label: labels.addToDictionary, click: () => session.defaultSession.addWordToSpellCheckerDictionary(params.misspelledWord) }, { type: 'separator' });
    }
    if (params.isEditable) {
      items.push(
        { role: 'cut', label: labels.cut, enabled: editFlags.canCut },
        { role: 'copy', label: labels.copy, enabled: editFlags.canCopy },
        { role: 'paste', label: labels.paste, enabled: editFlags.canPaste },
        { type: 'separator' },
        { role: 'selectAll', label: labels.selectAll, enabled: editFlags.canSelectAll },
      );
    } else if (params.selectionText.trim()) items.push({ role: 'copy', label: labels.copy, enabled: editFlags.canCopy });
    if (items.length) Menu.buildFromTemplate(items).popup({ window });
  });
  window.webContents.on('will-navigate', (event, url) => { try { if (!origin || new URL(url).origin !== origin) event.preventDefault(); } catch { event.preventDefault(); } });
  window.webContents.on('will-redirect', (event, url) => { try { if (!origin || new URL(url).origin !== origin) event.preventDefault(); } catch { event.preventDefault(); } });
  window.webContents.setWindowOpenHandler(({url}) => {
    try {
      const target = new URL(url);
      if (origin && target.origin === origin && /^\/api\/(references|artifacts|exports)\//.test(target.pathname)) window.webContents.downloadURL(target.href);
    } catch {}
    return { action: 'deny' };
  });
  ipcMain.on('open-external-link', (event, url) => {
    if (!trustedFrame(event)) return;
    try { if (new URL(url).protocol === 'https:') void shell.openExternal(url); } catch {}
  });
  // Chromium's built-in PDF viewer renders inside its own extension frame. Allow only that
  // extension, so reference PDFs display while every other foreign frame stays blocked.
  // Extension URLs have an opaque "null" origin, so match the scheme and extension ID.
  const pdfViewer = url => url.protocol === 'chrome-extension:' && url.host === 'mhjfbmdgcfjbbpaeojofohoefgiehjai';
  window.webContents.on('will-frame-navigate', event => { try { const target = new URL(event.url); if ((!origin || target.origin !== origin) && !pdfViewer(target)) event.preventDefault(); } catch { event.preventDefault(); } });
  window.webContents.on('will-navigate', (event, url) => {
    try { if (new URL(url).protocol === 'https:') { event.preventDefault(); } } catch {}
  });
  // A page that runs out of memory, such as on a model too heavy to open, reloads with its session.
  // A second crash within a minute asks first, so a page that keeps crashing cannot loop.
  let lastCrash = -Infinity;
  window.webContents.on('render-process-gone', async (_event, details) => {
    if (quitting || window.isDestroyed() || details.reason === 'clean-exit') return;
    const repeated = Date.now() - lastCrash < 60_000;
    lastCrash = Date.now();
    if (repeated) {
      const labels = currentMenuLabels;
      const { response } = await dialog.showMessageBox(window, { type: 'warning', message: labels.pageCrashed, detail: labels.pageCrashedDetail, buttons: [labels.reopen, labels.quit], defaultId: 0, cancelId: 1 });
      if (response === 1) { app.quit(); return; }
    }
    if (!window.isDestroyed()) window.webContents.reload();
  });
  try {
    const bootstrapUrl = await serverReady;
    if (quitting || window.isDestroyed()) { stopServer(); return; }
    if (!validBootstrapUrl(bootstrapUrl)) throw new Error('Invalid local Studio bootstrap URL');
    studioBootstrapUrl = bootstrapUrl;
    const parsedBootstrap = new URL(bootstrapUrl);
    origin = parsedBootstrap.origin;
    localeUrl = parsedBootstrap.origin;
    localeHost = parsedBootstrap.hostname;
    void refreshMenuLocale();
    await window.loadURL(bootstrapUrl);
    if (!quitting && !window.isDestroyed()) void desktopUpdates().start();
  } catch (error) {
    if (!window.isDestroyed()) window.destroy();
    throw error;
  }
}).catch(error => { if (!quitting) console.error(error.message); stopServer(); app.quit(); });
