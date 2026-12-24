'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('buddy', {
  // config
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (patch) => ipcRenderer.invoke('config:save', patch),

  // feed
  getFeed: () => ipcRenderer.invoke('feed:get'),
  pollNow: () => ipcRenderer.invoke('feed:poll'),
  clearFeed: () => ipcRenderer.invoke('feed:clear'),

  // voice
  speakItem: (id) => ipcRenderer.invoke('speak:item', id),
  speakText: (t) => ipcRenderer.invoke('speak:text', t),
  stopSpeaking: () => ipcRenderer.invoke('speak:stop'),
  speakTop: () => ipcRenderer.invoke('speak:top'),
  briefing: (kind) => ipcRenderer.invoke('briefing:run', kind),
  listVoices: () => ipcRenderer.invoke('voices:list'),

  // data
  ask: (q) => ipcRenderer.invoke('ask', q),
  quote: (s) => ipcRenderer.invoke('quote:get', s),
  snapshot: () => ipcRenderer.invoke('market:snapshot'),
  refreshUniverse: () => ipcRenderer.invoke('universe:refresh'),
  universeSize: () => ipcRenderer.invoke('universe:size'),
  feedHealth: () => ipcRenderer.invoke('feeds:health'),

  // window plumbing
  setMouseOver: (over) => ipcRenderer.send('buddy:mouse', over),
  openPanel: (tab) => ipcRenderer.send('panel:open', tab),
  openExternal: (url) => ipcRenderer.send('open:external', url),
  hideBuddy: () => ipcRenderer.send('buddy:hide'),

  // events
  on: (channel, fn) => {
    const allowed = ['buddy:say', 'buddy:speaking', 'buddy:market', 'feed:items', 'feed:new', 'status', 'config:changed', 'panel:tab'];
    if (!allowed.includes(channel)) return () => {};
    const handler = (_e, payload) => fn(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  }
});
