'use strict';

const { app, BrowserWindow, clipboard, ipcMain, screen, session } = require('electron');
const path = require('path');
const fs = require('fs');
const { ProfileStore } = require('./profiles');
const { EntryStore } = require('./entry-store');
const { MirrorEngine } = require('./mirror-engine');
const { migrateLegacyUserData } = require('./data-migration');

const APP_ID = 'com.rakib.flowreplay.local';
const APP_NAME = 'FlowReplay';

let win = null;
let store = null;
let entryStore = null;
let engine = null;
let statusRevision = 0;
let lastOperationDiagnostic = null;
let focusStatusTimer = null;

const sessionBindings = {
  recorderProfileId: null,
  targetProfileId: null,
};
const tabFocus = {
  recorder: { page: null, at: 0 },
  target: { page: null, at: 0 },
};
const trackedContexts = new WeakSet();

app.setName(APP_NAME);
app.setPath('userData', path.join(app.getPath('appData'), APP_NAME));
if (process.platform === 'win32') {
  app.setAppUserModelId(APP_ID);
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();
app.on('second-instance', () => {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});

// ---------------------------------------------------------------------------
// Anti-debug / hardening (production only). Applied as early as possible.
// ---------------------------------------------------------------------------
function applyHardening() {
  if (!app.isPackaged) return; // don't slow down dev

  // Strip debug/automation switches so attackers can't attach DevTools or CDP.
  const strip = [
    '--remote-debugging-port', '--remote-debugging-pipe', '--inspect',
    '--inspect-brk', '--enable-logging', '--enable-features=Inspect',
  ];
  for (const s of strip) app.commandLine.removeSwitch(s);
}
applyHardening();

function findChrome() {
  const candidates = [
    process.env['PROGRAMFILES'] && path.join(process.env['PROGRAMFILES'], 'Google/Chrome/Application/chrome.exe'),
    process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google/Chrome/Application/chrome.exe'),
    process.env['LOCALAPPDATA'] && path.join(process.env['LOCALAPPDATA'], 'Google/Chrome/Application/chrome.exe'),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch (_) {}
  }
  return null; // fall back to Playwright's channel:'chrome'
}

function createWindow(initialPage = 'index.html') {
  win = new BrowserWindow({
    width: 1060,
    height: 740,
    minWidth: 920,
    minHeight: 620,
    title: APP_NAME,
    backgroundColor: '#0e1116',
    show: false,
    icon: path.join(__dirname, '..', '..', 'build', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // sandbox: true is implied by contextIsolation in modern Electron.
    },
  });
  win.removeMenu();

  // Block DevTools in production builds.
  if (app.isPackaged) {
    win.webContents.on('devtools-opened', () => win.webContents.closeDevTools());
  }

  win.loadFile(path.join(__dirname, '..', 'renderer', initialPage));
  win.once('ready-to-show', () => win.show());

  // Forward renderer console + crashes to the terminal (helps debugging).
  win.webContents.on('console-message', (...args) => {
    const msg = args[2] !== undefined ? args[2] : args[0] && args[0].message;
    if (msg) console.log('[renderer]', msg);
  });
  win.webContents.on('render-process-gone', (_e, d) => console.log('[render-gone]', JSON.stringify(d)));

  // One-shot layout diagnostic: run `CM_DIAG=1 npm start`.
  if (process.env.CM_DIAG) {
    win.webContents.once('did-finish-load', async () => {
      const js = `(function(){
        var ids=['hero','heroTop','flow','leaderSel','followerSel','swapBtn','openRecorderBtn','startBtn','saveEntryBtn','openTargetBtn','closeTargetBtn','entryNextBtn','stopBtn','leaderAvatar','pendingCount'];
        var out={};
        ids.forEach(function(id){
          var el=document.getElementById(id);
          if(!el){out[id]='MISSING';return;}
          var cs=getComputedStyle(el); var r=el.getBoundingClientRect();
          out[id]={display:cs.display,vis:cs.visibility,h:Math.round(r.height),w:Math.round(r.width)};
        });
        out.__err=window.__lastError||null;
        out.__heroHTML=(document.getElementById('hero')||{}).innerHTML ? document.getElementById('hero').innerHTML.length : 'no-hero';
        return JSON.stringify(out);
      })()`;
      try {
        const r = await win.webContents.executeJavaScript(js);
        console.log('DIAG', r);
      } catch (e) {
        console.log('DIAG-ERR', e.message);
      }
      setTimeout(() => app.quit(), 400);
    });
  }
}

function send(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

function pageUrl(page) {
  try { return page && !page.isClosed() ? page.url() : null; } catch (_) { return null; }
}

function diagnosticUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (!/^https?:$/.test(url.protocol)) return url.protocol || 'unavailable';
    return `${url.origin}${url.pathname}`.slice(0, 180);
  } catch (_) {
    return String(value || '').split(/[?#]/, 1)[0].slice(0, 180) || 'unavailable';
  }
}

function isWebPage(page) {
  return /^https?:/i.test(pageUrl(page) || '');
}

function isAuxiliaryPage(value) {
  try {
    const url = new URL(String(value || ''));
    const host = url.hostname.toLowerCase();
    const pathname = url.pathname.toLowerCase();
    return (
      ((host === 'google.com' || host === 'www.google.com' || host.endsWith('.google.com')) && pathname.includes('/recaptcha/')) ||
      host === 'recaptcha.net' || host.endsWith('.recaptcha.net') ||
      host === 'hcaptcha.com' || host.endsWith('.hcaptcha.com')
    );
  } catch (_) {
    return false;
  }
}

function validTopLevelPage(page, requireWeb = false) {
  if (!page) return false;
  try {
    if (page.isClosed()) return false;
  } catch (_) {
    return false;
  }
  const url = pageUrl(page);
  if (!url || isAuxiliaryPage(url)) return false;
  return !requireWeb || /^https?:/i.test(url);
}

function selectedRoleIds() {
  try {
    return store ? store.getRoles() : { leaderId: null, followerId: null };
  } catch (_) {
    return { leaderId: null, followerId: null };
  }
}

function clearClosedBindings(status) {
  if (!status.recorderOpen) {
    sessionBindings.recorderProfileId = null;
    tabFocus.recorder = { page: null, at: 0 };
  }
  if (!status.targetOpen) {
    sessionBindings.targetProfileId = null;
    tabFocus.target = { page: null, at: 0 };
  }
}

function tabStatus(kind, status) {
  const isRecorder = kind === 'recorder';
  const ctx = engine && (isRecorder ? engine.recorderCtx : engine.targetCtx);
  const selectedPage = engine && (isRecorder ? engine.recorderPage : engine.targetPage);
  const pages = ctx && typeof ctx.pages === 'function'
    ? ctx.pages().filter((page) => validTopLevelPage(page))
    : [];
  const recentPage = validTopLevelPage(tabFocus[kind].page) ? tabFocus[kind].page : null;
  const pinnedPage = isRecorder && engine && engine.recording ? engine.recording.page : selectedPage;
  return {
    tabCount: pages.length,
    selectedTab: selectedPage && pages.includes(selectedPage) ? pages.indexOf(selectedPage) + 1 : null,
    selectedAddress: diagnosticUrl(pageUrl(selectedPage)),
    recentTab: recentPage && pages.includes(recentPage) ? pages.indexOf(recentPage) + 1 : null,
    recentAddress: diagnosticUrl(pageUrl(recentPage)),
    activeTabChanged: !!(isRecorder && status.recording && recentPage && pinnedPage && recentPage !== pinnedPage),
  };
}

function currentStatus(baseStatus) {
  const status = Object.assign({}, baseStatus || (engine ? engine.status() : {}));
  clearClosedBindings(status);
  const roles = selectedRoleIds();
  return Object.assign(status, {
    statusRevision,
    observedAt: Date.now(),
    recorderProfileId: sessionBindings.recorderProfileId,
    targetProfileId: sessionBindings.targetProfileId,
    selectedRecorderProfileId: roles.leaderId,
    selectedTargetProfileId: roles.followerId,
    recorderProfileMismatch: !!(status.recorderOpen && sessionBindings.recorderProfileId && roles.leaderId !== sessionBindings.recorderProfileId),
    targetProfileMismatch: !!(status.targetOpen && sessionBindings.targetProfileId && roles.followerId !== sessionBindings.targetProfileId),
    recorderTab: tabStatus('recorder', status),
    targetTab: tabStatus('target', status),
  });
}

function publishStatus(baseStatus) {
  statusRevision += 1;
  const status = currentStatus(baseStatus);
  send('status', status);
  return status;
}

function scheduleStatusPublish() {
  clearTimeout(focusStatusTimer);
  focusStatusTimer = setTimeout(() => {
    focusStatusTimer = null;
    if (engine) publishStatus(engine.status());
  }, 40);
}

function installTabFocusObserver() {
  if (window.__chromeMirrorUiFocusInstalled) return;
  window.__chromeMirrorUiFocusInstalled = true;
  const signal = () => {
    if (document.visibilityState !== 'visible' || typeof window.__chromeMirrorUiFocus !== 'function') return;
    window.__chromeMirrorUiFocus({ focused: document.hasFocus(), visibility: document.visibilityState }).catch(() => {});
  };
  window.addEventListener('focus', signal, true);
  document.addEventListener('visibilitychange', signal, true);
  setTimeout(signal, 0);
}

function noteFocusedPage(kind, page) {
  if (!validTopLevelPage(page)) return;
  tabFocus[kind] = { page, at: Date.now() };
  if (!engine) return;
  const status = engine.status();
  if (kind === 'recorder' && !status.recording) engine.recorderPage = page;
  if (kind === 'target' && !status.replaying) engine.targetPage = page;
  scheduleStatusPublish();
}

async function installContextFocusTracking(kind, ctx) {
  if (!ctx || trackedContexts.has(ctx)) return;
  trackedContexts.add(ctx);
  await ctx.exposeBinding('__chromeMirrorUiFocus', (source) => noteFocusedPage(kind, source.page)).catch(() => {});
  await ctx.addInitScript(installTabFocusObserver).catch(() => {});
  const pages = typeof ctx.pages === 'function' ? ctx.pages() : [];
  await Promise.all(pages.flatMap((page) => page.frames().map((frame) => frame.evaluate(installTabFocusObserver).catch(() => {}))));
}

async function inspectPages(kind) {
  const isRecorder = kind === 'recorder';
  const ctx = engine && (isRecorder ? engine.recorderCtx : engine.targetCtx);
  const selectedPage = engine && (isRecorder ? engine.recorderPage : engine.targetPage);
  const pages = ctx && typeof ctx.pages === 'function'
    ? ctx.pages().filter((page) => validTopLevelPage(page))
    : [];
  return Promise.all(pages.map(async (page, index) => {
    const focus = await page.evaluate(() => ({
      visible: document.visibilityState === 'visible',
      focused: document.hasFocus(),
    })).catch(() => ({ visible: false, focused: false }));
    return {
      page,
      index: index + 1,
      selected: page === selectedPage,
      recent: page === tabFocus[kind].page,
      visible: !!focus.visible,
      focused: !!focus.focused,
      web: isWebPage(page),
      address: diagnosticUrl(pageUrl(page)),
      frameCount: typeof page.frames === 'function' ? page.frames().length : 0,
    };
  }));
}

async function selectForegroundPage(kind, requireWeb = true) {
  const pages = await inspectPages(kind);
  const eligible = pages.filter((item) => !requireWeb || item.web);
  if (!eligible.length) return null;
  const recent = eligible.find((item) => item.recent);
  const focused = eligible.find((item) => item.focused);
  const visible = eligible.filter((item) => item.visible);
  const selected = eligible.find((item) => item.selected);
  const chosen = focused || recent || (visible.length === 1 ? visible[0] : null) ||
    (selected && visible.includes(selected) ? selected : null) || selected || visible[visible.length - 1] || eligible[eligible.length - 1];
  if (kind === 'recorder') engine.recorderPage = chosen.page;
  else engine.targetPage = chosen.page;
  tabFocus[kind] = { page: chosen.page, at: Date.now() };
  return chosen;
}

function assertBoundProfile(kind) {
  const roles = selectedRoleIds();
  const selectedId = kind === 'recorder' ? roles.leaderId : roles.followerId;
  const boundId = kind === 'recorder' ? sessionBindings.recorderProfileId : sessionBindings.targetProfileId;
  if (boundId && selectedId !== boundId) {
    const label = kind === 'recorder' ? 'Recorder' : 'Entry Target';
    throw new Error(`${label} Chrome belongs to a different selected profile. Close it, select the correct profile, and open it again.`);
  }
}

function cleanDiagnosticText(value, max = 240) {
  return String(value || '')
    .replace(/https?:\/\/[^\s)]+/gi, (match) => diagnosticUrl(match))
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function diagnosticCode(operation, message, capture, recorderPages, targetPages) {
  const lower = String(message || '').toLowerCase();
  const pinnedChanged = capture && capture.activeTabChanged;
  if (/different selected profile/.test(lower)) return 'CM-PROFILE-MISMATCH';
  if (operation.startsWith('replay:') && !targetPages.length) return 'CM-ENTRY-NO-TAB';
  if (operation.startsWith('recording:') && !recorderPages.length) return 'CM-REC-NO-TAB';
  if (operation === 'recording:start' && /start page|web page|page where work should begin|foreground recorder tab|not available|open recorder/.test(lower)) return 'CM-REC-START-PAGE';
  if (operation === 'recording:save' && pinnedChanged) return 'CM-REC-TAB-CHANGED';
  if (operation === 'recording:save' && capture && capture.actionCount === 0) return 'CM-REC-NO-ACTIONS';
  if (operation.startsWith('replay:') && /start page|wrong website|correct .*page/.test(lower)) return 'CM-ENTRY-WRONG-PAGE';
  if (operation.startsWith('replay:') && /blocked by page validation|invalid control/.test(lower)) return 'CM-ENTRY-VALIDATION';
  if (operation.startsWith('replay:') && /\(scroll\)|scroll frame|history scroll/.test(lower)) return 'CM-ENTRY-LAYOUT';
  if (operation.startsWith('replay:') && /did not reach|page change|navigation|within\s+\d+\s+seconds/.test(lower)) return 'CM-ENTRY-TRANSITION-WAIT';
  if (operation.startsWith('replay:') && /\(key(?:\s[^)]*)?\).*not-found|history key replay failed/.test(lower)) return 'CM-ENTRY-ACTION-MATCH';
  if (operation.startsWith('replay:') && /field|dropdown|selector|action.*(?:mismatch|failed)|verif/.test(lower)) return 'CM-ENTRY-ACTION-MATCH';
  return 'CM-OPERATION-FAILED';
}

function entryReplayPhase(entry) {
  if (!entry) return null;
  const result = cleanDiagnosticText(entry.replay_result || '', 220);
  const actionMatch = result.match(/action\s+(\d+)(?:\s+(?:of|\/)\s+(\d+))?/i);
  const legacyIndexMatch = !actionMatch && result.match(/step\s+(\d+)/i);
  const action = actionMatch ? Number(actionMatch[1]) : legacyIndexMatch ? Number(legacyIndexMatch[1]) : null;
  const actionCount = Number(entry.action_count) || Number(entry.event_count) ||
    (Array.isArray(entry.events) ? entry.events.length : 0) || (actionMatch && Number(actionMatch[2])) || 0;
  let stage = 'saved';
  if (entry.status === 'done') stage = 'verified';
  else if (entry.status === 'replaying') stage = 'replay_running';
  else if (entry.status === 'pending') stage = 'ready';
  else if (/blocked by page validation|invalid control/i.test(result)) stage = 'validation_blocked';
  else if (/\(scroll\)|scroll frame|history scroll/i.test(result)) stage = 'layout_positioning';
  else if (/did not reach|page change|navigation|within\s+\d+\s+seconds/i.test(result)) stage = 'transition_wait';
  else if (/\(key(?:\s[^)]*)?\).*not-found|history key replay failed/i.test(result)) stage = 'action_verification';
  else if (/field.*(mismatch|not available|not found|stable)|dropdown|selector|action.*(?:mismatch|failed)|verif/i.test(result)) stage = 'action_verification';
  else if (/start page|wrong website|correct page/i.test(result)) stage = 'start_page_preflight';
  else if (entry.status === 'failed') stage = 'replay_failed';

  const label = stage === 'transition_wait'
    ? (action ? `Action ${action}: waiting for the recorded page change` : 'Waiting for the recorded page change')
    : stage === 'validation_blocked'
      ? (action ? `Action ${action}: page validation blocked the transition` : 'Page validation blocked the transition')
    : stage === 'layout_positioning'
      ? (action ? `Action ${action}: recorded page positioning could not be applied` : 'Recorded page positioning could not be applied')
    : stage === 'action_verification' && action
      ? `Action ${action}: target match or verification failed`
      : stage === 'start_page_preflight'
        ? 'Start-page preflight'
        : stage === 'verified'
          ? 'Replay verified'
          : stage === 'replay_running'
            ? 'Replay running'
            : stage === 'ready'
              ? 'Ready to replay'
              : stage === 'replay_failed'
                ? (action ? `Action ${action}: replay failed` : 'Replay failed')
                : 'Saved';
  return {
    stage,
    action,
    label,
    expectedActionCount: actionCount,
  };
}

