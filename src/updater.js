// In-place updates from GitHub Releases. A release carries payload.zip (the app's code, no binaries)
// and payload.sha256. The update is unpacked into the user's own folder and used on next launch,
// so the signed app bundle is never modified and no admin rights are needed.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const REPO = 'JohnMatychuk/My-Docket';
const ALLOWED = new RegExp('^https://github\\.com/' + REPO.replace('/', '\\/') + '/releases/download/', 'i');
const MAX = 25 * 1024 * 1024;
const OK_FILES = new Set(['index.html', 'shim.js', 'main.js', 'preload.js', 'media.js', 'updater.js', 'version.json', 'tray.html', 'trayTemplate.png', 'trayTemplate@2x.png']);
const cmp = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; } return 0; };

function create({ net, userDataDir, current }) {
  const root = path.join(userDataDir, 'payloads');
  let busy = null;

  const extract = (zip, dest) => new Promise((resolve, reject) => {
    fs.mkdirSync(dest, { recursive: true });
    const cmd = process.platform === 'darwin' ? ['/usr/bin/ditto', ['-xk', zip, dest]] : ['unzip', ['-q', '-o', zip, '-d', dest]];
    execFile(cmd[0], cmd[1], { timeout: 60000 }, err => err ? reject(new Error('Could not unpack the update')) : resolve());
  });
  const get = async (url, asText) => {
    if (!ALLOWED.test(url)) throw new Error('Update link not allowed');
    const r = await net.fetch(url, { headers: { 'User-Agent': 'my-docket' } });
    if (!r.ok) throw new Error('Download failed (' + r.status + ')');
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > MAX) throw new Error('Update is unexpectedly large');
    return asText ? buf.toString('utf8') : buf;
  };

  async function run() {
    const r = await net.fetch('https://api.github.com/repos/' + REPO + '/releases/latest', { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'my-docket' } });
    if (r.status === 404) return { state: 'current', version: current };
    if (!r.ok) throw new Error('GitHub answered ' + r.status);
    const rel = await r.json();
    const ver = String(rel.tag_name || '').replace(/^v/, '');
    if (!/^\d+\.\d+\.\d+$/.test(ver)) throw new Error('Unreadable release version');
    if (cmp(ver, current) <= 0) return { state: 'current', version: current };
    const final = path.join(root, ver);
    if (fs.existsSync(path.join(final, 'main.js'))) return { state: 'ready', version: ver };
    const zipA = (rel.assets || []).find(a => a.name === 'payload.zip'), shaA = (rel.assets || []).find(a => a.name === 'payload.sha256');
    if (!zipA || !shaA) throw new Error('Release is missing its files');
    const expected = String(await get(shaA.browser_download_url, true)).trim().split(/\s+/)[0].toLowerCase();
    const buf = await get(zipA.browser_download_url, false);
    if (!/^[0-9a-f]{64}$/.test(expected) || crypto.createHash('sha256').update(buf).digest('hex') !== expected) throw new Error('Update failed its integrity check');
    fs.mkdirSync(root, { recursive: true });
    const tmp = path.join(root, ver + '.tmp'), zipPath = tmp + '.zip';
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.writeFileSync(zipPath, buf);
    try {
      await extract(zipPath, tmp);
      fs.readdirSync(tmp).forEach(n => { if (!OK_FILES.has(n)) fs.rmSync(path.join(tmp, n), { recursive: true, force: true }); });
      let v = null; try { v = JSON.parse(fs.readFileSync(path.join(tmp, 'version.json'), 'utf8')).version; } catch (e) {}
      if (v !== ver || !fs.existsSync(path.join(tmp, 'main.js')) || !fs.existsSync(path.join(tmp, 'index.html'))) throw new Error('Update package is incomplete');
      fs.renameSync(tmp, final);
    } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
    finally { fs.rmSync(zipPath, { force: true }); }
    try { fs.readdirSync(root).filter(n => /^\d+\.\d+\.\d+$/.test(n) && n !== ver && n !== current).sort(cmp).slice(0, -1).forEach(n => fs.rmSync(path.join(root, n), { recursive: true, force: true })); } catch (e) {}
    return { state: 'ready', version: ver };
  }

  function check() {
    if (!busy) busy = run().catch(e => ({ state: 'error', message: String(e && e.message || e) })).finally(() => { busy = null; });
    return busy;
  }
  return { check, current };
}
module.exports = { create, REPO, cmp };
