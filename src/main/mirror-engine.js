'use strict';

const { chromium } = require('playwright-core');
const installMirrorCapture = require('./capture-script');
const { capturePageSnapshot } = require('./capture-script');
const {
  replayEvent,
  resetReplayContinuity,
  applyRecordedField,
  verifyRecordedField,
  replayTransition,
  hasRecordedField,
} = require('./replay');

const LAUNCH_ARGS = [
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-session-crashed-bubble',
  '--hide-crash-restore-bubble',
];

const SNAPSHOT_INIT = `window.__mirrorSnapshotPage = ${capturePageSnapshot.toString()};`;

function startPage(role) {
  const isRecorder = role === 'recorder';
  return (
    'data:text/html,' +
    encodeURIComponent(`<!doctype html><html><head><meta charset="utf-8"><title>FlowReplay</title>
<style>*{box-sizing:border-box}html,body{margin:0;height:100%}
body{display:grid;place-items:center;background:#f8f4f0;font-family:Inter,-apple-system,"Segoe UI",Roboto,sans-serif;color:#201515;padding:24px}
.card{max-width:560px;width:100%;background:#fffefb;border:1px solid #c5c0b1;border-top:4px solid ${isRecorder ? '#ff4f00' : '#201515'};border-radius:12px;padding:40px;text-align:center}
.badge{display:inline-block;font-size:12px;font-weight:700;letter-spacing:1px;padding:7px 14px;border-radius:999px;margin-bottom:18px;background:${isRecorder ? '#ff4f00' : '#201515'};color:#fffefb}
h1{font-size:24px;line-height:30px;margin:0 0 10px}p{color:#605d52;font-size:15px;line-height:1.6;margin:0}</style></head>
<body><div class="card"><span class="badge">${isRecorder ? 'RECORDER' : 'ENTRY TARGET'}</span>
<h1>${isRecorder ? 'FlowReplay Recorder is open' : 'FlowReplay Target is open'}</h1>
<p>${isRecorder ? 'Navigate to the form here. When you are ready to capture a new entry, return to the app and press Start Recording.' : 'Keep this profile ready. Entry Next and Entry All will fill saved entries here when you start entry.'}</p>
</div></body></html>`)
  );
}

class MirrorEngine {
  constructor({ entryStore, onStatus, onLog } = {}) {
    this.entryStore = entryStore;
    this.onStatus = onStatus || (() => {});
    this.onLog = onLog || (() => {});

    this.recorderCtx = null;
    this.targetCtx = null;
    this.recorderPage = null;
    this.targetPage = null;

    this.mode = 'idle';
    this.eventCount = 0;
    this.recording = null;
    this.replayStopping = false;
    this.currentReplayEntry = null;
    this._statusTimer = null;
    this._lastTypingLogAt = 0;
  }

  status() {
    const recorderOpen = !!this.recorderCtx;
    const targetOpen = !!this.targetCtx;
    const journalFieldCount = this.recording && this.recording.fieldJournal instanceof Map
      ? this.recording.fieldJournal.size
      : 0;
    const finalizedFieldCount = this.recording
      ? this.recording.steps.reduce((sum, step) => sum + (step.fields || []).length, 0)
      : 0;
    const recordedStepCount = this.recording
      ? this.recording.steps.length + (journalFieldCount ? 1 : 0)
      : 0;
    const actionCount = this.recording ? buildActionHistory(this.recording.events).length : 0;
    return {
      mode: this.mode,
      running: this.mode !== 'idle' || recorderOpen || targetOpen,
      recorderOpen,
      targetOpen,
      recorderReady: recorderOpen && this.mode === 'idle',
      targetReady: targetOpen && this.mode === 'idle',
      recorderUrl: this._hasRecorderPage() ? safeUrl(this.recorderPage) : null,
      targetUrl: this._hasTargetPage() ? safeUrl(this.targetPage) : null,
      recording: this.mode === 'recording',
      replaying: this.mode === 'replaying',
      eventCount: this.eventCount,
      actionCount,
      stepCount: recordedStepCount,
      fieldCount: finalizedFieldCount + journalFieldCount,
      storage: this.entryStore ? this.entryStore.kind : 'none',
      currentReplayEntry: this.currentReplayEntry,
    };
  }

  _emitStatus() {
    if (this._statusTimer) clearTimeout(this._statusTimer);
    this._statusTimer = null;
    this.onStatus(this.status());
  }

  _scheduleStatus(delay = 100) {
    if (this._statusTimer) return;
    this._statusTimer = setTimeout(() => {
      this._statusTimer = null;
      this.onStatus(this.status());
    }, delay);
  }

  async openRecorder({ leaderProfile, executablePath, leaderArgs = [], headless = false }) {
    if (this.mode !== 'idle') throw new Error('Stop the current action first.');
    if (!leaderProfile) throw new Error('Pick a Recorder profile.');
    this._selectRecorderPage();
    if (this._hasRecorderPage()) {
      this._emitStatus();
      return this.status();
    }

    await this._closeRecorder();
    this.eventCount = 0;
    this.recording = null;

    try {
      const baseOpts = { headless, viewport: null, chromiumSandbox: true };
      if (executablePath) baseOpts.executablePath = executablePath;
      else baseOpts.channel = 'chrome';

      this.recorderCtx = await chromium.launchPersistentContext(leaderProfile.dir, {
        ...baseOpts,
        args: [...LAUNCH_ARGS, ...leaderArgs],
      });
      await this.recorderCtx.exposeBinding('__mirrorEmit', (source, data) => this._onRecordEvent(source.page, data, source.frame));
      await this.recorderCtx.addInitScript(SNAPSHOT_INIT);
      await this.recorderCtx.addInitScript(installMirrorCapture);
      this.recorderCtx.on('page', (page) => this._trackRecorderPage(page));
      this.recorderCtx.on('close', () => this._onRecorderClosed());

      this.recorderPage = this.recorderCtx.pages()[0] || (await this.recorderCtx.newPage());
      for (const page of this.recorderCtx.pages()) this._trackRecorderPage(page);
      this._selectRecorderPage();
      for (const page of this.recorderCtx.pages()) {
        for (const frame of page.frames()) {
          frame.evaluate(SNAPSHOT_INIT).catch(() => {});
          frame.evaluate(installMirrorCapture).catch(() => {});
        }
      }

      const url = safeUrl(this.recorderPage);
      if (!url || url === 'about:blank' || url.startsWith('chrome://') || url.startsWith('chrome-error')) {
        await this.recorderPage.goto(startPage('recorder')).catch(() => {});
      }
    } catch (e) {
      this.recording = null;
      await this._closeRecorder();
      this._emitStatus();
      throw e;
    }

    this.onLog({ level: 'info', text: 'Recorder Chrome opened. Navigate to the form, then press Start Recording.' });
    this._emitStatus();
    return this.status();
  }

  async startRecording() {
    if (this.mode !== 'idle') throw new Error('Stop the current action first.');
    this._selectRecorderPage();
    if (!this._hasRecorderPage()) throw new Error('Open Recorder Chrome first, then start recording.');
    const page = this.recorderPage || (this.recorderCtx && this.recorderCtx.pages()[0]);
    if (!page || page.isClosed()) {
      this.recorderPage = null;
      throw new Error('Recorder Chrome is not available. Open Recorder again.');
    }

    const url = safeUrl(page);
    if (!url || !/^https?:/.test(url)) {
      throw new Error('Open the form page in Recorder Chrome before starting recording.');
    }

    this.mode = 'recording';
    this.eventCount = 0;
    this.recording = {
      startedAt: Date.now(),
      steps: [],
      events: [],
      baseline: null,
      startUrl: url,
      page,
      fieldJournal: new Map(),
      fieldOrderCounter: 0,
      captureSequence: 0,
      historyMode: true,
      lastObservedUrl: url,
      lastObservedFrameUrls: new Map([['main', url]]),
      navigationBoundaries: [],
    };

    await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
    await this._prepareRecorderFrames(page, true);
    for (const frame of page.frames()) {
      const frameUrl = safeFrameUrl(frame);
      if (!frameUrl || isAuxiliaryUrl(frameUrl)) continue;
      this.recording.lastObservedFrameUrls.set(
        historyFrameKey({ frame: describeFrame(page, frame) }),
        frameUrl
      );
    }
    this.recording.baseline = await this._captureFullSnapshot(page);
    this.onLog({ level: 'info', text: 'Recording started. Every action will be saved in exact order.' });
    this._emitStatus();
    return this.status();
  }

  async saveRecording() {
    if (this.mode !== 'recording' || !this.recording) throw new Error('No recording is active.');
    await sleep(180);
    await this._captureActiveSnapshot({ allowBaselineFallback: true });
    this._finalizeJournalStep(null);

    let compactSteps = compactRecordedSteps(this.recording.steps);
    let history = buildActionHistory(this.recording.events);
    if (!history.length && compactSteps.some((step) => step.nextAction)) {
      const legacyActions = compactSteps.filter((step) => step.nextAction).map((step, index) => ({
        stepIndex: index,
        event: { ...step.nextAction, ts: index + 1, frame: step.nextAction.frame || { main: true, path: 'main' } },
      }));
      history = buildActionHistory(legacyActions);
    }
    if (!history.length) {
      throw new Error('No user action was recorded. Start recording before using the page.');
    }
    if (!compactSteps.length) {
      const baseline = this.recording.baseline || {};
      const startUrl = this.recording.startUrl;
      compactSteps = [{
        url: startUrl,
        title: baseline.title || '',
        formSignature: 'history-v1',
        templateKey: baseline.templateKey || signatureForText(pageAddressKey(startUrl) + ':history-v1'),
        templateName: baseline.templateName || baseline.title || pageAddressKey(startUrl) || 'Recorded actions',
        nextAction: null,
        fields: [],
      }];
    }
    compactSteps = reconcileStepFieldsFromHistory(compactSteps, history);
    history = reconcileHistoryStepIndexes(history, compactSteps);
    const coverage = recordedInteractionCoverage(compactSteps, history);
    if (coverage.missingCount > 0) {
      throw new Error(`Recording integrity check found ${coverage.missingCount} interaction(s) without saved field metadata.`);
    }

    const first = compactSteps[0];
    const entry = this.entryStore.createEntry({
      template_key: first.templateKey,
      template_name: first.templateName,
      start_url: this.recording.startUrl || first.url,
      steps: compactSteps,
      events: history,
    });

    await this._setRecorderCapture(false);
    this.mode = 'idle';
    this.recording = null;
    this.onLog({ level: 'info', text: `Saved Entry #${entry.entry_no} with ${history.length} ordered action(s). Recorder stays open.` });
    this._emitStatus();
    return entry;
  }

  async cancelRecording() {
    if (this.mode === 'recording') {
      await this._setRecorderCapture(false);
      this.mode = 'idle';
      this.recording = null;
      this.onLog({ level: 'warn', text: 'Recording cancelled. Recorder stays open.' });
      this._emitStatus();
      return this.status();
    }
    if (this.mode !== 'idle') throw new Error('Stop the current action first.');
    if (!this.recorderCtx) return this.status();
    await this._closeRecorder();
    this.onLog({ level: 'info', text: 'Recorder Chrome closed.' });
    this._emitStatus();
    return this.status();
  }

  async openTarget({ followerProfile, executablePath, followerArgs = [], headless = false }) {
    if (this.mode !== 'idle') throw new Error('Stop the current action first.');
    const page = await this._ensureTarget({ followerProfile, executablePath, followerArgs, headless, allowLaunch: true });
    const url = safeUrl(page);
    if (!url || url === 'about:blank' || url.startsWith('chrome://') || url.startsWith('chrome-error')) {
      await page.goto(startPage('target')).catch(() => {});
    }
    this.onLog({ level: 'info', text: 'Entry Target Chrome opened. Press Entry Next or Entry All only when you want to start entry.' });
    this._emitStatus();
    return this.status();
  }

  async closeTarget() {
    if (this.mode === 'replaying') throw new Error('Stop Entry before closing the target profile.');
    await this._closeTarget();
    this.onLog({ level: 'info', text: 'Entry Target Chrome closed.' });
    this._emitStatus();
    return this.status();
  }

  async replayNext({ followerProfile, executablePath, followerArgs = [], headless = false }) {
    if (this.mode !== 'idle') throw new Error('Stop the current action first.');
    this.replayStopping = false;
    const entry = this.entryStore.nextPendingEntry();
    if (!entry) {
      this.onLog({ level: 'info', text: 'No pending entries to replay.' });
      return { ok: true, empty: true, status: this.status() };
    }
    if (!this._hasTargetPage()) throw new Error('Open Entry Target Chrome first, then start entry.');
    await this._replayEntry(entry, { followerProfile, executablePath, followerArgs, headless });
    return { ok: true, entry: this.entryStore.getEntry(entry.id), status: this.status() };
  }