function entryWithDiagnosticCounts(summary) {
  if (!summary || !entryStore) return summary;
  const detail = entryStore.getEntry(summary.id);
  if (!detail) return summary;
  const actionCount = (detail.events || []).length;
  return Object.assign({}, summary, {
    action_count: actionCount,
    event_count: actionCount,
    replay_phase: entryReplayPhase(Object.assign({}, detail, { action_count: actionCount })),
  });
}

function listEntriesWithDiagnostics() {
  return entryStore.listEntries().map(entryWithDiagnosticCounts);
}

function latestReplayDiagnosticEntry() {
  const entries = listEntriesWithDiagnostics();
  const currentId = engine && engine.currentReplayEntry && engine.currentReplayEntry.id;
  if (currentId) return entries.find((entry) => entry.id === currentId) || null;
  return entries
    .filter((entry) => entry.status === 'failed' || entry.status === 'replaying')
    .sort((a, b) => String(b.last_replay_at || b.updated_at || '').localeCompare(String(a.last_replay_at || a.updated_at || '')))[0] || null;
}

async function collectDiagnostics(operation = 'status', error) {
  const status = currentStatus();
  const [recorderPages, targetPages] = await Promise.all([inspectPages('recorder'), inspectPages('target')]);
  const recording = engine && engine.recording;
  const fields = recording && recording.fieldJournal instanceof Map ? [...recording.fieldJournal.values()] : [];
  const events = recording && Array.isArray(recording.events) ? recording.events : [];
  const actionKinds = {};
  for (const item of events) {
    const action = item && item.event || item;
    const kind = cleanDiagnosticText(action && action.kind || 'unknown', 32) || 'unknown';
    actionKinds[kind] = (actionKinds[kind] || 0) + 1;
  }
  const reportedActionCount = Number(status.actionCount);
  const capture = {
    active: !!status.recording,
    actionCount: Number.isFinite(reportedActionCount) && reportedActionCount >= 0
      ? reportedActionCount
      : events.length,
    fieldCount: Number(status.fieldCount) || 0,
    pinnedAddress: diagnosticUrl(recording && pageUrl(recording.page) || status.recorderUrl),
    activeTabChanged: !!(status.recorderTab && status.recorderTab.activeTabChanged),
    actionKinds,
    fields: fields.slice(0, 40).map((field) => ({
      label: cleanDiagnosticText(field.label || field.name || field.dom_id || 'unlabelled', 80),
      type: cleanDiagnosticText(field.type || field.tag || 'unknown', 40),
      touchOrder: Number(field.metadata && field.metadata.touchOrder) || 0,
      frame: cleanDiagnosticText(field.metadata && field.metadata.frame && field.metadata.frame.path || 'main', 80),
    })),
  };
  const message = cleanDiagnosticText(error && error.message || error || 'Current state snapshot');
  const code = error ? diagnosticCode(operation, message, capture, recorderPages, targetPages) : 'CM-STATUS';
  const persistedEntry = operation.startsWith('replay:') ? latestReplayDiagnosticEntry() : null;
  const report = {
    id: `${code}-${Date.now().toString(36).toUpperCase()}`,
    code,
    operation,
    createdAt: new Date().toISOString(),
    message,
    status: {
      mode: status.mode,
      recorderOpen: !!status.recorderOpen,
      targetOpen: !!status.targetOpen,
      recording: !!status.recording,
      replaying: !!status.replaying,
      recorderProfileMatch: !status.recorderProfileMismatch,
      targetProfileMatch: !status.targetProfileMismatch,
    },
    capture,
    entry: persistedEntry ? {
      entryNo: persistedEntry.entry_no,
      status: persistedEntry.status,
      actionCount: Number(persistedEntry.action_count) || Number(persistedEntry.event_count) || 0,
      fieldCount: Number(persistedEntry.field_count) || 0,
      phase: persistedEntry.replay_phase,
      result: cleanDiagnosticText(persistedEntry.replay_result || '', 220),
    } : null,
    recorderTabs: recorderPages.map(({ index, selected, recent, visible, focused, web, address, frameCount }) => ({
      index, selected, recent, visible, focused, web, address, frameCount,
    })),
    targetTabs: targetPages.map(({ index, selected, recent, visible, focused, web, address, frameCount }) => ({
      index, selected, recent, visible, focused, web, address, frameCount,
    })),
  };
  return report;
}

