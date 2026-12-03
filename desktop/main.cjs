const { app, BrowserWindow, ipcMain, shell, protocol, net, Notification, Tray, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { Readable } = require('node:stream');
const { autoUpdater } = require('electron-updater');

const mediaTypes = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
};
// Videos need byte-range responses (206) to load and seek; net.fetch on file:// does not provide them.
function serveMediaFile(request, assetPath, contentType) {
  const size = fs.statSync(assetPath).size;
  const headers = { 'Content-Type': contentType, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
  const match = /^bytes=(\d*)-(\d*)$/.exec((request.headers.get('range') || '').trim());
  if (!match || (!match[1] && !match[2])) {
    return new Response(Readable.toWeb(fs.createReadStream(assetPath)), {
      status: 200, headers: { ...headers, 'Content-Length': String(size) },
    });
  }
  let start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  let end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start >= size || start > end) {
    return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
  }
  return new Response(Readable.toWeb(fs.createReadStream(assetPath, { start, end })), {
    status: 206,
    headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) },
  });
}

const scheme = 'yurei';
const contentScheme = 'yurei-app';
const indexPath = path.join(app.getAppPath(), 'index.html');
let mainWindow;
let tray = null;
// Closing the window only hides it to the tray so reminders keep working.
// This flag is set when the app really has to exit (tray "Quitter", update install).
let isQuitting = false;
let trayHintShown = false;
const activeNotifications = new Set();
let launchHidden = process.argv.includes('--hidden');
// Windows only delivers toast notifications for an app with an AppUserModelID
// matching its Start menu shortcut (electron-builder uses build.appId).
const appUserModelId = 'com.yurei.cs2team';
if (process.platform === 'win32') app.setAppUserModelId(appUserModelId);
// Taskbar pins made with older versions carry Electron's default ID (electron.app.Yurei),
// so Windows shows the open window apart from the pinned icon. Align those pins with ours.
function repairPinnedShortcuts() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  const pinned = path.join(app.getPath('appData'), 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar');
  let names = [];
  try { names = fs.readdirSync(pinned).filter(name => name.toLowerCase().endsWith('.lnk')); } catch { return; }
  const exe = path.resolve(process.execPath).toLowerCase();
  for (const name of names) {
    const link = path.join(pinned, name);
    try {
      const details = shell.readShortcutLink(link);
      if (path.resolve(details.target || '').toLowerCase() !== exe || details.appUserModelId === appUserModelId) continue;
      shell.writeShortcutLink(link, 'update', { appUserModelId });
    } catch { /* a shortcut we cannot read or write is left as is */ }
  }
}
const updateEnforcementEnabled = app.isPackaged && process.platform === 'win32';
let updateStatus = { state: updateEnforcementEnabled ? 'checking' : 'unavailable' };
const preferencePath = () => path.join(app.getPath('userData'), 'preferences.json');
function readPreferences() {
  try {
    const saved = JSON.parse(fs.readFileSync(preferencePath(), 'utf8'));
    return { launchAtStartup: saved.launchAtStartup !== false, notifications: saved.notifications !== false };
  } catch {
    return { launchAtStartup: true, notifications: true };
  }
}
function writePreferences(patch) {
  const current = readPreferences();
  const next = { ...current, ...patch };
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  fs.writeFileSync(preferencePath(), JSON.stringify(next, null, 2), 'utf8');
  applyLoginItem(next.launchAtStartup);
  return next;
}
function applyLoginItem(openAtLogin) {
  // Started with Windows: go straight to the tray instead of opening a window.
  if (process.platform === 'win32') app.setLoginItemSettings({ openAtLogin, args: ['--hidden'] });
}
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) { createWindow(); return; }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}
function quitApp() {
  isQuitting = true;
  app.quit();
}
function createTray() {
  if (tray) return;
  tray = new Tray(path.join(app.getAppPath(), 'yurei.ico'));
  tray.setToolTip('Yurei');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Ouvrir Yurei', click: showMainWindow },
    { type: 'separator' },
    { label: 'Quitter Yurei', click: quitApp },
  ]));
  tray.on('click', showMainWindow);
  tray.on('double-click', showMainWindow);
}

protocol.registerSchemesAsPrivileged([{
  scheme: contentScheme,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
}]);

