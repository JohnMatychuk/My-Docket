// Data layer: talks to Smartsheet's REST API (through the app's main process, which holds the token)
// and presents the same shapes the docket UI already understands.
(function () {
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  class ApiError extends Error {
    constructor(status, body, fallback) {
      super((body && body.message) || fallback || ('HTTP ' + status));
      this.status = status; this.api = body || null;
      this.code = status === 401 ? 'needs_reauth' : status === 403 ? 'forbidden' : status === 404 ? 'not_found' : status === 429 ? 'rate_limited' : status >= 500 || status === 0 ? 'server_unavailable' : 'tool_error';
    }
  }
  async function rest(method, path, body) {
    let r;
    try { r = await window.ss.request(method, path, body); }
    catch (e) { throw new ApiError(0, null, 'Could not reach Smartsheet'); }
    let j = null; try { j = r.text ? JSON.parse(r.text) : null; } catch (e) { j = null; }
    if (r.status < 200 || r.status >= 300) throw new ApiError(r.status, j);
    return j;
  }

  const nameFromEmail = e => String(e || '').split('@')[0].split(/[._]/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
  const lc = s => String(s || '').trim().toLowerCase();

  // ---- caches ----
  const proofCache = new Map();   // sid -> {at, list}
  const sheetMeta = new Map();    // sid -> {permalink, columns}
  async function proofsOfSheet(sid) {
    const c = proofCache.get(String(sid));
    if (c && Date.now() - c.at < 60000) return c.list;
    const r = await rest('GET', '/sheets/' + sid + '/proofs?includeAll=true');
    const list = (r && (r.data || r.result)) || [];
    proofCache.set(String(sid), { at: Date.now(), list });
    return list;
  }
  async function proofIndex(sid) {
    return (await proofsOfSheet(sid)).map(p => ({ name: p.name, version: Number(p.version) || 1, done: p.isCompleted === true }));
  }
  const progCache = new Map();
  async function projectProgress(sid) {
    const k = String(sid), c = progCache.get(k); if (c && Date.now() - c.at < 300000) return c.v;
    await permalinkOf(sid);
    const cols = (sheetMeta.get(k) || {}).columns || [];
    const pc = cols.find(x => /^%\s*complete$/i.test(String(x.title || '').trim())); if (!pc) { progCache.set(k, { at: Date.now(), v: null }); return null; }
    const r = await rest('GET', '/sheets/' + sid + '?columnIds=' + pc.id + '&pageSize=2000&page=1');
    const rows = (r && r.rows) || [], parents = new Set(rows.map(x => x.parentId).filter(Boolean));
    const leaves = rows.filter(x => !parents.has(x.id));
    const vals = leaves.map(x => { const cell = (x.cells || []).find(z => z.columnId === pc.id); const v = cell && cell.value; return typeof v === 'number' ? Math.min(1, v) : 0; });
    const v = vals.length ? { total: vals.length, done: vals.filter(x => x >= 1).length, avg: vals.reduce((p, q) => p + q, 0) / vals.length } : null;
    progCache.set(k, { at: Date.now(), v }); return v;
  }
  // every proof on a sheet (anyone's), newest version per proof name, for the Canvas view
  async function sheetProofs(sid, force) {
    if (force) proofCache.delete(String(sid));
    const all = await proofsOfSheet(sid);
    const by = new Map();
    all.forEach(p => { const k = String(p.name || '').trim().toLowerCase(); if (!k) return; const e = by.get(k) || { best: null, n: 0 }; e.n++; if (!e.best || (Number(p.version) || 0) > (Number(e.best.version) || 0)) e.best = p; by.set(k, e); });
    let tokn = ''; try { tokn = ((await permalinkOf(sid)) || '').split('/').pop(); } catch (e) {}
    return [...by.values()].map(e => { const p = mapProof(e.best, tokn ? 'https://app.smartsheet.com/sheets/' + tokn + '?view=grid&proofId=' + e.best.id : null); p.versions = Math.max(e.n, Number(e.best.version) || 1); return p; });
  }
  async function assetProofs(sid, title, alt) {
    const nms = [title, alt].map(x => String(x || '').trim().toLowerCase()).filter(Boolean); if (!nms.length) return null;
    const all = await proofsOfSheet(sid);
    let hits = []; for (const nm of nms) { hits = all.filter(p => String(p.name || '').trim().toLowerCase() === nm); if (hits.length) break; } if (!hits.length) return null;
    hits.sort((x, y) => (Number(y.version) || 0) - (Number(x.version) || 0));
    const best = hits[0]; let tokn = ''; try { tokn = ((await permalinkOf(sid)) || '').split('/').pop(); } catch (e) {}
    const p = mapProof(best, tokn ? 'https://app.smartsheet.com/sheets/' + tokn + '?view=grid&proofId=' + best.id : null);
    p.all_ids = [...new Set(hits.flatMap(h => [h.id, h.originalId]).filter(Boolean))];
    return { proof: p, versions: hits.length, url: p.proof_request_url };
  }
  async function permalinkOf(sid) {
    const k = String(sid);
    if (sheetMeta.has(k)) return sheetMeta.get(k).permalink;
    const r = await rest('GET', '/sheets/' + sid + '?pageSize=1&page=1');
    sheetMeta.set(k, { permalink: (r && r.permalink) || '', columns: (r && r.columns) || [] });
    return sheetMeta.get(k).permalink;
  }
  function mapProof(p, deep) {
    const done = p.isCompleted === true ? true : p.isCompleted === false ? false : null;
    return {
      id: p.id, original_id: p.originalId || p.id, name: p.name, proof_type: p.proofType || null,
      proof_request_url: p.proofRequestUrl || p.proof_request_url || deep || null,
      version: p.version || null, last_updated_at: p.lastUpdatedAt || null, last_updated_by: p.lastUpdatedBy || null,
      is_completed: done
    };
  }

  // ---- reports ----
  async function getReport(a) {
    const size = Math.min(Number(a.page_size) || 500, 500);
    let rep = null, page = 1;
    for (;;) {
      const r = await rest('GET', '/reports/' + a.report_id + '?pageSize=' + size + '&page=' + page);
      if (!rep) rep = r; else rep.rows = (rep.rows || []).concat(r.rows || []);
      const total = r.totalRowCount != null ? r.totalRowCount : (rep.rows || []).length;
      if (!r.rows || !r.rows.length || rep.rows.length >= total || page >= 10) break;
      page++;
    }
    const wantProofs = Array.isArray(a.include) && a.include.includes('proofs');
    if (wantProofs && rep && rep.rows) {
      const cols = rep.columns || [];
      const nameCol = cols.find(c => c.primary) || cols.find(c => c.title === 'Primary');
      const sids = [...new Set(rep.rows.map(r => r.sheetId).filter(Boolean))];
      const bySheet = new Map();
      await Promise.all(sids.map(async sid => { try { bySheet.set(sid, await proofsOfSheet(sid)); } catch (e) { /* leave unenriched */ } }));
      const pl = new Map();
      for (const sid of sids) if (bySheet.has(sid)) { try { pl.set(sid, await permalinkOf(sid)); } catch (e) { pl.set(sid, ''); } }
      rep.rows.forEach(r => {
        const list = bySheet.get(r.sheetId); if (!list || !nameCol) return;
        const cell = (r.cells || []).find(c => c.virtualColumnId === nameCol.virtualId);
        const nm = lc(cell && (cell.value != null ? cell.value : cell.displayValue)); if (!nm) return;
        const hits = list.filter(p => lc(p.name) === nm);
        if (!hits.length) return;
        hits.sort((x, y) => (Number(y.version) || 0) - (Number(x.version) || 0) || String(y.lastUpdatedAt || '').localeCompare(String(x.lastUpdatedAt || '')));
        const best = hits[0];
        const tokn = (pl.get(r.sheetId) || '').split('/').pop();
        const deep = tokn ? 'https://app.smartsheet.com/sheets/' + tokn + '?view=grid&proofId=' + best.id : null;
        r.proof = mapProof(best, deep);
        r.proof.all_ids = [...new Set(hits.flatMap(h => [h.id, h.originalId]).filter(Boolean))];
      });
    }
    return rep;
  }

  // ---- sheet reads shaped like the old connector's sheet summary ----
  function cellVal(c, col) {
    if (!c) return null;
    const t = col.type;
    if (t === 'MULTI_CONTACT_LIST') {
      const vs = c.objectValue && c.objectValue.values;
      if (Array.isArray(vs) && vs.length) return vs.map(v => (v.name || nameFromEmail(v.email)) + ' <' + (v.email || '') + '>').join(', ');
      const dv = c.displayValue != null ? c.displayValue : (c.value != null ? c.value : null);
      return dv == null ? null : String(dv).split(',').map(x => x.trim()).filter(Boolean).map(n => n + ' <?>').join(', ');
    }
    if (t === 'CONTACT_LIST') {
      const email = typeof c.value === 'string' && c.value.includes('@') ? c.value : (c.objectValue && c.objectValue.email) || '';
      const nm = c.displayValue || (c.objectValue && c.objectValue.name) || nameFromEmail(email);
      if (email) return nm + ' <' + email + '>';
      const dv2 = c.displayValue != null ? c.displayValue : (c.value != null ? c.value : null);
      return dv2 == null ? null : String(dv2) + ' <?>';
    }
    return c.value != null ? c.value : (c.displayValue != null ? c.displayValue : null);
  }
  function cellDisp(c, col) {
    if (!c) return '';
    if (col.type === 'MULTI_CONTACT_LIST') {
      const vs = c.objectValue && c.objectValue.values;
      if (Array.isArray(vs) && vs.length) return vs.map(v => v.name || nameFromEmail(v.email)).join(', ');
    }
    const v = c.displayValue != null ? c.displayValue : c.value;
    return v == null ? '' : String(v);
  }
  async function sheetSummary(a) {
    const sid = Number(a.sheet_id);
    const head = await rest('GET', '/sheets/' + sid + '?pageSize=1&page=1');
    const cols = head.columns || [];
    const want = a.columns && a.columns.length ? a.columns : cols.map(c => c.title);
    const wantCols = want.map(t => cols.find(c => c.title === t)).filter(Boolean);
    const filters = a.filters || [];
    const fcols = filters.map(f => cols.find(c => c.title === f.columnName)).filter(Boolean);
    const ids = [...new Set(wantCols.concat(fcols).map(c => c.id))];
    const full = await rest('GET', '/sheets/' + sid + '?include=objectValue&columnIds=' + ids.join(','));
    const byId = new Map(cols.map(c => [c.id, c]));
    const join = String(a.filter_join_operator || 'AND').toUpperCase();
    const out = [];
    (full.rows || []).forEach(r => {
      const cellOf = id => (r.cells || []).find(c => c.columnId === id);
      if (filters.length) {
        const tests = filters.map(f => {
          const col = cols.find(c => c.title === f.columnName); if (!col) return false;
          const d = lc(cellDisp(cellOf(col.id), col)), v = lc(f.columnValue);
          return (f.operator || 'EQUAL') === 'EQUAL' ? d === v : d.includes(v);
        });
        if (!(join === 'OR' ? tests.some(Boolean) : tests.every(Boolean))) return;
      }
      const cells = [];
      wantCols.forEach(col => { const v = cellVal(cellOf(col.id), col); if (v != null && v !== '') cells.push({ column_index: col.index, value: v }); });
      if (!cells.length) return;
      out.push({ row_id: r.id, row_number: r.rowNumber, cells });
    });
    return { available_columns: wantCols.map(c => ({ title: c.title, index: c.index })), rows: out, metadata: { is_sampled: false }, permalink: head.permalink || full.permalink || '' };
  }

  // ---- discussions ----
  async function listDiscussions(a) {
    const sid = Number(a.sheet_id);
    if (a.target_type === 'ROW') {
      const r = await rest('GET', '/sheets/' + sid + '/rows/' + Number(a.row_id) + '/discussions?include=comments,attachments&includeAll=true');
      return r;
    }
    const page = Number(a.page) || 1, size = Math.min(Number(a.page_size) || 100, 100);
    return rest('GET', '/sheets/' + sid + '/discussions?include=comments,attachments&pageSize=' + size + '&page=' + page);
  }
  async function writeDiscussion(tool, a) {
    const sid = Number(a.sheet_id);
    if (tool === 'add_comment') return rest('POST', '/sheets/' + sid + '/discussions/' + Number(a.discussion_id) + '/comments', { text: a.comment.text });
    if (tool === 'create_discussion') return rest('POST', '/sheets/' + sid + '/rows/' + Number(a.row_id) + '/discussions', { comment: { text: a.discussion.comment.text } });
    if (tool === 'edit_comment') return rest('PUT', '/sheets/' + sid + '/comments/' + Number(a.comment_id), { text: a.text });
    if (tool === 'delete_comment') return rest('DELETE', '/sheets/' + sid + '/comments/' + Number(a.comment_id));
    throw new ApiError(400, { message: 'Unsupported action' });
  }
  const peopleCache = new Map();
  async function sheetPeople(sid) {
    const c = peopleCache.get(String(sid)); if (c && Date.now() - c.t < 600000) return c.list;
    const r = await rest('GET', '/sheets/' + Number(sid) + '/shares?includeAll=true');
    const list = ((r && r.data) || []).filter(x => x && x.email && x.type !== 'GROUP').map(x => ({ email: x.email, name: x.name || nameFromEmail(x.email) }));
    peopleCache.set(String(sid), { t: Date.now(), list }); return list;
  }

  // ---- proofs: versions, files, comments, reviewers ----
  const vlabel = v => v ? 'v' + v : '';
  async function proofVersions(sid, proof) {
    const ids = new Set((proof && proof.all_ids) || []); if (proof && proof.id) ids.add(proof.id);
    const vmap = new Map(); const originals = new Set(); const errors = [];
    if (proof && proof.original_id) originals.add(proof.original_id);
    try {
      (await proofsOfSheet(sid)).filter(p => lc(p.name) === lc(proof && proof.name)).forEach(p => { ids.add(p.id); vmap.set(p.id, p.version || null); originals.add(p.originalId || p.id); });
    } catch (e) { errors.push('proofs: ' + e.message); }
    if (!originals.size) originals.add(proof && proof.id);
    for (const o of originals) {
      try {
        const v = await rest('GET', '/sheets/' + sid + '/proofs/' + o + '/versions');
        ((v && (v.data || v.result)) || []).forEach(x => { if (x && x.id) { ids.add(x.id); vmap.set(x.id, x.version || vmap.get(x.id) || null); } });
      } catch (e) { errors.push('versions ' + o + ': ' + e.message); }
    }
    const versions = [...ids].map(id => ({ id, version: vmap.get(id) || null })).sort((a, b) => (Number(a.version) || 0) - (Number(b.version) || 0));
    return { versions, original: [...originals][0], errors, vmap };
  }
  async function proofDiscussions(sid, id) {
    let r;
    try { r = await rest('GET', '/sheets/' + sid + '/proofs/' + id + '/discussions?include=comments,attachments&includeAll=true'); }
    catch (e) { r = await rest('GET', '/sheets/' + sid + '/proofs/' + id + '/discussions?include=comments&includeAll=true'); }
    const out = [];
    for (const d of ((r && (r.data || r.result)) || [])) {
      if (!d) continue;
      if (!Array.isArray(d.comments) || !d.comments.length) {
        try { const cr = await rest('GET', '/sheets/' + sid + '/proofs/' + id + '/discussions/' + d.id + '/comments'); d.comments = (cr && (cr.data || cr.result)) || d.comments || []; } catch (e) { /* keep as is */ }
      }
      out.push(d);
    }
    return out;
  }
  async function proofThreads(sid, proof) {
    const info = await proofVersions(sid, proof);
    const errors = info.errors.slice(), threads = [];
    for (const v of info.versions) {
      try { (await proofDiscussions(sid, v.id)).forEach(d => threads.push({ proofId: v.id, ver: vlabel(v.version), d })); }
      catch (e) { errors.push('discussions ' + v.id + ': ' + e.message); }
    }
    return { threads, ids: info.versions.map(v => v.id), errors };
  }
  // Smartsheet is picky about which proof id (version vs original) and which route accepts a reply, so try each in turn on a 404.
  async function proofReply(sid, pid, did, text, alt) {
    const routes = ['/sheets/' + sid + '/proofs/' + pid + '/discussions/' + did + '/comments'];
    (Array.isArray(alt) ? alt : alt ? [alt] : []).forEach(a => { if (a && String(a) !== String(pid)) routes.push('/sheets/' + sid + '/proofs/' + a + '/discussions/' + did + '/comments'); });
    routes.push('/sheets/' + sid + '/discussions/' + did + '/comments');
    let last;
    for (const r of routes) {
      try { return await rest('POST', r, { text }); }
      catch (e) { last = e; if (!(e && (e.status === 404 || /not found/i.test(e.message || '')))) throw e; }
    }
    throw last;
  }
  async function proofNewDiscussion(sid, pid, text, alt) {
    const ids = [pid].concat(Array.isArray(alt) ? alt : alt ? [alt] : []).filter((v, k, a) => v && a.indexOf(v) === k);
    let last;
    for (const id of ids) {
      try { return await rest('POST', '/sheets/' + sid + '/proofs/' + id + '/discussions', { comment: { text } }); }
      catch (e) { last = e; if (!(e && e.status === 404)) throw e; }
    }
    throw last;
  }
  // Smartsheet's attachment LISTS never include download links. A single GET does (temporary, ~30 min).
  const urlCache = new Map();
  async function attachmentUrl(sid, attId, force) {
    const c = urlCache.get(String(attId));
    if (!force && c && Date.now() - c.t < 20 * 60 * 1000) return c.url;
    const r = await rest('GET', '/sheets/' + sid + '/attachments/' + attId);
    const a = (r && r.result) || r || {};
    const url = a.url || null;
    if (url) urlCache.set(String(attId), { url, t: Date.now() });
    return url;
  }
  async function proofAttachments(sid, id) {
    const r = await rest('GET', '/sheets/' + sid + '/proofs/' + id + '/attachments?includeAll=true');
    const list = (r && (r.data || r.result)) || [];
    await Promise.all(list.map(async a => {
      if (!a.url && (!a.attachmentType || a.attachmentType === 'FILE')) {
        try { a.url = await attachmentUrl(sid, a.id); } catch (e) { a.urlError = (e && e.message) || 'no link'; }
      }
    }));
    return list;
  }
  const proofGet = (sid, original) => rest('GET', '/sheets/' + sid + '/proofs/' + original);
  const proofComplete = (sid, original, done) => rest('PUT', '/sheets/' + sid + '/proofs/' + original, { isCompleted: !!done });
  async function proofActions(sid, original) {
    const r = await rest('GET', '/sheets/' + sid + '/proofs/' + original + '/requestactions?includeAll=true');
    return (r && (r.data || r.result)) || [];
  }
  async function proofLatestActions(sid, original) {
    let id = original;
    try { const info = await proofVersions(sid, original); const v = info && info.versions; if (v && v.length) id = v[v.length - 1].id; } catch (e) {}
    return proofActions(sid, id);
  }
  const proofDeleteRequests = (sid, original) => rest('DELETE', '/sheets/' + sid + '/proofs/' + original + '/requests');
  const proofDeleteVersion = (sid, currentVersionId) => rest('DELETE', '/sheets/' + sid + '/proofs/' + currentVersionId + '/versions');
  const proofDelete = (sid, original) => rest('DELETE', '/sheets/' + sid + '/proofs/' + original);
  async function proofRequest(sid, originalId, o) {
    const body = { sendTo: o.emails.map(email => ({ email })), subject: o.subject, message: o.message, ccMe: !!o.ccMe, isDownloadable: false };
    return rest('POST', '/sheets/' + sid + '/proofs/' + originalId + '/requests', body);
  }
  async function upload(path, file) {
    let r;
    try { r = await window.ss.upload('POST', path, file); } catch (e) { throw new ApiError(0, null, 'Could not upload the file'); }
    let j = null; try { j = r.text ? JSON.parse(r.text) : null; } catch (e) { j = null; }
    window.__lastUpload = { path: String(path).replace(/\/sheets\/\d+/, '/sheets/…'), status: r.status, mode: r.mode || '', body: String(r.text || '').slice(0, 700), file: { name: file && file.name, size: file && file.size } };
    if (r.status < 200 || r.status >= 300) { const err = new ApiError(r.status, j, 'Upload failed (' + r.status + ')'); err.detail = r.mode || ''; throw err; }
    proofCache.clear();
    return (j && j.result) || j;
  }
  const createProof = (sid, rid, file) => upload('/sheets/' + sid + '/rows/' + rid + '/proofs', file);
  const addVersion = (sid, originalId, file) => upload('/sheets/' + sid + '/proofs/' + originalId + '/versions', file);
  async function rowAttachments(sid, rid) {
    const r = await rest('GET', '/sheets/' + sid + '/rows/' + rid + '/attachments?includeAll=true');
    return ((r && (r.data || r.result)) || []).filter(a => !a.attachmentType || a.attachmentType === 'FILE');
  }
  async function fetchForUpload(sid, att) {
    const url = await attachmentUrl(sid, att.id, true);
    if (!url) throw new ApiError(0, null, 'Smartsheet did not give a download link for ' + (att.name || 'that file'));
    const r = await window.ss.fetchForUpload(url, att.name || 'file', att.sizeInKb || 0);
    if (!r || r.error) throw new ApiError(0, null, (r && r.error) || 'Could not download the file');
    return r;
  }
  const attachToProof = (sid, originalId, file) => upload('/sheets/' + sid + '/proofs/' + originalId + '/attachments', file);

  // ---- folder / search ----
  async function browseFolder(a) {
    const r = await rest('GET', '/folders/' + Number(a.folder_id));
    return { data: (r.sheets || []).map(s => ({ id: s.id, name: s.name, permalink: s.permalink })) };
  }
  async function search(a) {
    const r = await rest('GET', '/search?query=' + encodeURIComponent(a.query) + '&scopes=sheetNames');
    return { results: ((r && r.results) || []).filter(x => x.objectType === 'sheet').map(x => ({ asset_type: 'sheet', asset_id: x.objectId, match_excerpt: String(x.text || '').replace(/<\/?[^>]+>/g, '') })) };
  }

  // ---- dispatcher the UI calls ----
  async function callTool(server, tool, input) {
    const a = (input && input.arguments) || {};
    const t = input && input.tool_name;
    let payload;
    if (tool === 'execute_reports_read') {
      if (t === 'list_reports') {
        const r = await rest('GET', '/reports?includeAll=true');
        payload = { data: ((r && r.data) || []).map(x => ({ id: x.id, name: x.name, permalink: x.permalink })) };
      } else if (t === 'get_report') payload = await getReport(a);
      else throw new ApiError(400, { message: 'Unsupported' });
    } else if (tool === 'execute_sheets_write') {
      if (t !== 'update_rows') throw new ApiError(400, { message: 'Unsupported' });
      payload = await rest('PUT', '/sheets/' + Number(a.sheet_id) + '/rows', a.rows);
    } else if (tool === 'execute_sheets_read') {
      if (t !== 'get_columns') throw new ApiError(400, { message: 'Unsupported' });
      payload = await rest('GET', '/sheets/' + Number(a.sheet_id) + '/columns?includeAll=true');
    } else if (tool === 'execute_discussions_read') payload = await listDiscussions(a);
    else if (tool === 'execute_discussions_write') payload = await writeDiscussion(t, a);
    else if (tool === 'execute_workspaces_read') payload = t === 'browse_folder' ? await browseFolder(a) : await search(a);
    else if (tool === 'get_sheet_summary') payload = await sheetSummary(input);
    else throw new ApiError(400, { message: 'Unsupported' });
    return { payload, cache: { storedAt: Date.now() } };
  }

  // ---- polling "watch" like the old connector ----
  const watchers = new Map();
  function watchTool(server, tool, input, handler, opts) {
    const key = tool + JSON.stringify(input);
    const w = { handler };
    w.fire = async () => { try { handler({ type: 'data', result: await callTool(server, tool, input) }); } catch (error) { handler({ type: 'error', error }); } };
    watchers.set(key, w); w.fire();
    if (opts && opts.refetchInterval) w.timer = setInterval(w.fire, opts.refetchInterval);
    return () => { clearInterval(w.timer); watchers.delete(key); };
  }
  async function invalidate(server, tool, input) {
    proofCache.clear();
    const w = watchers.get(tool + JSON.stringify(input)); if (w) await w.fire();
  }
  async function me() {
    const u = await rest('GET', '/users/me');
    const name = u.name || [u.firstName, u.lastName].filter(Boolean).join(' ');
    return { email: u.email || '', name: name || nameFromEmail(u.email) };
  }
  window.mcpShim = { sheetProofs, sheetPeople, proofIndex, projectProgress, assetProofs, callTool, watchTool, invalidate, me, proofThreads, proofVersions, proofDiscussions, proofReply, proofNewDiscussion, proofAttachments, rowAttachments, fetchForUpload, attachmentUrl, proofGet, proofComplete, proofActions, proofLatestActions, proofDeleteRequests, proofDeleteVersion, proofDelete, attachToProof, proofRequest, createProof, addVersion, ApiError,
    saveFile: (url, name) => window.ss.saveFile(url, name),
    media: (url, name, key) => window.ss.media(url, name, key), mediaConvert: (id, key) => window.ss.mediaConvert(id, key), mediaOpen: id => window.ss.mediaOpen(id), onMediaProgress: cb => window.ss.onMediaProgress(cb) };
})();
