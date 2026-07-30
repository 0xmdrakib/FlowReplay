'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EntryStore } = require('../src/main/entry-store');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cm-storage-regression-'));
}

function recordFixture(name = 'Storage Fixture') {
  return {
    template_key: 'storage-fixture',
    template_name: name,
    start_url: 'https://fixture.test/start',
    steps: [
      {
        url: 'https://fixture.test/start',
        title: 'Start',
        formSignature: 'fixture-start',
        nextAction: { kind: 'click', selectors: ['button[data-next]'] },
        fields: [
          {
            fieldKey: 'zero-value',
            label: 'Zero',
            name: 'zero',
            type: 'number',
            tag: 'input',
            selectors: ['input[name="zero"]'],
            value: 0,
            metadata: { touchOrder: 1 },
          },
          {
            fieldKey: 'false-value',
            label: 'Disabled choice',
            name: 'choice',
            type: 'checkbox',
            tag: 'input',
            selectors: ['input[name="choice"]'],
            value: false,
            metadata: { touchOrder: 2 },
          },
          {
            fieldKey: 'empty-value',
            label: 'Optional note',
            name: 'note',
            type: 'text',
            tag: 'input',
            selectors: ['input[name="note"]'],
            value: '',
            metadata: { touchOrder: 3 },
          },
        ],
      },
      {
        url: 'https://fixture.test/review',
        title: 'Review',
        formSignature: 'fixture-review',
        nextAction: null,
        fields: [
          {
            fieldKey: 'review-code',
            label: 'Review code',
            name: 'review_code',
            type: 'text',
            tag: 'input',
            selectors: ['input[name="review_code"]'],
            value: { kind: 'text', value: 'synthetic' },
            metadata: { touchOrder: 4 },
          },
        ],
      },
    ],
    events: [
      {
        stepIndex: 0,
        step_index: 9,
        event: { kind: 'input', sequence: 1 },
        created_at: '2026-01-01T00:00:01.000Z',
      },
      {
        stepIndex: 1,
        event: { kind: 'change', sequence: 2 },
        created_at: '2026-01-01T00:00:02.000Z',
      },
    ],
  };
}

function withSqliteModule(replacement, callback) {
  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === 'node:sqlite') {
      if (replacement instanceof Error) throw replacement;
      return replacement;
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return callback();
  } finally {
    Module._load = originalLoad;
  }
}

function jsonStore(directory) {
  const unavailable = new Error('No such built-in module: node:sqlite');
  unavailable.code = 'ERR_UNKNOWN_BUILTIN_MODULE';
  return withSqliteModule(unavailable, () => new EntryStore(directory));
}

test('SQLite assembly preserves scalar payloads and exact event order', () => {
  const store = new EntryStore(tempDir());
  const entry = store.createEntry(recordFixture());
  const full = store.getEntry(entry.id);

  assert.deepEqual(full.steps.map((step) => step.step_index), [0, 1]);
  assert.deepEqual(full.steps[0].fields.map((field) => field.field_index), [0, 1, 2]);
  assert.deepEqual(full.steps[0].fields.map((field) => field.value), [0, false, '']);
  assert.deepEqual(full.events.map((event) => event.event_index), [0, 1]);
  assert.deepEqual(full.events.map((event) => event.step_index), [0, 1]);
  assert.deepEqual(full.events.map((event) => event.event.sequence), [1, 2]);
});

test('an entry number is never reused after the latest entry is deleted', () => {
  const directory = tempDir();
  const store = new EntryStore(directory);
  store.createEntry(recordFixture('First'));
  const second = store.createEntry(recordFixture('Second'));
  store.deleteEntry(second.id);
  store.db.close();

  const reopened = new EntryStore(directory);
  const third = reopened.createEntry(recordFixture('Third'));
  assert.equal(third.entry_no, 3);
});

