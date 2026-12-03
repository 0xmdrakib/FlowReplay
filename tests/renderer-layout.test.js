'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const rendererDir = process.env.FLOWREPLAY_TEST_RENDERER || path.resolve(__dirname, '..', 'src', 'renderer');
const rendererUrl = pathToFileURL(path.join(rendererDir, 'index.html')).href;

async function launchChromeOrSkip(t) {
  try {
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    t.after(() => browser.close());
    return browser;
  } catch (error) {
    t.skip(`Chrome unavailable: ${error.message}`);
    return null;
  }
}

async function openDashboard(browser, viewport) {
  const page = await browser.newPage({ viewport });
  await page.goto(rendererUrl);
  await page.waitForTimeout(250);
  return page;
}

function assertClose(actual, expected, message, tolerance = 2) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message}: expected ${expected} +/- ${tolerance}, received ${actual}`,
  );
}

test('FlowReplay dashboard exposes the requested controls and table order', async (t) => {
  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const page = await openDashboard(browser, { width: 1280, height: 900 });

  assert.equal(await page.locator('#versionTag').count(), 0, 'the visible version tag must be removed');
  assert.equal((await page.locator('.brand').innerText()).trim(), 'FlowReplay');
  assert.equal(await page.getByRole('heading', { level: 1 }).textContent(), 'Record & replay');

  const controls = await page.evaluate(() => ({
    recorderLifecycle: [...document.querySelectorAll('.recorder-lifecycle-actions > button')].map((el) => el.id),
    recorderWork: [...document.querySelectorAll('.recorder-work-actions > button')].map((el) => el.id),
    targetRun: [...document.querySelectorAll('.target-run-actions > button')].map((el) => el.id),
    targetLifecycle: [...document.querySelectorAll('.target-lifecycle-actions > button')].map((el) => el.id),
    filters: [...document.querySelectorAll('#entryFilters [data-filter]')].map((el) => ({
      filter: el.dataset.filter,
      text: el.textContent.trim().replace(/\s+/g, ' '),
      visible: !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length),
    })),
    headers: [...document.querySelectorAll('.entries-table thead th')].map((el) => el.textContent.trim()),
  }));

  assert.deepEqual(controls.recorderLifecycle, ['openRecorderBtn', 'cancelRecordBtn']);
  assert.deepEqual(controls.recorderWork, ['startBtn', 'saveEntryBtn']);
  assert.deepEqual(controls.targetRun, ['openTargetBtn', 'entryNextBtn', 'entryAllBtn']);
  assert.deepEqual(controls.targetLifecycle, ['closeTargetBtn', 'stopBtn']);
  assert.deepEqual(controls.filters.map(({ filter }) => filter), ['all', 'pending', 'failed', 'done']);
  assert.equal(controls.filters.every(({ visible }) => visible), true, 'all status filters must be visible');
  assert.deepEqual(controls.filters.map(({ text }) => text), ['All 0', 'Pending 0', 'Failed 0', 'Done 0']);
  assert.deepEqual(controls.headers, [
    '#',
    'Recording',
    'Status',
    'Actions',
    'Recorded',
    'Editable values',
    'Created',
    'Replay result',
  ]);
  assert.equal(controls.headers.indexOf('Actions'), controls.headers.indexOf('Status') + 1);
});

test('FlowReplay dashboard stays aligned without attached buttons at the default and narrow widths', async (t) => {
  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const page = await openDashboard(browser, { width: 1060, height: 740 });

  const desktop = await page.evaluate(() => {
    const rect = (selector) => {
      const box = document.querySelector(selector).getBoundingClientRect();
      return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height };
    };
    const buttonRects = (selector) => [...document.querySelectorAll(`${selector} > button`)].map((button) => {
      const box = button.getBoundingClientRect();
      return { id: button.id, left: box.left, right: box.right, top: box.top, bottom: box.bottom };
    });
    const recorderLifecycle = buttonRects('.recorder-lifecycle-actions');
    const recorderWork = buttonRects('.recorder-work-actions');
    const targetRun = buttonRects('.target-run-actions');
    const targetLifecycle = buttonRects('.target-lifecycle-actions');
    return {
      overflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - document.documentElement.clientWidth,
      clippedButtons: [...document.querySelectorAll('.btn')].filter((button) => button.scrollWidth > button.clientWidth + 1).length,
      recorder: rect('.recorder-panel'),
      target: rect('.target-panel'),
      profiles: rect('.profiles-card'),
      accuracy: rect('.accuracy-card'),
      recorderLifecycle,
      recorderWork,
      targetRun,
      targetLifecycle,
      recorderRowsOrdered: recorderLifecycle[0].top < recorderWork[0].top,
      targetRowsOrdered: targetRun[0].top < targetLifecycle[0].top,
    };
  });

  assert.ok(desktop.overflow <= 1, `desktop overflowed horizontally by ${desktop.overflow}px`);
  assert.equal(desktop.clippedButtons, 0);
  assert.equal(desktop.recorderRowsOrdered, true, 'Open/Close must be above Start/Save');
  assert.equal(desktop.targetRowsOrdered, true, 'Open/Run Next/Run All must be above Close/Stop');

  for (const row of [desktop.recorderLifecycle, desktop.recorderWork, desktop.targetRun, desktop.targetLifecycle]) {
    assert.ok(row.length >= 2);
    assert.equal(new Set(row.map(({ top }) => Math.round(top))).size, 1, `buttons must share one row: ${row.map(({ id }) => id).join(', ')}`);
    assert.equal(
      row.every((button, index) => index === 0 || button.left - row[index - 1].right >= 8),
      true,
      `buttons must keep a visible gap: ${row.map(({ id }) => id).join(', ')}`,
    );
  }

  assertClose(desktop.profiles.left, desktop.recorder.left, 'Profiles left edge must align with Recorder');
  assertClose(desktop.profiles.right, desktop.recorder.right, 'Profiles right edge must align with Recorder');
  assertClose(desktop.profiles.width, desktop.recorder.width, 'Profiles width must match Recorder');
  assertClose(desktop.accuracy.left, desktop.target.left, 'Accuracy left edge must align with Target');
  assertClose(desktop.accuracy.right, desktop.target.right, 'Accuracy right edge must align with Target');
  assertClose(desktop.accuracy.width, desktop.target.width, 'Accuracy width must match Target');

  await page.setViewportSize({ width: 600, height: 1000 });
  await page.waitForTimeout(150);
  const narrow = await page.evaluate(() => {
    const rect = (selector) => {
      const box = document.querySelector(selector).getBoundingClientRect();
      return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width };
    };
    const recorder = rect('.recorder-panel');
    const target = rect('.target-panel');
    const profiles = rect('.profiles-card');
    const accuracy = rect('.accuracy-card');
    return {
      overflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - document.documentElement.clientWidth,
      clippedButtons: [...document.querySelectorAll('.btn')].filter((button) => button.scrollWidth > button.clientWidth + 1).length,
      recorder,
      target,
      profiles,
      accuracy,
      stacked: target.top >= recorder.bottom && profiles.top >= target.bottom && accuracy.top >= profiles.bottom,
    };
  });

  assert.ok(narrow.overflow <= 1, `narrow layout overflowed horizontally by ${narrow.overflow}px`);
  assert.equal(narrow.clippedButtons, 0);
  assert.equal(narrow.stacked, true, 'primary and support cards must stack without overlap');
  assertClose(narrow.target.left, narrow.recorder.left, 'Target left edge must align with Recorder on narrow screens');
  assertClose(narrow.target.right, narrow.recorder.right, 'Target right edge must align with Recorder on narrow screens');
  assertClose(narrow.profiles.left, narrow.recorder.left, 'Profiles left edge must align on narrow screens');
  assertClose(narrow.profiles.right, narrow.recorder.right, 'Profiles right edge must align on narrow screens');
  assertClose(narrow.accuracy.left, narrow.recorder.left, 'Accuracy left edge must align on narrow screens');
  assertClose(narrow.accuracy.right, narrow.recorder.right, 'Accuracy right edge must align on narrow screens');
});

async function seedDashboard(page, stress = false) {
  await page.addInitScript((withLongContent) => {
    const longToken = 'unbroken-test-value'.repeat(16);
    const profiles = [
      { id: 'recorder', name: withLongContent ? longToken : 'Recorder', createdAt: Date.now(), lastUsedAt: Date.now() },
      { id: 'target', name: 'Target', createdAt: Date.now(), lastUsedAt: Date.now() },
    ];
    const pendingUrl = withLongContent ? `https://example.test/${longToken}` : 'https://example.test/pending';
    let entries = [
      { id: 'pending-entry', entry_no: 1, status: 'pending', start_url: pendingUrl, action_count: 4, field_count: 2, created_at: '2026-07-30T01:00:00.000Z', replay_result: '' },
      { id: 'failed-entry', entry_no: 2, status: 'failed', start_url: 'https://example.test/failed', action_count: 5, field_count: 3, created_at: '2026-07-30T02:00:00.000Z', replay_result: withLongContent ? longToken : 'Target match failed' },
      { id: 'done-entry', entry_no: 3, status: 'done', start_url: 'https://example.test/done', action_count: 6, field_count: 4, created_at: '2026-07-30T03:00:00.000Z', replay_result: 'Replayed and verified' },
    ];
    const fields = [{ id: 'field-1', label: withLongContent ? longToken : 'Notes', value: { kind: 'text', value: 'Recorded note' } }];
    window.__bulkDeleteCalls = [];
    window.__profileCreates = [];
    window.__entryEdits = [];
    window.api = {
      getAppInfo: async () => ({ name: 'FlowReplay', version: 'test' }),
      listProfiles: async () => profiles,
      createProfile: async (name) => {
        window.__profileCreates.push(name);
        profiles.push({ id: 'new-profile', name, createdAt: Date.now() });
      },
      renameProfile: async () => null,
      deleteProfile: async () => null,
      getRoles: async () => ({ leaderId: 'recorder', followerId: 'target' }),
      setRoles: async (leaderId, followerId) => ({ leaderId, followerId }),
      getSettings: async () => ({}),
      setSettings: async () => ({}),
      copyText: async () => true,
      getDiagnostics: async (operation) => ({ code: 'CM-STATUS', operation, capture: { actionCount: 0, fieldCount: 0 } }),
      getLastDiagnostic: async () => withLongContent ? {
        code: `CM-${longToken}`, operation: 'replay:next', message: longToken,
      } : null,
      getStatus: async () => ({ mode: 'idle', recorderOpen: false, targetOpen: false, recording: false, replaying: false, actionCount: 0 }),
      openRecorder: async () => ({}),
      startRecording: async () => ({}),
      saveRecording: async () => null,
      cancelRecording: async () => ({}),
      openTarget: async () => ({}),
      closeTarget: async () => ({}),
      listEntries: async () => entries.map((entry) => ({ ...entry })),
      getEntry: async (id) => {
        const entry = entries.find((item) => item.id === id);
        return entry && { ...entry, steps: [{ fields }] };
      },
      updateEntryField: async (id, value) => window.__entryEdits.push({ id, value }),
      deleteEntry: async (id) => { entries = entries.filter((entry) => entry.id !== id); },
      deleteEntriesByStatus: async (status) => {
        window.__bulkDeleteCalls.push(status);
        const before = entries.length;
        entries = entries.filter((entry) => entry.status !== status);
        return { ok: true, status, deleted: before - entries.length };
      },
      retryEntry: async () => null,
      replayNext: async () => ({}),
      replayAll: async () => ({ results: [] }),
      stopReplay: async () => ({}),
      onStatus: () => {},
      onLog: (fn) => { if (withLongContent) fn({ level: 'warn', text: longToken }); },
      onOperationError: () => {},
    };
  }, stress);
  await page.goto(rendererUrl);
  await page.waitForFunction(() => document.querySelectorAll('#entryBody tr[data-id]').length === 3);
}

