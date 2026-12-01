// Thin launcher that lives inside the signed app. It runs the newest code payload it can find:
// the one bundled in the app, or a newer one the updater downloaded into the user's own folder.
const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const bundled = path.join(__dirname, 'payload');
const readVer = d => { try { return JSON.parse(fs.readFileSync(path.join(d, 'version.json'), 'utf8')).version; } catch (e) { return null; } };
const cmp = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; } return 0; };

function candidates() {
  const out = [{ dir: bundled, version: readVer(bundled) || '0.0.0', bundled: true }];
  try {
    const root = path.join(app.getPath('userData'), 'payloads');
    fs.readdirSync(root).forEach(n => {
      if (!/^\d+\.\d+\.\d+$/.test(n)) return;
      const d = path.join(root, n);
      if (readVer(d) === n && fs.existsSync(path.join(d, 'main.js')) && !fs.existsSync(path.join(d, '.bad'))) out.push({ dir: d, version: n, bundled: false });
    });
  } catch (e) {}
  return out.sort((a, b) => cmp(b.version, a.version));
}

for (const c of candidates()) {
  try {
    global.__docket = { dir: c.dir, version: c.version, bundled: c.bundled, shellDir: __dirname };
    require(path.join(c.dir, 'main.js'));
    break;
  } catch (e) {
    console.error('payload ' + c.version + ' failed to start:', e && e.message);
    if (!c.bundled) { try { fs.writeFileSync(path.join(c.dir, '.bad'), String(e && e.message || e)); } catch (x) {} }
    else throw e;
  }
}
