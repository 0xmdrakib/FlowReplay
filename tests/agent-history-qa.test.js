'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { MirrorEngine, buildActionHistory, applySavedFieldOverrides } = require('../src/main/mirror-engine');

const row = (kind, props = {}) => ({ event: { kind, ...props } });
const kinds = (history) => history.map((item) => item.event.kind);
const targets = (history) => history.map((item) => item.event.selectors && item.event.selectors[0]);

test('raw ordering uses timestamp, capture sequence, and source order', () => {
  const history = buildActionHistory([
    row('click', { selectors: ['#third'], ts: 30, captureSequence: 1 }),
    row('input', { selectors: ['#second'], value: 'B', ts: 20, captureSequence: 2 }),
    row('input', { selectors: ['#first'], value: 'A', ts: 20, captureSequence: 1 }),
    row('key', { selectors: ['#fourth'], key: 'Tab', ts: 30, captureSequence: 2 }),
  ]);

  assert.deepEqual(targets(history), ['#first', '#second', '#third', '#fourth']);
  assert.deepEqual(history.map((item) => item.event.historyIndex), [0, 1, 2, 3]);
  assert.ok(history.every((item) => item.event.historyVersion === 1));
});

test('canonical ordering uses historyIndex even when timestamps disagree', () => {
  const canonical = (kind, historyIndex, ts) => row(kind, { historyVersion: 1, historyIndex, ts });
  const history = buildActionHistory([
    canonical('key', 2, 1),
    canonical('input', 0, 999),
    canonical('click', 1, 500),
  ]);

  assert.deepEqual(kinds(history), ['input', 'click', 'key']);
});

test('legacy clipboard shortcut keys are removed while destination paste data remains', () => {
  const history = buildActionHistory([
    row('key', { key: 'C', ctrl: true, tag: 'body', selectors: ['body'], ts: 1 }),
    row('key', { key: 'V', ctrl: true, tag: 'input', selectors: ['#target'], ts: 2 }),
    row('text-op', {
      tag: 'input', type: 'text', name: 'target', selectors: ['#target'],
      inputType: 'insertFromPaste', valueBefore: '', value: 'synthetic-pasted-state', ts: 3,
    }),
  ]);
  assert.deepEqual(history.map((item) => item.event.kind), ['text-op']);
  assert.equal(history[0].event.inputType, 'insertFromPaste');
});

test('same-document history order beats asynchronous binding arrival order', () => {
  const documentUrl = 'https://example.test/form';
  const frame = { main: true, path: 'main' };
  const outcome = { focusAfter: { tag: 'input', ariaLabel: 'Next' } };
  const history = buildActionHistory([
    row('key', { key: 'ArrowDown', historyToken: 'key-1', historyOrder: 1, captureSequence: 1, ts: 100, documentUrl, frame }),
    row('key', { key: 'Enter', historyToken: 'key-2', historyOrder: 3, captureSequence: 2, ts: 100, documentUrl, frame }),
    row('checkpoint', { sourceToken: 'key-1', keyOutcome: outcome, historyOrder: 2, captureSequence: 3, ts: 100, documentUrl, frame }),
  ]);

  assert.deepEqual(history.map((item) => item.event.key), ['ArrowDown', 'Enter']);
  assert.deepEqual(history[0].event.keyOutcome, outcome);
});

test('new-document events cannot precede the navigation that created their document', () => {
  const start = 'https://example.test/start';
  const review = 'https://example.test/review';
  const history = buildActionHistory([
    row('click', { selectors: ['#review'], documentUrl: start, ts: 100, captureSequence: 10 }),
    row('nav', { fromUrl: start, href: review, documentUrl: review, ts: 103, captureSequence: 11, frame: { main: true, path: 'main' } }),
    row('scroll', { selectors: ['html'], documentUrl: review, ts: 99, captureSequence: 12, frame: { main: true, path: 'main' } }),
  ]);

  assert.deepEqual(kinds(history), ['click', 'nav', 'scroll']);
});

test('nested click representations collapse to the semantic control', () => {
  const history = buildActionHistory([
    row('click', {
      tag: 'label', selectors: ['label[for="agree"]'], historyToken: 'same-click', ts: 100,
    }),
    row('click', {
      tag: 'input', type: 'checkbox', role: 'checkbox', id: 'agree',
      selectors: ['#agree'], historyToken: 'same-click', ts: 100,
    }),
  ]);

  assert.equal(history.length, 1);
  assert.equal(history[0].event.role, 'checkbox');
  assert.equal(history[0].event.selectors[0], '#agree');
});

test('distinct clicks with one timestamp remain distinct actions', () => {
  const history = buildActionHistory([
    row('click', { tag: 'button', id: 'first', selectors: ['#first'], historyToken: 'click-1', ts: 100 }),
    row('click', { tag: 'button', id: 'second', selectors: ['#second'], historyToken: 'click-2', ts: 100 }),
  ]);

  assert.deepEqual(targets(history), ['#first', '#second']);
});

