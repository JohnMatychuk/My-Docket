// Proof media pipeline (main process).
// Video never plays straight from Smartsheet's temporary link. We download the file once,
// serve it to the page from a local scheme with a correct Content-Type and Range support,
// and if Chromium can't decode it (ProRes, HEVC, odd containers) convert it to H.264 with the bundled ffmpeg.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable } = require('stream');

const SCHEME = 'docketmedia';
const MAX_BYTES = 2 * 1024 * 1024 * 1024;

function registerScheme(protocol) {
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } }]);
}

const EXT_MIME = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf' };

// codec fourccs found inside the 'stsd' atoms of an mp4/mov file
function sniffCodecs(buf) {
  const out = new Set();
  let i = 0;
  while ((i = buf.indexOf('stsd', i, 'latin1')) !== -1) {
    if (i + 20 <= buf.length) {
      const f = buf.toString('latin1', i + 16, i + 20);
      if (/^[\x20-\x7e]{4}$/.test(f)) out.add(f);
    }
    i += 4;
  }
  return [...out];
}
function sniffBrand(buf) {
  const i = buf.indexOf('ftyp', 0, 'latin1');
  return i >= 0 && i < 16 ? buf.toString('latin1', i + 4, i + 8) : '';
}

function create(opts) {
  const { net, shell, tmpRoot, ffmpegPath } = opts;
  const dir = path.join(tmpRoot || os.tmpdir(), 'docket-media-' + process.pid);
  const files = new Map(); // id -> { path, size, mime, name, codecs, brand, orig }
  const inflight = new Map();
  const ensureDir = () => fs.mkdirSync(dir, { recursive: true });

  function srcFor(id, f) { return SCHEME + '://f/' + id + '/' + encodeURIComponent(f.name.replace(/[^\w.\-]+/g, '_')); }
  function describe(id) {
    const f = files.get(id);
    return { id, src: srcFor(id, f), mime: f.mime, size: f.size, name: f.name, codecs: f.codecs, brand: f.brand, converted: !!f.converted };
  }

  function probe(file, size) {
    const fd = fs.openSync(file, 'r');
    try {
      const n = Math.min(size, 8 * 1024 * 1024);
      const head = Buffer.alloc(n); fs.readSync(fd, head, 0, n, 0);
      let tail = Buffer.alloc(0);
      if (size > n) { const m = Math.min(size - n, 8 * 1024 * 1024); tail = Buffer.alloc(m); fs.readSync(fd, tail, 0, m, size - m); }
      const all = Buffer.concat([head, tail]);
      return { brand: sniffBrand(head), codecs: sniffCodecs(all) };
    } finally { fs.closeSync(fd); }
  }

  async function fetchMedia(url, name, onProgress, allowHttp) {
    if (!(/^https:\/\//.test(url) || (allowHttp && /^http:\/\/127\.0\.0\.1[:/]/.test(url)))) throw new Error('Blocked media link');
    const id = crypto.createHash('sha1').update(url).digest('hex').slice(0, 16);
    if (files.has(id) && fs.existsSync(files.get(id).path)) return describe(id);
    if (inflight.has(id)) return inflight.get(id);
    const job = (async () => {
      ensureDir();
      const r = await net.fetch(url, { method: 'GET' });
      if (!r.ok) throw new Error('Smartsheet returned ' + r.status + ' for the file link (the link may have expired; reopen the proof)');
      const total = Number(r.headers.get('content-length')) || 0;
      if (total > MAX_BYTES) throw new Error('That file is too large to preview in the app');
      const ext = (String(name).match(/\.([A-Za-z0-9]{1,5})$/) || [])[1] || 'bin';
      const file = path.join(dir, id + '.' + ext.toLowerCase());
      const ws = fs.createWriteStream(file);
      let got = 0, last = 0;
      const rd = r.body.getReader();
      try {
        for (;;) {
          const { done, value } = await rd.read();
          if (done) break;
          got += value.length;
          if (got > MAX_BYTES) throw new Error('That file is too large to preview in the app');
          if (!ws.write(value)) await new Promise(res => ws.once('drain', res));
          const now = Date.now();
          if (onProgress && now - last > 120) { last = now; onProgress({ id, stage: 'download', pct: total ? Math.min(99, Math.round(got / total * 100)) : null, got, total }); }
        }
        await new Promise((res, rej) => { ws.end(err => err ? rej(err) : res()); });
      } catch (e) { try { ws.destroy(); fs.unlinkSync(file); } catch (x) {} throw e; }
      const pr = probe(file, got);
      const upstream = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      let mime = pr.brand ? 'video/mp4' : EXT_MIME[ext.toLowerCase()] || (/^(video|image)\//.test(upstream) ? upstream : 'application/octet-stream');
      files.set(id, { path: file, size: got, mime, name: String(name || 'file'), codecs: pr.codecs, brand: pr.brand });
      return describe(id);
    })();
    inflight.set(id, job);
    try { return await job; } finally { inflight.delete(id); }
  }

  function transcode(id, onProgress) {
    const f = files.get(id);
    if (!f) return Promise.reject(new Error('That file is no longer cached. Reopen the proof.'));
    if (f.converted) return Promise.resolve(describe(id));
    if (f.convPromise) return f.convPromise;
    if (!ffmpegPath || !fs.existsSync(ffmpegPath)) return Promise.reject(new Error('The video converter is missing from this copy of the app'));
    const cid = id + 'c';
    const out = path.join(dir, cid + '.mp4');
    const args = ['-hide_banner', '-nostdin', '-y', '-i', f.path, '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
      '-vf', "scale='min(1920,iw)':-2,format=yuv420p", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21',
      '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', '-progress', 'pipe:1', out];
    f.convPromise = new Promise((resolve, reject) => {
      const p = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let dur = 0, err = '';
      p.stderr.on('data', d => {
        err = (err + d.toString()).slice(-4000);
        const m = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
        if (m && !dur) dur = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
      });
      p.stdout.on('data', d => {
        const m = /out_time_ms=(\d+)/g; let x, t = null;
        const s = d.toString(); while ((x = m.exec(s))) t = +x[1] / 1e6;
        if (t != null && dur && onProgress) onProgress({ id, stage: 'convert', pct: Math.max(1, Math.min(99, Math.round(t / dur * 100))) });
      });
      p.on('error', e => { f.convPromise = null; reject(new Error('Could not start the video converter: ' + e.message)); });
      p.on('close', code => {
        f.convPromise = null;
        if (code !== 0 || !fs.existsSync(out)) { reject(new Error('The converter could not read this video' + (err ? ' (' + (err.trim().split('\n').pop() || '').slice(0, 160) + ')' : ''))); return; }
        const st = fs.statSync(out);
        // converted copy replaces the playable source but keeps the original path for "open in Mac player"
        files.set(cid, { path: out, size: st.size, mime: 'video/mp4', name: f.name.replace(/\.[^.]+$/, '') + '.mp4', codecs: ['avc1', 'mp4a'], brand: 'isom', converted: true, orig: id });
        f.converted = cid;
        resolve(describe(cid));
      });
    });
    return f.convPromise;
  }

  async function open(id) {
    const f = files.get(id); if (!f) return 'not cached';
    const src = f.orig && files.get(f.orig) ? files.get(f.orig) : f;
    return shell.openPath(src.path);
  }

  // docketmedia://f/<id>/<name>  with Range support
  async function handle(req) {
    let id = '';
    try { id = new URL(req.url).pathname.split('/')[1] || ''; } catch (e) {}
    const f = files.get(id);
    if (!f || !fs.existsSync(f.path)) return new Response('Not found', { status: 404 });
    const size = f.size; let start = 0, end = size - 1, status = 200;
    const rh = req.headers.get('range');
    if (rh) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rh.trim());
      if (m && (m[1] !== '' || m[2] !== '')) {
        if (m[1] !== '') { start = +m[1]; if (m[2] !== '') end = Math.min(+m[2], size - 1); }
        else { start = Math.max(0, size - +m[2]); }
        status = 206;
      }
    }
    if (size === 0 || start > end || start >= size) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
    const headers = { 'Content-Type': f.mime, 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1), 'Cache-Control': 'no-store' };
    if (status === 206) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
    return new Response(Readable.toWeb(fs.createReadStream(f.path, { start, end })), { status, headers });
  }

  function cleanup() { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} }
  const pathOf = id => (files.get(id) || {}).path;
  return { fetchMedia, transcode, open, handle, cleanup, describe, pathOf, SCHEME };
}

module.exports = { create, registerScheme, SCHEME, sniffCodecs };