  async replayAll({ followerProfile, executablePath, followerArgs = [], headless = false }) {
    if (this.mode !== 'idle') throw new Error('Stop the current action first.');
    this.replayStopping = false;
    const results = [];
    while (!this.replayStopping) {
      const entry = this.entryStore.nextPendingEntry();
      if (!entry) break;
      if (!this._hasTargetPage()) throw new Error('Open Entry Target Chrome first, then start entry.');
      try {
        await this._replayEntry(entry, {
          followerProfile,
          executablePath,
          followerArgs,
          headless,
        });
        results.push({ id: entry.id, ok: true });
      } catch (e) {
        results.push({ id: entry.id, ok: false, error: shortErr(e) });
        if (this.replayStopping) break;
        this.onLog({
          level: 'warn',
          text: `Entry #${entry.entry_no} was isolated after failure. Continuing with the next pending entry.`,
        });
      }
    }
    return { ok: true, results, status: this.status() };
  }

  async stopReplay() {
    this.replayStopping = true;
    if (this.mode === 'replaying') this.onLog({ level: 'warn', text: 'Replay stop requested.' });
    return this.status();
  }

  async stop() {
    this.replayStopping = true;
    await this._closeRecorder();
    await this._closeTarget();
    this.mode = 'idle';
    this.recording = null;
    this.currentReplayEntry = null;
    this._emitStatus();
  }

  setMirroring() {
    // Backward-compatible no-op for older renderer builds.
    return this.status();
  }

  _trackRecorderPage(page) {
    if (!page) return;
    if (!this._hasRecorderPage() && !isAuxiliaryUrl(safeUrl(page))) this.recorderPage = page;
    page.on('framenavigated', (frame) => {
      const pinned = this.recording && this.recording.page;
      if (pinned && page !== pinned) return;
      if (frame === page.mainFrame() && !isAuxiliaryUrl(safeUrl(page))) this.recorderPage = page;
      if (this.mode === 'recording' && !isAuxiliaryUrl(safeFrameUrl(frame))) {
        frame.evaluate(() => { window.__mirrorRecordingCapture = true; }).catch(() => {});
      }
      if (this.mode === 'recording') {
        if (frame === page.mainFrame()) this._noteRecordedNavigation(safeUrl(page));
        this._recordNavigationBarrier(page, frame);
      }
      setTimeout(() => {
        if (this.mode === 'recording' && !isAuxiliaryUrl(safeFrameUrl(frame))) {
          frame.evaluate(() => { window.__mirrorRecordingCapture = true; }).catch(() => {});
        }
        if (frame === page.mainFrame() && !isAuxiliaryUrl(safeUrl(page))) {
          this._capturePageSnapshot(page).catch(() => {});
        }
      }, 180);
    });
    page.on('close', () => {
      if (this.recorderPage === page) {
        this.recorderPage = null;
        this._selectRecorderPage(this.recording && this.recording.startUrl);
      }
    });
  }

