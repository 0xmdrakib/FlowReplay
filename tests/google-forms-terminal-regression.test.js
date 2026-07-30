'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { chromium } = require('playwright-core');
const installMirrorCapture = require('../src/main/capture-script');
const { capturePageSnapshot } = require('../src/main/capture-script');
const { MirrorEngine, buildActionHistory, __historyTest } = require('../src/main/mirror-engine');
const { __historyReplayTest } = require('../src/main/replay');

function radioField() {
  return {
    tag: 'div',
    type: 'radio',
    label: 'Option A',
    selectors: ['#choice'],
    value: { kind: 'radio', checked: true, value: 'A' },
    metadata: { role: 'radio', frame: { main: true, path: 'main' } },
  };
}

test('a command button cannot inherit a stale radio field descriptor', () => {
  const field = radioField();
  const submit = {
    kind: 'click',
    tag: 'div',
    role: 'button',
    ariaLabel: 'Submit response',
    selectors: ['#submit'],
    field,
    frame: { main: true, path: 'main' },
  };

  assert.equal(__historyTest.findEventField([field], submit), null);
  const descriptor = __historyReplayTest.historyEventDescriptor(submit, true);
  assert.equal(descriptor.action, true);
  assert.equal(descriptor.metadata.role, 'button');
  assert.equal(descriptor.label, 'Submit response');
  assert.equal(descriptor.value, undefined);
});

test('browser-generated navigation chains keep only the final destination', () => {
  const start = 'https://docs.example/forms/d/e/FORM/viewform';
  const transient = start + '?fbzx=source-session-token';
  const complete = 'https://docs.example/forms/d/e/FORM/formResponse';
  const history = buildActionHistory([
    { event: { kind: 'click', tag: 'div', role: 'button', ariaLabel: 'Submit', selectors: ['#submit'], ts: 100 } },
    { event: { kind: 'nav', fromUrl: start, href: transient, ts: 104, frame: { main: true, path: 'main' } } },
    { event: { kind: 'nav', fromUrl: transient, href: complete, ts: 904, frame: { main: true, path: 'main' } } },
  ]);

  assert.deepEqual(history.map((row) => row.event.kind), ['click', 'nav']);
  assert.equal(history[1].event.href, complete);
  assert.equal(__historyTest.historyPathKey(start + '?profile=source'), __historyTest.historyPathKey(start + '?profile=target'));
  assert.notEqual(__historyTest.historyPathKey(start), __historyTest.historyPathKey(complete));
});

test('history coverage reports a missing interacted field for diagnostics', () => {
  const first = radioField();
  const second = { ...radioField(), label: 'Option B', selectors: ['#choice-b'] };
  const coverage = __historyTest.recordedInteractionCoverage(
    [{ fields: [first] }],
    [
      { event: { kind: 'click', role: 'radio', tag: 'div', selectors: ['#choice'] } },
      { event: { kind: 'click', role: 'radio', tag: 'div', selectors: ['#choice-b'] } },
    ]
  );
  assert.equal(coverage.missingCount, 1);
});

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

function memoryStore() {
  let saved = null;
  let pending = null;
  const statuses = [];
  return {
    kind: 'terminal-regression',
    statuses,
    createEntry(record) {
      saved = record;
      return { id: 'saved', entry_no: 1 };
    },
    nextPendingEntry: () => pending,
    getEntry: () => pending,
    markEntryStatus(_id, status, result) { statuses.push({ status, result }); },
    createReplayRun: () => ({ id: 'run' }),
    finishReplayRun() {},
    get saved() { return saved; },
    setPending(value) { pending = value; },
  };
}

async function wireRecorder(engine, context, page) {
  await context.exposeBinding('__mirrorEmit', (source, data) => engine._onRecordEvent(source.page, data, source.frame));
  await context.addInitScript(`window.__mirrorSnapshotPage = ${capturePageSnapshot.toString()};`);
  await context.addInitScript(installMirrorCapture);
  engine.recorderCtx = context;
  engine.recorderPage = page;
  engine._trackRecorderPage(page);
}

function replayEntry(record) {
  return {
    id: 'entry',
    entry_no: 1,
    start_url: record.start_url,
    events: record.events,
    steps: record.steps.map((step, index) => ({
      id: `step-${index}`,
      step_index: index,
      url: step.url,
      title: step.title,
      form_signature: step.formSignature,
      next_action: step.nextAction,
      fields: step.fields,
    })),
  };
}

test('custom submit ignores profile tokens and verifies the final response page', async (t) => {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://local.test');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (url.pathname === '/forms/d/e/FORM/formResponse') {
      res.end('<!doctype html><title>Complete</title><main id="complete">Response recorded</main>');
      return;
    }
    const profile = url.searchParams.get('profile') || 'none';
    res.end(`<!doctype html><title>Local form</title>
      <div id="choice" role="radio" tabindex="0" aria-label="Option A" aria-checked="false" data-value="A">Option A</div>
      <div id="submit" role="button" tabindex="0" aria-label="Submit response">Submit</div>
      <script>
        window.radioClicks = 0;
        window.submitClicks = 0;
        choice.onclick = () => { radioClicks++; choice.setAttribute('aria-checked', 'true'); };
        submit.onclick = () => {
          submitClicks++;
          history.replaceState(null, '', '/forms/d/e/FORM/viewform?profile=${profile}&fbzx=${profile}-token');
          setTimeout(() => location.href = '/forms/d/e/FORM/formResponse?profile=${profile}&radio=' + radioClicks + '&submit=' + submitClicks, 250);
        };
      </script>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const sourceContext = await browser.newContext();
  const targetContext = await browser.newContext();
  t.after(() => sourceContext.close());
  t.after(() => targetContext.close());
  const origin = `http://127.0.0.1:${server.address().port}`;

  const source = await sourceContext.newPage();
  const store = memoryStore();
  const recorder = new MirrorEngine({ entryStore: store });
  await wireRecorder(recorder, sourceContext, source);
  await source.goto(origin + '/forms/d/e/FORM/viewform?profile=source');
  await recorder.startRecording();
  await source.getByRole('radio', { name: 'Option A' }).click();
  await source.getByRole('button', { name: 'Submit response' }).click();
  await source.waitForURL('**/formResponse?**');
  await recorder.saveRecording();

  const actions = store.saved.events.map((row) => row.event || row);
  assert.deepEqual(actions.slice(-2).map((event) => event.kind), ['click', 'nav']);
  assert.equal(actions.at(-1).href.includes('/formResponse'), true);

  store.setPending(replayEntry(store.saved));
  const target = await targetContext.newPage();
  await target.goto(origin + '/forms/d/e/FORM/viewform?profile=target');
  const replay = new MirrorEngine({ entryStore: store });
  replay.targetCtx = targetContext;
  replay.targetPage = target;
  await replay.replayNext({ followerProfile: { dir: 'unused' } });

  const finalUrl = new URL(target.url());
  assert.equal(finalUrl.pathname, '/forms/d/e/FORM/formResponse');
  assert.equal(finalUrl.searchParams.get('profile'), 'target');
  assert.equal(finalUrl.searchParams.get('radio'), '1');
  assert.equal(finalUrl.searchParams.get('submit'), '1');
  assert.ok(store.statuses.some((item) => item.status === 'done'));
});
