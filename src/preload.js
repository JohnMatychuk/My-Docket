const { contextBridge, ipcRenderer, webUtils } = require('electron');
contextBridge.exposeInMainWorld('ss', {
  request: (method, p, body) => ipcRenderer.invoke('ss:request', method, p, body),
  status: () => ipcRenderer.invoke('ss:status'),
  setToken: t => ipcRenderer.invoke('ss:setToken', t),
  clearToken: () => ipcRenderer.invoke('ss:clear'),
  pickFile: () => ipcRenderer.invoke('ss:pickFile'),
  upload: (method, p, file) => ipcRenderer.invoke('ss:upload', method, p, file),
  media: (url, name, key) => ipcRenderer.invoke('ss:media', url, name, key),
  mediaConvert: (id, key) => ipcRenderer.invoke('ss:mediaConvert', id, key),
  mediaOpen: id => ipcRenderer.invoke('ss:mediaOpen', id),
  fetchForUpload: (url, name, kb) => ipcRenderer.invoke('ss:fetchForUpload', url, name, kb),
  saveFile: (url, name) => ipcRenderer.invoke('ss:saveFile', url, name),
  dropFile: f => { try { return ipcRenderer.invoke('ss:dropFile', webUtils.getPathForFile(f)); } catch (e) { return Promise.resolve({ error: 'Could not read that file.' }); } },
  badge: n => ipcRenderer.invoke('ss:badge', n),
  notify: (title, body) => ipcRenderer.invoke('ss:notify', title, body),
  onNotifyClick: cb => { ipcRenderer.on('ss:notifyClick', () => cb()); },
  version: () => ipcRenderer.invoke('ss:version'),
  checkUpdate: () => ipcRenderer.invoke('ss:updateCheck'),
  restart: () => ipcRenderer.invoke('ss:restart'),
  onUpdateReady: cb => { ipcRenderer.on('ss:updateReady', (_e, v) => cb(v)); },
  onMediaProgress: cb => { ipcRenderer.on('ss:mediaProgress', (_e, p) => cb(p)); }
});