  _trackTargetPage(page) {
    if (!page) return;
    if (!this._hasTargetPage() && !isAuxiliaryUrl(safeUrl(page))) this.targetPage = page;
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        if (!this._hasTargetPage() && !isAuxiliaryUrl(safeUrl(page))) this.targetPage = page;
        else if (this.targetPage === page) this._selectTargetPage();
        this._emitStatus();
      }
    });
    page.on('close', () => {
      if (this.targetPage === page) this.targetPage = this.targetCtx ? this.targetCtx.pages()[0] || null : null;
      this._emitStatus();
    });
  }

  async _captureActiveSnapshot(options = {}) {
    const page = this.recording && this.recording.page || this.recorderPage;
    if (!page || page.isClosed()) return null;
    const captured = await this._capturePageSnapshot(page);
    if ((captured && captured.fields && captured.fields.length) || !options.allowBaselineFallback || !this.recording) {
      return captured;
    }

    const full = await this._captureFullSnapshot(page);
    if (!full) return null;
    const baselineFields = this.recording.baseline && this.recording.baseline.fields || [];
    const baselineKeys = new Set(baselineFields.map((field) => fieldIdentity(field)));
    const changedFields = applyRecordedEventOrder(
      fieldsChangedFromBaseline(full.fields || [], baselineFields),
      this.recording.events
    ).filter((field) => Number(field.metadata && field.metadata.touchOrder) > 0 || baselineKeys.has(fieldIdentity(field)));
    if (!changedFields.length) return null;
    const fallback = { ...full, fields: changedFields, fieldCount: changedFields.length };
    fallback.formSignature = signatureForFields(changedFields);
    this._mergeSnapshotIntoJournal(fallback, ++this.recording.captureSequence);
    this.onLog({ level: 'warn', text: `Captured ${changedFields.length} changed field(s) using baseline recovery.` });
    return fallback;
  }

  async _captureFullSnapshot(page) {
    return this._captureCombinedSnapshot(page, true);
  }

  async _setRecorderCapture(active) {
    const pages = this.recorderCtx ? this.recorderCtx.pages() : [];
    await Promise.all(pages.flatMap((page) => page.frames().map((frame) => frame.evaluate((on) => {
      window.__mirrorRecordingCapture = !!on;
    }, active).catch(() => {}))));
  }

  async _prepareRecorderFrames(page, active) {
    if (!page || page.isClosed()) return;
    await Promise.all(page.frames().map((frame) => frame.evaluate((on) => {
      document.querySelectorAll('[data-mirror-touched], [data-mirror-selected-text], [data-mirror-touch-order]').forEach((el) => {
        el.removeAttribute('data-mirror-touched');
        el.removeAttribute('data-mirror-selected-text');
        el.removeAttribute('data-mirror-touch-order');
      });
      window.__mirrorTouchSequence = 0;
      window.__mirrorRecordingCapture = !!on;
    }, active).catch(() => {})));
  }

  async _captureCombinedSnapshot(page, includeAll = false) {
    if (!page || page.isClosed()) return null;
    const frames = typeof page.frames === 'function' ? page.frames() : [page];
    const snapshots = [];
    for (const frame of frames) {
      const frameUrl = safeFrameUrl(frame);
      if (isAuxiliaryUrl(frameUrl)) continue;
      const snapshot = await frame.evaluate(capturePageSnapshot, { includeAll }).catch(() => null);
      if (!snapshot) continue;
      const frameInfo = describeFrame(page, frame);
      snapshot.fields = (snapshot.fields || []).map((field) => ({
        ...field,
        metadata: { ...(field.metadata || {}), frame: frameInfo },
      }));
      snapshots.push(snapshot);
    }

    const fields = snapshots.flatMap((snapshot) => snapshot.fields || []);
    const url = safeUrl(page);
    const title = await page.title().catch(() => snapshots[0] && snapshots[0].title || '');
    const formSignature = signatureForFields(fields);
    return {
      url,
      title,
      capturedAt: Date.now(),
      formSignature,
      templateKey: signatureForText(`${pageAddressKey(url)}:${formSignature}`),
      templateName: title || pageAddressKey(url) || 'Unknown form',
      fieldCount: fields.length,
      fields,
    };
  }

  async _capturePageSnapshot(page, nextAction) {
    if (!page || page.isClosed() || this.mode !== 'recording' || !this.recording) return null;
    const url = safeUrl(page);
    if (!url || !/^https?:/.test(url) || isAuxiliaryUrl(url)) return null;
    const snapshot = await this._captureCombinedSnapshot(page, false);
    if (!snapshot || !snapshot.fields || !snapshot.fields.length) return null;
    this._mergeSnapshotIntoJournal(snapshot, ++this.recording.captureSequence);
    if (nextAction) this._finalizeJournalStep(nextAction, snapshot);
    return snapshot;
  }

  _mergeSnapshotIntoJournal(snapshot, sequence) {
    if (!snapshot || !this.recording || !snapshot.fields || !snapshot.fields.length) return;
    if (!(this.recording.fieldJournal instanceof Map)) this.recording.fieldJournal = new Map();
    if (!Number.isFinite(this.recording.fieldOrderCounter)) this.recording.fieldOrderCounter = 0;
    const ordered = snapshot.fields.slice().sort((a, b) => {
      const aOrder = Number(a.metadata && a.metadata.touchOrder) || 0;
      const bOrder = Number(b.metadata && b.metadata.touchOrder) || 0;
      return aOrder - bOrder;
    });
    for (const field of ordered) {
      if (field.metadata && field.metadata.transient) continue;
      let identity = logicalFieldIdentity(field);
      let existing = this.recording.fieldJournal.get(identity);
      let existingKey = existing ? identity : null;
      const staleKeys = new Set();
      const provisional = !!(field.metadata && field.metadata.provisional);
      if (!provisional) {
        const frameKey = historyFrameKey({ frame: field.metadata && field.metadata.frame });
        const tag = String(field.tag || '').toLowerCase();
        const type = String(field.type || '').toLowerCase();
        const value = capturedValueState(field.value);
        let candidates = [...this.recording.fieldJournal.entries()].filter(([, candidate]) => {
          if (!(candidate.metadata && candidate.metadata.provisional)) return false;
          if (historyFrameKey({ frame: candidate.metadata.frame }) !== frameKey) return false;
          if (tag && candidate.tag && String(candidate.tag).toLowerCase() !== tag) return false;
          if (type && candidate.type && String(candidate.type).toLowerCase() !== type) return false;
          return capturedValueState(candidate.value) === value;
        });
        const incomingOrder = Number(field.metadata && field.metadata.touchOrder) || 0;
        if (candidates.length > 1 && incomingOrder) {
          candidates = candidates.filter(([, candidate]) =>
            Number(candidate.metadata && candidate.metadata.touchOrder) === incomingOrder
          );
        }
        if (candidates.length === 1) {
          const [provisionalKey, provisionalField] = candidates[0];
          staleKeys.add(provisionalKey);
          if (!existing) {
            existingKey = provisionalKey;
            existing = provisionalField;
          } else {
            const semanticOrder = Number(existing.metadata && existing.metadata.touchOrder) || Infinity;
            const provisionalOrder = Number(provisionalField.metadata && provisionalField.metadata.touchOrder) || Infinity;
            existing = {
              ...existing,
              metadata: {
                ...(existing.metadata || {}),
                touchOrder: Math.min(semanticOrder, provisionalOrder),
              },
            };
          }
        }
      } else if (provisional) {
        const semantic = matchingSemanticField(
          [...this.recording.fieldJournal.values()],
          eventFromField(field),
          field
        );
        if (semantic) {
          const semanticIdentity = logicalFieldIdentity(semantic);
          const semanticEntry = this.recording.fieldJournal.get(semanticIdentity);
          if (semanticEntry) {
            if (existingKey) staleKeys.add(existingKey);
            existingKey = semanticIdentity;
            existing = semanticEntry;
            staleKeys.add(existingKey);
          }
        }
      }
      const touchOrder = existing
        ? Number(existing.metadata && existing.metadata.touchOrder) || 0
        : ++this.recording.fieldOrderCounter;
      const merged = provisional && existing && !(existing.metadata && existing.metadata.provisional)
        ? {
          ...existing,
          value: field.value,
          selectors: [...new Set([...(existing.selectors || []), ...(field.selectors || [])])],
          metadata: { ...(existing.metadata || {}) },
        }
        : {
          ...(existing || {}),
          ...field,
          selectors: [...new Set([...(existing && existing.selectors || []), ...(field.selectors || [])])],
        };
      identity = logicalFieldIdentity(merged);
      for (const staleKey of staleKeys) {
        if (staleKey !== identity) this.recording.fieldJournal.delete(staleKey);
      }
      this.recording.fieldJournal.set(identity, {
        ...merged,
        metadata: {
          ...(merged.metadata || {}),
          touched: true,
          touchOrder,
          captureSequence: sequence || 0,
        },
      });
    }
    this.recording.lastSnapshot = snapshot;
  }

  _finalizeJournalStep(nextAction, snapshotHint) {
    if (!this.recording || !(this.recording.fieldJournal instanceof Map)) return false;
    const fields = [...this.recording.fieldJournal.values()].sort((a, b) => {
      return (Number(a.metadata && a.metadata.touchOrder) || 0) - (Number(b.metadata && b.metadata.touchOrder) || 0);
    });
    if (!fields.length) return false;
    const snapshot = snapshotHint || this.recording.lastSnapshot || {};
    const page = this.recording.page || this.recorderPage;
    // The click binding can finish after a native form navigation starts.
    // Prefer the event snapshot URL so the step remains attached to the page
    // where the user actually performed the transition.
    const url = snapshot.url || safeUrl(page) || this.recording.startUrl;
    const formSignature = signatureForFields(fields);
    this.recording.steps.push({
      url,
      title: snapshot.title || '',
      formSignature,
      templateKey: signatureForText(`${pageAddressKey(url)}:${formSignature}`),
      templateName: snapshot.templateName || snapshot.title || 'Unknown form',
      nextAction: nextAction || null,
      fields,
    });
    this.recording.fieldJournal = new Map();
    this.recording.lastSnapshot = null;
    this._emitStatus();
    return true;
  }

  _recordSnapshot(snapshot, nextAction) {
    if (!snapshot || !snapshot.fields || !snapshot.fields.length || !this.recording) return;
    const step = {
      url: snapshot.url,
      title: snapshot.title,
      formSignature: snapshot.formSignature,
      templateKey: snapshot.templateKey,
      templateName: snapshot.templateName || snapshot.title || 'Unknown form',
      nextAction: nextAction || null,
      fields: snapshot.fields,
    };
    const last = this.recording.steps[this.recording.steps.length - 1];
    if (last && last.url === step.url && last.formSignature === step.formSignature && !last.nextAction) {
      last.title = step.title;
      last.templateName = step.templateName;
      last.fields = step.fields;
      if (step.nextAction) last.nextAction = step.nextAction;
      return;
    }
    this.recording.steps.push(step);
    this._emitStatus();
  }

  _onRecordEvent(page, dataStr, frame) {
    if (this.mode !== 'recording' || !this.recording) return;
    if (this.recording.page && page && page !== this.recording.page) return;
    let ev;
    try {
      ev = JSON.parse(dataStr);
    } catch (_) {
      return;
    }
    this.eventCount++;
    const captureSequence = ++this.recording.captureSequence;
    if (page && !isAuxiliaryUrl(safeUrl(page))) {
      this.recorderPage = page;
      this.recording.page = page;
    }
    ev.__url = page ? safeUrl(page) : null;
    ev.__frameUrl = frame ? safeFrameUrl(frame) : null;
    ev.captureSequence = captureSequence;
    ev.frame = describeFrame(page, frame);
    if (isHistoryDataEvent(ev) && (!ev.snapshot || !Array.isArray(ev.snapshot.fields))) {
      const field = fieldFromHistoryEvent(ev);
      if (field) {
        ev.field = field;
        const eventUrl = ev.documentUrl || ev.__frameUrl || ev.__url || this.recording.startUrl;
        ev.snapshot = {
          url: eventUrl,
          title: '',
          templateName: pageAddressKey(eventUrl) || 'Recorded actions',
          fields: [field],
        };
      }
    }
    if (!(this.recording.lastObservedFrameUrls instanceof Map)) {
      this.recording.lastObservedFrameUrls = new Map([['main', this.recording.lastObservedUrl || this.recording.startUrl]]);
    }
    const observedFrameKey = historyFrameKey(ev);
    if (ev.kind === 'nav' && !ev.fromUrl) {
      ev.fromUrl = this.recording.lastObservedFrameUrls.get(observedFrameKey) ||
        (ev.frame.main ? this.recording.lastObservedUrl || this.recording.startUrl : null);
    }
    const observedDocumentUrl = ev.href || ev.documentUrl || ev.__frameUrl || ev.__url;
    if (observedDocumentUrl) this.recording.lastObservedFrameUrls.set(observedFrameKey, observedDocumentUrl);
    if (ev.frame.main && observedDocumentUrl) this.recording.lastObservedUrl = observedDocumentUrl;
    const action = transitionAction(ev);
    const isNavigationEvent = ev.kind === 'nav';
    const delayedBoundary = this._delayedNavigationBoundary(ev);
    if (delayedBoundary && ev.snapshot && ev.snapshot.fields && ev.snapshot.fields.length) {
      ev.snapshot.fields = ev.snapshot.fields.map((field) => ({
        ...field,
        metadata: { ...(field.metadata || {}), frame: ev.frame },
      }));
      const eventField = findEventField(ev.snapshot.fields, ev);
      if (eventField) ev.field = eventField;
      this._mergeSnapshotIntoSealedStep(delayedBoundary.stepIndex, ev.snapshot);
    }
    const duplicateSubmit = !!(
      action && ev.kind === 'submit' && this.recording.lastTransitionAt &&
      Date.now() - this.recording.lastTransitionAt < 750
    );
    let eventStepIndex = this.recording.steps.length;

    // Navigation snapshots can describe the page that is being unloaded even
    // though Playwright already reports the destination URL. Merging one here
    // creates a duplicate "confirmation" step containing stale form fields.
    if (!isNavigationEvent && !duplicateSubmit && !delayedBoundary &&
        ev.snapshot && ev.snapshot.fields && ev.snapshot.fields.length) {
      ev.snapshot.url = page ? safeUrl(page) : ev.snapshot.url;
      ev.snapshot.fields = ev.snapshot.fields.map((field) => ({
        ...field,
        metadata: { ...(field.metadata || {}), frame: ev.frame },
      }));
      const eventField = findEventField(ev.snapshot.fields, ev);
      if (eventField) ev.field = eventField;
      this._mergeSnapshotIntoJournal(ev.snapshot, captureSequence);
    }

    if (delayedBoundary) {
      eventStepIndex = delayedBoundary.stepIndex;
      if (action) {
        const step = this.recording.steps[delayedBoundary.stepIndex];
        if (step) {
          const existing = step.nextAction;
          if (!existing || existing.kind === 'navigation-barrier' ||
              (existing.kind === 'submit' && action.kind === 'click')) {
            step.nextAction = { ...action, expectedUrl: delayedBoundary.href };
          } else if (!existing.expectedUrl) {
            step.nextAction = { ...existing, expectedUrl: delayedBoundary.href };
          }
        }
        delayedBoundary.matched = true;
        this.recording.lastTransitionAt = Date.now();
        this.recording.lastTransitionStepIndex = delayedBoundary.stepIndex;
      }
    } else if (action && !duplicateSubmit) {
      action.frame = ev.frame;
      if (this._finalizeJournalStep(action, ev.snapshot)) {
        this.recording.lastTransitionAt = Date.now();
        this.recording.lastTransitionStepIndex = this.recording.steps.length - 1;
        eventStepIndex = this.recording.lastTransitionStepIndex;
      }
    }
    if (isNavigationEvent) {
      this._noteRecordedNavigation(ev.href || ev.__url);
      if (Number.isInteger(this.recording.lastTransitionStepIndex)) {
        eventStepIndex = this.recording.lastTransitionStepIndex;
      }
    }
    if (duplicateSubmit && Number.isInteger(this.recording.lastTransitionStepIndex)) {
      eventStepIndex = this.recording.lastTransitionStepIndex;
    }

    this.recording.events.push({
      stepIndex: Math.max(0, eventStepIndex),
      event: stripSnapshot(ev),
      created_at: new Date().toISOString(),
    });
    if (ev.kind === 'text-op' || ev.kind === 'input') {
      const now = Date.now();
      if (now - this._lastTypingLogAt >= 500) {
        this._lastTypingLogAt = now;
        this.onLog({ level: 'event', text: 'record typing' });
      }
    } else {
      this.onLog({ level: 'event', text: describeRecordEvent(ev) });
    }
    this._scheduleStatus();
  }

  _recordNavigationBarrier(page, frame) {
    if (!this.recording || this.mode !== 'recording' || !page || !frame) return false;
    const href = safeFrameUrl(frame);
    if (!href || !/^https?:/i.test(href) || isAuxiliaryUrl(href)) return false;
    const frameInfo = describeFrame(page, frame);
    const frameKey = historyFrameKey({ frame: frameInfo });
    if (!(this.recording.lastObservedFrameUrls instanceof Map)) {
      this.recording.lastObservedFrameUrls = new Map([['main', this.recording.lastObservedUrl || this.recording.startUrl]]);
    }
    const fromUrl = this.recording.lastObservedFrameUrls.get(frameKey) ||
      (frameInfo.main ? this.recording.lastObservedUrl || this.recording.startUrl : null);
    let boundaryStepIndex = null;
    if (frameInfo.main && fromUrl && !sameUrl(fromUrl, href)) {
      const fields = this.recording.fieldJournal instanceof Map ? this.recording.fieldJournal.size : 0;
      const recentStepIndex = this.recording.lastTransitionStepIndex;
      const recentStep = Number.isInteger(recentStepIndex) ? this.recording.steps[recentStepIndex] : null;
      const transitionAlreadySealed = !!(
        recentStep && this.recording.lastTransitionAt && Date.now() - this.recording.lastTransitionAt < 15000 &&
        historyPathKey(recentStep.url) === historyPathKey(fromUrl)
      );
      if (transitionAlreadySealed) {
        boundaryStepIndex = recentStepIndex;
      } else if (fields > 0) {
        const placeholder = {
          kind: 'navigation-barrier',
          selectors: [],
          expectedUrl: href,
        };
        if (this._finalizeJournalStep(placeholder, this.recording.lastSnapshot)) {
          boundaryStepIndex = this.recording.steps.length - 1;
          this.recording.lastTransitionAt = Date.now();
          this.recording.lastTransitionStepIndex = boundaryStepIndex;
        }
      }
      if (Number.isInteger(boundaryStepIndex)) {
        if (!Array.isArray(this.recording.navigationBoundaries)) this.recording.navigationBoundaries = [];
        this.recording.navigationBoundaries.push({
          fromUrl,
          href,
          childUrls: [...this.recording.lastObservedFrameUrls.entries()]
            .filter(([key]) => key !== 'main')
            .map(([, value]) => value),
          at: Date.now(),
          stepIndex: boundaryStepIndex,
          matched: false,
        });
        this.recording.navigationBoundaries = this.recording.navigationBoundaries.slice(-12);
      }
    }
    this.recording.lastObservedFrameUrls.set(frameKey, href);
    if (frameInfo.main) this.recording.lastObservedUrl = href;
    const captureSequence = ++this.recording.captureSequence;
    this.eventCount++;
    this.recording.events.push({
      stepIndex: Math.max(0, this.recording.steps.length - 1),
      event: {
        kind: 'nav',
        href,
        fromUrl,
        documentUrl: href,
        ts: Date.now(),
        captureSequence,
        frame: frameInfo,
      },
      created_at: new Date().toISOString(),
    });
    this.onLog({ level: 'event', text: `record navigation ${shortUrl(href)}` });
    this._emitStatus();
    return true;
  }

  _delayedNavigationBoundary(event) {
    if (!this.recording || !event || !Array.isArray(this.recording.navigationBoundaries)) return null;
    const sourceUrl = event.documentUrl || event.__frameUrl || '';
    if (!sourceUrl) return null;
    const eventTime = Number(event.ts) || Date.now();
    for (let index = this.recording.navigationBoundaries.length - 1; index >= 0; index--) {
      const boundary = this.recording.navigationBoundaries[index];
      if (!boundary || Date.now() - boundary.at > 15000) continue;
      if (eventTime > boundary.at + 1500) continue;
      const sourcePath = historyPathKey(sourceUrl);
      if (sourcePath === historyPathKey(boundary.fromUrl)) return boundary;
      if ((boundary.childUrls || []).some((url) => sourcePath === historyPathKey(url))) return boundary;
    }
    return null;
  }

  _mergeSnapshotIntoSealedStep(stepIndex, snapshot) {
    const step = this.recording && this.recording.steps && this.recording.steps[stepIndex];
    if (!step || !snapshot || !Array.isArray(snapshot.fields)) return false;
    const merged = new Map();
    for (const field of step.fields || []) merged.set(logicalFieldIdentity(field), field);
    for (const field of snapshot.fields) {
      if (field.metadata && field.metadata.transient) continue;
      const identity = logicalFieldIdentity(field);
      const existing = merged.get(identity);
      merged.set(identity, {
        ...(existing || {}),
        ...field,
        metadata: {
          ...(existing && existing.metadata || {}),
          ...(field.metadata || {}),
          touched: true,
          touchOrder: Number(existing && existing.metadata && existing.metadata.touchOrder) ||
            Number(field.metadata && field.metadata.touchOrder) || merged.size + 1,
        },
      });
    }
    step.fields = [...merged.values()].sort((left, right) =>
      (Number(left.metadata && left.metadata.touchOrder) || 0) -
      (Number(right.metadata && right.metadata.touchOrder) || 0)
    );
    step.formSignature = signatureForFields(step.fields);
    step.templateKey = signatureForText(`${pageAddressKey(step.url)}:${step.formSignature}`);
    return true;
  }

  _noteRecordedNavigation(destinationUrl) {
    if (!this.recording || !destinationUrl || !/^https?:/i.test(destinationUrl)) return false;
    const stepIndex = this.recording.lastTransitionStepIndex;
    if (!Number.isInteger(stepIndex)) return false;
    if (!this.recording.lastTransitionAt || Date.now() - this.recording.lastTransitionAt > 15000) return false;
    const step = this.recording.steps[stepIndex];
    if (!step || !step.nextAction || !sameOrigin(step.url, destinationUrl)) return false;
    if (sameUrl(step.url, destinationUrl)) return false;
    step.nextAction = { ...step.nextAction, expectedUrl: destinationUrl };
    return true;
  }

  _onRecorderClosed() {
    if (!this.recorderCtx && !this.recorderPage && this.mode !== 'recording') return;
    const wasRecording = this.mode === 'recording';
    if (wasRecording) this.mode = 'idle';
    this.recording = null;
    this.recorderCtx = null;
    this.recorderPage = null;
    this.onLog({
      level: wasRecording ? 'warn' : 'info',
      text: wasRecording ? 'Recorder browser closed; recording discarded.' : 'Recorder browser closed.',
    });
    this._emitStatus();
  }

  async _ensureTarget({ followerProfile, executablePath, followerArgs = [], headless = false, allowLaunch = false }) {
    if (!followerProfile) throw new Error('Pick an Entry/Target profile.');
    if (this._hasTargetPage()) return this.targetPage;
    if (!allowLaunch) throw new Error('Open Entry Target Chrome first, then start entry.');

    await this._closeTarget();
    try {
      const baseOpts = { headless, viewport: null, chromiumSandbox: true };
      if (executablePath) baseOpts.executablePath = executablePath;
      else baseOpts.channel = 'chrome';

      this.targetCtx = await chromium.launchPersistentContext(followerProfile.dir, {
        ...baseOpts,
        args: [...LAUNCH_ARGS, ...followerArgs],
      });
      this.targetCtx.on('page', (page) => this._trackTargetPage(page));
      this.targetCtx.on('close', () => {
        this.targetCtx = null;
        this.targetPage = null;
        this._emitStatus();
      });
      this.targetPage = this.targetCtx.pages()[0] || (await this.targetCtx.newPage());
      for (const page of this.targetCtx.pages()) this._trackTargetPage(page);
      this._selectTargetPage();
    } catch (e) {
      await this._closeTarget();
      this._emitStatus();
      throw e;
    }
    return this.targetPage;
  }

  async _replayEntry(entry, opts) {
    const prevMode = this.mode;
    const recordedHistory = buildActionHistory(entry.events || []);
    const history = entry.edited ? applySavedFieldOverrides(recordedHistory, entry.steps || []) : recordedHistory;
    const replayEntry = {
      ...entry,
      history_mode: history.length > 0,
      steps: normalizeReplaySteps(entry.steps || []),
    };
    this._selectTargetPage(replayEntry.start_url);
    const page = await this._ensureTarget(opts);
    await this._prepareEntryStart(page, replayEntry, opts.returnToUrl);
    this.mode = 'replaying';
    this.currentReplayEntry = { id: entry.id, entry_no: entry.entry_no, action_no: 0, action_count: history.length };
    this.entryStore.markEntryStatus(entry.id, 'replaying', 'Replay started');
    const run = this.entryStore.createReplayRun(entry.id, 'running');
    this.onLog({ level: 'info', text: `Entry #${entry.entry_no} replay started with ${history.length || 'legacy'} action(s).` });
    this._emitStatus();

    try {
      if (history.length) {
        await this._replayActionHistory(page, history);
      } else {
        for (let i = 0; i < replayEntry.steps.length; i++) {
          if (this.replayStopping) throw new Error('Replay stopped by user.');
          const step = replayEntry.steps[i];
          await this._assertStepLocation(page, step, i);
          await this._assertStepHasFields(page, step, i);
          await this._applyStepFields(page, step, i);
          await this._stabilizeStepFields(page, step, i);
          if (step.next_action) {
            const beforeTransitionUrl = safeUrl(page);
            await replayTransition(page, step.next_action);
            const nextStep = replayEntry.steps[i + 1];
            if (nextStep) await this._waitForExpectedStep(page, nextStep, i + 1);
            else await this._waitForFinalTransition(page, step.next_action, beforeTransitionUrl, i);
          }
        }
      }
      this.entryStore.markEntryStatus(entry.id, 'done', 'Ordered action history replayed and verified');
      this.entryStore.finishReplayRun(run.id, 'done');
      this.onLog({ level: 'info', text: `Entry #${entry.entry_no} replay completed.` });
    } catch (e) {
      const msg = shortErr(e);
      this.entryStore.markEntryStatus(entry.id, 'failed', msg);
      this.entryStore.finishReplayRun(run.id, 'failed', msg);
      this.onLog({ level: 'error', text: `Entry #${entry.entry_no} failed: ${msg}` });
      throw e;
    } finally {
      this.currentReplayEntry = null;
      this.mode = prevMode === 'replaying' ? 'idle' : prevMode;
      if (this.mode !== 'recording') this.mode = 'idle';
      this._emitStatus();
    }
  }

  async _replayActionHistory(page, history) {
    resetReplayContinuity(page);
    let lastTriggerUrl = safeUrl(page);
    for (let i = 0; i < history.length; i++) {
      if (this.replayStopping) throw new Error('Replay stopped by user.');
      const row = history[i];
      const event = row.event || row;
      if (this.currentReplayEntry) this.currentReplayEntry.action_no = i + 1;
      this._emitStatus();

      if (event.kind === 'nav') {
        await this._waitForHistoryNavigation(page, event, lastTriggerUrl, i);
        resetReplayContinuity(page);
        lastTriggerUrl = safeUrl(page);
        continue;
      }
      if (event.kind === 'unsupported') {
        throw new Error(`Action ${i + 1}: unsupported recorded action ${event.reason || ''}`.trim());
      }

      const beforeUrl = safeUrl(page);
      try {
        let result;
        if (event.kind === 'submit') {
          const submitAction = { ...event, kind: event.tag === 'form' ? 'submit' : 'click' };
          result = await replayTransition(page, submitAction);
        } else {
          result = await replayEvent(page, event, {
            coordFallback: false,
            skipPassword: true,
            syncFullFieldValues: true,
          });
        }
        if (!result || result.ok === false) {
          throw new Error(result && result.reason || 'could not be applied');
        }

        const expectedField = event.checkpointField || (isHistoryDataEvent(event) ? event.field : null);
        if (expectedField && !result.verified) await this._verifyHistoryField(page, expectedField, i);
        else await sleep(event.kind === 'click' || event.kind === 'key' || event.kind === 'submit' ? 25 : 10);
      } catch (error) {
        const message = shortErr(error);
        if (/^Action\s+\d+/i.test(message)) throw error;
        const actionKind = event.kind === 'key' && event.key
          ? `key ${String(event.key).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24)}`
          : event.kind;
        throw new Error(`Action ${i + 1} (${actionKind}): ${message}`);
      }
      lastTriggerUrl = beforeUrl;
    }
  }

  async _verifyHistoryField(page, field, actionIndex) {
    await sleep(50);
    try {
      await verifyRecordedField(page, field);
      return true;
    } catch (_) {
      try {
        await applyRecordedField(page, field);
        await sleep(80);
        await verifyRecordedField(page, field);
        return true;
      } catch (error) {
        throw new Error(`Action ${actionIndex + 1}: ${shortErr(error)}`);
      }
    }
  }

  async _waitForHistoryNavigation(page, event, beforeUrl, actionIndex) {
    const expectedUrl = event.href || event.documentUrl || event.__url;
    if (!expectedUrl || !/^https?:/i.test(expectedUrl)) {
      await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
      return;
    }
    const childFrame = event.frame && event.frame.main === false;
    const sourceFrom = event.fromUrl || null;
    const sourceChangedPath = sourceFrom ? historyPathKey(sourceFrom) !== historyPathKey(expectedUrl) : true;
    const sourceChangedAddress = sourceFrom ? historyAddressKey(sourceFrom) !== historyAddressKey(expectedUrl) : true;
    const comparisonUrl = childFrame ? sourceFrom : beforeUrl;
    const startedAt = Date.now();
    const deadline = Date.now() + 15000;
    let validationPasses = 0;
    while (Date.now() < deadline) {
      if (this.replayStopping) throw new Error('Replay stopped by user.');
      const current = childFrame ? recordedFrameUrl(page, event.frame) : safeUrl(page);
      if (current && sameOrigin(current, expectedUrl) && historyPathKey(current) === historyPathKey(expectedUrl)) {
        const targetChangedAddress = comparisonUrl ? historyAddressKey(current) !== historyAddressKey(comparisonUrl) : false;
        if (sourceChangedPath) return;
        if (!sourceChangedAddress || targetChangedAddress || samePageAddress(current, expectedUrl)) return;
      }
      if (!childFrame && Date.now() - startedAt >= 1500 && current &&
          (!comparisonUrl || historyPathKey(current) === historyPathKey(comparisonUrl))) {
        const invalidCount = await visibleValidationCount(page);
        validationPasses = invalidCount > 0 ? validationPasses + 1 : 0;
        if (validationPasses >= 2) {
          throw new Error(`Action ${actionIndex + 1}: submission was blocked by page validation (${invalidCount} invalid control(s)).`);
        }
      }
      await sleep(60);
    }
    const scope = childFrame ? 'frame navigation' : 'navigation';
    const current = childFrame ? recordedFrameUrl(page, event.frame) : safeUrl(page);
    throw new Error(
      `Action ${actionIndex + 1}: recorded ${scope} did not reach ${shortUrl(expectedUrl)} within 15 seconds` +
      (current ? ` (current page: ${shortUrl(current)}).` : '.')
    );
  }

  async _prepareEntryStart(page, entry, returnToUrl) {
    const startUrl = entry && entry.start_url;
    if (!startUrl || !/^https?:/i.test(startUrl)) {
      throw new Error(`Entry #${entry && entry.entry_no || '?'} does not have a replayable recorded start URL.`);
    }
    const destination = returnToUrl || startUrl;
    let current = safeUrl(page);
    const targetAlreadyOnRecordedPage = samePageAddress(current, startUrl);
    if (!targetAlreadyOnRecordedPage && historyAddressKey(current) !== historyAddressKey(destination)) {
      this.onLog({
        level: 'info',
        text: `Entry #${entry.entry_no}: opening the recorded start page in Target Chrome.`,
      });
      await page.goto(destination, { timeout: 20000, waitUntil: 'domcontentloaded' });
      current = safeUrl(page);
    }
    if (!sameOrigin(current, startUrl)) {
      throw new Error(
        `Entry #${entry.entry_no} recorded start page could not be opened: ${shortUrl(startUrl)}` +
        (current ? ` (current page: ${shortUrl(current)}).` : '.')
      );
    }
    const firstStep = entry.steps && entry.steps[0];
    const anchors = entry.history_mode ? [] : replayableFields(firstStep && firstStep.fields || []).slice(0, 3);
    if (anchors.length) {
      const available = await Promise.all(anchors.map((field) => hasRecordedField(page, field)));
      if (!available.some(Boolean)) {
        throw new Error(`Entry #${entry.entry_no} form was not found on the current Target page. Open the correct form page and try again.`);
      }
    }
    if (!samePageAddress(current, startUrl)) {
      this.onLog({
        level: 'warn',
        text: `Entry #${entry.entry_no}: the recorded start page redirected, so replay will continue with semantic field matching.`,
      });
    }
  }

  async _assertStepLocation(page, step, stepIndex) {
    if (!step.url || !/^https?:/.test(step.url)) throw new Error(`Step ${stepIndex + 1}: recorded URL is not replayable.`);
    const current = safeUrl(page);
    if (!sameOrigin(current, step.url)) {
      throw new Error(`Step ${stepIndex + 1}: wrong website; expected ${shortUrl(step.url)}, got ${shortUrl(current)}`);
    }
  }

  async _assertStepHasFields(page, step, stepIndex) {
    const expectedFields = replayableFields(step.fields || []);
    if (!expectedFields.length) return;
    if (!await hasRecordedField(page, expectedFields[0])) {
      throw new Error(`Step ${stepIndex + 1}: the first recorded form field is not available.`);
    }
  }

  async _applyStepFields(page, step, stepIndex) {
    const fields = replayableFields(step.fields || []);
    for (const field of fields) {
      if (field.value && field.value.kind === 'radio' && !field.value.checked) continue;
      try {
        await applyRecordedField(page, field);
        await sleep(20);
      } catch (e) {
        throw new Error(`Step ${stepIndex + 1}: ${shortErr(e)}`);
      }
    }
  }

  async _stabilizeStepFields(page, step, stepIndex) {
    const fields = replayableFields(step.fields || []);
    if (!fields.length) return;
    let failures = [];
    for (let round = 0; round < 4; round++) {
      await sleep(round === 0 ? 300 : 400);
      failures = [];
      for (const field of fields) {
        try {
          await verifyRecordedField(page, field);
        } catch (error) {
          failures.push({ field, error });
        }
      }

      if (!failures.length) {
        await sleep(300);
        const drifted = [];
        for (const field of fields) {
          try {
            await verifyRecordedField(page, field);
          } catch (error) {
            drifted.push({ field, error });
          }
        }
        if (!drifted.length) return;
        failures = drifted;
      }

      if (round === 3) break;
      this.onLog({
        level: 'warn',
        text: `Step ${stepIndex + 1}: ${failures.length} field(s) changed after filling; restoring recorded values.`,
      });
      for (const failure of failures) {
        try {
          await applyRecordedField(page, failure.field);
          await sleep(100);
        } catch (error) {
          failure.error = error;
        }
      }
    }
    throw new Error(`Step ${stepIndex + 1}: ${shortErr(failures[0] && failures[0].error || 'field state did not remain stable')}`);
  }

  async _waitForExpectedStep(page, nextStep, stepIndex) {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      if (this.replayStopping) throw new Error('Replay stopped by user.');
      const urlMatches = sameOrigin(safeUrl(page), nextStep.url);
      const expectedFields = replayableFields(nextStep.fields || []).slice(0, 1);
      if (urlMatches && !expectedFields.length) return;
      if (urlMatches && expectedFields.length) {
        const available = await Promise.all(expectedFields.map((field) => hasRecordedField(page, field)));
        if (available.some(Boolean)) return;
      }
      await sleep(90);
    }
    throw new Error(`Step ${stepIndex + 1}: form did not reach the recorded next page within 12 seconds.`);
  }

  async _waitForFinalTransition(page, action, beforeUrl, stepIndex) {
    const expectedUrl = action && action.expectedUrl;
    if (!expectedUrl) {
      await sleep(450);
      return;
    }
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      if (this.replayStopping) throw new Error('Replay stopped by user.');
      const current = safeUrl(page);
      if (samePageAddress(current, expectedUrl)) return;
      // Some forms issue a per-session query/hash while keeping the recorded
      // destination path. A real address change on the same origin is enough
      // when the source outcome also remained on that path.
      if (
        sameOrigin(current, expectedUrl) &&
        samePageAddress(beforeUrl, expectedUrl) &&
        !sameUrl(current, beforeUrl)
      ) return;
      await sleep(90);
    }
    throw new Error(`Step ${stepIndex + 1}: final action did not reach the recorded completion page within 12 seconds.`);
  }

  async _closeRecorder() {
    const ctx = this.recorderCtx;
    this.recorderCtx = null;
    this.recorderPage = null;
    if (ctx) {
      try { await ctx.close(); } catch (_) {}
    }
  }

  async _closeTarget() {
    const ctx = this.targetCtx;
    this.targetCtx = null;
    this.targetPage = null;
    if (ctx) {
      try { await ctx.close(); } catch (_) {}
    }
  }

  _hasRecorderPage() {
    return !!(this.recorderCtx && this.recorderPage && !this.recorderPage.isClosed());
  }

  _hasTargetPage() {
    return !!(this.targetCtx && this.targetPage && !this.targetPage.isClosed());
  }

  _selectRecorderPage(expectedUrl) {
    if (!this.recorderCtx || typeof this.recorderCtx.pages !== 'function') return this.recorderPage;
    const pinned = this.recording && this.recording.page;
    if (pinned && !pinned.isClosed() && !isAuxiliaryUrl(safeUrl(pinned))) {
      this.recorderPage = pinned;
      return pinned;
    }
    const pages = this.recorderCtx.pages().filter((page) => !page.isClosed() && !isAuxiliaryUrl(safeUrl(page)));
    if (!pages.length) {
      this.recorderPage = null;
      return null;
    }
    const currentIsValid = this.recorderPage && !this.recorderPage.isClosed() && pages.includes(this.recorderPage);
    if (currentIsValid && (!expectedUrl || sameOrigin(safeUrl(this.recorderPage), expectedUrl))) {
      return this.recorderPage;
    }
    if (expectedUrl) {
      const matching = pages.filter((page) => sameOrigin(safeUrl(page), expectedUrl));
      if (matching.length) this.recorderPage = matching[0];
    }
    if (!this.recorderPage || this.recorderPage.isClosed() || !pages.includes(this.recorderPage)) {
      this.recorderPage = pages[pages.length - 1];
    }
    return this.recorderPage;
  }

  _selectTargetPage(expectedUrl) {
    if (!this.targetCtx || typeof this.targetCtx.pages !== 'function') return this.targetPage;
    const pages = this.targetCtx.pages().filter((page) => !page.isClosed() && !isAuxiliaryUrl(safeUrl(page)));
    if (!pages.length) {
      this.targetPage = null;
      return null;
    }
    const currentIsValid = this.targetPage && !this.targetPage.isClosed() && pages.includes(this.targetPage);
    if (currentIsValid && (!expectedUrl || sameOrigin(safeUrl(this.targetPage), expectedUrl))) {
      return this.targetPage;
    }
    if (expectedUrl) {
      const matching = pages.filter((page) => sameOrigin(safeUrl(page), expectedUrl));
      if (matching.length) this.targetPage = matching[0];
    }
    if (!this.targetPage || this.targetPage.isClosed() || !pages.includes(this.targetPage)) {
      this.targetPage = pages[pages.length - 1];
    }
    return this.targetPage;
  }
}