async function withOperationDiagnostics(operation, action) {
  try {
    return await action();
  } catch (error) {
    const report = await collectDiagnostics(operation, error).catch(() => ({
      id: `CM-OPERATION-FAILED-${Date.now().toString(36).toUpperCase()}`,
      code: 'CM-OPERATION-FAILED',
      operation,
      createdAt: new Date().toISOString(),
      message: cleanDiagnosticText(error && error.message || error),
    }));
    lastOperationDiagnostic = report;
    send('operation:error', report);
    throw new Error(`${report.message || 'Operation failed.'} [${report.code}]`);
  }
}

/* -------------------------------- App boot -------------------------------- */
app.whenReady().then(async () => {
  const migration = migrateLegacyUserData({
    appDataPath: app.getPath('appData'),
    currentUserDataPath: app.getPath('userData'),
  });
  if (migration.migrated) {
    console.log(`Migrated ${migration.profileCount} profile(s) from Chrome Mirror Local to FlowReplay.`);
  }
  store = new ProfileStore(app.getPath('userData'));
  entryStore = new EntryStore(app.getPath('userData'));
  engine = new MirrorEngine({
    entryStore,
    onStatus: (s) => publishStatus(s),
    onLog: (l) => send('log', Object.assign({ t: Date.now() }, l)),
  });
  // Set a strict CSP on the renderer session in production.
  if (app.isPackaged) {
    session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
      cb({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [
            "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; script-src 'self'",
          ],
        },
      });
    });
  }

  createWindow('index.html');

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow('index.html');
  });
});