test('distinct scroll positions remain ordered actions while exact duplicates collapse', () => {
  const frame = { main: true, path: 'main' };
  const history = buildActionHistory([
    row('scroll', { x: 0, y: 200, frame, ts: 100, captureSequence: 1 }),
    row('scroll', { x: 0, y: 200, frame, ts: 150, captureSequence: 2 }),
    row('scroll', { x: 0, y: 700, frame, ts: 400, captureSequence: 3 }),
  ]);

  assert.deepEqual(history.map((item) => item.event.y), [200, 700]);
  assert.deepEqual(history.map((item) => item.event.historyIndex), [0, 1]);
});

test('user actions preserve every navigation in a multi-link workflow', () => {
  const frame = { main: true, path: 'main' };
  const history = buildActionHistory([
    row('click', { selectors: ['#continue'], ts: 100 }),
    row('nav', { fromUrl: 'https://example.test/start', href: 'https://example.test/page-two?session=one', frame, ts: 110 }),
    row('click', { selectors: ['#option'], ts: 200 }),
    row('nav', { fromUrl: 'https://example.test/page-two?session=one', href: 'https://example.test/page-three/token-2', frame, ts: 210 }),
    row('click', { selectors: ['#submit'], ts: 300 }),
    row('nav', { fromUrl: 'https://example.test/page-three/token-2', href: 'https://result.example.test/complete?id=3', frame, ts: 310 }),
  ]);

  assert.deepEqual(kinds(history), ['click', 'nav', 'click', 'nav', 'click', 'nav']);
  assert.deepEqual(history.filter((item) => item.event.kind === 'nav').map((item) => item.event.href), [
    'https://example.test/page-two?session=one',
    'https://example.test/page-three/token-2',
    'https://result.example.test/complete?id=3',
  ]);
});

test('checkpoint attaches by token and is not a standalone action', () => {
  const field = {
    fieldKey: 'agree', selectors: ['#agree'],
    value: { kind: 'checked', checked: true, value: 'yes' },
    metadata: { role: 'checkbox', frame: { main: true, path: 'main' } },
  };
  const history = buildActionHistory([
    row('checkpoint', { sourceToken: 'choice-1', field, ts: 20 }),
    row('click', { role: 'checkbox', selectors: ['#agree'], historyToken: 'choice-1', ts: 10 }),
    row('click', { selectors: ['#next'], historyToken: 'next-1', ts: 30 }),
  ]);

  assert.deepEqual(kinds(history), ['click', 'click']);
  assert.deepEqual(history[0].event.checkpointField, field);
  assert.equal(history[1].event.checkpointField, undefined);
});

test('key field and focus outcome checkpoints merge into one ordered action', () => {
  const field = {
    fieldKey: 'office', selectors: ['#office'],
    value: { kind: 'custom-select', value: 'Dhaka' },
    metadata: { role: 'combobox', frame: { main: true, path: 'main' } },
  };
  const keyOutcome = {
    focusAfter: { tag: 'input', ariaLabel: 'TIN', documentFocus: false },
    focusChanged: true,
    uiBefore: { popupCount: 1 },
    uiAfter: { popupCount: 0 },
  };
  const history = buildActionHistory([
    row('key', { key: 'Enter', historyToken: 'key-1', selectors: ['#office'], ts: 10 }),
    row('checkpoint', { sourceToken: 'key-1', field, ts: 20 }),
    row('checkpoint', { sourceToken: 'key-1', keyOutcome, ts: 30 }),
  ]);

  assert.equal(history.length, 1);
  assert.deepEqual(history[0].event.checkpointField, field);
  assert.deepEqual(history[0].event.keyOutcome, keyOutcome);
});

test('a delayed checkpoint cannot steal state from a later user action', () => {
  const lateField = {
    fieldKey: 'office', selectors: ['#office'], value: { kind: 'custom-select', value: 'Dhaka' },
  };
  const history = buildActionHistory([
    row('click', { historyToken: 'open-1', selectors: ['#office'], ts: 10, captureSequence: 1 }),
    row('key', { historyToken: 'arrow-1', key: 'ArrowDown', selectors: ['#office'], ts: 20, captureSequence: 2 }),
    row('checkpoint', { sourceToken: 'open-1', field: lateField, ts: 30, captureSequence: 3 }),
  ]);

  assert.equal(history[0].event.checkpointField, undefined);
  assert.equal(history[1].event.key, 'ArrowDown');
});