function loadApp(query = {}) {
  const target = new URL(`${contentScheme}://desktop/index.html`);
  for (const [key, value] of Object.entries(query)) target.searchParams.set(key, value);
  return mainWindow.loadURL(target.toString());
}

function publishUpdateStatus(state, details = {}) {
  updateStatus = { state, ...details };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:update-status', updateStatus);
  }
}

function parseAuthCallback(deepLink) {
  if (!deepLink) return null;
  let callback;
  try {
    callback = new URL(deepLink);
  } catch {
    return null;
  }
  const isResetRoute = callback.protocol === `${scheme}:` && callback.hostname === 'reset-password';
  const isAuthRoute = callback.protocol === `${scheme}:` && callback.hostname === 'auth' && callback.pathname === '/callback';
  if (!isResetRoute && !isAuthRoute) return null;
  const query = Object.fromEntries(callback.searchParams.entries());
  const fragment = new URLSearchParams(callback.hash.replace(/^#/, ''));
  if (callback.hash) query.hash = callback.hash.slice(1);
  // Supabase can redirect both confirmation and recovery links through the configured
  // reset-password URI. Trust the OTP type when present so signup confirmations do
  // not open the password-reset screen.
  const otpType = query.type || fragment.get('type') || '';
  const isRecovery = isResetRoute && (!otpType || otpType === 'recovery');
  query.yurei_callback = isRecovery ? 'recovery' : 'auth';
  return query;
}

function openAuthCallback(deepLink) {
  const query = parseAuthCallback(deepLink);
  if (!query) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    loadApp(query);
    mainWindow.show();
    mainWindow.focus();
  } else {
    app.whenReady().then(() => createWindow(query));
  }
}

function createWindow(query = {}) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 700,
    title: 'Yurei',
    icon: path.join(app.getAppPath(), 'yurei.ico'),
    backgroundColor: '#0b0d11',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Keep reminder timers running at normal speed while hidden in the tray.
      backgroundThrottling: false,
    },
  });
  mainWindow.on('close', event => {
    if (isQuitting || process.platform !== 'win32') return;
    event.preventDefault();
    mainWindow.hide();
    if (!trayHintShown && readPreferences().notifications && Notification.isSupported()) {
      trayHintShown = true;
      const hint = new Notification({
        title: 'Yurei reste actif',
        body: 'Yurei continue dans la barre des tâches pour tes rappels. Clic droit sur l’icône pour quitter.',
        icon: path.join(app.getAppPath(), 'yurei.ico'),
      });
      hint.on('click', showMainWindow);
      hint.show();
    }
  });

  // This is a desktop app: keep the UI at native 100% scale and block browser zoom shortcuts.
  mainWindow.webContents.setZoomFactor(1);
  mainWindow.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !(input.control || input.meta)) return;
    const key = input.key.toLowerCase();
    if (key === '+' || key === '=' || key === '-' || key === '_' || key === '0') {
      event.preventDefault();
    }
  });
  const hideAtLaunch = launchHidden && !query.yurei_callback;
  launchHidden = false;
  if (!hideAtLaunch) {
    mainWindow.maximize();
    mainWindow.show();
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith('https://') || url.startsWith(`${scheme}://`)) {
      event.preventDefault();
      if (url.startsWith('https://')) shell.openExternal(url);
      else openAuthCallback(url);
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  loadApp(query);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    openAuthCallback(argv.find(arg => arg.toLowerCase().startsWith(`${scheme}://`)));
    showMainWindow();
  });
  app.on('before-quit', () => { isQuitting = true; });
  app.on('open-url', (event, url) => {
    event.preventDefault();
    openAuthCallback(url);
  });

  app.setAsDefaultProtocolClient(scheme);
  app.whenReady().then(() => {
    const preferences = readPreferences();
    applyLoginItem(preferences.launchAtStartup);
    repairPinnedShortcuts();
    if (process.platform === 'win32') createTray();
    protocol.handle(contentScheme, request => {
      const { host, pathname } = new URL(request.url);
      if (host !== 'desktop') return new Response('Not found', { status: 404 });
      let relativePath;
      try {
        relativePath = decodeURIComponent(pathname).replace(/^[/\\\\]+/, '') || 'index.html';
      } catch {
        return new Response('Not found', { status: 404 });
      }
      const appRoot = path.resolve(app.getAppPath());
      const assetPath = path.resolve(appRoot, relativePath);
      if (assetPath !== appRoot && !assetPath.startsWith(appRoot + path.sep)) {
        return new Response('Not found', { status: 404 });
      }
      try {
        if (!fs.statSync(assetPath).isFile()) return new Response('Not found', { status: 404 });
      } catch {
        return new Response('Not found', { status: 404 });
      }
      const mediaType = mediaTypes[path.extname(assetPath).toLowerCase()];
      if (mediaType) return serveMediaFile(request, assetPath, mediaType);
      return net.fetch(pathToFileURL(assetPath).toString());
    });
    const initialLink = process.argv.find(arg => arg.toLowerCase().startsWith(`${scheme}://`));
    const query = parseAuthCallback(initialLink) || {};
    createWindow(query);
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
    if (updateEnforcementEnabled) {
      autoUpdater.autoDownload = true;
      autoUpdater.autoInstallOnAppQuit = true;
      autoUpdater.on('checking-for-update', () => publishUpdateStatus('checking'));
      autoUpdater.on('update-available', info => publishUpdateStatus('available', { version: info.version }));
      autoUpdater.on('update-not-available', info => publishUpdateStatus('current', { version: info.version }));
      autoUpdater.on('download-progress', progress => publishUpdateStatus('downloading', { percent: Math.round(progress.percent) }));
      autoUpdater.on('before-quit-for-update', () => { isQuitting = true; });
      autoUpdater.on('update-downloaded', info => {
        publishUpdateStatus('downloaded', { version: info.version });
        // Install mandatory updates in place and relaunch without clearing userData.
        setTimeout(() => { isQuitting = true; autoUpdater.quitAndInstall(true, true); }, 1200);
      });
      autoUpdater.on('error', error => publishUpdateStatus('error', { message: error.message }));
      const checkForUpdates = () => autoUpdater.checkForUpdates().catch(error => publishUpdateStatus('error', { message: error.message }));
      setTimeout(checkForUpdates, 1000);
      // Yurei now lives in the tray and is rarely restarted: keep checking so players still get updates.
      setInterval(() => {
        if (!['available', 'downloading', 'downloaded'].includes(updateStatus.state)) checkForUpdates();
      }, 4 * 60 * 60 * 1000);
    }
  });

  ipcMain.handle('app:version', () => app.getVersion());
  ipcMain.handle('app:update-status', () => updateStatus);
  ipcMain.handle('app:check-update', async () => {
    if (!app.isPackaged || process.platform !== 'win32') {
      publishUpdateStatus('unavailable', { message: 'La recherche est disponible dans la version installée.' });
      return updateStatus;
    }
    try {
      await autoUpdater.checkForUpdates();
      return updateStatus;
    } catch (error) {
      publishUpdateStatus('error', { message: error.message });
      return updateStatus;
    }
  });
  ipcMain.handle('app:install-update', () => {
    if (updateStatus.state === 'downloaded') { isQuitting = true; autoUpdater.quitAndInstall(); }
  });
  ipcMain.handle('app:preferences:get', () => readPreferences());
  ipcMain.handle('app:preferences:set', (_event, patch) => {
    if (!patch || typeof patch !== 'object') throw new Error('Préférences invalides');
    const allowed = {};
    if (typeof patch.launchAtStartup === 'boolean') allowed.launchAtStartup = patch.launchAtStartup;
    if (typeof patch.notifications === 'boolean') allowed.notifications = patch.notifications;
    return writePreferences(allowed);
  });
  ipcMain.handle('app:notify', (_event, payload) => {
    if (!readPreferences().notifications || !Notification.isSupported()) return false;
    const title = String(payload?.title || 'Yurei').slice(0, 80);
    const body = String(payload?.body || '').slice(0, 220);
    const notification = new Notification({ title, body, icon: path.join(app.getAppPath(), 'yurei.ico') });
    // Keep a reference until the toast is gone, or Electron may drop its click handler.
    activeNotifications.add(notification);
    const release = () => activeNotifications.delete(notification);
    notification.on('click', () => { release(); showMainWindow(); });
    notification.on('close', release);
    notification.show();
    setTimeout(release, 10 * 60 * 1000);
    return true;
  });

  // With the tray, windows are hidden rather than closed; only quit when asked to.
  app.on('window-all-closed', () => { if (process.platform !== 'darwin' && isQuitting) app.quit(); });
}

