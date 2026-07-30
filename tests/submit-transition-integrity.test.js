'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { chromium } = require('playwright-core');
const installMirrorCapture = require('../src/main/capture-script');
const { capturePageSnapshot } = require('../src/main/capture-script');
const { MirrorEngine } = require('../src/main/mirror-engine');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

async function wireRecorder(engine, context, page) {
  await context.exposeBinding('__mirrorEmit', (source, data) => {
    engine._onRecordEvent(source.page, data, source.frame);
  });
  await context.addInitScript(`window.__mirrorSnapshotPage = ${capturePageSnapshot.toString()};`);
  await context.addInitScript(installMirrorCapture);
  engine.recorderCtx = context;
  engine.recorderPage = page;
  engine._trackRecorderPage(page);
}

function testStore() {
  let savedRecord = null;
  let pendingEntry = null;
  const statuses = [];
  return {
    kind: 'test',
    statuses,
    createEntry(record) {
      savedRecord = record;
      return {
        id: 'saved-entry',
        entry_no: 1,
        step_count: record.steps.length,
        field_count: record.steps.reduce((sum, step) => sum + step.fields.length, 0),
      };
    },
    nextPendingEntry() {
      return pendingEntry;
    },
    getEntry() {
      return pendingEntry;
    },
    markEntryStatus(_id, status, result) {
      statuses.push({ status, result });
    },
    createReplayRun(_id, status) {
      return { id: `run-${status}` };
    },
    finishReplayRun() {},
    get savedRecord() {
      return savedRecord;
    },
    setPending(entry) {
      pendingEntry = entry;
    },
  };
}

function replayEntryFrom(record) {
  return {
    id: 'entry-one',
    entry_no: 1,
    start_url: record.start_url,
    events: record.events,
    steps: record.steps.map((step, index) => ({
      id: `step-${index}`,
      step_index: index,
      url: step.url,
      title: step.title,
      form_signature: step.formSignature,
      next_action: step.nextAction && { ...step.nextAction },
      fields: step.fields,
    })),
  };
}

test('final form submission records its outcome without creating a ghost step', async (t) => {
  let submitted = 0;
  const formHtml = `<!doctype html><title>Submit navigation</title>
    <form method="post" action="/formResponse">
      <label>First answer<textarea name="first" aria-label="Your answer"></textarea></label>
      <label>Second answer<textarea name="second" aria-label="Your answer" required></textarea></label>
      <button type="submit">Submit</button>
    </form>`;
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/formResponse') {
      submitted++;
      req.resume();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Complete</title><main id="complete">Response recorded</main>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(formHtml);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const context = await browser.newContext();
  t.after(() => context.close());
  const source = await context.newPage();
  const store = testStore();
  const recorder = new MirrorEngine({ entryStore: store });
  await wireRecorder(recorder, context, source);
  const origin = `http://127.0.0.1:${server.address().port}`;
  await source.goto(`${origin}/viewform?source=one`);

  await recorder.startRecording();
  await source.locator('[name="first"]').fill('Alpha');
  await source.locator('[name="second"]').fill('Beta');
  await Promise.all([
    source.waitForURL('**/formResponse'),
    source.getByRole('button', { name: 'Submit' }).click(),
  ]);
  await sleep(450);
  await recorder.saveRecording();

  assert.equal(submitted, 1, 'only the source recording should have submitted so far');
  assert.equal(
    store.savedRecord.steps.length,
    1,
    `the confirmation navigation must not become a field step: ${JSON.stringify(
      store.savedRecord.steps.map((step) => ({
        path: new URL(step.url).pathname,
        fields: step.fields.map((field) => field.name || field.label),
        action: step.nextAction && {
          kind: step.nextAction.kind,
          text: step.nextAction.text,
          isSubmit: step.nextAction.isSubmit,
          expectedPath: step.nextAction.expectedUrl ? new URL(step.nextAction.expectedUrl).pathname : null,
        },
      }))
    )}`
  );
  assert.equal(store.savedRecord.steps[0].fields.length, 2);
  assert.equal(new URL(store.savedRecord.steps[0].nextAction.expectedUrl).pathname, '/formResponse');

  const incomplete = replayEntryFrom(store.savedRecord);
  incomplete.steps[0].fields = incomplete.steps[0].fields.slice(0, 1);
  incomplete.events = incomplete.events.filter((row) => {
    const event = row.event || row;
    const field = event.checkpointField || event.field || {};
    return event.name !== 'second' && field.name !== 'second';
  });
  store.setPending(incomplete);
  const invalidTarget = await context.newPage();
  await invalidTarget.goto(`${origin}/viewform?target=incomplete`);
  const invalidEngine = new MirrorEngine({ entryStore: store });
  invalidEngine.targetCtx = context;
  invalidEngine.targetPage = invalidTarget;
  await assert.rejects(
    invalidEngine.replayNext({ followerProfile: { dir: 'unused' } }),
    /blocked by page validation/
  );
  assert.equal(submitted, 1, 'an incomplete recording must be rejected before submission');

  const legacy = replayEntryFrom(store.savedRecord);
  const expectedUrl = legacy.steps[0].next_action.expectedUrl;
  delete legacy.steps[0].next_action.expectedUrl;
  legacy.steps.push({
    id: 'legacy-ghost',
    step_index: 1,
    url: expectedUrl,
    title: 'Complete',
    form_signature: legacy.steps[0].form_signature,
    next_action: null,
    fields: legacy.steps[0].fields.map((field) => ({ ...field })),
  });
  store.setPending(legacy);
  const target = await context.newPage();
  await target.goto(`${origin}/viewform?target=legacy`);
  const replay = new MirrorEngine({ entryStore: store });
  replay.targetCtx = context;
  replay.targetPage = target;
  assert.equal(
    await target.locator(legacy.steps[0].next_action.selectors[0]).count(),
    1,
    `recorded transition selector must exist before replay: ${JSON.stringify(legacy.steps[0].next_action.selectors)}`
  );
  try {
    await replay.replayNext({ followerProfile: { dir: 'unused' } });
  } catch (error) {
    const counts = await Promise.all(legacy.steps[0].next_action.selectors.map((selector) => target.locator(selector).count()));
    throw new Error(`${error.message}; url=${target.url()}; transitionCounts=${counts.join(',')}`);
  }

  assert.equal(new URL(target.url()).pathname, '/formResponse');
  assert.equal(submitted, 2, 'the repaired legacy entry should submit exactly once');
  assert.ok(store.statuses.some((item) => item.status === 'done'));
});
