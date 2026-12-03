'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, data) => callback(data);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

// Safe, minimal bridge between the renderer UI and the main process.
contextBridge.exposeInMainWorld('api', {
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  checkLicense: () => ipcRenderer.invoke('license:check'),
  activateLicense: (key) => ipcRenderer.invoke('license:activate', key),
  retryLicense: () => ipcRenderer.invoke('license:retry'),
  resetLicense: () => ipcRenderer.invoke('license:reset'),
  openLicenseDashboard: () => ipcRenderer.invoke('license:open-dashboard'),

  // profiles
  listProfiles: () => ipcRenderer.invoke('profiles:list'),
  createProfile: (name) => ipcRenderer.invoke('profiles:create', name),
  renameProfile: (id, name) => ipcRenderer.invoke('profiles:rename', id, name),
  deleteProfile: (id) => ipcRenderer.invoke('profiles:delete', id),

  // roles
  getRoles: () => ipcRenderer.invoke('roles:get'),
  setRoles: (leaderId, followerId) => ipcRenderer.invoke('roles:set', leaderId, followerId),

  // settings
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),

  // session
  getStatus: () => ipcRenderer.invoke('session:status'),
  startSession: () => ipcRenderer.invoke('session:start'),
  stopSession: () => ipcRenderer.invoke('session:stop'),
  setMirror: (on) => ipcRenderer.invoke('mirror:set', on),
  getDiagnostics: (operation) => ipcRenderer.invoke('diagnostics:get', operation),
  getLastDiagnostic: () => ipcRenderer.invoke('diagnostics:last'),

  // recording
  openRecorder: () => ipcRenderer.invoke('recording:open'),
  startRecording: () => ipcRenderer.invoke('recording:start'),
  saveRecording: () => ipcRenderer.invoke('recording:save'),
  cancelRecording: () => ipcRenderer.invoke('recording:cancel'),
  recordingStatus: () => ipcRenderer.invoke('recording:status'),

  // target profile
  openTarget: () => ipcRenderer.invoke('target:open'),
  closeTarget: () => ipcRenderer.invoke('target:close'),

  // saved entries
  listEntries: () => ipcRenderer.invoke('entries:list'),
  getEntry: (id) => ipcRenderer.invoke('entries:get', id),
  updateEntryField: (fieldId, value) => ipcRenderer.invoke('entries:updateField', fieldId, value),
  deleteEntry: (id) => ipcRenderer.invoke('entries:delete', id),
  deleteEntriesByStatus: (status) => ipcRenderer.invoke('entries:deleteByStatus', status),
  retryEntry: (id) => ipcRenderer.invoke('entries:retry', id),

  // replay
  replayNext: () => ipcRenderer.invoke('replay:next'),
  replayAll: () => ipcRenderer.invoke('replay:all'),
  stopReplay: () => ipcRenderer.invoke('replay:stop'),
  replayStatus: () => ipcRenderer.invoke('replay:status'),

  // push channels
  onStatus: (cb) => subscribe('status', cb),
  onLog: (cb) => subscribe('log', cb),
  onOperationError: (cb) => subscribe('operation:error', cb),
});