app.on('window-all-closed', async () => {
  try {
    if (engine) await engine.stop();
  } catch (_) {}
  if (process.platform !== 'darwin') app.quit();
});

/* ---------------------------------- IPC ---------------------------------- */

ipcMain.handle('profiles:list', () => store.list());
ipcMain.handle('app:info', () => ({ name: APP_NAME, version: app.getVersion(), appId: APP_ID }));
ipcMain.handle('profiles:create', (_e, name) => store.create(name));
ipcMain.handle('profiles:rename', (_e, id, name) => store.rename(id, name));
ipcMain.handle('profiles:delete', (_e, id) => {
  const status = engine.status();
  if ((status.recorderOpen && id === sessionBindings.recorderProfileId) ||
      (status.targetOpen && id === sessionBindings.targetProfileId)) {
    throw new Error('Close this profile Chrome before deleting the profile.');
  }
  return store.remove(id);
});

ipcMain.handle('roles:get', () => store.getRoles());
ipcMain.handle('roles:set', (_e, leaderId, followerId) => {
  if (leaderId && followerId && leaderId === followerId) {
    throw new Error('Recorder and Entry profiles must be different.');
  }
  const status = engine.status();
  if (status.recorderOpen && sessionBindings.recorderProfileId && leaderId !== sessionBindings.recorderProfileId) {
    throw new Error('Close Recorder Chrome before changing its profile.');
  }
  if (status.targetOpen && sessionBindings.targetProfileId && followerId !== sessionBindings.targetProfileId) {
    throw new Error('Close Entry Target Chrome before changing its profile.');
  }
  const roles = store.setRoles(leaderId, followerId);
  publishStatus(engine.status());
  return roles;
});

