'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EntryStore } = require('../src/main/entry-store');
const { MirrorEngine } = require('../src/main/mirror-engine');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cm-post-mirror-'));
}

function sampleRecord(label) {
  return {
    template_key: 'template-one',
    template_name: label || 'Fixture Form',
    start_url: 'https://example.test/form/start',
    steps: [
      {
        url: 'https://example.test/form/start',
        title: 'Fixture Form',
        formSignature: 'sig-start',
        nextAction: { kind: 'click', selectors: ['button[name="next"]'], text: 'Next' },
        fields: [
          {
            fieldKey: 'name',
            label: 'Full name',
            name: 'full_name',
            type: 'text',
            tag: 'input',
            selectors: ['input[name="full_name"]'],
            value: { kind: 'text', value: 'Alice Example' },
            required: true,
            disabled: false,
            metadata: {},
          },
          {
            fieldKey: 'agree',
            label: 'Agree',
            name: 'agree',
            type: 'checkbox',
            tag: 'input',
            selectors: ['input[name="agree"]'],
            value: { kind: 'checked', checked: true, value: 'yes' },
            required: false,
            disabled: false,
            metadata: {},
          },
        ],
      },
      {
        url: 'https://example.test/form/review',
        title: 'Fixture Review',
        formSignature: 'sig-review',
        nextAction: null,
        fields: [
          {
            fieldKey: 'score',
            label: 'Score',
            name: 'score',
            type: 'number',
            tag: 'input',
            selectors: ['input[name="score"]'],
            value: { kind: 'text', value: '42' },
            required: false,
            disabled: false,
            metadata: {},
          },
        ],
      },
    ],
    events: [
      { stepIndex: 0, event: { kind: 'text-op', selectors: ['input[name="full_name"]'] } },
      { stepIndex: 0, event: { kind: 'click', selectors: ['button[name="next"]'] } },
    ],
  };
}