test('Saved entries can be filtered by keyboard or click and bulk deletion requires confirmation', async (t) => {
  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await seedDashboard(page);
  assert.equal(await page.evaluate(() => window.__lastError || null), null, 'renderer must initialize without a runtime error');
  await assertFilterCounts(page, { all: 3, pending: 1, failed: 1, done: 1 });

  await page.locator('#filterAll').press('ArrowRight');
  assert.equal(await page.locator('#filterPending').getAttribute('aria-selected'), 'true');
  await selectEntryFilter(page, 'pending', ['pending-entry']);
  await selectEntryFilter(page, 'done', ['done-entry']);
  await selectEntryFilter(page, 'failed', ['failed-entry']);
  assert.equal(await page.locator('#deleteFilteredBtn').isEnabled(), true);

  await page.locator('#deleteFilteredBtn').click();
  await page.locator('#confirmDialog').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('#confirmDialog').waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.__bulkDeleteCalls), []);
  await page.locator('#deleteFilteredBtn').click();
  await page.locator('#confirmDelete').click();
  await page.waitForFunction(() => window.__bulkDeleteCalls.length === 1);
  assert.deepEqual(await page.evaluate(() => window.__bulkDeleteCalls), ['failed']);
  await page.waitForFunction(() => document.querySelector('#filterFailedCount').textContent.trim() === '0');
  await assertFilterCounts(page, { all: 2, pending: 1, failed: 0, done: 1 });
  assert.equal(await page.locator('#entryBody tr[data-id]').count(), 0);
  assert.equal(await page.locator('#deleteFilteredBtn').isDisabled(), true);
});

