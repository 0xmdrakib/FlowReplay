'use strict';

window.addEventListener('error', (e) => {
  window.__lastError = `${e.message} @ ${e.filename}:${e.lineno}:${e.colno}`;
  console.error('RENDERER-ERROR', window.__lastError);
});
window.addEventListener('unhandledrejection', (e) => {
  window.__lastError = 'promise: ' + ((e.reason && e.reason.message) || e.reason);
  console.error('RENDERER-REJECT', window.__lastError);
});

const $ = (id) => document.getElementById(id);

if (!window.api) {
  const sample = [
    { id: 'a', name: 'Recorder account', createdAt: Date.now(), lastUsedAt: Date.now() - 3600e3 },
    { id: 'b', name: 'Entry account', createdAt: Date.now(), lastUsedAt: null },
  ];
  let roles = { leaderId: 'a', followerId: 'b' };
  let entries = [];
  window.api = {
    getAppInfo: async () => ({ name: 'FlowReplay', version: 'dev' }),
    listProfiles: async () => sample,
    createProfile: async () => {},
    renameProfile: async () => {},
    deleteProfile: async () => {},
    getRoles: async () => roles,
    setRoles: async (l, f) => { roles = { leaderId: l, followerId: f }; },
    getSettings: async () => ({}),
    setSettings: async () => ({}),
    copyText: async () => true,
    getDiagnostics: async (operation) => ({ code: 'CM-STATUS', operation, capture: { actionCount: 0, fieldCount: 0 } }),
    getLastDiagnostic: async () => null,
    getStatus: async () => ({ mode: 'idle', recorderOpen: false, recorderReady: false, targetOpen: false, targetReady: false, recording: false, replaying: false, actionCount: 0 }),
    openRecorder: async () => ({ mode: 'idle', recorderOpen: true, recorderReady: true, targetOpen: false, recording: false, replaying: false }),
    startRecording: async () => ({ mode: 'recording', recording: true }),
    saveRecording: async () => null,
    cancelRecording: async () => ({ mode: 'idle' }),
    openTarget: async () => ({ mode: 'idle', targetOpen: true, targetReady: true, recording: false, replaying: false }),
    closeTarget: async () => ({ mode: 'idle', targetOpen: false, targetReady: false }),
    listEntries: async () => entries,
    getEntry: async (id) => entries.find((x) => x.id === id),
    updateEntryField: async () => {},
    deleteEntry: async (id) => { entries = entries.filter((x) => x.id !== id); },
    deleteEntriesByStatus: async (status) => {
      const before = entries.length;
      entries = entries.filter((entry) => entry.status !== status);
      return { ok: true, status, deleted: before - entries.length };
    },
    retryEntry: async () => {},
    replayNext: async () => ({}),
    replayAll: async () => ({}),
    stopReplay: async () => ({}),
    onStatus: () => {},
    onLog: () => {},
    onOperationError: () => {},
  };
}

const state = {
  profiles: [],
  roles: { leaderId: null, followerId: null },
  status: { mode: 'idle', recorderOpen: false, recorderReady: false, targetOpen: false, targetReady: false, recording: false, replaying: false, actionCount: 0 },
  entries: [],
  entryFilter: 'all',
  editingEntry: null,
  lastDiagnostic: null,
  pendingActions: new Set(),
  dismissedDiagnosticEntryId: null,
};

let refreshSequence = 0;
let roleSelectionVersion = 0;
let roleSaveChain = Promise.resolve();

async function init() {
  renderLog([]);
  wireEvents();
  api.onStatus((next) => {
    if (adoptStatus(next)) applyStatus();
  });
  api.onLog(appendLog);
  api.onOperationError((report) => showDiagnostic(report, true));

  await refreshAll();
  const lastDiagnostic = await api.getLastDiagnostic().catch(() => null);
  if (lastDiagnostic) showDiagnostic(lastDiagnostic, false);
}

async function refreshAll() {
  const request = ++refreshSequence;
  const roleVersion = roleSelectionVersion;
  const [profiles, roles, status, entries] = await Promise.all([
    api.listProfiles(),
    api.getRoles(),
    api.getStatus(),
    api.listEntries(),
  ]);
  if (request !== refreshSequence) return;
  state.profiles = profiles || [];
  if (roleVersion === roleSelectionVersion) state.roles = roles || { leaderId: null, followerId: null };
  adoptStatus(status);
  state.entries = entries || [];
  renderProfiles();
  renderSelectors();
  renderEntries();
  applyStatus();
  showLatestPersistedFailure();
}

function adoptStatus(next) {
  if (!next || typeof next !== 'object') return false;
  const currentRevision = Number(state.status && state.status.statusRevision) || 0;
  const nextRevision = Number(next.statusRevision) || 0;
  const currentObservedAt = Number(state.status && state.status.observedAt) || 0;
  const nextObservedAt = Number(next.observedAt) || 0;
  if (nextRevision && currentRevision && nextRevision < currentRevision) return false;
  if (nextRevision === currentRevision && nextObservedAt && currentObservedAt && nextObservedAt < currentObservedAt) return false;
  state.status = Object.assign({}, state.status, next);
  return true;
}