test('entry numbering and datetime fields persist', () => {
  const store = new EntryStore(tempDir());
  const first = store.createEntry(sampleRecord('First Form'));
  const second = store.createEntry(sampleRecord('Second Form'));

  assert.equal(first.entry_no, 1);
  assert.equal(second.entry_no, 2);
  assert.equal(first.status, 'pending');
  assert.match(first.created_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(first.step_count, 2);
  assert.equal(first.field_count, 3);

  const list = store.listEntries();
  assert.deepEqual(list.map((e) => e.entry_no), [1, 2]);
  assert.equal(list[0].step_count, 2);
  assert.equal(list[0].field_count, 3);
});

test('entry details include steps, fields, and event audit', () => {
  const store = new EntryStore(tempDir());
  const entry = store.createEntry(sampleRecord());
  const full = store.getEntry(entry.id);

  assert.equal(full.steps.length, 2);
  assert.equal(full.steps[0].fields.length, 2);
  assert.equal(full.events.length, 2);
  assert.equal(full.steps[0].next_action.kind, 'click');
});

test('field edits persist and reset entry to pending', () => {
  const store = new EntryStore(tempDir());
  const entry = store.createEntry(sampleRecord());
  store.markEntryStatus(entry.id, 'failed', 'old mismatch');
  const field = store.getEntry(entry.id).steps[0].fields[0];

  const updated = store.updateField(field.id, { kind: 'text', value: 'Bob Example' });
  const changed = updated.steps[0].fields[0];

  assert.equal(updated.edited, true);
  assert.equal(updated.status, 'pending');
  assert.equal(updated.replay_result, null);
  assert.equal(changed.value.value, 'Bob Example');
});

test('failed entries can be returned to the pending queue', () => {
  const store = new EntryStore(tempDir());
  const entry = store.createEntry(sampleRecord());
  store.markEntryStatus(entry.id, 'failed', 'old mismatch');
  const retried = store.retryEntry(entry.id);
  assert.equal(retried.status, 'pending');
  assert.equal(retried.replay_result, null);
});

test('bulk deletion removes only the selected status group', () => {
  const store = new EntryStore(tempDir());
  const pending = store.createEntry(sampleRecord('Pending'));
  const failed = store.createEntry(sampleRecord('Failed'));
  const done = store.createEntry(sampleRecord('Done'));
  store.markEntryStatus(failed.id, 'failed', 'synthetic mismatch');
  store.markEntryStatus(done.id, 'done', 'complete');

  const result = store.deleteEntriesByStatus('failed');
  assert.equal(result.deleted, 1);
  assert.deepEqual(store.listEntries().map((entry) => entry.id), [pending.id, done.id]);
  assert.throws(() => store.deleteEntriesByStatus('all'), /pending, failed, or done/);
});

test('an interrupted replay is recovered as a visible failure on next launch', () => {
  const dir = tempDir();
  const firstStore = new EntryStore(dir);
  const entry = firstStore.createEntry(sampleRecord());
  firstStore.markEntryStatus(entry.id, 'replaying', 'Replay started');
  firstStore.createReplayRun(entry.id, 'running');

  const reopenedStore = new EntryStore(dir);
  const recovered = reopenedStore.getEntry(entry.id);
  assert.equal(recovered.status, 'failed');
  assert.match(recovered.replay_result, /interrupted/i);
});

test('nextPendingEntry uses global entry order', () => {
  const store = new EntryStore(tempDir());
  const first = store.createEntry(sampleRecord('First'));
  const second = store.createEntry(sampleRecord('Second'));

  assert.equal(store.nextPendingEntry().id, first.id);
  store.markEntryStatus(first.id, 'done', 'ok');
  assert.equal(store.nextPendingEntry().id, second.id);
});

test('recording requires an opened recorder window', async () => {
  const engine = new MirrorEngine();

  await assert.rejects(
    () => engine.startRecording(),
    /Open Recorder Chrome first/
  );
  assert.equal(engine.status().mode, 'idle');
});

test('entry replay requires an opened target window', async () => {
  const engine = new MirrorEngine({
    entryStore: {
      kind: 'test',
      nextPendingEntry: () => ({ id: 'entry-one', entry_no: 1 }),
    },
  });

  await assert.rejects(
    () => engine.replayNext({ followerProfile: { dir: tempDir() } }),
    /Open Entry Target Chrome first/
  );
  assert.equal(engine.status().mode, 'idle');
});

test('Entry Next clears an earlier stop request before replaying', async () => {
  const entry = {
    id: 'entry-after-stop',
    entry_no: 1,
    start_url: 'https://example.test/form',
    steps: [],
  };
  const statuses = [];
  const engine = new MirrorEngine({
    entryStore: {
      kind: 'test',
      nextPendingEntry: () => entry,
      markEntryStatus: (_id, status) => statuses.push(status),
      createReplayRun: () => ({ id: 'run-after-stop' }),
      finishReplayRun: () => {},
      getEntry: () => entry,
    },
  });
  engine.targetCtx = {};
  engine.targetPage = { isClosed: () => false, url: () => 'https://example.test/form?target=two' };
  engine.replayStopping = true;

  await engine.replayNext({ followerProfile: { dir: 'unused' } });
  assert.deepEqual(statuses, ['replaying', 'done']);
});

test('same-address dynamic form steps are preserved after a transition', () => {
  const engine = new MirrorEngine();
  engine.mode = 'recording';
  engine.recording = { steps: [], events: [] };
  const snapshot = {
    url: 'https://example.test/form',
    title: 'Dynamic form',
    formSignature: 'same-signature',
    templateKey: 'dynamic-form',
    fields: [{ fieldKey: 'value', value: { kind: 'text', value: 'first' } }],
  };

  engine._recordSnapshot(snapshot, { kind: 'click', selectors: ['button.next'] });
  engine._recordSnapshot({
    ...snapshot,
    fields: [{ fieldKey: 'value', value: { kind: 'text', value: 'second' } }],
  }, { kind: 'click', selectors: ['button.next'] });

  assert.equal(engine.recording.steps.length, 2);
  assert.equal(engine.recording.steps[0].fields[0].value.value, 'first');
  assert.equal(engine.recording.steps[1].fields[0].value.value, 'second');
});

test('distinct transitions are preserved even when field state is identical', async () => {
  let savedRecord = null;
  const engine = new MirrorEngine({
    entryStore: {
      kind: 'test',
      createEntry: (record) => {
        savedRecord = record;
        return { entry_no: 1, step_count: record.steps.length };
      },
    },
  });
  const snapshot = {
    url: 'https://example.test/form',
    title: 'Form',
    formSignature: 'same',
    templateKey: 'form',
    templateName: 'Form',
    fields: [{ fieldKey: 'tin', value: { kind: 'text', value: '123' } }],
  };
  engine.mode = 'recording';
  engine.recording = { steps: [], events: [], baseline: null };
  engine._recordSnapshot(snapshot, { kind: 'click', selectors: ['#first'] });
  engine._recordSnapshot(snapshot, { kind: 'click', selectors: ['#second'] });

  await engine.saveRecording();
  assert.equal(savedRecord.steps.length, 2);
  assert.deepEqual(savedRecord.steps.map((step) => step.nextAction.selectors[0]), ['#first', '#second']);
});

test('target selection ignores auxiliary reCAPTCHA pages', () => {
  const sitePage = { isClosed: () => false, url: () => 'https://example.test/form' };
  const captchaPage = { isClosed: () => false, url: () => 'https://www.google.com/recaptcha/api2/anchor' };
  const engine = new MirrorEngine();
  engine.targetCtx = { pages: () => [sitePage, captchaPage] };
  engine.targetPage = captchaPage;

  assert.equal(engine._selectTargetPage('https://example.test/start'), sitePage);
  assert.equal(engine.status().targetUrl, 'https://example.test/form');
});

test('recorder selection ignores auxiliary reCAPTCHA pages', () => {
  const sitePage = { isClosed: () => false, url: () => 'https://example.test/form' };
  const captchaPage = { isClosed: () => false, url: () => 'https://www.google.com/recaptcha/api2/anchor' };
  const engine = new MirrorEngine();
  engine.recorderCtx = { pages: () => [sitePage, captchaPage] };
  engine.recorderPage = captchaPage;

  assert.equal(engine._selectRecorderPage('https://example.test/start'), sitePage);
  assert.equal(engine.status().recorderUrl, 'https://example.test/form');
});

test('status reads do not switch a recorder to a same-origin background tab', () => {
  const formPage = { isClosed: () => false, url: () => 'https://example.test/form' };
  const backgroundPage = { isClosed: () => false, url: () => 'https://example.test/dashboard' };
  const engine = new MirrorEngine();
  engine.recorderCtx = { pages: () => [formPage, backgroundPage] };
  engine.recorderPage = formPage;

  assert.equal(engine.status().recorderUrl, 'https://example.test/form');
  assert.equal(engine.recorderPage, formPage);
});

test('a legitimate site URL containing captcha text is not treated as an auxiliary page', () => {
  const formPage = { isClosed: () => false, url: () => 'https://example.test/forms/captcha-declaration' };
  const providerPage = { isClosed: () => false, url: () => 'https://www.google.com/recaptcha/api2/anchor' };
  const engine = new MirrorEngine();
  engine.recorderCtx = { pages: () => [formPage, providerPage] };
  engine.recorderPage = formPage;

  assert.equal(engine._selectRecorderPage(), formPage);
});

test('custom dropdown option clicks are not recorded as page transitions', () => {
  const engine = new MirrorEngine();
  engine.mode = 'recording';
  engine.recording = { steps: [], events: [] };
  engine._onRecordEvent(null, JSON.stringify({
    kind: 'click',
    tag: 'button',
    role: 'option',
    text: 'Dhaka',
    selectors: ['[role="option"]'],
    snapshot: {
      url: 'https://example.test/form',
      title: 'Form',
      formSignature: 'dropdown-step',
      templateKey: 'form',
      fields: [{
        fieldKey: 'office',
        label: 'Office',
        tag: 'button',
        type: 'button',
        selectors: ['[role="combobox"]'],
        value: { kind: 'custom-select', value: 'Dhaka' },
        metadata: { touched: true },
      }],
    },
  }), null);

  assert.equal(engine.recording.steps.length, 0);
  assert.equal(engine.recording.events.length, 1);
});

test('target start preflight automatically opens the exact recorded start URL', async () => {
  const navigations = [];
  let current = 'data:text/html,target-ready';
  const page = {
    url: () => current,
    goto: async (url, options) => {
      navigations.push({ url, options });
      current = url;
    },
  };
  const engine = new MirrorEngine();
  await engine._prepareEntryStart(page, {
    entry_no: 1,
    start_url: 'https://example.test/form/start?sourceSession=one#begin',
  });

  assert.equal(navigations.length, 1);
  assert.equal(navigations[0].url, 'https://example.test/form/start?sourceSession=one#begin');
  assert.equal(navigations[0].options.waitUntil, 'domcontentloaded');
});

test('target start preflight accepts a same-origin redirect after automatic navigation', async () => {
  const engine = new MirrorEngine();
  let current = 'https://other-example.test/dashboard';
  const page = {
    url: () => current,
    goto: async () => { current = 'https://example.test/form/start?targetSession=two'; },
  };
  await engine._prepareEntryStart(page, {
    entry_no: 1,
    start_url: 'https://example.test/form/start?sourceSession=one',
  });
});

test('Run All prepares every entry from its own recorded start URL', async () => {
  const queue = [
    { id: 'one', entry_no: 1, start_url: 'https://example.test/form-a' },
    { id: 'two', entry_no: 2, start_url: 'https://example.test/form-b' },
  ];
  const seen = [];
  const engine = new MirrorEngine({
    entryStore: { nextPendingEntry: () => queue[0] || null },
  });
  engine.targetCtx = {};
  engine.targetPage = { isClosed: () => false, url: () => 'data:text/html,target-ready' };
  engine._replayEntry = async (entry, options) => {
    seen.push({ startUrl: entry.start_url, returnToUrl: options.returnToUrl });
    queue.shift();
  };

  const result = await engine.replayAll({ followerProfile: { dir: tempDir() } });

  assert.deepEqual(seen, [
    { startUrl: 'https://example.test/form-a', returnToUrl: undefined },
    { startUrl: 'https://example.test/form-b', returnToUrl: undefined },
  ]);
  assert.equal(result.results.length, 2);
});

test('Run All isolates one failed entry and continues the remaining global queue', async () => {
  const queue = [
    { id: 'failed-one', entry_no: 1, start_url: 'https://example.test/form-a' },
    { id: 'done-two', entry_no: 2, start_url: 'https://example.test/form-b' },
    { id: 'done-three', entry_no: 3, start_url: 'https://example.test/form-c' },
  ];
  const attempted = [];
  const engine = new MirrorEngine({
    entryStore: { nextPendingEntry: () => queue[0] || null },
  });
  engine.targetCtx = {};
  engine.targetPage = { isClosed: () => false, url: () => 'data:text/html,target-ready' };
  engine._replayEntry = async (entry) => {
    attempted.push(entry.entry_no);
    queue.shift();
    if (entry.id === 'failed-one') throw new Error('synthetic mismatch');
  };

  const result = await engine.replayAll({ followerProfile: { dir: tempDir() } });
  assert.deepEqual(attempted, [1, 2, 3]);
  assert.deepEqual(result.results.map((item) => item.ok), [false, true, true]);
});
