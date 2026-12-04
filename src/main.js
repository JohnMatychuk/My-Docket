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
  w.on('close', e => { if (process.platform === 'darwin' && tray && !quitting) { e.preventDefault(); w.hide(); } });
  w.webContents.setWindowOpenHandler(({ url }) => { openInApp(url); return { action: 'deny' }; });
  w.webContents.on('will-navigate', (e, url) => { if (url !== w.webContents.getURL()) { e.preventDefault(); if (!url.startsWith('file://')) openInApp(url); } });
}

// ---- menu bar item: a small popover with your next tasks and unread comments ----
let tray = null, trayData = null, pop = null, popHiddenAt = 0, quitting = false;
const TRAY_ICON_1X = 'iVBORw0KGgoAAAANSUhEUgAAABIAAAASCAYAAABWzo5XAAABm0lEQVR4Xo2UzSuFQRjFf9dHEhYSO1FEoWyULORmZcHCxkL+AFkp2Qor9rKUUiwplA1WSimx8j+Qr0QpX53bmbe57/3Iqbd5m3nmPPM858xkKI0MUOll/f8C3x7/jUBQDEXXlCmNCuAHqAdGgAGgCrgFzoHH1CkLIFKRCHPAm8tQSeH7ApYdp/hiB0mOvOmNh8Ao0AQ0AkPAjtcOTKbEeWSh7lkHLpTp5oxj1h2T9CwwqicfwLEDaqya1qs9NwncAacma/d8riWBccKLw9FpYgt0A5/ABdDn2HnHSowk22qk1hSQjQhbgQefpsHzT8BuIMoxpWpV1kWgH+gAXoAzn0Z2kJqqQuZM+iMiSSvIJyqlBxgDroAT4N3KSbV7b27x3E3kqaTZklhZ9rzYC7w6kUwp1Hlc8XxX3Oy44UsOmHZAM9CZsoLKUxXbafmF4GqN+w7cgDx52+xqkVwCtZHD8xAsrwauRdfi2YqFa7IFiXKJq9N3JTwXgsw2Dgz60l4DR7ZAqCIIVRLlnpGC+xVYS0EbwmsQoOdFXwH+AHQ2UaklmuciAAAAAElFTkSuQmCC', TRAY_ICON_2X = 'iVBORw0KGgoAAAANSUhEUgAAACQAAAAkCAYAAADhAJiYAAAD4UlEQVR4Xu2XS+imYxjGfxiHMjmOY2RhQaxIMxmHWEpDKYqUlSysUJIoS8w0pZhkISnH2CqMkMjCwjGHhVhIM445n+n3dV+6vb7v+7/v/89urnr7vt73ee7neq77fq7neWAPlmOv/0CgYYw/1xJztYT2htnzRz0d+Sax36eSm0ponyLQVdgXWF8D/wD8PCBhn9HExhKynTNP4DOAC4HNwInAIUXiW+Aj4FXgKeClem9fJ7GmdAad9LnAMy14Bln0+wpwUVNMYmtCAqwDti8gompfAl8Avy5o8yBwcFNrVVAZnwOBnTXQL/Vrah4GrgBOBQ4HDgNOAi4B7gM+G/R5Azh6taQkYjGqzHMV+Kf6fazqZiUcA+wYkHq76i0rcTQkI5KmHyvw9S2CbXwMHjX9n4kEV8JMWVeftfZkfcgYKyINz6wACXRd9VS1McXZB3RF/tZIXTqFVAZ7vnnOExVAzxljFZIWm4DXgbuAe2qCmukHwH5N2YUImdMame+A46rzFGWOB3a1VXc1zGooFrFljEqZ2W2to6tJjMl5CB8JvFMxTNVXNalbm0oPtBJYUaFnG6HLSp2kK0U8RFaONqEhqoS+9D2wsRqf3eJKOOmfWwZ5qUofttnpLfPQ05etxXexiays86qzbQ4tE5XsN8BR7du/EEJ20nXtpANvqJYSexl4GmYekzTGs8Qj1U+bsHizmlRX2Pa9aqPDn1zv59ZmCOm4EpGQxI6oTtp/ClK547quFnF3I2O7q+r9cGW+O5WQA3zcaiAp0+AcKCbpipG82FrfPH7YJgbalREHtS3F1XvsspSJSPdCU8PdOuq5dzlgthGPGDcOiN5Zg2TF9tSe3uxEL8rKnVvUIkHuaB3dKMX+9RtS2WglGDc3bWKYpsS9uS37R6vtUjvJx7OaQtaRqVG91IvbiEQklTRZ0F2NIEUvSVVJHV4+R8m5iJ+81lS6t1pKKHVhnSS4vpV+Q/kziZtaMX9Sx5psyksRlS4YbK6ZkQMkBdbXDU25oTeFjCdN1UyarxmTro6QeqgVsatL1w4yWE9NDLIX9PnA5+00+WKp6RgLi3mIBPY28WarF1O0rR3ql+EAmKXJ7UMTtO+nEzfqfyDy68pvDUjpU7cD55STZ3/T5d23boG/DTDnbOvmlBphzKlhYYELB3q8FXG/Zejq7xeBnKOHtxD3txOm1s0i9NnoQf1Ms9I1yE362lYrSz1nClJTwmK+GLi/Uvl1HU8997iDu3m6GFyVudH2/ksxusqb3MNrsUeI3FwltHtwdf5frtIdfbaL7uxJjUeQSdfnqQrNsweROBl8Eok9mIK/AEoWK9RlXWj0AAAAAElFTkSuQmCC';
const TRAY_HTML = "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><style>\n:root{--bg:#ffffff;--ink:#1f1f1e;--ink2:#5f5e5b;--ink3:#8a8985;--line:#ebebea;--hover:#f1f1ef;--late:#d1453b;--today:#058527;--tom:#b86200;--week:#1f6fb5;--later:#6f6e6b;--h-red:#d1453b;--h-yel:#e08a0b;--h-grn:#2f9e5b;--accent:#0088AB}\n@media (prefers-color-scheme:dark){:root{--bg:#1d1d1d;--ink:#ececeb;--ink2:#a3a2a0;--ink3:#7a7977;--line:#2e2e2e;--hover:#272727;--late:#f2776d;--today:#4cc26b;--tom:#f0a23c;--week:#6cb2f0;--later:#9b9a97;--h-red:#f2776d;--h-yel:#f0a23c;--h-grn:#4cc26b}}\n*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--ink);font:13px/1.4 -apple-system,BlinkMacSystemFont,\"SF Pro Text\",\"Inter\",sans-serif;-webkit-font-smoothing:antialiased;user-select:none;overflow:hidden}\nbutton{font:inherit;color:inherit;background:none;border:0;padding:0;cursor:pointer}\n#app{display:flex;flex-direction:column;max-height:100vh}\n.hd{padding:14px 16px 10px;display:flex;align-items:baseline;gap:10px}.hd h1{margin:0;font-size:15px;font-weight:600;letter-spacing:-.01em;flex:1}\n.cnt{display:flex;gap:10px;font-size:12px;color:var(--ink3)}.cnt b{font-weight:600}.cnt .l{color:var(--late)}.cnt .t{color:var(--today)}\n.scroll{overflow:auto;flex:1;min-height:0;padding:0 8px 6px}\n.sec{display:flex;align-items:center;gap:8px;padding:10px 8px 4px;font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:var(--ink3)}\n.sec .n{background:var(--accent);color:#fff;border-radius:9px;padding:0 6px;font-size:10.5px;letter-spacing:0;line-height:16px}\n.row{display:grid;grid-template-columns:16px 18px minmax(0,1fr) auto;gap:9px;align-items:start;padding:8px;border-radius:8px;cursor:pointer;transition:opacity .3s,background .1s}\n.row:hover{background:var(--hover)}.row.gone{opacity:.25}\n.prio{width:16px;height:16px;margin-top:1px}\n.ring{width:16px;height:16px;margin-top:1px;border-radius:50%;border:1.5px solid var(--ink3);display:grid;place-items:center;color:var(--ink3);padding:0}\n.ring svg{width:10px;height:10px;opacity:0;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;transition:opacity .1s}.ring:hover svg{opacity:.8}.ring:hover{border-color:var(--ink2)}\n.ring.part{border-color:var(--h-yel);background:conic-gradient(var(--h-yel) var(--pct),transparent 0)}.ring.locked{border-style:dashed}\n.tt{min-width:0}.tt .t{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:450}\n.tt .p{display:flex;align-items:center;gap:6px;color:var(--ink3);font-size:11.5px;margin-top:1px;min-width:0}.tt .p i{width:7px;height:7px;border-radius:50%;flex:none}.tt .p span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.due{font-size:12px;color:var(--later);white-space:nowrap;padding-top:1px}.due.late{color:var(--late)}.due.today{color:var(--today)}.due.tom{color:var(--tom)}.due.week{color:var(--week)}\n.cm{display:grid;grid-template-columns:20px minmax(0,1fr) auto;gap:9px;padding:8px;border-radius:8px;cursor:pointer}.cm:hover{background:var(--hover)}\n.av{width:20px;height:20px;border-radius:50%;background:var(--accent);color:#fff;font-size:9px;font-weight:600;display:grid;place-items:center;margin-top:1px}\n.cm .t{font-weight:450;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.cm .p{color:var(--ink2);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.cm .w{color:var(--ink3);font-size:11.5px;white-space:nowrap}\n.more{display:block;width:100%;text-align:left;padding:7px 8px;color:var(--ink3);border-radius:8px;font-size:12px}.more:hover{background:var(--hover);color:var(--ink)}\n.empty{padding:22px 8px;text-align:center;color:var(--ink3)}\n.ft{display:flex;align-items:center;gap:4px;padding:8px;border-top:1px solid var(--line)}.ft button{padding:5px 9px;border-radius:7px;color:var(--ink2);font-size:12px}.ft button:hover{background:var(--hover);color:var(--ink)}.ft .sp{flex:1}\n.bar{margin:4px 8px 0;padding:8px 10px;border-radius:8px;background:var(--hover);display:flex;gap:10px;align-items:center;font-size:12px;color:var(--ink2)}.bar span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.bar button{color:var(--accent);font-weight:500}\n</style></head><body><div id=\"app\"></div><script>\nvar D=null,gone={},undoMsg=null,undoT=null;\nfunction esc(s){return String(s==null?'':s).replace(/[&<>\"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;'}[c];});}\nfunction prio(h){var n=h==='Red'?3:h==='Yellow'?2:h==='Green'?1:0,c=n===3?'var(--h-red)':n===2?'var(--h-yel)':n===1?'var(--h-grn)':'var(--ink3)';function b(x,y,w,hh,on){return '<rect x=\"'+x+'\" y=\"'+y+'\" width=\"'+w+'\" height=\"'+hh+'\" rx=\".8\" fill=\"currentColor\" opacity=\"'+(on?1:.25)+'\"/>';}return '<svg class=\"prio\" viewBox=\"0 0 16 16\" style=\"color:'+c+'\">'+b(2,9.5,2.6,4.5,n>=1)+b(6.7,6.5,2.6,7.5,n>=2)+b(11.4,3,2.6,11,n>=3)+'</svg>';}\nfunction row(t){return '<div class=\"row'+(gone[t.id]?' gone':'')+'\" data-a=\"open\" data-id=\"'+esc(t.id)+'\">'+prio(t.health)+'<button class=\"ring'+(t.locked?' locked':'')+(t.pct>0?' part':'')+'\" data-a=\"done\" data-id=\"'+esc(t.id)+'\" title=\"Mark complete\" aria-label=\"Mark complete\" style=\"--pct:'+Math.round((t.pct||0)*100)+'%\"><svg viewBox=\"0 0 16 16\"><path d=\"M4 8.5l2.7 2.7L12 5.5\"/></svg></button><div class=\"tt\"><div class=\"t\">'+esc(t.title)+'</div><div class=\"p\"><i style=\"background:'+esc(t.color||'#999')+'\"></i><span>'+esc(t.project)+'</span></div></div><span class=\"due '+esc(t.cls)+'\">'+esc(t.due)+'</span></div>';}\nfunction ini(n){var p=String(n||'?').trim().split(/\\s+/);return ((p[0]||'?')[0]+(p.length>1?p[p.length-1][0]:'')).toUpperCase();}\nfunction cm(c){return '<div class=\"cm\" data-a=\"thread\" data-id=\"'+esc(c.id)+'\"><div class=\"av\" style=\"background:'+esc(c.color||'var(--accent)')+'\">'+esc(ini(c.who))+'</div><div style=\"min-width:0\"><div class=\"t\">'+esc(c.title)+'</div><div class=\"p\">'+esc(c.who)+': '+esc(c.text)+'</div></div><span class=\"w\">'+esc(c.when)+'</span></div>';}\nfunction draw(){var a=document.getElementById('app');if(!D){a.innerHTML='<div class=\"hd\"><h1>My tasks</h1></div><div class=\"empty\">Loading your tasks</div>';return;}\nif(D.accent)document.documentElement.style.setProperty('--accent',D.accent);\nvar h='<div class=\"hd\"><h1>My tasks</h1><div class=\"cnt\"><span class=\"l\"><b>'+D.overdue+'</b> overdue</span><span class=\"t\"><b>'+D.today+'</b> today</span><span><b>'+D.week+'</b> next 7 days</span></div></div><div class=\"scroll\">';\nif(D.inbox&&D.inbox.length){h+='<div class=\"sec\">Unread comments <span class=\"n\">'+D.inboxCount+'</span></div>'+D.inbox.map(cm).join('');if(D.inboxCount>D.inbox.length)h+='<button class=\"more\" data-a=\"inbox\">'+(D.inboxCount-D.inbox.length)+' more in Inbox</button>';}\nh+='<div class=\"sec\">Next up</div>';\nh+=D.items.length?D.items.map(row).join(''):'<div class=\"empty\">No open tasks. Nice.</div>';\nif(D.more>0)h+='<button class=\"more\" data-a=\"tasks\">'+D.more+' more in My tasks</button>';\nh+='</div>';\nif(undoMsg)h+='<div class=\"bar\"><span>'+esc(undoMsg)+'</span><button data-a=\"undo\">Undo</button></div>';\nh+='<div class=\"ft\"><button data-a=\"app\">Open My Docket</button><span class=\"sp\"></span><button data-a=\"refresh\">Refresh</button><button data-a=\"quit\">Quit</button></div>';\na.innerHTML=h;window.ss.trayHeight(Math.ceil(document.getElementById('app').scrollHeight));}\ndocument.addEventListener('click',function(e){var b=e.target.closest('[data-a]');if(!b)return;var a=b.dataset.a,id=b.dataset.id;\nif(a==='done'){e.stopPropagation();gone[id]=1;undoMsg='Marked complete';clearTimeout(undoT);undoT=setTimeout(function(){undoMsg=null;draw();},7000);window.ss.trayAct('done',id);draw();return;}\nif(a==='undo'){undoMsg=null;gone={};window.ss.trayAct('undo');draw();return;}\nwindow.ss.trayAct(a,id);});\nwindow.ss.onTrayData(function(d){D=d;gone={};draw();});\ndocument.addEventListener('keydown',function(e){if(e.key==='Escape')window.ss.trayAct('close');});\ndraw();window.ss.trayAct('ready');\n</script></body></html>";
const mainWin = () => BrowserWindow.getAllWindows().find(x => !x.isDestroyed() && /index\.html$/.test(x.webContents.getURL()));
const showApp = () => { const w = mainWin() || BrowserWindow.getAllWindows()[0]; if (!w) { createWindow(); return null; } if (w.isMinimized()) w.restore(); w.show(); w.focus(); return w; };
const toApp = (channel, arg, focus) => { const w = mainWin(); if (!w) { createWindow(); setTimeout(() => { const n = mainWin(); if (n) try { n.webContents.send(channel, arg); } catch (x) {} }, 3000); return; } if (focus) showApp(); try { w.webContents.send(channel, arg); } catch (x) {} };
function popPos() {
  const b = tray.getBounds(), W = 380, H = pop.getBounds().height;
  const wa = require('electron').screen.getDisplayNearestPoint({ x: b.x, y: b.y }).workArea;
  const x = Math.max(wa.x + 8, Math.min(Math.round(b.x + b.width / 2 - W / 2), wa.x + wa.width - W - 8));
  pop.setBounds({ x, y: Math.round(b.y + b.height + 4), width: W, height: H });
}
function ensurePop() {
  if (pop && !pop.isDestroyed()) return pop;
  pop = new BrowserWindow({ width: 380, height: 360, show: false, frame: false, resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: true, roundedCorners: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1d1d1d' : '#ffffff', webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  pop.setAlwaysOnTop(true, 'pop-up-menu');
  pop.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  pop.webContents.on('will-navigate', e => e.preventDefault());
  pop.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(TRAY_HTML));
  pop.on('blur', () => { if (pop && !pop.isDestroyed() && pop.isVisible()) { pop.hide(); popHiddenAt = Date.now(); } });
  return pop;
}
function togglePop() {
  if (!tray) return;
  if (Date.now() - popHiddenAt < 250) return;
  ensurePop();
  if (pop.isVisible()) { pop.hide(); popHiddenAt = Date.now(); return; }
  popPos(); pop.show(); pop.focus(); pushPop();
}
function pushPop() { try { if (pop && !pop.isDestroyed() && trayData) pop.webContents.send('tray:data', trayData); } catch (x) {} }
function updateTray() {
  if (!tray) return;
  try {
    const n = trayData ? trayData.overdue + trayData.today : 0;
    if (process.platform === 'darwin') tray.setTitle(n ? ' ' + n : '');
    tray.setToolTip('My Docket' + (trayData ? ' · ' + trayData.overdue + ' overdue, ' + trayData.today + ' due today' : ''));
    pushPop();
  } catch (x) {}
}
function makeTray() {
  try {
    const img = nativeImage.createFromBuffer(Buffer.from(TRAY_ICON_2X, 'base64'), { scaleFactor: 2 });
    img.setTemplateImage(true);
    tray = new Tray(img);
    tray.on('click', togglePop);
    tray.on('right-click', () => tray.popUpContextMenu(Menu.buildFromTemplate([
      { label: 'Open My Docket', click: () => showApp() }, { label: 'Refresh', click: () => toApp('ss:trayRefresh') }, { type: 'separator' }, { label: 'Quit My Docket', role: 'quit' }])));
    updateTray();
  } catch (x) { tray = null; }
}
const num = v => Math.max(0, Math.min(9999, Number(v) || 0)), str = (v, n) => String(v == null ? '' : v).slice(0, n);
ipcMain.handle('ss:tray', (_e, d) => {
  try {
    if (!d || typeof d !== 'object') { trayData = null; updateTray(); return false; }
    trayData = { overdue: num(d.overdue), today: num(d.today), week: num(d.week), more: num(d.more), inboxCount: num(d.inboxCount), accent: /^#[0-9a-fA-F]{6}$/.test(d.accent || '') ? d.accent : '',
      items: (Array.isArray(d.items) ? d.items : []).slice(0, 10).map(t => ({ id: str(t.id, 400), title: str(t.title, 90), project: str(t.project, 60), color: /^#[0-9a-fA-F]{3,8}$|^hsl\([^)]{0,40}\)$/.test(t.color || '') ? t.color : '', due: str(t.due, 14), cls: /^(late|today|tom|week|later)$/.test(t.cls) ? t.cls : 'later', health: str(t.health, 8), pct: Math.max(0, Math.min(1, Number(t.pct) || 0)), locked: !!t.locked })),
      inbox: (Array.isArray(d.inbox) ? d.inbox : []).slice(0, 5).map(c => ({ id: str(c.id, 60), title: str(c.title, 90), who: str(c.who, 40), text: str(c.text, 120), when: str(c.when, 14), color: /^#[0-9a-fA-F]{3,8}$|^hsl\([^)]{0,40}\)$/.test(c.color || '') ? c.color : '' })) };
    updateTray(); return true;
  } catch (x) { return false; }
});
ipcMain.handle('tray:h', (e, h) => { try { if (!pop || e.sender !== pop.webContents) return; const H = Math.max(160, Math.min(640, num(h))); const b = pop.getBounds(); if (b.height !== H) { pop.setBounds({ x: b.x, y: b.y, width: b.width, height: H }); } } catch (x) {} });
ipcMain.handle('tray:act', (e, a, id) => {
  if (!pop || e.sender !== pop.webContents) return;
  id = str(id, 400);
  if (a === 'ready') { pushPop(); return; }
  if (a === 'close') { pop.hide(); return; }
  if (a === 'done') { toApp('ss:completeTask', id); return; }
  if (a === 'undo') { toApp('ss:undoComplete'); return; }
  pop.hide(); popHiddenAt = Date.now();
  if (a === 'open') toApp('ss:openTask', id, true);
  else if (a === 'thread') toApp('ss:openThread', id, true);
  else if (a === 'tasks') toApp('ss:goTasks', null, true);
  else if (a === 'inbox') toApp('ss:openThread', '', true);
  else if (a === 'app') showApp();
  else if (a === 'refresh') toApp('ss:trayRefresh');
  else if (a === 'quit') app.quit();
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
  app.on('before-quit', () => { quitting = true; });
  app.on('activate', () => { if (!mainWin()) createWindow(); else showApp(); });
  app.on('window-all-closed', () => { if (!(tray && process.platform === 'darwin')) app.quit(); });
}