function transitionAction(ev) {
  if (!ev || !['click', 'submit'].includes(ev.kind)) return null;
  const text = String(ev.text || '').trim().toLowerCase();
  const tag = String(ev.tag || '').toLowerCase();
  const type = String(ev.type || '').toLowerCase();
  const role = String(ev.role || '').toLowerCase();
  const hasPopup = String(ev.hasPopup || '').toLowerCase();
  const href = String(ev.href || '').trim();
  const commandText = [text, ev.ariaLabel, ev.name, ev.id].filter(Boolean).join(' ').toLowerCase();
  const isFieldControl =
    ['combobox', 'option', 'listbox', 'checkbox', 'radio', 'switch'].includes(role) ||
    /listbox|menu|tree|grid/.test(hasPopup);
  const likelyTransition =
    ev.kind === 'submit' || ev.isSubmit ||
    (!isFieldControl && (
      (tag === 'a' && href && href !== '#' && !/^javascript:/i.test(href)) ||
      ((tag === 'button' || role === 'button') && /next|continue|submit|save|finish|done|proceed|confirm|review/.test(commandText)) ||
      (tag === 'input' && type === 'submit') ||
      /next|continue|submit|save|finish|done|proceed|এগিয়ে|পরবর্তী|জমা|শেষ|চালিয়ে/.test(text)
    ));
  if (!likelyTransition) return null;
  const copy = stripSnapshot(ev);
  return {
    kind: copy.kind === 'submit' && copy.tag !== 'form' ? 'click' : copy.kind,
    selectors: copy.selectors || [],
    tag: copy.tag,
    type: copy.type,
    role: copy.role,
    id: copy.id,
    name: copy.name,
    ariaLabel: copy.ariaLabel,
    text: copy.text,
    href: copy.href,
    isSubmit: !!copy.isSubmit,
    key: copy.key,
    ctrl: copy.ctrl,
    alt: copy.alt,
    shift: copy.shift,
    meta: copy.meta,
  };
}

