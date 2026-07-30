'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright-core');
const installMirrorCapture = require('../src/main/capture-script');
const { capturePageSnapshot } = require('../src/main/capture-script');
const { MirrorEngine, buildActionHistory } = require('../src/main/mirror-engine');

const historyFixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'history-mode-form.html'), 'utf8');

async function launchChromeOrSkip(t) {
  try {
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    t.after(() => browser.close());
    return browser;
  } catch (error) {
    t.skip('Chrome unavailable: ' + error.message);
    return null;
  }
}

async function wireRecorder(engine, context, page) {
  await context.exposeBinding('__mirrorEmit', (source, data) => {
    engine._onRecordEvent(source.page, data, source.frame);
  });
  await context.addInitScript('window.__mirrorSnapshotPage = ' + capturePageSnapshot.toString() + ';');
  await context.addInitScript(installMirrorCapture);
  engine.recorderCtx = context;
  engine.recorderPage = page;
  engine._trackRecorderPage(page);
}

function memoryStore() {
  let saved = null;
  let pending = null;
  const statuses = [];
  return {
    kind: 'history-test',
    statuses,
    createEntry(record) {
      saved = record;
      return {
        id: 'saved-history',
        entry_no: 1,
        step_count: record.steps.length,
        field_count: record.steps.reduce((sum, step) => sum + step.fields.length, 0),
      };
    },
    nextPendingEntry: () => pending,
    getEntry: () => pending,
    markEntryStatus(_id, status) {
      statuses.push(status);
    },
    createReplayRun: () => ({ id: 'history-run' }),
    finishReplayRun() {},
    get saved() {
      return saved;
    },
    setPending(entry) {
      pending = entry;
    },
  };
}

test('history normalization keeps user order and removes browser consequences', () => {
  const expectedField = {
    tag: 'div',
    type: 'checkbox',
    label: 'Agree',
    selectors: ['#agree'],
    value: { kind: 'checked', checked: true, value: 'yes' },
    metadata: { role: 'checkbox', frame: { main: true, path: 'main' } },
  };
  const rows = [
    { event: { kind: 'nav', href: 'https://example.test/complete', fromUrl: 'https://example.test/start', ts: 40 } },
    { event: { kind: 'click', tag: 'label', selectors: ['label[for="agree"]'], ts: 10, historyToken: 'choice' } },
    { event: { kind: 'click', tag: 'div', role: 'checkbox', selectors: ['#agree'], ts: 10, historyToken: 'choice' } },
    { event: { kind: 'checkpoint', sourceToken: 'choice', field: expectedField, ts: 11 } },
    { event: { kind: 'text-op', tag: 'input', selectors: ['#name'], valueBefore: '', value: 'A', ts: 20 } },
    { event: { kind: 'click', tag: 'button', isSubmit: true, selectors: ['#submit'], ts: 30 } },
    { event: { kind: 'submit', tag: 'button', selectors: ['#submit'], ts: 31 } },
  ];
  const history = buildActionHistory(rows);
  assert.deepEqual(history.map((row) => row.event.kind), ['click', 'text-op', 'click', 'nav']);
  assert.equal(history[0].event.role, 'checkbox');
  assert.deepEqual(history[0].event.checkpointField.value, expectedField.value);
  assert.ok(history.every((row, index) => row.event.historyVersion === 1 && row.event.historyIndex === index));
});

test('ordered history replays the workflow without using saved steps', async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(historyFixture);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const sourceContext = await browser.newContext();
  const targetContext = await browser.newContext();
  t.after(() => sourceContext.close());
  t.after(() => targetContext.close());

  const origin = 'http://127.0.0.1:' + server.address().port;
  const source = await sourceContext.newPage();
  const store = memoryStore();
  const recorder = new MirrorEngine({ entryStore: store });
  await wireRecorder(recorder, sourceContext, source);
  await source.goto(origin + '/start?profile=source');

  await recorder.startRecording();
  await source.locator('[name="person"]').pressSequentially('AB');
  await source.locator('[name="year"]').selectOption('2026');
  await source.locator('[name="agree"]').check();
  await source.getByRole('button', { name: 'Continue' }).click();
  await source.getByRole('combobox', { name: 'Office' }).click();
  await source.getByRole('option', { name: 'Dhaka' }).click();
  await source.locator('[name="notes"]').fill('History note');
  await source.getByRole('button', { name: 'Submit' }).click();
  await source.waitForURL('**/complete?receipt=*');
  await recorder.saveRecording();

  const actions = store.saved.events.map((row) => row.event || row);
  assert.ok(actions.length >= 8);
  assert.ok(actions.every((event, index) => event.historyVersion === 1 && event.historyIndex === index));
  assert.equal(actions.some((event) => event.kind === 'checkpoint'), false);
  assert.equal(actions.filter((event) => event.kind === 'submit').length, 0, 'submit consequence must not replay twice');

  store.setPending({
    id: 'history-entry',
    entry_no: 1,
    start_url: store.saved.start_url,
    events: store.saved.events,
    steps: [],
  });

  const target = await targetContext.newPage();
  await target.goto(origin + '/start?profile=target');
  const replay = new MirrorEngine({ entryStore: store });
  replay.targetCtx = targetContext;
  replay.targetPage = target;
  await replay.replayNext({ followerProfile: { dir: 'unused' } });

  assert.equal(await target.locator('#complete').isVisible(), true);
  assert.equal(await target.locator('[name="person"]').inputValue(), 'AB');
  assert.equal(await target.locator('[name="year"]').inputValue(), '2026');
  assert.equal(await target.locator('[name="agree"]').isChecked(), true);
  assert.equal(await target.locator('#office').getAttribute('aria-valuetext'), 'Dhaka');
  assert.equal(await target.locator('[name="notes"]').inputValue(), 'History note');
  assert.deepEqual(await target.evaluate(() => window.actionLog), [
    'name:A',
    'name:AB',
    'year:2026',
    'agree:true',
    'continue',
    'office:Dhaka',
    'notes:History note',
    'submit',
  ]);
  assert.ok(store.statuses.includes('done'));
});

test('a click-only interaction can be saved and replayed without form fields', async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Click only</title><button id="increment">Increment</button><output id="count">0</output><script>increment.onclick=()=>count.textContent=String(Number(count.textContent)+1)</script>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const sourceContext = await browser.newContext();
  const targetContext = await browser.newContext();
  t.after(() => sourceContext.close());
  t.after(() => targetContext.close());

  const url = 'http://127.0.0.1:' + server.address().port + '/click';
  const source = await sourceContext.newPage();
  const store = memoryStore();
  const recorder = new MirrorEngine({ entryStore: store });
  await wireRecorder(recorder, sourceContext, source);
  await source.goto(url);
  await recorder.startRecording();
  await source.locator('#increment').click();
  await recorder.saveRecording();

  assert.equal(store.saved.events.filter((row) => (row.event || row).kind === 'click').length, 1);
  store.setPending({
    id: 'click-entry',
    entry_no: 1,
    start_url: url,
    events: store.saved.events,
    steps: [],
  });

  const target = await targetContext.newPage();
  await target.goto(url);
  const replay = new MirrorEngine({ entryStore: store });
  replay.targetCtx = targetContext;
  replay.targetPage = target;
  await replay.replayNext({ followerProfile: { dir: 'unused' } });
  assert.equal(await target.locator('#count').textContent(), '1');
});