test('Touch navigation and dialogs fit long dashboard content at phone, tablet, and desktop widths', async (t) => {
  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const page = await browser.newPage({ viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true });
  await seedDashboard(page, true);

  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await assertNoOverflow(page, width, ['.workspace', '.profile-panel', '.diagnostic-panel', '.entries-table', '.profiles-card', '.log']);
  }

  await page.setViewportSize({ width: 320, height: 700 });
  for (const [label, selector] of [['Entries', '#entries'], ['Activity', '#activity'], ['Profiles', '#profiles']]) {
    const link = page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: label });
    await link.tap();
    await page.waitForFunction((hash) => {
      const active = document.querySelector('#workspaceNav [aria-current="location"]');
      return window.location.hash === hash && active?.hash === hash;
    }, selector);
    const card = await page.locator(selector).boundingBox();
    const nav = await page.locator('.sidebar').boundingBox();
    const titleBar = await page.locator('.topbar').boundingBox();
    assert.equal(nav.y, titleBar.y + titleBar.height, 'navigation should remain below the title bar while scrolling');
    assert.ok(card.y >= nav.y + nav.height && card.y < 700, `the ${label} section should be visible below navigation`);
  }

  await page.locator('#addProfileBtn').tap();
  await page.locator('#modalBackdrop').waitFor();
  await assertNoOverflow(page, 320, ['#modalBackdrop']);
  await page.locator('#modalInput').fill('Review profile');
  await page.locator('#modalInput').press('Enter');
  await page.waitForFunction(() => document.querySelector('#profileList').textContent.includes('Review profile'));
  assert.deepEqual(await page.evaluate(() => window.__profileCreates), ['Review profile']);

  const viewButton = page.getByRole('button', { name: 'View or edit entry 1' });
  await viewButton.tap();
  await page.locator('#entryModalBackdrop').waitFor();
  await assertNoOverflow(page, 320, ['#entryModalBackdrop', '#entryEditor', '.edit-field']);
  await page.locator('[data-field-id="field-1"]').fill('Revised note');
  await page.locator('#entryEditSave').tap();
  await page.locator('#entryModalBackdrop').waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.__entryEdits), [{ id: 'field-1', value: { kind: 'text', value: 'Revised note' } }]);
  assert.equal(await page.evaluate(() => window.__lastError || null), null);
});

