const { app, BrowserWindow, ipcMain, net, safeStorage, shell, nativeTheme, dialog, protocol, Notification, Tray, Menu, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');

const mediaLib = require('./media.js');
const updaterLib = require('./updater.js');
const RUN = global.__docket || { version: (() => { try { return require('./version.json').version; } catch (e) { return '0.0.0'; } })() };
mediaLib.registerScheme(protocol);
const API = 'https://api.smartsheet.com/2.0';
let token = null;

const tokFile = () => path.join(app.getPath('userData'), 'token.bin');
function loadToken() {
  try {
    const b = fs.readFileSync(tokFile());
    if (safeStorage.isEncryptionAvailable()) token = safeStorage.decryptString(b);
  } catch (e) { token = null; }
}
function saveToken(t) {
  token = t;
  try {
    if (safeStorage.isEncryptionAvailable()) {
      fs.mkdirSync(path.dirname(tokFile()), { recursive: true });
      fs.writeFileSync(tokFile(), safeStorage.encryptString(t), { mode: 0o600 });
    }
  } catch (e) { /* token stays in memory for this session */ }
}
function clearToken() {
  token = null;
  try { fs.unlinkSync(tokFile()); } catch (e) {}
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
let active = 0; const queue = []; const MAX = 5;
function run(fn) { return new Promise((res, rej) => { queue.push({ fn, res, rej }); pump(); }); }
function pump() {
  while (active < MAX && queue.length) {
    const j = queue.shift(); active++;
    j.fn().then(j.res, j.rej).finally(() => { active--; pump(); });
  }
}
async function doFetch(method, p, body, tok) {
  for (let i = 0; i < 4; i++) {
    const r = await net.fetch(API + p, {
      method,
      headers: { Authorization: 'Bearer ' + tok, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body == null ? undefined : JSON.stringify(body)
    });
    if (r.status === 429) { await sleep(2000 * (i + 1)); continue; }
    return { status: r.status, text: await r.text() };
  }
  return { status: 429, text: '{"message":"Smartsheet is rate limiting requests. Try again in a minute."}' };
}
const OK_PATH = /^\/[A-Za-z0-9_\-\/.?=&,%:+]*$/;
const OK_METHOD = new Set(['GET', 'POST', 'PUT', 'DELETE']);

ipcMain.handle('ss:request', async (_e, method, p, body) => {
  if (!token) return { status: 401, text: '{"message":"Not connected"}' };
  if (!OK_METHOD.has(method) || typeof p !== 'string' || !OK_PATH.test(p) || p.includes('..')) throw new Error('blocked request');
  return run(() => doFetch(method, p, body, token));
});
ipcMain.handle('ss:status', () => ({ hasToken: !!token }));
ipcMain.handle('ss:setToken', async (_e, t) => {
  t = String(t || '').trim();
  if (!/^[A-Za-z0-9_\-]{20,80}$/.test(t)) return { ok: false, message: 'That does not look like a Smartsheet token.' };
  try {
    const r = await doFetch('GET', '/users/me', null, t);
    if (r.status !== 200) return { ok: false, message: r.status === 401 ? 'Smartsheet rejected that token.' : 'Smartsheet answered with an error (' + r.status + ').' };
    saveToken(t);
    return { ok: true };
  } catch (e) { return { ok: false, message: 'Could not reach Smartsheet. Check your internet connection.' }; }
});
ipcMain.handle('ss:clear', () => { clearToken(); return true; });


// ---- files: only paths the user picked in the native dialog can be uploaded ----
const picked = new Set(); const upTmp = [];
ipcMain.handle('ss:dropFile', async (_e, f) => {
  try {
    if (typeof f !== 'string' || !path.isAbsolute(f)) return { error: 'Could not read that file.' };
    const st = fs.statSync(f); if (!st.isFile()) return { error: 'Drop a file, not a folder.' };
    picked.add(f); return { path: f, name: path.basename(f), size: st.size };
  } catch (x) { return { error: 'Could not read that file.' }; }
});
ipcMain.handle('ss:badge', (_e, n) => { try { n = Math.max(0, Math.min(999, Number(n) || 0)); if (process.platform === 'darwin' && app.dock) app.dock.setBadge(n ? String(n) : ''); else app.setBadgeCount(n); } catch (x) {} return true; });
ipcMain.handle('ss:notify', (e, title, body) => {
  try {
    if (!Notification.isSupported()) return false;
    const n = new Notification({ title: String(title || 'My Docket').slice(0, 120), body: String(body || '').slice(0, 240) });
    n.on('click', () => { const w = BrowserWindow.fromWebContents(e.sender) || BrowserWindow.getAllWindows()[0]; if (w) { if (w.isMinimized()) w.restore(); w.show(); w.focus(); try { w.webContents.send('ss:notifyClick'); } catch (x) {} } });
    n.show(); return true;
  } catch (x) { return false; }
});
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', tif: 'image/tiff', tiff: 'image/tiff',
  pdf: 'application/pdf', mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', webm: 'video/webm',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', psd: 'image/vnd.adobe.photoshop', ai: 'application/postscript' };
ipcMain.handle('ss:pickFile', async e => {
  const win = BrowserWindow.fromWebContents(e.sender);
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], title: 'Choose the file to proof' });
  if (r.canceled || !r.filePaths[0]) return null;
  const f = r.filePaths[0]; const st = fs.statSync(f); picked.add(f);
  return { path: f, name: path.basename(f), size: st.size };
});
ipcMain.handle('ss:upload', async (_e, method, p, file) => {
  if (!token) return { status: 401, text: '{"message":"Not connected"}' };
  if (method !== 'POST' || typeof p !== 'string' || !OK_PATH.test(p) || p.includes('..') || !picked.has(file)) throw new Error('blocked upload');
  const st = fs.statSync(file);
  if (st.size > 30 * 1024 * 1024) return { status: 413, text: '{"message":"Smartsheet limits proof files to 30 MB."}' };
  const buf = fs.readFileSync(file), name = path.basename(file);
  const mime = MIME[path.extname(name).slice(1).toLowerCase()] || 'application/octet-stream';
  const ascii = name.replace(/[^\x20-\x7e]+/g, '_').replace(/["\\]/g, '_');
  const cd = 'attachment; filename="' + ascii + '"' + (ascii !== name ? "; filename*=UTF-8''" + encodeURIComponent(name) : '');
  const tries = [[mime, 'raw'], ['application/octet-stream', 'raw-octet']], fails = [];
  for (const [ct, label] of tries) {
    const r = await net.fetch(API + p, { method: 'POST', headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', 'Content-Type': ct, 'Content-Disposition': cd }, body: buf });
    const t = await r.text();
    if (r.status >= 200 && r.status < 300) return { status: r.status, text: t, mode: label };
    fails.push(label + ' ' + r.status + ': ' + t.slice(0, 140));
    if (r.status === 401 || r.status === 403 || r.status === 404 || r.status === 413) return { status: r.status, text: t, mode: label };
  }
  const b = '----docket' + Date.now().toString(16);
  const body = Buffer.concat([Buffer.from('--' + b + '\r\nContent-Disposition: form-data; name="file"; filename="' + ascii + '"\r\nContent-Type: ' + mime + '\r\n\r\n'), buf, Buffer.from('\r\n--' + b + '--\r\n')]);
  const mp = await net.fetch(API + p, { method: 'POST', headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', 'Content-Type': 'multipart/form-data; boundary=' + b, 'Content-Disposition': cd }, body });
  const mpText = await mp.text();
  if (mp.status >= 200 && mp.status < 300) return { status: mp.status, text: mpText, mode: 'multipart' };
  return { status: mp.status, text: mpText, mode: 'all failed (' + fails.join(' | ') + ')' };
});

// ---- links open in an in-app window that remembers your Smartsheet / Figma / Google sign-ins ----
function openInApp(url) {
  if (!/^https:\/\//.test(url)) return;
  const w = new BrowserWindow({ width: 1240, height: 860, title: 'My Docket', backgroundColor: '#ffffff',
    webPreferences: { partition: 'persist:web', contextIsolation: true, nodeIntegration: false, sandbox: true } });
  w.webContents.setWindowOpenHandler(({ url: u }) => { openInApp(u); return { action: 'deny' }; });
  w.loadURL(url);
}

function createWindow() {
  const dark = nativeTheme.shouldUseDarkColors;
  const w = new BrowserWindow({
    width: 1280, height: 860, minWidth: 720, minHeight: 520, title: 'My Docket',
    backgroundColor: dark ? '#191919' : '#ffffff',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  w.loadFile(path.join(__dirname, 'index.html'));
  w.webContents.setWindowOpenHandler(({ url }) => { openInApp(url); return { action: 'deny' }; });
  w.webContents.on('will-navigate', (e, url) => { if (url !== w.webContents.getURL()) { e.preventDefault(); if (!url.startsWith('file://')) openInApp(url); } });
}

// ---- menu bar item: a read-only list of your next tasks ----
let tray = null, trayData = null;
const showApp = () => { let w = BrowserWindow.getAllWindows().find(x => !x.isDestroyed() && /index\.html$/.test(x.webContents.getURL())) || BrowserWindow.getAllWindows()[0]; if (!w) { createWindow(); return null; } if (w.isMinimized()) w.restore(); w.show(); w.focus(); return w; };
const toApp = (channel, arg) => { const w = showApp(); if (!w) { setTimeout(() => { const n = BrowserWindow.getAllWindows()[0]; if (n) try { n.webContents.send(channel, arg); } catch (x) {} }, 2500); return; } try { w.webContents.send(channel, arg); } catch (x) {} };
function buildTrayMenu() {
  const d = trayData, items = [];
  if (!d) {
    items.push({ label: token ? 'Loading your tasks…' : 'Not connected to Smartsheet', enabled: false });
  } else {
    items.push({ label: d.overdue + ' overdue · ' + d.today + ' due today · ' + d.week + ' next 7 days', enabled: false });
    items.push({ type: 'separator' });
    if (!d.items.length) items.push({ label: 'No open tasks. Nice.', enabled: false });
    d.items.forEach(t => items.push({ label: (t.due ? t.due + '  ' : '') + t.title, sublabel: t.project, toolTip: t.project + (t.title ? ' · ' + t.title : ''), click: () => toApp('ss:openTask', t.id) }));
    if (d.more > 0) items.push({ label: d.more + ' more in My tasks…', click: () => toApp('ss:goTasks') });
  }
  items.push({ type: 'separator' });
  items.push({ label: 'Open My Docket', click: () => showApp() });
  items.push({ label: 'Refresh', click: () => toApp('ss:trayRefresh') });
  items.push({ type: 'separator' });
  items.push({ label: 'Quit My Docket', role: 'quit' });
  return Menu.buildFromTemplate(items);
}
function updateTray() {
  if (!tray) return;
  try {
    tray.setContextMenu(buildTrayMenu());
    const n = trayData ? trayData.overdue + trayData.today : 0;
    if (process.platform === 'darwin') tray.setTitle(n ? ' ' + n : '');
    tray.setToolTip('My Docket' + (trayData ? ' · ' + trayData.overdue + ' overdue, ' + trayData.today + ' due today' : ''));
  } catch (x) {}
}
function makeTray() {
  try {
    const img = nativeImage.createFromPath(path.join(__dirname, 'trayTemplate.png')); img.setTemplateImage(true);
    tray = new Tray(img); updateTray();
  } catch (x) { tray = null; }
}
ipcMain.handle('ss:tray', (_e, d) => {
  try {
    if (!d || typeof d !== 'object') { trayData = null; updateTray(); return false; }
    const num = v => Math.max(0, Math.min(9999, Number(v) || 0));
    trayData = { overdue: num(d.overdue), today: num(d.today), week: num(d.week), more: num(d.more),
      items: (Array.isArray(d.items) ? d.items : []).slice(0, 10).map(t => ({ id: String(t.id || '').slice(0, 400), title: String(t.title || '').slice(0, 70), project: String(t.project || '').slice(0, 60), due: String(t.due || '').slice(0, 14) })) };
    updateTray(); return true;
  } catch (x) { return false; }
});
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
else {
  app.on('second-instance', () => { const w = BrowserWindow.getAllWindows()[0]; if (w) { if (w.isMinimized()) w.restore(); w.focus(); } });
  app.whenReady().then(() => {
    loadToken();
    const ff = path.join(process.resourcesPath || __dirname, 'ffmpeg');
    const media = mediaLib.create({ net, shell, tmpRoot: app.getPath('temp'), ffmpegPath: ff });
    protocol.handle(mediaLib.SCHEME, req => media.handle(req));
    const prog = (e, key) => p => { try { if (!e.sender.isDestroyed()) e.sender.send('ss:mediaProgress', Object.assign({ key }, p)); } catch (x) {} };
    ipcMain.handle('ss:media', async (e, url, name, key) => {
      if (typeof url !== 'string' || !/^https:\/\//.test(url)) return { error: 'Blocked media link' };
      try { return await media.fetchMedia(url, String(name || 'file'), prog(e, key)); } catch (x) { return { error: String(x && x.message || x) }; }
    });
    ipcMain.handle('ss:mediaConvert', async (e, id, key) => {
      try { return await media.transcode(String(id), prog(e, key)); } catch (x) { return { error: String(x && x.message || x) }; }
    });
    ipcMain.handle('ss:fetchForUpload', async (_e, url, name, expectKb) => {
      if (typeof url !== 'string' || !/^https:\/\//.test(url)) return { error: 'Blocked link' };
      try {
        // original bytes only: no preview or transcoded copy
        const r = await net.fetch(url);
        if (!r.ok) return { error: 'Smartsheet returned ' + r.status + ' when downloading the file.' };
        const ct = String(r.headers.get('content-type') || '');
        if (/text\/html|application\/json/i.test(ct)) return { error: 'Smartsheet sent a web page instead of the file. Try again in a minute.' };
        const buf = Buffer.from(await r.arrayBuffer());
        const want = Number(r.headers.get('content-length') || 0);
        if (want && buf.length !== want) return { error: 'The download was cut short (' + buf.length + ' of ' + want + ' bytes). Try again.' };
        if (expectKb && Math.abs(buf.length / 1024 - expectKb) > Math.max(2, expectKb * 0.02)) return { error: 'The downloaded file is ' + Math.round(buf.length / 1024) + ' KB but Smartsheet lists ' + expectKb + ' KB. Try again.' };
        const safe = String(name || 'file').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').slice(0, 120) || 'file';
        const d = fs.mkdtempSync(path.join(app.getPath('temp'), 'docket-up-'));
        const f = path.join(d, safe); fs.writeFileSync(f, buf); upTmp.push(d); picked.add(f);
        return { path: f, name: safe, size: buf.length };
      } catch (x) { return { error: String(x && x.message || x) }; }
    });
    ipcMain.handle('ss:saveFile', async (e, url, name) => {
      if (typeof url !== 'string' || !/^https:\/\//.test(url)) return { error: 'Blocked link' };
      try {
        const win = BrowserWindow.fromWebContents(e.sender);
        const r = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('downloads'), String(name || 'proof').replace(/[\\/:*?"<>|]+/g, '_')) });
        if (r.canceled || !r.filePath) return { canceled: true };
        const m = await media.fetchMedia(url, String(name || 'file'), null);
        if (m.error) return m;
        fs.copyFileSync(media.pathOf(m.id), r.filePath);
        return { saved: r.filePath };
      } catch (x) { return { error: String(x && x.message || x) }; }
    });
    ipcMain.handle('ss:mediaOpen', async (_e, id) => (await media.open(String(id))) || '');
    app.on('will-quit', () => { media.cleanup(); upTmp.forEach(d => { try { fs.rmSync(d, { recursive: true, force: true }); } catch (x) {} }); });
    const upd = updaterLib.create({ net, userDataDir: app.getPath('userData'), current: RUN.version });
    let readySent = '';
    const announce = r => { if (r && r.state === 'ready' && r.version !== readySent) { readySent = r.version; BrowserWindow.getAllWindows().forEach(w => { try { w.webContents.send('ss:updateReady', r.version); } catch (x) {} }); } return r; };
    ipcMain.handle('ss:version', () => RUN.version);
    ipcMain.handle('ss:updateCheck', async () => { const r = await upd.check(); if (r.state === 'ready') readySent = r.version; return r; });
    ipcMain.handle('ss:restart', () => { app.relaunch(); app.exit(0); return true; });
    setTimeout(() => upd.check().then(announce), 20000);
    setInterval(() => upd.check().then(announce), 6 * 3600 * 1000);
    createWindow();
    if (process.platform === 'darwin') makeTray();
  });
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
  app.on('window-all-closed', () => { if (!(tray && process.platform === 'darwin')) app.quit(); });
}