ipcMain.handle('settings:get', () => store.getSettings());
ipcMain.handle('settings:set', (_e, patch) => store.setSettings(patch));
ipcMain.handle('clipboard:write', (_e, text) => {
  clipboard.writeText(String(text || ''));
  return true;
});

ipcMain.handle('session:status', () => currentStatus());
ipcMain.handle('diagnostics:get', (_e, operation) => collectDiagnostics(cleanDiagnosticText(operation || 'status', 60)));
ipcMain.handle('diagnostics:last', () => lastOperationDiagnostic);

function selectedProfiles() {
  const { leaderId, followerId } = store.getRoles();
  if (leaderId && followerId && leaderId === followerId) throw new Error('Recorder and Entry profiles must be different.');
  const leaderProfile = store.get(leaderId);
  const followerProfile = store.get(followerId);
  return { leaderId, followerId, leaderProfile, followerProfile };
}

function splitArgs() {
  const { width, height } = screen.getPrimaryDisplay().workAreaSize;
  const half = Math.floor(width / 2);
  return {
    leaderArgs: ['--window-position=0,0', `--window-size=${half},${height}`],
    followerArgs: [`--window-position=${half},0`, `--window-size=${width - half},${height}`],
  };
}

async function openRecorderFromSelection() {
  const { leaderId, leaderProfile } = selectedProfiles();
  if (!leaderId || !leaderProfile) throw new Error('Pick a Recorder profile.');
  if (engine.status().recorderOpen && sessionBindings.recorderProfileId && sessionBindings.recorderProfileId !== leaderId) {
    throw new Error('Recorder Chrome is already open with a different profile. Close it before opening the selected profile.');
  }
  store.touch(leaderId);
  const { leaderArgs } = splitArgs();
  sessionBindings.recorderProfileId = leaderId;
  try {
    await engine.openRecorder({
      leaderProfile,
      executablePath: findChrome(),
      leaderArgs,
    });
    await installContextFocusTracking('recorder', engine.recorderCtx);
    await selectForegroundPage('recorder', false);
    return publishStatus(engine.status());
  } catch (error) {
    if (!engine.status().recorderOpen) sessionBindings.recorderProfileId = null;
    throw error;
  }
}