function renderSelectors() {
  const opts = '<option value="">Choose a profile</option>' + state.profiles.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  $('leaderSel').innerHTML = opts;
  $('followerSel').innerHTML = opts;
  $('leaderSel').value = state.roles.leaderId || '';
  $('followerSel').value = state.roles.followerId || '';
  updateSelectorDisabled();
  updateAvatars();
}

function updateSelectorDisabled() {
  const recorderOpen = isRecorderOpen(state.status);
  const targetOpen = isTargetOpen(state.status);
  const active = state.status.recording || state.status.replaying;
  const busy = state.pendingActions.size > 0;
  const noProfiles = state.profiles.length === 0;
  $('leaderSel').disabled = noProfiles || recorderOpen || active || busy;
  $('followerSel').disabled = noProfiles || targetOpen || active || busy;
  $('swapBtn').disabled = noProfiles || recorderOpen || targetOpen || active || busy;
}

function updateAvatars() {
  const lp = state.profiles.find((p) => p.id === $('leaderSel').value);
  const fp = state.profiles.find((p) => p.id === $('followerSel').value);
  $('leaderAvatar').textContent = lp ? initials(lp.name) : '–';
  $('followerAvatar').textContent = fp ? initials(fp.name) : '–';
  $('leaderSel').title = lp ? lp.name : '';
  $('followerSel').title = fp ? fp.name : '';
}