function stripSnapshot(ev) {
  const out = Object.assign({}, ev);
  delete out.snapshot;
  return out;
}

function describeRecordEvent(ev) {
  const sel = (ev.selectors && ev.selectors[0]) || ev.tag || '';
  switch (ev.kind) {
    case 'click':
      return `record click ${sel}`;
    case 'input':
    case 'text-op':
      return `record text ${sel}`;
    case 'select':
      return `record select ${sel}`;
    case 'check':
      return `record check ${sel}`;
    case 'nav':
      return `record nav ${shortUrl(ev.href || '')}`;
    default:
      return `record ${ev.kind || 'event'}`;
  }
}

function safeUrl(page) {
  try { return page.url(); } catch (_) { return null; }
}

function safeFrameUrl(frame) {
  try { return frame.url(); } catch (_) { return null; }
}

function describeFrame(page, frame) {
  if (!frame) return { main: true, url: page ? safeUrl(page) : null, name: '', path: 'main' };
  let main = false;
  try { main = !!page && frame === page.mainFrame(); } catch (_) {}
  const parts = [];
  if (!main) {
    let current = frame;
    while (current) {
      let parent = null;
      try { parent = current.parentFrame(); } catch (_) {}
      if (!parent) break;
      let index = -1;
      try { index = parent.childFrames().indexOf(current); } catch (_) {}
      parts.unshift(index);
      current = parent;
    }
  }
  let name = '';
  try { name = frame.name() || ''; } catch (_) {}
  return {
    main,
    url: safeFrameUrl(frame),
    name,
    path: main ? 'main' : parts.join('.'),
  };
}

function recordedFrameUrl(page, expected) {
  if (!page || !expected || typeof page.frames !== 'function') return null;
  if (expected.main !== false) return safeUrl(page);
  let best = null;
  let bestScore = -1;
  for (const frame of page.frames()) {
    const actual = describeFrame(page, frame);
    if (actual.main) continue;
    let score = 0;
    if (expected.path && expected.path === actual.path) score += 100;
    if (expected.name && expected.name === actual.name) score += 80;
    if (expected.url && samePageAddress(expected.url, actual.url)) score += 60;
    if (expected.url && sameOrigin(expected.url, actual.url)) score += 20;
    if (score > bestScore) {
      best = frame;
      bestScore = score;
    }
  }
  return best && bestScore > 0 ? safeFrameUrl(best) : null;
}
function pageAddressKey(value) {
  try {
    const url = new URL(value);
    return `${url.host}${url.pathname}`;
  } catch (_) {
    return String(value || '');
  }
}

function sameUrl(a, b) {
  if (!a || !b) return false;
  try {
    const A = new URL(a);
    const B = new URL(b);
    return A.host === B.host && A.pathname === B.pathname && A.search === B.search;
  } catch (_) {
    return a === b;
  }
}

function samePageAddress(a, b) {
  if (!a || !b) return false;
  try {
    const A = new URL(a);
    const B = new URL(b);
    const cleanPath = (value) => value.replace(/\/+$/, '') || '/';
    return A.protocol === B.protocol && A.host === B.host && cleanPath(A.pathname) === cleanPath(B.pathname);
  } catch (_) {
    return a === b;
  }
}

function sameOrigin(a, b) {
  if (!a || !b) return false;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch (_) {
    return false;
  }
}

function replayableFields(fields) {
  return (fields || []).filter((field) => {
    const metadata = field.metadata || {};
    if (metadata.transient || field.disabled || metadata.readOnly) return false;
    if (metadata.touched) return true;
    const legacySearch = !field.required && String(field.label || '').trim().toLowerCase() === 'search' &&
      (String(field.type || '').toLowerCase() === 'search' || !field.name);
    if (legacySearch) return false;
    const value = field.value || {};
    if (value.kind === 'checked' || value.kind === 'radio') return !!value.checked;
    if (value.kind === 'file') return !!(value.files && value.files.length);
    const raw = value.value;
    const empty = Array.isArray(raw) ? raw.length === 0 : raw == null || String(raw) === '';
    return field.required || !empty;
  }).sort((a, b) => {
    const aOrder = Number(a.metadata && a.metadata.touchOrder) || 0;
    const bOrder = Number(b.metadata && b.metadata.touchOrder) || 0;
    if (aOrder && bOrder && aOrder !== bOrder) return aOrder - bOrder;
    if (aOrder && !bOrder) return -1;
    if (!aOrder && bOrder) return 1;
    return (a.field_index || a.index || 0) - (b.field_index || b.index || 0);
  });
}

function shortUrl(u) {
  try {
    const x = new URL(u);
    return (x.host + x.pathname).slice(0, 56);
  } catch (_) {
    return String(u || '').slice(0, 56);
  }
}