async function openTargetFromSelection() {
  const { followerId, followerProfile } = selectedProfiles();
  if (!followerId || !followerProfile) throw new Error('Pick an Entry/Target profile.');
  if (engine.status().targetOpen && sessionBindings.targetProfileId && sessionBindings.targetProfileId !== followerId) {
    throw new Error('Entry Target Chrome is already open with a different profile. Close it before opening the selected profile.');
  }
  store.touch(followerId);
  const { followerArgs } = splitArgs();
  sessionBindings.targetProfileId = followerId;
  try {
    await engine.openTarget({
      followerProfile,
      executablePath: findChrome(),
      followerArgs,
    });
    await installContextFocusTracking('target', engine.targetCtx);
    await selectForegroundPage('target', false);
    return publishStatus(engine.status());
  } catch (error) {
    if (!engine.status().targetOpen) sessionBindings.targetProfileId = null;
    throw error;
  }
}

ipcMain.handle('recording:open', () => withOperationDiagnostics('recording:open', openRecorderFromSelection));
ipcMain.handle('recording:start', () => withOperationDiagnostics('recording:start', async () => {
  assertBoundProfile('recorder');
  const selected = await selectForegroundPage('recorder', true);
  if (!selected) throw new Error('Open the page where work should begin in the foreground Recorder tab before starting recording.');
  await engine.startRecording();
  return currentStatus();
}));