async function assertNoOverflow(page, width, selectors) {
  const checks = await page.evaluate((elements) => ({
    viewport: document.documentElement.clientWidth,
    document: document.documentElement.scrollWidth,
    overflowing: elements.flatMap((selector) => [...document.querySelectorAll(selector)]
      .filter((item) => item.scrollWidth > item.clientWidth + 1)
      .map((item) => `${selector} +${item.scrollWidth - item.clientWidth}px`)),
  }), selectors);
  assert.equal(checks.viewport, width);
  assert.ok(checks.document <= width + 1, `document overflow at ${width}px`);
  assert.deepEqual(checks.overflowing, [], `content overflow at ${width}px`);
}

async function assertFilterCounts(page, expected) {
  const actual = await page.evaluate(() => ({
    all: Number(document.querySelector('#filterAllCount').textContent),
    pending: Number(document.querySelector('#filterPendingCount').textContent),
    failed: Number(document.querySelector('#filterFailedCount').textContent),
    done: Number(document.querySelector('#filterDoneCount').textContent),
  }));
  assert.deepEqual(actual, expected);
}

async function selectEntryFilter(page, status, expectedIds) {
  await page.locator(`#entryFilters [data-filter="${status}"]`).click();
  await page.waitForFunction((selectedStatus) => {
    const selected = document.querySelector(`#entryFilters [data-filter="${selectedStatus}"]`);
    return selected && selected.getAttribute('aria-selected') === 'true';
  }, status);
  const ids = await page.locator('#entryBody tr[data-id]').evaluateAll((rows) => rows.map((row) => row.dataset.id));
  assert.deepEqual(ids, expectedIds);
}