test('edited saved value overrides only the final matching history action', () => {
  const capturedField = {
    tag: 'input', type: 'text', name: 'tin', selectors: ['[name="tin"]'],
    value: { kind: 'text', value: '12' }, metadata: { frame: { main: true, path: 'main' } },
  };
  const history = buildActionHistory([
    row('text-op', { name: 'tin', selectors: ['[name="tin"]'], valueBefore: '', value: '1', field: { ...capturedField, value: { kind: 'text', value: '1' } }, ts: 10 }),
    row('click', { tag: 'button', role: 'button', selectors: ['#validate-tin'], ariaLabel: 'Validate TIN', ts: 15 }),
    row('text-op', { name: 'tin', selectors: ['[name="tin"]'], valueBefore: '1', value: '12', field: capturedField, ts: 20 }),
  ]);
  const overlaid = applySavedFieldOverrides(history, [{ fields: [{
    ...capturedField,
    value: { kind: 'text', value: '99' },
  }] }]);

  assert.equal(overlaid[0].event.value, '1');
  assert.equal(overlaid[0].event.field.value.value, '1');
  assert.equal(overlaid[1].event.kind, 'click');
  assert.equal(overlaid[2].event.value, '99');
  assert.equal(overlaid[2].event.field.value.value, '99');
  assert.equal(history[2].event.value, '12', 'raw audit history stays unchanged');
});
test('navigation dedupe removes no-op and repeated main-frame barriers', () => {
  const main = { main: true, path: 'main' };
  const history = buildActionHistory([
    row('nav', { fromUrl: 'https://example.test/start', href: 'https://example.test/start', frame: main, ts: 10 }),
    row('nav', { fromUrl: 'https://example.test/start', href: 'https://example.test/review', frame: main, ts: 20 }),
    row('nav', { fromUrl: 'https://example.test/start', href: 'https://example.test/review', frame: main, ts: 21 }),
  ]);

  assert.equal(history.length, 1);
  assert.equal(history[0].event.href, 'https://example.test/review');
});

test('same-destination navigation from different frames stays distinct', () => {
  const destination = 'https://example.test/review';
  const history = buildActionHistory([
    row('nav', {
      fromUrl: 'https://example.test/start', href: destination,
      frame: { main: true, path: 'main' }, ts: 20,
    }),
    row('nav', {
      fromUrl: 'https://example.test/frame-start', href: destination,
      frame: { main: false, path: 'iframe[name="embedded"]' }, ts: 21,
    }),
  ]);

  assert.equal(history.length, 2);
  assert.deepEqual(history.map((item) => item.event.frame.main), [true, false]);
});

test('frame navigation verification observes the recorded child frame, not the main URL', async () => {
  const main = {
    url: () => 'https://example.test/start?target=1',
    parentFrame: () => null,
    childFrames: () => [child],
    name: () => '',
  };
  const child = {
    url: () => 'https://example.test/review?session=target',
    parentFrame: () => main,
    childFrames: () => [],
    name: () => 'embedded',
  };
  const page = {
    url: main.url,
    mainFrame: () => main,
    frames: () => [main, child],
    waitForLoadState: async () => {},
  };
  const engine = new MirrorEngine();

  await engine._waitForHistoryNavigation(page, {
    kind: 'nav',
    fromUrl: 'https://example.test/frame-start?source=1',
    href: 'https://example.test/review?session=source',
    frame: { main: false, path: '0', name: 'embedded', url: 'https://example.test/frame-start?source=1' },
  }, page.url(), 4);
});
test('submit consequences dedupe after click and Enter but standalone submit remains', () => {
  const clickSubmit = buildActionHistory([
    row('click', { tag: 'button', isSubmit: true, selectors: ['#submit'], ts: 10 }),
    row('submit', { tag: 'button', selectors: ['#submit'], ts: 11 }),
  ]);
  const enterSubmit = buildActionHistory([
    row('key', { tag: 'input', key: 'Enter', selectors: ['#name'], ts: 20 }),
    row('submit', { tag: 'form', selectors: ['#form'], ts: 21 }),
  ]);
  const standaloneSubmit = buildActionHistory([
    row('submit', { tag: 'form', selectors: ['#form'], ts: 30 }),
  ]);

  assert.deepEqual(kinds(clickSubmit), ['click']);
  assert.deepEqual(kinds(enterSubmit), ['key']);
  assert.deepEqual(kinds(standaloneSubmit), ['submit']);
});

test('click-only recording saves without snapshots or fields', async () => {
  let savedRecord;
  const engine = new MirrorEngine({
    entryStore: {
      kind: 'agent-history-qa',
      createEntry(record) {
        savedRecord = record;
        return { id: 'click-only', entry_no: 1, step_count: record.steps.length, field_count: 0 };
      },
    },
  });
  engine.mode = 'recording';
  engine.recording = {
    startUrl: 'https://example.test/counter',
    baseline: { title: 'Counter' },
    steps: [],
    events: [row('click', { tag: 'button', id: 'increment', selectors: ['#increment'], ts: 10 })],
  };
  engine._captureActiveSnapshot = async () => null;
  engine._finalizeJournalStep = () => false;
  engine._setRecorderCapture = async () => {};

  const saved = await engine.saveRecording();

  assert.equal(saved.id, 'click-only');
  assert.equal(savedRecord.steps.length, 1);
  assert.equal(savedRecord.steps[0].fields.length, 0);
  assert.deepEqual(kinds(savedRecord.events), ['click']);
  assert.equal(savedRecord.start_url, 'https://example.test/counter');
});