ipcMain.handle('recording:save', () => withOperationDiagnostics('recording:save', async () => {
  assertBoundProfile('recorder');
  const status = currentStatus();
  if (status.recorderTab && status.recorderTab.activeTabChanged) {
    throw new Error('The active Recorder tab changed after recording started. Return to the recorded tab before saving.');
  }
  return engine.saveRecording();
}));
ipcMain.handle('recording:cancel', () => withOperationDiagnostics('recording:cancel', async () => {
  await engine.cancelRecording();
  return currentStatus();
}));
ipcMain.handle('recording:status', () => currentStatus());

ipcMain.handle('target:open', () => withOperationDiagnostics('target:open', openTargetFromSelection));
ipcMain.handle('target:close', () => withOperationDiagnostics('target:close', async () => {
  await engine.closeTarget();
  return currentStatus();
}));

ipcMain.handle('entries:list', () => listEntriesWithDiagnostics());
ipcMain.handle('entries:get', (_e, id) => entryStore.getEntry(id));
ipcMain.handle('entries:updateField', (_e, fieldId, value) => entryStore.updateField(fieldId, value));
ipcMain.handle('entries:delete', (_e, id) => entryStore.deleteEntry(id));
ipcMain.handle('entries:deleteByStatus', (_e, status) => entryStore.deleteEntriesByStatus(status));
ipcMain.handle('entries:retry', (_e, id) => entryStore.retryEntry(id));