function initials(name) {
  const parts = String(name || '').trim().split(/\s+/);
  if (!parts[0]) return '-';
  return (parts[0][0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
}

function renderProfiles() {
  const ul = $('profileList');
  if (!state.profiles.length) {
    ul.innerHTML = '<li class="empty">No profiles yet. Create one for recording and another for replay.</li>';
    return;
  }
  ul.innerHTML = state.profiles.map((p) => `
    <li data-id="${esc(p.id)}">
      <span class="pavatar">${esc(initials(p.name))}</span>
      <span class="pname">${esc(p.name)}</span>
      <span class="pmeta">${p.lastUsedAt ? 'Last used ' + timeAgo(p.lastUsedAt) : 'Never used'}</span>
      <span class="prow-actions">
        <button class="btn small ghost" data-act="rename" aria-label="Rename ${esc(p.name)}">Rename</button>
        <button class="btn small danger ghost" data-act="delete" aria-label="Delete ${esc(p.name)}">Delete</button>
      </span>
    </li>`).join('');
}

function applyStatus() {
  const s = state.status || {};
  const recorderOpen = isRecorderOpen(s);
  const targetOpen = isTargetOpen(s);
  const recorderReady = !!(s.recorderReady || (recorderOpen && s.mode === 'idle'));
  const targetReady = !!(s.targetReady || (targetOpen && s.mode === 'idle'));
  const recording = !!s.recording;
  const replaying = !!s.replaying;
  const busy = state.pendingActions.size > 0;
  const stopPending = state.pendingActions.has('replay:stop');
  const pendingCount = pendingEntries().length;
  const pill = $('statusPill');
  const txt = $('statusText');
  let label = 'Idle';
  let hint = 'Record actions in one Chrome profile and replay them in another.';
  let pillState = 'idle';
  if (recording) {
    pillState = 'running';
    label = 'Recording';
    hint = 'Finish the workflow in Chrome, then save the entry.';
  } else if (replaying) {
    pillState = 'mirroring';
    label = 'Replaying';
    hint = s.currentReplayEntry
      ? `Entry #${s.currentReplayEntry.entry_no} · Action ${s.currentReplayEntry.action_no || 0} of ${s.currentReplayEntry.action_count || 0}`
      : 'Replaying the saved actions in the target profile.';
  } else if (recorderReady && targetReady) {
    pillState = 'ready';
    label = 'Browsers open';
    hint = 'Start a recording or run a saved entry.';
  } else if (recorderReady) {
    pillState = 'ready';
    label = 'Recorder open';
    hint = 'Go to the start page in Chrome, then start recording.';
  } else if (targetReady) {
    pillState = 'ready';
    label = 'Target open';
    hint = 'Run the next saved entry or the entire pending queue.';
  } else if (state.profiles.length < 2) {
    hint = 'Create two Chrome profiles to start recording and replaying.';
  } else if (!state.roles.leaderId || !state.roles.followerId) {
    hint = 'Choose a Chrome profile for recording and another for replay.';
  }
  pill.dataset.state = pillState;
  if (txt.textContent !== label) txt.textContent = label;
  if ($('mirrorHint').textContent !== hint) $('mirrorHint').textContent = hint;
  $('setupProfilesLink').hidden = state.profiles.length >= 2 || recording || replaying;

  $('openRecorderBtn').disabled = !state.roles.leaderId || recorderOpen || recording || replaying || busy;
  $('startBtn').disabled = !recorderReady || recording || replaying || busy;
  $('saveEntryBtn').disabled = !recording || busy;
  $('cancelRecordBtn').disabled = !recorderOpen || replaying || busy;
  $('cancelRecordBtn').textContent = recording ? 'Cancel recording' : 'Close recorder';
  $('openTargetBtn').disabled = !state.roles.followerId || targetOpen || recording || replaying || busy;
  $('closeTargetBtn').disabled = !targetOpen || recording || replaying || busy;
  $('entryNextBtn').disabled = recording || replaying || !targetOpen || pendingCount === 0 || busy;
  $('entryAllBtn').disabled = $('entryNextBtn').disabled;
  $('stopBtn').disabled = !replaying || stopPending;
  $('pendingCount').textContent = String(pendingCount);
  const savingEdits = state.pendingActions.has('entry:edit');
  for (const id of ['entryModalClose', 'entryEditCancel', 'entryEditSave']) $(id).disabled = savingEdits;
  updateEntryToolbar();
  renderCaptureHealth();
  renderReplayReadiness();
  updateSelectorDisabled();
}

function renderCaptureHealth() {
  const s = state.status || {};
  const box = $('captureHealth');
  const actionCount = statusActionCount(s);
  let title = 'Capture idle';
  let health = 'idle';

  if (s.recorderProfileMismatch) {
    title = 'Recorder profile mismatch';
    health = 'error';
  } else if (s.recording && s.recorderTab && s.recorderTab.activeTabChanged) {
    title = 'Return to the recorded tab';
    health = 'error';
  } else if (s.recording && actionCount > 0) {
    title = 'Recording actions in order';
    health = 'healthy';
  } else if (s.recording) {
    title = 'Waiting for your first action';
    health = 'active';
  } else if (isRecorderOpen(s)) {
    title = /^https?:/i.test(s.recorderUrl || '') ? 'Recorder ready' : 'Open a web page';
    health = /^https?:/i.test(s.recorderUrl || '') ? 'healthy' : 'warning';
  }

  box.dataset.state = health;
  const meta = `${actionCount} ${actionCount === 1 ? 'action' : 'actions'} recorded`;
  if ($('captureHealthTitle').textContent !== title) $('captureHealthTitle').textContent = title;
  if ($('captureHealthMeta').textContent !== meta) $('captureHealthMeta').textContent = meta;
}
function pendingEntries() {
  return state.entries.filter((e) => e.status === 'pending').sort((a, b) => a.entry_no - b.entry_no);
}

function renderReplayReadiness() {
  const next = pendingEntries()[0];
  const url = next && next.start_url;
  const urlEl = $('nextStartUrl');
  urlEl.textContent = url || 'No pending entry';
  urlEl.title = url || '';
  $('copyStartUrlBtn').disabled = !url;

  const targetUrl = state.status && state.status.targetUrl;
  const targetText = $('targetPageText');
  const dot = document.querySelector('.target-dot');
  targetText.title = '';
  if (!isTargetOpen(state.status)) {
    targetText.textContent = 'Target Chrome is closed';
    dot.classList.remove('online');
  } else if (!targetUrl || !/^https?:/i.test(targetUrl)) {
    targetText.textContent = 'Replay opens the recorded start page';
    dot.classList.add('online');
  } else {
    targetText.textContent = shortDisplayUrl(targetUrl);
    targetText.title = targetUrl;
    dot.classList.add('online');
  }

  const recorderUrl = state.status && state.status.recorderUrl;
  const recorderText = $('recorderPageText');
  const recorderDot = document.querySelector('.recorder-dot');
  recorderText.title = '';
  if (!isRecorderOpen(state.status)) {
    recorderText.textContent = 'Recorder Chrome is closed';
    recorderDot.classList.remove('online');
  } else if (!recorderUrl || !/^https?:/i.test(recorderUrl)) {
    recorderText.textContent = 'Open the start page in Recorder Chrome';
    recorderDot.classList.remove('online');
  } else {
    recorderText.textContent = shortDisplayUrl(recorderUrl);
    recorderText.title = recorderUrl;
    recorderDot.classList.add('online');
  }
}

function isRecorderOpen(s) {
  return !!(s && (s.recorderOpen || s.recorderReady || s.mode === 'recorder_ready' || s.recording));
}

function isTargetOpen(s) {
  return !!(s && (s.targetOpen || s.targetReady || s.replaying));
}

function safeCount(value) {
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

function statusActionCount(status) {
  if (status && status.actionCount !== undefined && status.actionCount !== null) return safeCount(status.actionCount);
  return safeCount(status && status.eventCount);
}

function entryActionCount(entry) {
  if (entry && entry.action_count !== undefined && entry.action_count !== null) return safeCount(entry.action_count);
  return safeCount(entry && entry.event_count);
}

function entryDisplayName(entry) {
  try {
    const url = new URL(String(entry && entry.start_url || ''));
    return url.hostname || 'Recorded actions';
  } catch (_) {
    return 'Recorded actions';
  }
}

function renderEntries() {
  const body = $('entryBody');
  updateEntryToolbar();
  const entries = filteredEntries();
  if (!entries.length) {
    const message = state.entryFilter === 'all'
      ? 'No entries yet'
      : `No ${state.entryFilter} entries`;
    body.innerHTML = `
      <tr class="entry-empty-row" role="row">
        <td colspan="8" class="entry-empty" role="cell">
          <span class="empty-icon" aria-hidden="true"><span class="icon icon-entries"></span></span>
          <strong>${esc(message)}</strong>
          ${state.entryFilter === 'all' ? '<p>Save a recording to add it to the replay queue.</p>' : ''}
        </td>
      </tr>`;
    return;
  }
  body.innerHTML = entries.map((entry) => `
      <tr data-id="${esc(entry.id)}" role="row">
        <td class="key-cell" role="cell">#${esc(entry.entry_no)}</td>
        <td class="recording-cell" role="cell">
          <span class="entry-name">${esc(entryDisplayName(entry))}${entry.edited ? ' <span class="mini-badge">Edited</span>' : ''}</span>
          <span class="entry-url" title="${esc(entry.start_url || '')}">${esc(shortDisplayUrl(entry.start_url))}</span>
        </td>
        <td class="status-cell" role="cell"><span class="badge ${esc(entry.status || 'pending')}"><span class="dot" aria-hidden="true"></span>${esc(entry.status || 'pending')}</span></td>
        <td class="actions-cell" role="cell"><div class="row-actions">
          <button class="btn small" data-act="view" aria-label="View or edit entry ${esc(entry.entry_no)}">View / edit</button>
          ${entry.status === 'failed' ? `<button class="btn small" data-act="retry" aria-label="Retry entry ${esc(entry.entry_no)}">Retry</button>` : ''}
          <button class="btn small danger ghost" data-act="delete" aria-label="Delete entry ${esc(entry.entry_no)}">Delete</button>
        </div></td>
        <td class="count-cell recorded-cell" role="cell"><span class="entry-meta-label" aria-hidden="true">Recorded</span>${entryActionCount(entry)} actions</td>
        <td class="count-cell values-cell" role="cell"><span class="entry-meta-label" aria-hidden="true">Editable values</span>${safeCount(entry.field_count)}</td>
        <td class="created-cell" role="cell"><span class="entry-meta-label" aria-hidden="true">Created</span>${esc(fmtDate(entry.created_at))}</td>
        <td class="result-cell" role="cell"><span class="entry-meta-label" aria-hidden="true">Replay result</span>${esc(entry.replay_result || '–')}</td>
      </tr>`).join('');
}

function entryCounts() {
  const counts = { all: state.entries.length, pending: 0, failed: 0, done: 0 };
  for (const entry of state.entries) {
    if (Object.prototype.hasOwnProperty.call(counts, entry.status)) counts[entry.status] += 1;
  }
  return counts;
}

function filteredEntries() {
  if (state.entryFilter === 'all') return state.entries;
  return state.entries.filter((entry) => entry.status === state.entryFilter);
}

function updateEntryToolbar() {
  const counts = entryCounts();
  $('filterAllCount').textContent = String(counts.all);
  $('filterPendingCount').textContent = String(counts.pending);
  $('filterFailedCount').textContent = String(counts.failed);
  $('filterDoneCount').textContent = String(counts.done);

  for (const button of $('entryFilters').querySelectorAll('[data-filter]')) {
    const active = button.dataset.filter === state.entryFilter;
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
    if (active) $('entryResults').setAttribute('aria-labelledby', button.id);
  }

  const deleteButton = $('deleteFilteredBtn');
  const selectedCount = counts[state.entryFilter] || 0;
  const busy = state.pendingActions.size > 0 || !!state.status.replaying || !!state.status.recording;
  deleteButton.disabled = state.entryFilter === 'all' || selectedCount === 0 || busy;
  deleteButton.textContent = state.entryFilter === 'all'
    ? 'Delete filtered'
    : `Delete all ${state.entryFilter}`;
}

function syncWorkspaceNav() {
  const current = window.location.hash || '#hero';
  for (const link of $('workspaceNav').querySelectorAll('a')) {
    if (link.hash === current) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
}

function wireEvents() {
  syncWorkspaceNav();
  window.addEventListener('hashchange', syncWorkspaceNav);
  $('leaderSel').addEventListener('change', queueRoleSave);
  $('followerSel').addEventListener('change', queueRoleSave);
  $('swapBtn').addEventListener('click', () => {
    const l = $('leaderSel').value;
    $('leaderSel').value = $('followerSel').value;
    $('followerSel').value = l;
    queueRoleSave();
  });

  $('openRecorderBtn').addEventListener('click', runAction(async () => {
    adoptStatus(await api.openRecorder());
    toast('Recorder Chrome opened');
    await refreshAll();
  }, 'recording:open'));
  $('startBtn').addEventListener('click', runAction(async () => {
    hideDiagnostic();
    adoptStatus(await api.startRecording());
    toast('Recording started');
    await refreshAll();
  }, 'recording:start'));
  $('saveEntryBtn').addEventListener('click', runAction(async () => {
    const entry = await api.saveRecording();
    hideDiagnostic();
    toast(entry ? `Saved Entry #${entry.entry_no}` : 'Entry saved');
    await refreshAll();
  }, 'recording:save'));
  $('cancelRecordBtn').addEventListener('click', runAction(async () => {
    const wasRecording = !!state.status.recording;
    adoptStatus(await api.cancelRecording());
    toast(wasRecording ? 'Recording cancelled' : 'Recorder Chrome closed');
    await refreshAll();
  }, 'recording:cancel'));
  $('openTargetBtn').addEventListener('click', runAction(async () => {
    adoptStatus(await api.openTarget());
    toast('Entry Target Chrome opened');
    await refreshAll();
  }, 'target:open'));
  $('closeTargetBtn').addEventListener('click', runAction(async () => {
    adoptStatus(await api.closeTarget());
    toast('Entry Target Chrome closed');
    await refreshAll();
  }, 'target:close'));
  $('copyStartUrlBtn').addEventListener('click', runAction(async () => {
    const next = pendingEntries()[0];
    if (!next || !next.start_url) return;
    await api.copyText(next.start_url);
    toast(`Entry #${next.entry_no} start link copied`);
  }, 'entry:copy-link'));
  $('entryNextBtn').addEventListener('click', runAction(async () => {
    hideDiagnostic();
    await api.replayNext();
    await refreshAll();
  }, 'replay:next'));
  $('entryAllBtn').addEventListener('click', runAction(async () => {
    hideDiagnostic();
    const result = await api.replayAll();
    const results = Array.isArray(result && result.results) ? result.results : [];
    const failed = results.filter((item) => !item || item.ok === false).length;
    const completed = results.length - failed;
    await refreshAll();
    if (!results.length) {
      toast('No pending entries to run');
    } else if (failed) {
      toast(`Run All finished: ${completed} completed, ${failed} failed and isolated.`);
    } else {
      toast(`Run All finished: ${completed} ${completed === 1 ? 'entry' : 'entries'} completed.`);
    }
  }, 'replay:all'));
  $('stopBtn').addEventListener('click', runAction(async () => {
    adoptStatus(await api.stopReplay());
    await refreshAll();
  }, 'replay:stop'));

  $('addProfileBtn').addEventListener('click', runAction(async () => {
    const name = await askText('New Chrome profile', `Profile ${state.profiles.length + 1}`, 'Create profile');
    if (name === null) return;
    await api.createProfile(name);
    await refreshAll();
  }, 'profile:create'));

  $('profileList').addEventListener('click', runAction(async (ev) => {
    const btn = ev.target.closest('button[data-act]');
    if (!btn) return;
    const id = btn.closest('li').dataset.id;
    const profile = state.profiles.find((p) => p.id === id);
    if (btn.dataset.act === 'rename') {
      const name = await askText('Rename profile', profile ? profile.name : '', 'Save name');
      if (!name) return;
      await api.renameProfile(id, name);
    } else if (btn.dataset.act === 'delete') {
      if (isRecorderOpen(state.status) || isTargetOpen(state.status) || state.status.recording || state.status.replaying) return toast('Close both Chrome profiles before deleting a profile.', true);
      const accepted = await askConfirmation('Delete Chrome profile?', `Deleting “${profile ? profile.name : ''}” erases its saved logins and browsing data.`);
      if (!accepted) return;
      await api.deleteProfile(id);
    }
    await refreshAll();
  }, 'profile:change'));

  $('entryBody').addEventListener('click', runAction(async (ev) => {
    const btn = ev.target.closest('button[data-act]');
    if (!btn) return;
    const id = btn.closest('tr').dataset.id;
    if (btn.dataset.act === 'view') {
      await openEntryEditor(id);
    } else if (btn.dataset.act === 'retry') {
      await api.retryEntry(id);
      if (state.lastDiagnostic && state.lastDiagnostic.entry && String(state.lastDiagnostic.entry.entryNo) === String((state.entries.find((entry) => entry.id === id) || {}).entry_no)) hideDiagnostic();
      toast('Entry returned to the pending queue');
      await refreshAll();
    } else if (btn.dataset.act === 'delete') {
      const entry = state.entries.find((item) => item.id === id);
      if (entry && await askConfirmation(`Delete entry #${entry.entry_no}?`, 'The recording and its replay result will be permanently removed.')) {
        await api.deleteEntry(id);
        await refreshAll();
      }
    }
  }, 'entry:change'));

  $('entryFilters').addEventListener('click', (ev) => {
    const button = ev.target.closest('button[data-filter]');
    if (!button) return;
    state.entryFilter = button.dataset.filter;
    renderEntries();
  });

  $('entryFilters').addEventListener('keydown', (ev) => {
    const tabs = [...$('entryFilters').querySelectorAll('[role="tab"]')];
    const current = tabs.indexOf(ev.target);
    if (current < 0) return;
    let next;
    switch (ev.key) {
      case 'ArrowLeft': next = (current + tabs.length - 1) % tabs.length; break;
      case 'ArrowRight': next = (current + 1) % tabs.length; break;
      case 'Home': next = 0; break;
      case 'End': next = tabs.length - 1; break;
      default: return;
    }
    ev.preventDefault();
    tabs[next].click();
    tabs[next].focus();
  });

  $('deleteFilteredBtn').addEventListener('click', runAction(async () => {
    const status = state.entryFilter;
    if (!['pending', 'failed', 'done'].includes(status)) return;
    const count = state.entries.filter((entry) => entry.status === status).length;
    if (!count) return;
    const accepted = await askConfirmation(
      `Delete all ${count} ${status} ${count === 1 ? 'entry' : 'entries'}?`,
      'The selected recordings and their replay results will be permanently removed.',
    );
    if (!accepted) return;
    const result = await api.deleteEntriesByStatus(status);
    const deleted = safeCount(result && result.deleted);
    if (status === 'failed') {
      state.dismissedDiagnosticEntryId = null;
      hideDiagnostic();
    }
    toast(`${deleted} ${status} ${deleted === 1 ? 'entry' : 'entries'} deleted`);
    await refreshAll();
  }, 'entries:bulk-delete'));

  $('refreshEntriesBtn').addEventListener('click', runAction(refreshAll, 'entries:refresh'));
  $('clearLog').addEventListener('click', () => renderLog([]));
  $('copyDiagnosticBtn').addEventListener('click', runAction(copyDiagnosticReport, 'diagnostics:copy'));
  $('dismissDiagnosticBtn').addEventListener('click', dismissDiagnostic);
  $('modalCancel').addEventListener('click', () => $('modalBackdrop').close());
  $('entryModalClose').addEventListener('click', closeEntryEditor);
  $('entryEditCancel').addEventListener('click', closeEntryEditor);
  $('entryEditSave').addEventListener('click', runAction(saveEntryEdits, 'entry:edit'));
  $('entryModalBackdrop').addEventListener('cancel', (event) => {
    if (state.pendingActions.has('entry:edit')) event.preventDefault();
  });
  $('entryModalBackdrop').addEventListener('close', () => { state.editingEntry = null; });
}

function queueRoleSave() {
  const leaderId = $('leaderSel').value || null;
  const followerId = $('followerSel').value || null;
  if (leaderId && followerId && leaderId === followerId) {
    toast('Recorder and Entry profiles must be different.', true);
    renderSelectors();
    return roleSaveChain;
  }
  const version = ++roleSelectionVersion;
  state.roles = { leaderId, followerId };
  updateAvatars();
  applyStatus();
  roleSaveChain = roleSaveChain.then(async () => {
    const saved = await api.setRoles(leaderId, followerId);
    if (version === roleSelectionVersion) state.roles = saved || { leaderId, followerId };
  }).catch(async (error) => {
    toast(cleanErr(error), true);
    if (version === roleSelectionVersion) {
      state.roles = await api.getRoles().catch(() => state.roles);
      renderSelectors();
      applyStatus();
    }
  });
  return roleSaveChain;
}

async function flushRoleSaves() {
  await roleSaveChain;
}

async function openEntryEditor(id) {
  const entry = await api.getEntry(id);
  if (!entry) return toast('Entry not found', true);
  state.editingEntry = entry;
  $('entryModalTitle').textContent = `Edit entry #${entry.entry_no}`;
  const fields = (entry.steps || []).flatMap((group) => group.fields || []);
  $('entryEditor').innerHTML = fields.length ? `
    <section class="entry-values">
      <h3>Recorded field values</h3>
      ${orderedEntryFields(fields).map((field, index) => fieldEditor(field, index)).join('')}
    </section>` : '<p>This entry has no editable field values.</p>';
  $('entryModalBackdrop').showModal();
}

function orderedEntryFields(fields) {
  return (fields || []).slice().sort((a, b) => {
    const aOrder = Number(a.metadata && a.metadata.touchOrder) || 0;
    const bOrder = Number(b.metadata && b.metadata.touchOrder) || 0;
    if (aOrder && bOrder && aOrder !== bOrder) return aOrder - bOrder;
    if (aOrder && !bOrder) return -1;
    if (!aOrder && bOrder) return 1;
    return (a.field_index || 0) - (b.field_index || 0);
  });
}

function fieldEditor(field, orderIndex) {
  const value = field.value || {};
  const typeLabel = field.type || field.tag;
  let label = field.label || field.name || field.dom_id || field.field_key || 'Field';
  if (value.kind === 'custom-select' && /^[a-z0-9_-]{4,12}$/i.test(label)) label = 'Dropdown selection';
  const base = `data-field-id="${esc(field.id)}"`;
  let control = '';
  if (value.kind === 'checked' || value.kind === 'radio') {
    control = `<input ${base} type="checkbox" ${value.checked ? 'checked' : ''} />`;
  } else if (value.kind === 'select' && field.metadata && field.metadata.options && !value.multiple) {
    control = `<select ${base}>${field.metadata.options.map((o) => `<option value="${esc(o.value)}" ${o.value === value.value ? 'selected' : ''}>${esc(o.label || o.value)}</option>`).join('')}</select>`;
  } else if (value.kind === 'select' && value.multiple) {
    control = `<textarea ${base} rows="3">${esc((value.value || []).join('\n'))}</textarea>`;
  } else if (value.kind === 'file') {
    control = `<input ${base} type="text" value="${esc((value.files || []).map((f) => f.name).join(', '))}" disabled />`;
  } else {
    control = `<textarea ${base} rows="2">${esc(value.value || '')}</textarea>`;
  }
  return `
    <label class="edit-field">
      <span><b class="field-order">${orderIndex + 1}</b>${esc(label)}${typeLabel ? ` <em>${esc(typeLabel)}</em>` : ''}</span>
      ${control}
    </label>`;
}

async function saveEntryEdits() {
  if (!state.editingEntry) return;
  const controls = Array.from($('entryEditor').querySelectorAll('[data-field-id]'));
  for (const control of controls) {
    const field = findEditingField(control.dataset.fieldId);
    if (!field) continue;
    const nextValue = Object.assign({}, field.value || {});
    if (nextValue.kind === 'checked' || nextValue.kind === 'radio') {
      nextValue.checked = !!control.checked;
    } else if (nextValue.kind === 'select' && nextValue.multiple) {
      nextValue.value = control.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    } else if (nextValue.kind === 'select') {
      nextValue.value = control.value;
    } else if (nextValue.kind === 'file') {
      continue;
    } else {
      nextValue.value = control.value;
    }
    await api.updateEntryField(field.id, nextValue);
  }
  closeEntryEditor();
  toast('Entry updated');
  await refreshAll();
}

function findEditingField(fieldId) {
  for (const group of state.editingEntry.steps || []) {
    const field = (group.fields || []).find((f) => f.id === fieldId);
    if (field) return field;
  }
  return null;
}

function closeEntryEditor() {
  $('entryModalBackdrop').close();
}

const MAX_LOG = 400;
let logRows = [];

function renderLog(rows) {
  logRows = rows;
  const el = $('log');
  if (!rows.length) {
    el.innerHTML = '<div class="empty-log">Recording and replay activity will appear here.</div>';
    return;
  }
  el.innerHTML = rows.map((r) => `<div class="row"><span class="ts">${r.time}</span><span class="${esc(r.level)}">${esc(r.text)}</span></div>`).join('');
  el.scrollTop = el.scrollHeight;
}

function appendLog(l) {
  const row = { time: clock(l.t), level: l.level || 'info', text: l.text };
  renderLog(logRows.concat([row]).slice(-MAX_LOG));
}

function persistedFailureReport(entry) {
  const phase = entry.replay_phase || {};
  const code = phase.stage === 'transition_wait'
    ? 'CM-ENTRY-TRANSITION-WAIT'
    : phase.stage === 'validation_blocked'
      ? 'CM-ENTRY-VALIDATION'
    : phase.stage === 'layout_positioning'
      ? 'CM-ENTRY-LAYOUT'
    : phase.stage === 'action_verification' || phase.stage === 'field_match'
      ? 'CM-ENTRY-ACTION-MATCH'
      : phase.stage === 'start_page_preflight'
        ? 'CM-ENTRY-WRONG-PAGE'
        : 'CM-ENTRY-FAILED';
  return {
    id: `${code}-ENTRY-${entry.entry_no}`,
    code,
    operation: 'persisted-entry',
    createdAt: entry.last_replay_at || entry.updated_at || entry.created_at,
    message: entry.replay_result || 'Replay failed.',
    entry: {
      entryNo: entry.entry_no,
      status: entry.status,
      actionCount: entryActionCount(entry),
      fieldCount: safeCount(entry.field_count),
      phase,
      result: entry.replay_result || '',
    },
    _entryId: entry.id,
  };
}

function showLatestPersistedFailure() {
  if (state.lastDiagnostic) return;
  const failed = state.entries
    .filter((entry) => entry.status === 'failed')
    .sort((a, b) => String(b.last_replay_at || b.updated_at || '').localeCompare(String(a.last_replay_at || a.updated_at || '')))[0];
  if (!failed || failed.id === state.dismissedDiagnosticEntryId) return;
  showDiagnostic(persistedFailureReport(failed), false);
}

function diagnosticTitle(report) {
  const code = String(report && report.code || 'CM-OPERATION-FAILED');
  if (code === 'CM-ENTRY-NO-TAB') return 'Entry Target has no open page';
  if (code === 'CM-REC-NO-TAB') return 'Recorder has no open page';
  if (code === 'CM-REC-START-PAGE') return 'Recorder is not on a valid start page';
  if (code === 'CM-PROFILE-MISMATCH') return 'The open Chrome profile does not match';
  if (code === 'CM-ENTRY-FAILED') return 'Replay stopped';
  if (code === 'CM-ENTRY-TRANSITION-WAIT') return 'Replay stopped during page transition';
  if (code === 'CM-ENTRY-VALIDATION') return 'Replay stopped by page validation';
  if (code === 'CM-ENTRY-LAYOUT') return 'Replay stopped during page positioning';
  if (code === 'CM-ENTRY-ACTION-MATCH' || code === 'CM-ENTRY-FIELD-MATCH') return 'Replay stopped during action verification';
  if (code === 'CM-ENTRY-WRONG-PAGE') return 'Entry Target is on the wrong page';
  if (code === 'CM-REC-NO-ACTIONS' || code === 'CM-REC-NO-EVENTS') return 'No action was recorded';
  if (code === 'CM-REC-NO-FIELDS') return 'This older recording contains no editable values';
  if (code === 'CM-REC-TAB-CHANGED') return 'Recorder tab changed during recording';
  return 'Operation stopped with diagnostics';
}

function diagnosticParts(report) {
  const source = report && report.entry || report && report.capture || {};
  const prefix = report && report.entry && report.entry.entryNo ? `Entry #${report.entry.entryNo} | ` : '';
  const summary = `${prefix}${statusActionCount(source)} actions | ${safeCount(source.fieldCount)} editable values`;
  const phase = report && report.entry && report.entry.phase && report.entry.phase.label;
  const message = String(report && report.message || report && report.entry && report.entry.result || '').trim();
  const detail = [phase ? `Phase: ${phase}` : '', message].filter(Boolean).join(' | ');
  return { summary, detail };
}

function showDiagnostic(report, addToLog) {
  if (!report || typeof report !== 'object') return;
  state.lastDiagnostic = report;
  const parts = diagnosticParts(report);
  $('diagnosticTitle').textContent = diagnosticTitle(report);
  $('diagnosticSummary').textContent = parts.summary;
  $('diagnosticDetail').textContent = parts.detail || 'Structural diagnostic data is available.';
  $('diagnosticDetail').title = parts.detail || '';
  $('diagnosticCode').textContent = report.code || 'CM-OPERATION-FAILED';
  $('diagnosticPanel').hidden = false;
  if (addToLog) {
    appendLog({
      t: Date.now(),
      level: 'error',
      text: `${report.code || 'CM-OPERATION-FAILED'}: ${parts.summary}${report.entry && report.entry.phase && report.entry.phase.label ? `; ${report.entry.phase.label}` : ''}`,
    });
  }
}

function hideDiagnostic() {
  state.lastDiagnostic = null;
  $('diagnosticPanel').hidden = true;
}

function dismissDiagnostic() {
  const report = state.lastDiagnostic;
  const entryId = report && report._entryId || (report && report.entry && state.entries.find((entry) => String(entry.entry_no) === String(report.entry.entryNo)) || {}).id;
  if (entryId) state.dismissedDiagnosticEntryId = entryId;
  hideDiagnostic();
}

function valueFreeDiagnostic(report) {
  const capture = report && report.capture;
  return {
    id: report && report.id || null,
    code: report && report.code || 'CM-OPERATION-FAILED',
    operation: report && report.operation || null,
    createdAt: report && report.createdAt || null,
    message: report && report.message || null,
    status: report && report.status || null,
    capture: capture ? {
      active: !!capture.active,
      actionCount: statusActionCount(capture),
      fieldCount: safeCount(capture.fieldCount),
      pinnedAddress: capture.pinnedAddress || null,
      activeTabChanged: !!capture.activeTabChanged,
      actionKinds: capture.actionKinds || capture.eventKinds || {},
      fields: (capture.fields || []).map((field) => ({
        label: field.label || 'unlabelled',
        type: field.type || 'unknown',
        touchOrder: Number(field.touchOrder) || 0,
        frame: field.frame || 'main',
      })),
    } : null,
    entry: report && report.entry ? {
      entryNo: report.entry.entryNo,
      status: report.entry.status,
      actionCount: statusActionCount(report.entry),
      fieldCount: safeCount(report.entry.fieldCount),
      phase: report.entry.phase || null,
      result: report.entry.result || null,
    } : null,
    recorderTabs: report && report.recorderTabs || [],
    targetTabs: report && report.targetTabs || [],
  };
}

async function copyDiagnosticReport() {
  if (!state.lastDiagnostic) return;
  await api.copyText(JSON.stringify(valueFreeDiagnostic(state.lastDiagnostic), null, 2));
  toast('Value-free diagnostic report copied');
}

function runAction(fn, operation = 'ui:action') {
  return async function wrapped(ev) {
    const replayInProgress = [...state.pendingActions].some((name) => name === 'replay:next' || name === 'replay:all');
    if (state.pendingActions.size && !(operation === 'replay:stop' && replayInProgress)) return;
    state.pendingActions.add(operation);
    applyStatus();
    try {
      await flushRoleSaves();
      await fn(ev);
    } catch (e) {
      let report = state.lastDiagnostic;
      if (!report || report.operation !== operation) {
        const pushed = await api.getLastDiagnostic().catch(() => null);
        if (pushed && pushed.operation === operation) report = pushed;
      }
      if (!report || report.operation !== operation) {
        const snapshot = await api.getDiagnostics(operation).catch(() => null);
        if (snapshot) {
          report = Object.assign({}, snapshot, {
            code: extractDiagnosticCode(e) || 'CM-OPERATION-FAILED',
            message: cleanErr(e),
          });
        }
      }
      if (report) showDiagnostic(report, false);
      toast(cleanErr(e), true);
      await refreshAll().catch(() => {});
    } finally {
      state.pendingActions.delete(operation);
      applyStatus();
    }
  };
}

function extractDiagnosticCode(error) {
  const match = cleanErr(error).match(/\[(CM-[A-Z0-9-]+)\]/);
  return match ? match[1] : null;
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function clock(t) {
  const d = new Date(t || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function fmtDate(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}
function shortDisplayUrl(value) {
  if (!value) return '-';
  try {
    const url = new URL(value);
    const shown = url.host + url.pathname;
    return shown.length > 54 ? shown.slice(0, 51) + '...' : shown;
  } catch (_) {
    const shown = String(value);
    return shown.length > 54 ? shown.slice(0, 51) + '...' : shown;
  }
}
function timeAgo(t) {
  const s = Math.floor((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}
function cleanErr(e) {
  return String((e && e.message) || e).replace(/^Error:\s*/, '').replace(/^.*Error invoking remote method '[^']+':\s*Error:\s*/, '');
}

function waitForConfirmation(dialog) {
  dialog.returnValue = '';
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
    dialog.showModal();
  });
}

async function askText(title, defaultValue, action) {
  const input = $('modalInput');
  $('modalTitle').textContent = title;
  $('modalOk').textContent = action;
  input.value = defaultValue || '';
  const response = waitForConfirmation($('modalBackdrop'));
  input.select();
  if (!await response) return null;
  return input.value.trim() || null;
}

function askConfirmation(title, message) {
  $('confirmTitle').textContent = title;
  $('confirmMessage').textContent = message;
  return waitForConfirmation($('confirmDialog'));
}

let toastTimer = null;
function toast(text, isError) {
  const el = $('toast');
  el.textContent = text;
  el.classList.toggle('error', !!isError);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3000);
}

init();