test('a failed SQLite field edit rolls back the value and entry metadata together', () => {
  const store = new EntryStore(tempDir());
  const entry = store.createEntry(recordFixture());
  const field = store.getEntry(entry.id).steps[1].fields[0];
  const before = field.value;

  store.db.exec(`
    create trigger reject_entry_metadata_update
    before update on entries
    begin
      select raise(abort, 'synthetic metadata failure');
    end;
  `);

  assert.throws(
    () => store.updateField(field.id, { kind: 'text', value: 'replacement' }),
    /synthetic metadata failure/
  );
  store.db.exec('drop trigger reject_entry_metadata_update');

  const after = store.getEntry(entry.id).steps[1].fields[0].value;
  assert.deepEqual(after, before);
});

test('retrying an entry does not rewrite the timestamp of its last replay attempt', () => {
  const store = new EntryStore(tempDir());
  const entry = store.createEntry(recordFixture());
  store.markEntryStatus(entry.id, 'failed', 'synthetic failure');
  const replayAt = '2026-01-01T00:00:00.000Z';
  store.db.prepare('update entries set last_replay_at = ? where id = ?').run(replayAt, entry.id);

  const retried = store.retryEntry(entry.id);
  assert.equal(retried.status, 'pending');
  assert.equal(retried.last_replay_at, replayAt);
});

test('interrupted replay recovery updates the entry and run consistently', () => {
  const directory = tempDir();
  const store = new EntryStore(directory);
  const entry = store.createEntry(recordFixture());
  store.markEntryStatus(entry.id, 'replaying', 'Replay started');
  const run = store.createReplayRun(entry.id, 'running');
  store.db.close();

  const reopened = new EntryStore(directory);
  const recoveredEntry = reopened.getEntry(entry.id);
  const recoveredRun = reopened.db.prepare(
    'select status, ended_at from replay_runs where id = ?'
  ).get(run.id);

  assert.equal(recoveredEntry.status, 'failed');
  assert.match(recoveredEntry.replay_result, /interrupted/i);
  assert.equal(recoveredRun.status, 'failed');
  assert.ok(recoveredRun.ended_at);
});

test('JSON fallback returns counts and owns a durable copy of assembled input', () => {
  const directory = tempDir();
  const store = jsonStore(directory);
  const fixture = recordFixture();
  const entry = store.createEntry(fixture);

  fixture.steps[0].fields[0].selectors[0] = 'input[data-mutated]';
  fixture.steps[0].fields[0].metadata.touchOrder = 999;
  fixture.events[0].event.kind = 'mutated';

  const full = store.getEntry(entry.id);
  assert.equal(full.step_count, 2);
  assert.equal(full.field_count, 4);
  assert.equal(full.steps[0].fields[0].selectors[0], 'input[name="zero"]');
  assert.equal(full.steps[0].fields[0].metadata.touchOrder, 1);
  assert.equal(full.events[0].event.kind, 'input');

  const reopened = jsonStore(directory).getEntry(entry.id);
  assert.deepEqual(reopened, full);
});

test('JSON fallback also keeps entry numbers monotonic across deletion and restart', () => {
  const directory = tempDir();
  const store = jsonStore(directory);
  store.createEntry(recordFixture('First'));
  const second = store.createEntry(recordFixture('Second'));
  store.deleteEntry(second.id);

  const reopened = jsonStore(directory);
  const third = reopened.createEntry(recordFixture('Third'));
  assert.equal(third.entry_no, 3);
});

test('malformed JSON fallback data is preserved and reported instead of erased', () => {
  const directory = tempDir();
  const jsonPath = path.join(directory, 'entries.json');
  const malformed = '{ malformed storage';
  fs.writeFileSync(jsonPath, malformed);

  assert.throws(() => jsonStore(directory), /JSON|storage|parse/i);
  assert.equal(fs.readFileSync(jsonPath, 'utf8'), malformed);
});

test('a SQLite initialization failure is not masked by an empty JSON fallback', () => {
  const directory = tempDir();
  const sqliteFailure = {
    DatabaseSync: class DatabaseSync {
      constructor() {
        throw new Error('synthetic sqlite initialization failure');
      }
    },
  };

  assert.throws(
    () => withSqliteModule(sqliteFailure, () => new EntryStore(directory)),
    /synthetic sqlite initialization failure/
  );
  assert.equal(fs.existsSync(path.join(directory, 'entries.json')), false);
});