ipcMain.handle('replay:next', async () => {
  return withOperationDiagnostics('replay:next', async () => {
    const { followerId, followerProfile } = selectedProfiles();
    if (!followerId || !followerProfile) throw new Error('Pick an Entry/Target profile.');
    assertBoundProfile('target');
    if (!await selectForegroundPage('target', false)) {
      throw new Error('Open Entry Target Chrome before replaying.');
    }
    store.touch(followerId);
    const { followerArgs } = splitArgs();
    return engine.replayNext({
      followerProfile,
      executablePath: findChrome(),
      followerArgs,
    });
  });
});

ipcMain.handle('replay:all', async () => {
  return withOperationDiagnostics('replay:all', async () => {
    const { followerId, followerProfile } = selectedProfiles();
    if (!followerId || !followerProfile) throw new Error('Pick an Entry/Target profile.');
    assertBoundProfile('target');
    if (!await selectForegroundPage('target', false)) {
      throw new Error('Open Entry Target Chrome before replaying.');
    }
    store.touch(followerId);
    const { followerArgs } = splitArgs();
    return engine.replayAll({
      followerProfile,
      executablePath: findChrome(),
      followerArgs,
    });
  });
});

ipcMain.handle('replay:stop', () => withOperationDiagnostics('replay:stop', async () => {
  await engine.stopReplay();
  return currentStatus();
}));
ipcMain.handle('replay:status', () => currentStatus());

// Backward-compatible aliases for older renderer builds.
ipcMain.handle('session:start', () => openRecorderFromSelection());
ipcMain.handle('session:stop', async () => {
  await engine.stop();
  return currentStatus();
});
ipcMain.handle('mirror:set', () => currentStatus());