function shortErr(e) {
  return String((e && e.message) || e).split('\n')[0].slice(0, 160);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAuxiliaryUrl(value) {
  try {
    const url = new URL(String(value || ''));
    const host = url.hostname.toLowerCase();
    const path = url.pathname.toLowerCase();
    return (
      ((host === 'www.google.com' || host === 'google.com' || host.endsWith('.google.com')) && path.includes('/recaptcha/')) ||
      host === 'www.recaptcha.net' || host.endsWith('.recaptcha.net') ||
      host === 'hcaptcha.com' || host.endsWith('.hcaptcha.com') ||
      host === 'challenges.cloudflare.com' ||
      path.includes('/cdn-cgi/challenge-platform/')
    );
  } catch (_) {
    return false;
  }
}

function fieldIdentity(field) {
  return logicalFieldIdentity(field);
}

function logicalFieldIdentity(field) {
  field = field || {};
  const metadata = field.metadata || {};
  const frame = metadata.frame || {};
  const frameKey = frame.main ? 'main' : [frame.name, pageAddressKey(frame.url), frame.path].join('|');
  const tag = String(field.tag || '').toLowerCase();
  const type = String(field.type || '').toLowerCase();
  const name = String(field.name || '').trim();
  const label = String(field.label || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const role = String(metadata.role || '').toLowerCase();
  const choice = ['radio', 'checkbox'].includes(type) && field.value ? String(field.value.value || '') : '';
  if (metadata.provisional) {
    const selectors = (field.selectors || []).filter(Boolean);
    const selector = selectors.find((value) => /data-question|nth-|:nth|\[id=|^#/i.test(value)) ||
      selectors[selectors.length - 1] || selectors[0] || '';
    return `${frameKey}|provisional:${tag}|${type}|${Number(metadata.touchOrder) || 0}|${selector}`;
  }
  if (name) return `${frameKey}|name:${tag}|${type}|${name}|${choice}`;
  if (label) return `${frameKey}|label:${role || tag}|${type}|${label}|${choice}`;
  const domId = String(field.id || field.dom_id || '').replace(/\d{5,}/g, '#');
  if (domId) return `${frameKey}|id:${tag}|${type}|${domId}|${choice}`;
  const selector = (field.selectors || []).find((value) => value && !/:nth-of-type\(/.test(value)) ||
    (field.selectors && field.selectors[0]) || field.fieldKey || field.field_key || '';
  return `${frameKey}|selector:${tag}|${type}|${selector}|${choice}`;
}

function valueState(value) {
  const copy = value && typeof value === 'object' ? { ...value } : value;
  return JSON.stringify(copy == null ? null : copy);
}

function capturedValueState(value) {
  value = value && typeof value === 'object' ? value : {};
  if (value.kind === 'text') return JSON.stringify(['text', String(value.value == null ? '' : value.value)]);
  if (value.kind === 'checked' || value.kind === 'radio') {
    return JSON.stringify([value.kind, !!value.checked, String(value.value == null ? '' : value.value)]);
  }
  if (value.kind === 'select' || value.kind === 'custom-select') {
    return JSON.stringify([value.kind, value.value, value.label || '']);
  }
  return valueState(value);
}

function fieldsChangedFromBaseline(fields, baselineFields) {
  const baseline = new Map((baselineFields || []).map((field) => [fieldIdentity(field), valueState(field.value)]));
  return (fields || []).filter((field) => {
    const key = fieldIdentity(field);
    return !baseline.has(key) || baseline.get(key) !== valueState(field.value);
  });
}

function applyRecordedEventOrder(fields, events) {
  return (fields || []).map((field) => {
    const selectors = new Set(field.selectors || []);
    let order = 0;
    for (let i = 0; i < (events || []).length; i++) {
      const event = events[i] && (events[i].event || events[i]);
      if (!event) continue;
      const matches = (event.selectors || []).some((selector) => selectors.has(selector));
      if (matches) order = i + 1;
    }
    return {
      ...field,
      metadata: { ...(field.metadata || {}), touched: true, touchOrder: order || Number(field.metadata && field.metadata.touchOrder) || 0 },
    };
  });
}

function signatureForFields(fields) {
  const source = (fields || []).map((field) => fieldIdentity(field)).join('|');
  return signatureForText(source);
}

function signatureForText(source) {
  let hash = 5381;
  source = String(source || '');
  for (let i = 0; i < source.length; i++) hash = ((hash << 5) + hash) ^ source.charCodeAt(i);
  return (hash >>> 0).toString(36);
}

function comparableStepState(step) {
  return JSON.stringify((step.fields || []).map((field) => [fieldIdentity(field), valueState(field.value)]).sort());
}

function terminalSubmitAction(action) {
  const command = String(
    action && [action.text, action.ariaLabel, action.name, action.id].filter(Boolean).join(' ') || ''
  ).toLowerCase();
  return !!(
    action && (
      action.isSubmit || action.kind === 'submit' ||
      (action.kind === 'key' && action.key === 'Enter') ||
      (action.kind === 'click' && /submit|finish|complete|send/.test(command))
    )
  );
}

function compactRecordedSteps(steps) {
  const compact = [];
  for (const raw of steps || []) {
    const step = { ...raw, fields: (raw.fields || []).slice() };
    const previous = compact[compact.length - 1];
    if (
      previous && sameOrigin(previous.url, step.url) && !sameUrl(previous.url, step.url) &&
      comparableStepState(previous) === comparableStepState(step) &&
      (terminalSubmitAction(previous.nextAction) || terminalSubmitAction(step.nextAction))
    ) {
      const action = previous.nextAction || step.nextAction;
      previous.nextAction = { ...action, expectedUrl: action.expectedUrl || step.url };
      previous.title = step.title || previous.title;
      continue;
    }
    if (
      previous && previous.nextAction && !step.nextAction &&
      sameOrigin(previous.url, step.url) && !sameUrl(previous.url, step.url) &&
      comparableStepState(previous) === comparableStepState(step)
    ) {
      previous.nextAction = { ...previous.nextAction, expectedUrl: step.url };
      previous.title = step.title || previous.title;
      continue;
    }
    if (previous && samePageAddress(previous.url, step.url) && comparableStepState(previous) === comparableStepState(step)) {
      const previousAction = JSON.stringify(previous.nextAction || null);
      const nextAction = JSON.stringify(step.nextAction || null);
      if (previousAction === nextAction || (!previous.nextAction && step.nextAction)) {
        if (!previous.nextAction) previous.nextAction = step.nextAction;
        previous.title = step.title || previous.title;
        continue;
      }
    }
    compact.push(step);
  }
  return compact;
}

function normalizeReplaySteps(steps) {
  const compact = [];
  for (const raw of steps || []) {
    const step = {
      ...raw,
      fields: (raw.fields || []).slice(),
      next_action: raw.next_action ? { ...raw.next_action } : null,
    };
    const previous = compact[compact.length - 1];
    if (
      previous && sameOrigin(previous.url, step.url) && !sameUrl(previous.url, step.url) &&
      comparableStepState(previous) === comparableStepState(step) &&
      (terminalSubmitAction(previous.next_action) || terminalSubmitAction(step.next_action))
    ) {
      const action = previous.next_action || step.next_action;
      previous.next_action = { ...action, expectedUrl: action.expectedUrl || step.url };
      previous.title = step.title || previous.title;
      continue;
    }
    if (
      previous && previous.next_action && !step.next_action &&
      sameOrigin(previous.url, step.url) && !sameUrl(previous.url, step.url) &&
      comparableStepState(previous) === comparableStepState(step)
    ) {
      previous.next_action = { ...previous.next_action, expectedUrl: step.url };
      previous.title = step.title || previous.title;
      continue;
    }
    compact.push(step);
  }
  return compact;
}

function findEventField(fields, event) {
  if (!event) return null;
  const eventRole = String(event.role || '').toLowerCase();
  const dataRoles = new Set(['textbox', 'spinbutton', 'combobox', 'listbox', 'option', 'checkbox', 'radio', 'switch', 'slider']);
  if (event.kind === 'click' && !dataRoles.has(eventRole)) return null;
  const eventSelectors = new Set(event && event.selectors || []);
  let best = null;
  let bestScore = 0;
  for (const field of fields || []) {
    let score = 0;
    const metadata = field.metadata || {};
    const selectors = field.selectors || [];
    const fieldRole = String(metadata.role || '').toLowerCase();
    if (eventRole && fieldRole && eventRole !== fieldRole &&
        !(['checkbox', 'switch'].includes(eventRole) && ['checkbox', 'switch'].includes(fieldRole))) continue;
    const selectorMatch = selectors.some((selector) => eventSelectors.has(selector));
    const nameMatch = !!(event.name && field.name && event.name === field.name);
    const idMatch = !!(event.id && (field.id || field.dom_id) && event.id === (field.id || field.dom_id));
    if (selectorMatch) score += 160;
    if (nameMatch) score += 100;
    if (idMatch) score += 100;
    if (event.tag && field.tag && String(event.tag).toLowerCase() === String(field.tag).toLowerCase()) score += 20;
    if (eventRole && fieldRole && eventRole === fieldRole) score += 50;
    const eventLabel = String(event.ariaLabel || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const fieldLabels = [field.label, metadata.controlLabel, metadata.questionLabel]
      .map((value) => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase())
      .filter(Boolean);
    const labelMatch = !!(eventLabel && fieldLabels.includes(eventLabel));
    if (labelMatch) score += 60;
    const strongIdentity = selectorMatch || nameMatch || idMatch || (!!eventRole && eventRole === fieldRole && labelMatch);
    if (!strongIdentity) continue;
    if (score > bestScore) {
      best = field;
      bestScore = score;
    }
  }
  if (!best || bestScore < 50) return null;
  return {
    ...best,
    selectors: (best.selectors || []).slice(),
    value: best.value && typeof best.value === 'object' ? { ...best.value } : best.value,
    metadata: best.metadata && typeof best.metadata === 'object' ? { ...best.metadata } : {},
  };
}

function isHistoryDataEvent(event) {
  return !!event && ['input', 'text-op', 'select', 'check'].includes(event.kind);
}

function fieldFromHistoryEvent(event) {
  if (!isHistoryDataEvent(event)) return null;
  const tag = String(event.tag || '').toLowerCase();
  const type = String(event.type || (tag === 'textarea' ? 'textarea' : 'text')).toLowerCase();
  const role = String(event.role || (
    event.kind === 'check' ? (type === 'radio' ? 'radio' : 'checkbox') :
      event.kind === 'select' ? 'combobox' : type === 'number' ? 'spinbutton' : 'textbox'
  )).toLowerCase();
  let value;
  if (event.kind === 'select') {
    value = { kind: 'select', value: event.value, label: event.label || '', multiple: !!event.multiple };
  } else if (event.kind === 'check') {
    value = {
      kind: type === 'radio' || role === 'radio' ? 'radio' : 'checked',
      checked: !!event.checked,
      value: event.value == null ? 'on' : String(event.value),
      group: type === 'radio' || role === 'radio' ? String(event.name || '') : undefined,
    };
  } else {
    value = { kind: 'text', value: event.value == null ? '' : String(event.value), contentEditable: !!event.contentEditable };
  }
  const selectors = (event.selectors || []).filter(Boolean);
  const label = String(event.ariaLabel || event.name || event.id || '');
  const descriptor = [
    tag, type, role, event.name || '', event.id || '', label,
    Number(event.touchOrder) || 0, selectors[selectors.length - 1] || selectors[0] || '',
  ].join(':');
  return {
    fieldKey: signatureForText(descriptor),
    tag,
    type,
    id: event.id || '',
    name: event.name || '',
    label,
    ariaLabel: event.ariaLabel || '',
    selectors,
    value,
    required: !!event.required,
    disabled: !!event.disabled,
    metadata: {
      role,
      frame: event.frame || { main: true, path: 'main' },
      touched: true,
      touchOrder: Number(event.touchOrder) || 0,
      provisional: true,
    },
  };
}

function eventFromField(field) {
  const metadata = field && field.metadata || {};
  return {
    kind: field && field.value && ['checked', 'radio'].includes(field.value.kind) ? 'check' :
      field && field.value && ['select', 'custom-select'].includes(field.value.kind) ? 'select' : 'text-op',
    tag: field && field.tag || '',
    type: field && field.type || '',
    role: metadata.role || '',
    id: field && (field.id || field.dom_id) || '',
    name: field && field.name || '',
    ariaLabel: field && (field.ariaLabel || field.aria_label) || '',
    selectors: field && field.selectors || [],
    frame: metadata.frame,
  };
}

function matchingSemanticField(fields, event, capturedField) {
  const semantic = (fields || []).filter((field) => !(field.metadata && field.metadata.provisional));
  const direct = findEventField(semantic, event || eventFromField(capturedField));
  if (direct) return direct;
  if (!capturedField || !capturedField.value) return null;
  const capturedFrame = historyFrameKey({ frame: capturedField.metadata && capturedField.metadata.frame });
  const capturedTag = String(capturedField.tag || '').toLowerCase();
  const capturedType = String(capturedField.type || '').toLowerCase();
  const capturedValue = capturedValueState(capturedField.value);
  const valueMatches = semantic.filter((field) => {
    if (historyFrameKey({ frame: field.metadata && field.metadata.frame }) !== capturedFrame) return false;
    if (capturedTag && field.tag && String(field.tag).toLowerCase() !== capturedTag) return false;
    if (capturedType && field.type && String(field.type).toLowerCase() !== capturedType) return false;
    return capturedValueState(field.value) === capturedValue;
  });
  if (valueMatches.length === 1) return valueMatches[0];
  const touchOrder = Number(capturedField.metadata && capturedField.metadata.touchOrder) || 0;
  if (touchOrder) {
    const touchMatches = valueMatches.filter((field) =>
      Number(field.metadata && field.metadata.touchOrder) === touchOrder
    );
    if (touchMatches.length === 1) return touchMatches[0];
  }
  return null;
}

function historyAddressKey(value) {
  try {
    const url = new URL(String(value || ''));
    return url.origin + url.pathname.replace(/\/+$/, '') + url.search + url.hash;
  } catch (_) {
    return String(value || '');
  }
}

function reconcileStepFieldsFromHistory(steps, history) {
  if (!Array.isArray(steps) || !steps.length || !Array.isArray(history) || !history.length) return steps;
  const assignments = steps.map(() => new Map());
  const assignedPhases = new Map();
  let phase = 0;
  for (const row of history) {
    const event = row && (row.event || row);
    if (!event) continue;
    if (event.kind === 'nav' && (!event.frame || event.frame.main !== false)) {
      const destination = event.href || event.documentUrl || event.__url;
      const destinationPath = historyPathKey(destination);
      const matching = steps.findIndex((step, index) =>
        index >= phase && historyPathKey(step.url) === destinationPath
      );
      if (matching >= phase) phase = matching;
      continue;
    }
    const nextAction = steps[phase] && (steps[phase].nextAction || steps[phase].next_action);
    const field = event.checkpointField || event.field;
    if (field && phase >= 0 && phase < assignments.length) {
      const fieldPhase = phase;
      let semanticField = matchingSemanticField(steps[fieldPhase].fields || [], event, field);
      const assignedField = semanticField ? {
        ...semanticField,
        value: field.value && typeof field.value === 'object' ? { ...field.value } : field.value,
        metadata: {
          ...(semanticField.metadata || {}),
          touched: true,
          touchOrder: Number(field.metadata && field.metadata.touchOrder) ||
            Number(semanticField.metadata && semanticField.metadata.touchOrder) || 0,
        },
      } : field;
      const identity = logicalFieldIdentity(assignedField);
      if (identity) {
        if (!assignedPhases.has(identity)) assignedPhases.set(identity, new Set());
        assignedPhases.get(identity).add(fieldPhase);
        const current = assignments[fieldPhase].get(identity);
        assignments[fieldPhase].set(identity, {
          ...(current || {}),
          ...assignedField,
          metadata: {
            ...(current && current.metadata || {}),
            ...(assignedField.metadata || {}),
            touched: true,
            touchOrder: Number(current && current.metadata && current.metadata.touchOrder) ||
              Number(assignedField.metadata && assignedField.metadata.touchOrder) || assignments[fieldPhase].size + 1,
          },
        });
      }
    }
    if (phase < steps.length - 1 && historyEventMatchesTransition(event, nextAction)) phase++;
  }

  return steps.map((step, index) => {
    const ordered = [...assignments[index].values()];
    const present = new Set(ordered.map((field) => logicalFieldIdentity(field)));
    for (const field of step.fields || []) {
      if (field.metadata && field.metadata.provisional && matchingSemanticField(ordered, eventFromField(field), field)) continue;
      const identity = logicalFieldIdentity(field);
      if (present.has(identity)) continue;
      const phases = assignedPhases.get(identity);
      if (phases && !phases.has(index)) continue;
      const assignedElsewhere = assignments.some((assignment, phaseIndex) =>
        phaseIndex !== index && [...assignment.values()].some((assigned) => sameHistoryField(field, assigned))
      );
      if (assignedElsewhere) continue;
      ordered.push(field);
      present.add(identity);
    }
    const formSignature = signatureForFields(ordered);
    return {
      ...step,
      fields: ordered,
      formSignature,
      templateKey: signatureForText(`${pageAddressKey(step.url)}:${formSignature}`),
    };
  });
}

function historyEventMatchesTransition(event, action) {
  if (!event || !action) return false;
  const eventKind = event.kind === 'submit' && event.tag !== 'form' ? 'click' : event.kind;
  const actionKind = action.kind === 'submit' && action.tag !== 'form' ? 'click' : action.kind;
  if (eventKind !== actionKind) return false;
  if (eventKind === 'key' && event.key && action.key && event.key !== action.key) return false;
  const eventSelectors = new Set(event.selectors || []);
  if ((action.selectors || []).some((selector) => eventSelectors.has(selector))) return true;
  if (event.id && action.id && event.id === action.id) return true;
  const eventText = String(event.ariaLabel || event.text || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const actionText = String(action.ariaLabel || action.text || '').replace(/\s+/g, ' ').trim().toLowerCase();
  return !!(eventText && actionText && eventText === actionText);
}

function reconcileHistoryStepIndexes(history, steps) {
  if (!Array.isArray(history) || !Array.isArray(steps) || !steps.length) return history;
  let phase = 0;
  return history.map((row) => {
    const event = row && (row.event || row) || {};
    const normalized = { ...row, stepIndex: phase };
    const nextAction = steps[phase] && (steps[phase].nextAction || steps[phase].next_action);
    if (phase < steps.length - 1 && historyEventMatchesTransition(event, nextAction)) phase++;
    if (event.kind === 'nav' && (!event.frame || event.frame.main !== false)) {
      const destination = event.href || event.documentUrl || event.__url;
      const destinationPath = historyPathKey(destination);
      const matching = steps.findIndex((step, index) =>
        index >= phase && historyPathKey(step.url) === destinationPath
      );
      if (matching >= phase) phase = matching;
    }
    return normalized;
  });
}

function historyPathKey(value) {
  try {
    const url = new URL(String(value || ''));
    return url.origin + (url.pathname.replace(/\/+$/, '') || '/');
  } catch (_) {
    return String(value || '').split(/[?#]/, 1)[0];
  }
}

function historyFrameKey(event) {
  const frame = event && event.frame || {};
  return frame.main === false ? String(frame.path || frame.name || frame.url || 'child') : 'main';
}

function historyEventKey(event) {
  return [
    event && event.kind,
    historyFrameKey(event),
    event && event.role,
    event && event.tag,
    event && event.selectors && event.selectors[0],
  ].map((value) => String(value || '')).join('|');
}

function historyActionSpecificity(event) {
  if (!event) return 0;
  let score = 0;
  const role = String(event.role || '').toLowerCase();
  const tag = String(event.tag || '').toLowerCase();
  if (['button', 'checkbox', 'radio', 'switch', 'combobox', 'option'].includes(role)) score += 50;
  if (['button', 'input', 'select', 'textarea', 'a'].includes(tag)) score += 20;
  if (event.isSubmit) score += 40;
  if (event.ariaLabel || event.name || event.id) score += 20;
  if (event.selectors && event.selectors.length) score += 10;
  return score;
}

function textOperationCanCoalesce(event) {
  if (!event || event.kind !== 'text-op' || event.isPassword || event.contentEditable) return false;
  const inputType = String(event.inputType || '').toLowerCase();
  if (!/^(insert|delete)/.test(inputType)) return false;
  if (/paste|drop|cut|history|format|composition|transpose/.test(inputType)) return false;
  return event.valueBefore != null && event.value != null;
}

function sameTextOperationTarget(left, right) {
  if (!left || !right || historyFrameKey(left) !== historyFrameKey(right)) return false;
  if (left.documentToken && right.documentToken && left.documentToken !== right.documentToken) return false;
  if (historyAddressKey(left.documentUrl || left.__frameUrl || left.__url) !==
      historyAddressKey(right.documentUrl || right.__frameUrl || right.__url)) return false;
  if (String(left.value == null ? '' : left.value) !== String(right.valueBefore == null ? '' : right.valueBefore)) {
    return false;
  }
  const timeGap = Number(right.ts) - Number(left.ts);
  if (Number.isFinite(timeGap) && (timeGap < 0 || timeGap > 750)) return false;
  const leftField = left.checkpointField || left.field;
  const rightField = right.checkpointField || right.field;
  const leftSelectors = new Set((left.selectors || []).filter(Boolean));
  if ((right.selectors || []).filter(Boolean).some((selector) => leftSelectors.has(selector))) return true;
  if (left.id && right.id) return left.id === right.id;
  if (leftField && rightField) {
    const hasIdentity = !!(
      leftField.name || leftField.id || leftField.dom_id || leftField.label ||
      rightField.name || rightField.id || rightField.dom_id || rightField.label ||
      (leftField.selectors && leftField.selectors.length) || (rightField.selectors && rightField.selectors.length)
    );
    if (hasIdentity && logicalFieldIdentity(leftField) === logicalFieldIdentity(rightField)) return true;
  }
  return !!(
    left.name && right.name && left.name === right.name &&
    String(left.tag || '') === String(right.tag || '') &&
    String(left.type || '') === String(right.type || '') &&
    String(left.ariaLabel || '') === String(right.ariaLabel || '')
  );
}

function coalesceTextOperation(previous, current) {
  const previousCount = Number(previous.coalescedTextOps) || 1;
  const currentCount = Number(current.coalescedTextOps) || 1;
  const operation = (event) => ({
    inputType: event.inputType || 'insertText',
    data: event.data == null ? null : String(event.data),
    valueBefore: event.valueBefore == null ? '' : String(event.valueBefore),
    value: event.value == null ? '' : String(event.value),
    selectionBefore: event.selectionBefore || null,
    selection: event.selection || null,
  });
  const previousSequence = Array.isArray(previous.textSequence) && previous.textSequence.length
    ? previous.textSequence
    : [operation(previous)];
  const currentSequence = Array.isArray(current.textSequence) && current.textSequence.length
    ? current.textSequence
    : [operation(current)];
  return {
    ...previous,
    ...current,
    kind: 'text-op',
    inputType: 'insertReplacementText',
    data: null,
    valueBefore: previous.valueBefore != null ? previous.valueBefore : current.valueBefore,
    selectionBefore: previous.selectionBefore || current.selectionBefore || null,
    firstTs: previous.firstTs || previous.ts,
    coalescedTextOps: previousCount + currentCount,
    textSequence: [...previousSequence, ...currentSequence],
  };
}

function buildActionHistory(events) {
  const sortedRows = (events || []).map((row, index) => ({
    stepIndex: Number.isInteger(row && row.stepIndex) ? row.stepIndex : Number(row && row.step_index) || 0,
    created_at: row && row.created_at || new Date().toISOString(),
    sourceIndex: index,
    event: { ...((row && (row.event || row)) || {}) },
  })).sort((a, b) => {
    const aCanonical = Number(a.event.historyVersion) === 1;
    const bCanonical = Number(b.event.historyVersion) === 1;
    if (aCanonical && bCanonical) return Number(a.event.historyIndex) - Number(b.event.historyIndex);
    const sameDocument = historyFrameKey(a.event) === historyFrameKey(b.event) &&
      historyAddressKey(a.event.documentUrl || a.event.__frameUrl || a.event.__url) ===
        historyAddressKey(b.event.documentUrl || b.event.__frameUrl || b.event.__url);
    const aHistoryOrder = Number(a.event.historyOrder);
    const bHistoryOrder = Number(b.event.historyOrder);
    if (sameDocument && aHistoryOrder > 0 && bHistoryOrder > 0 && aHistoryOrder !== bHistoryOrder) {
      return aHistoryOrder - bHistoryOrder;
    }
    const timeDiff = Number(a.event.ts || 0) - Number(b.event.ts || 0);
    if (timeDiff) return timeDiff;
    const sequenceDiff = Number(a.event.captureSequence || 0) - Number(b.event.captureSequence || 0);
    return sequenceDiff || a.sourceIndex - b.sourceIndex;
  });
  const rows = enforceNavigationCausality(sortedRows);
  const supported = new Set(['click', 'input', 'text-op', 'select', 'check', 'key', 'scroll', 'nav', 'submit', 'unsupported']);
  const sourcePositions = new Map();
  for (let index = 0; index < rows.length; index++) {
    const event = rows[index].event;
    if (event && event.historyToken) sourcePositions.set(event.historyToken, index);
  }
  const checkpoints = new Map();
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const event = row.event;
    if (event.kind === 'checkpoint' && event.sourceToken) {
      const sourcePosition = sourcePositions.get(event.sourceToken);
      if (!Number.isInteger(sourcePosition) || sourcePosition >= index) continue;
      const overtaken = rows.slice(sourcePosition + 1, index).some((candidate) => {
        const kind = candidate && candidate.event && candidate.event.kind;
        return kind !== 'checkpoint' && supported.has(kind);
      });
      if (overtaken) continue;
      const checkpoint = checkpoints.get(event.sourceToken) || {};
      if (event.field) checkpoint.field = event.field;
      if (event.keyOutcome) checkpoint.keyOutcome = event.keyOutcome;
      checkpoints.set(event.sourceToken, checkpoint);
    }
  }

  const output = [];
  for (const row of rows) {
    const event = row.event;
    if (!event || event.kind === 'checkpoint' || !supported.has(event.kind)) continue;
    if (event.kind === 'key' && isClipboardShortcutEvent(event)) continue;
    delete event.snapshot;
    if (event.historyToken && checkpoints.has(event.historyToken)) {
      const checkpoint = checkpoints.get(event.historyToken);
      if (checkpoint.field) event.checkpointField = checkpoint.field;
      if (checkpoint.keyOutcome) event.keyOutcome = checkpoint.keyOutcome;
    }

    if (event.kind === 'nav') {
      const destination = event.href || event.documentUrl || event.__url;
      if (event.fromUrl && historyAddressKey(event.fromUrl) === historyAddressKey(destination)) continue;
      const previous = output[output.length - 1];
      if (previous && previous.event.kind === 'nav' &&
          historyFrameKey(previous.event) === historyFrameKey(event) &&
          historyAddressKey(previous.event.href || previous.event.documentUrl) === historyAddressKey(destination)) {
        output[output.length - 1] = { ...row, event };
        continue;
      }
    }

    if (event.kind === 'submit') {
      const recent = output.slice(-4).reverse().find((item) => item.event.kind !== 'scroll');
      const recentEvent = recent && recent.event;
      const closeInTime = recentEvent && Math.abs(Number(event.ts) - Number(recentEvent.ts)) < 1500;
      if (closeInTime && (recentEvent.isSubmit || (recentEvent.kind === 'key' && recentEvent.key === 'Enter'))) continue;
    }

    if (event.kind === 'click') {
      const previous = output[output.length - 1];
      if (previous && previous.event.kind === 'click') {
        const sameTimestamp = Number(event.ts) && Number(event.ts) === Number(previous.event.ts);
        const sameToken = event.historyToken && event.historyToken === previous.event.historyToken;
        const sameTarget = historyEventKey(event) === historyEventKey(previous.event);
        if (sameTimestamp && (sameToken || sameTarget)) {
          if (historyActionSpecificity(event) >= historyActionSpecificity(previous.event)) {
            output[output.length - 1] = { ...row, event };
          }
          continue;
        }
        const duplicate = historyEventKey(event) === historyEventKey(previous.event) &&
          Math.abs(Number(event.ts) - Number(previous.event.ts)) < 120 && Number(event.detail) < 2;
        if (duplicate) continue;
      }
    }

    if (event.kind === 'scroll') {
      const previous = output[output.length - 1];
      if (previous && previous.event.kind === 'scroll' && historyFrameKey(previous.event) === historyFrameKey(event)) {
        const samePosition = Number(previous.event.x || 0) === Number(event.x || 0) &&
          Number(previous.event.y || 0) === Number(event.y || 0);
        const closeInTime = Math.abs(Number(previous.event.ts || 0) - Number(event.ts || 0)) < 120;
        if (samePosition && closeInTime) {
          output[output.length - 1] = { ...row, event };
          continue;
        }
      }
    }

    if (textOperationCanCoalesce(event)) {
      const previous = output[output.length - 1];
      if (previous && previous.stepIndex === row.stepIndex && textOperationCanCoalesce(previous.event) &&
          sameTextOperationTarget(previous.event, event)) {
        output[output.length - 1] = {
          ...row,
          event: coalesceTextOperation(previous.event, event),
        };
        continue;
      }
    }

    output.push({ ...row, event });
  }

  const normalized = collapseNavigationChains(output);
  return normalized.map((row, index) => ({
    stepIndex: row.stepIndex,
    created_at: row.created_at,
    event: { ...row.event, historyVersion: 1, historyIndex: index },
  }));
}

function isClipboardShortcutEvent(event) {
  if (!event || event.kind !== 'key') return false;
  const key = String(event.key || '').toLowerCase();
  if ((event.ctrl || event.meta) && !event.alt && ['c', 'x', 'v', 'insert'].includes(key)) return true;
  return !event.ctrl && !event.meta && !event.alt && !!event.shift && ['insert', 'delete'].includes(key);
}

function enforceNavigationCausality(rows) {
  const output = rows.slice();
  const navigations = rows
    .filter((row) => row && row.event && row.event.kind === 'nav' && Number.isFinite(Number(row.event.captureSequence)))
    .sort((a, b) => Number(a.event.captureSequence) - Number(b.event.captureSequence));

  for (const navigation of navigations) {
    const event = navigation.event;
    const destination = event.href || event.documentUrl || event.__url;
    const sequence = Number(event.captureSequence);
    let navigationIndex = output.indexOf(navigation);
    if (navigationIndex < 0 || !destination) continue;
    const displaced = [];
    for (let index = navigationIndex - 1; index >= 0; index--) {
      const candidate = output[index] && output[index].event;
      if (!candidate || candidate.kind === 'nav') continue;
      const candidateSequence = Number(candidate.captureSequence);
      const candidateDocument = candidate.documentUrl || candidate.__frameUrl || candidate.__url;
      if (candidateSequence > sequence && historyFrameKey(candidate) === historyFrameKey(event) &&
          candidateDocument && historyAddressKey(candidateDocument) === historyAddressKey(destination)) {
        displaced.unshift(output.splice(index, 1)[0]);
        navigationIndex--;
      }
    }
    if (displaced.length) output.splice(navigationIndex + 1, 0, ...displaced);
  }
  return output;
}

function collapseNavigationChains(rows) {
  const output = [];
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (!row || !row.event || row.event.kind !== 'nav') {
      output.push(row);
      continue;
    }
    let terminal = index;
    while (terminal + 1 < rows.length) {
      const current = rows[terminal] && rows[terminal].event;
      const next = rows[terminal + 1] && rows[terminal + 1].event;
      if (!current || !next || next.kind !== 'nav' || historyFrameKey(current) !== historyFrameKey(next)) break;
      const gap = Math.abs(Number(next.ts || 0) - Number(current.ts || 0));
      if (gap > 5000) break;
      terminal++;
    }
    output.push(rows[terminal]);
    index = terminal;
  }
  return output;
}

async function visibleValidationCount(page) {
  let total = 0;
  for (const frame of page.frames()) {
    total += await frame.evaluate(() => {
      const visible = (element) => {
        if (!element || !element.isConnected) return false;
        const style = getComputedStyle(element);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const invalid = new Set();
      for (const element of document.querySelectorAll('input:invalid, textarea:invalid, select:invalid, [aria-invalid="true"]')) {
        if (visible(element)) invalid.add(element);
      }
      return invalid.size;
    }).catch(() => 0);
  }
  return total;
}

function cloneHistoryValue(value) {
  if (value == null || typeof value !== 'object') return value;
  try { return JSON.parse(JSON.stringify(value)); } catch (_) { return value; }
}

function sameHistoryField(saved, captured) {
  if (!saved || !captured) return false;
  if (logicalFieldIdentity(saved) === logicalFieldIdentity(captured)) return true;
  const savedKeys = new Set(auditKeysForField(saved));
  return auditKeysForField(captured).some((key) => savedKeys.has(key));
}

function applySavedFieldOverrides(history, steps) {
  const output = (history || []).map((row) => ({
    ...row,
    event: {
      ...(row.event || row),
      field: row.event && row.event.field ? { ...row.event.field } : undefined,
      checkpointField: row.event && row.event.checkpointField ? { ...row.event.checkpointField } : undefined,
    },
  }));
  const savedFields = (steps || []).flatMap((step) => step.fields || []);
  for (const saved of savedFields) {
    if (!saved || !saved.value || saved.value.kind === 'file') continue;
    let matchIndex = -1;
    let matchKey = null;
    for (let index = 0; index < output.length; index++) {
      const event = output[index].event;
      for (const key of ['checkpointField', 'field']) {
        if (event[key] && sameHistoryField(saved, event[key])) {
          matchIndex = index;
          matchKey = key;
        }
      }
    }
    if (matchIndex < 0 || !matchKey) continue;
    const event = output[matchIndex].event;
    const savedValue = cloneHistoryValue(saved.value);
    event[matchKey] = {
      ...event[matchKey],
      value: savedValue,
      selectors: (saved.selectors || event[matchKey].selectors || []).slice(),
      metadata: { ...(event[matchKey].metadata || {}), ...(saved.metadata || {}) },
    };
    if (event.kind === 'input' || event.kind === 'text-op') {
      event.value = savedValue.value == null ? '' : String(savedValue.value);
      event.inputType = 'insertReplacementText';
      event.data = null;
    } else if (event.kind === 'select') {
      event.value = cloneHistoryValue(savedValue.value);
      event.label = cloneHistoryValue(savedValue.label || '');
      event.multiple = !!savedValue.multiple;
    } else if (event.kind === 'check') {
      event.checked = !!savedValue.checked;
      if (savedValue.value != null) event.value = savedValue.value;
    }
  }
  return output;
}
function recordedInteractionCoverage(steps, events) {
  const savedKeys = new Set();
  for (const step of steps || []) {
    for (const field of step.fields || []) {
      for (const key of auditKeysForField(field)) savedKeys.add(key);
    }
  }

  const missing = new Set();
  const interacted = new Set();
  for (const row of events || []) {
    const event = row && (row.event || row);
    if (!isDataInteraction(event)) continue;
    const keys = auditKeysForEvent(event);
    if (!keys.length) continue;
    const identity = keys[0];
    interacted.add(identity);
    if (!keys.some((key) => savedKeys.has(key))) missing.add(identity);
  }
  return {
    interactedCount: interacted.size,
    savedFieldCount: savedKeys.size,
    missingCount: missing.size,
  };
}

function isDataInteraction(event) {
  if (!event) return false;
  if (['input', 'text-op', 'select', 'check'].includes(event.kind)) return true;
  if (event.kind !== 'click') return false;
  return ['checkbox', 'radio', 'switch'].includes(String(event.role || '').toLowerCase());
}

function auditKeysForEvent(event) {
  return auditKeys({
    frame: event.frame,
    tag: event.tag,
    type: event.type,
    role: event.role,
    name: event.name,
    selectors: event.selectors,
  });
}

function auditKeysForField(field) {
  const metadata = field.metadata || {};
  return auditKeys({
    frame: metadata.frame,
    tag: field.tag,
    type: field.type,
    role: metadata.role,
    name: field.name,
    selectors: field.selectors,
  });
}

function auditKeys(item) {
  const frame = item.frame || {};
  const frameKey = frame.main === false
    ? `frame:${String(frame.path || frame.name || pageAddressKey(frame.url) || 'child')}`
    : 'frame:main';
  const tag = String(item.tag || '').toLowerCase();
  let type = String(item.type || item.role || '').toLowerCase();
  // HTML's default input type is "text" even when the attribute is omitted.
  // DOM events expose the missing attribute as an empty string, while field
  // snapshots normalize it, so canonicalize both sides before comparison.
  if (!type && tag === 'input') type = 'text';
  else if (!type && tag === 'textarea') type = 'textarea';
  else if (!type && tag === 'select') type = 'select';
  const name = String(item.name || '').trim();
  const keys = [];
  if (name) keys.push(`${frameKey}|name:${tag}|${type}|${name}`);
  for (const selector of item.selectors || []) {
    if (!selector) continue;
    keys.push(`${frameKey}|selector:${normalizeAuditSelector(selector)}`);
  }
  return [...new Set(keys)];
}

function normalizeAuditSelector(selector) {
  return String(selector || '')
    .replace(/([#._-])\d{5,}/g, '$1#')
    .replace(/(["'=])\d{5,}(["'\]])/g, '$1#$2');
}

module.exports = {
  MirrorEngine,
  buildActionHistory,
  applySavedFieldOverrides,
  __historyTest: { recordedInteractionCoverage, findEventField, historyPathKey },
};
