'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright-core');
const installMirrorCapture = require('../src/main/capture-script');
const { capturePageSnapshot } = require('../src/main/capture-script');
const { MirrorEngine } = require('../src/main/mirror-engine');

const fixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'multi-page-form.html'));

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

function captureStore() {
  let saved = null;
  let replayEntry = null;
  return {
    store: {
      kind: 'test',
      createEntry(record) {
        saved = record;
        return {
          id: 'saved-entry',
          entry_no: 1,
          step_count: record.steps.length,
          field_count: record.steps.reduce((sum, step) => sum + step.fields.length, 0),
        };
      },
      nextPendingEntry: () => replayEntry,
      markEntryStatus: () => {},
      createReplayRun: () => ({ id: 'test-run' }),
      finishReplayRun: () => {},
      getEntry: () => replayEntry,
    },
    get saved() {
      return saved;
    },
    setReplayEntry(entry) {
      replayEntry = entry;
    },
  };
}

function asReplayEntry(record) {
  return {
    id: 'recorded-entry',
    entry_no: 1,
    start_url: record.start_url,
    steps: record.steps.map((step) => ({
      ...step,
      form_signature: step.formSignature,
      next_action: step.nextAction,
    })),
  };
}

function asHistoryReplayEntry(record) {
  return {
    ...asReplayEntry(record),
    events: record.events,
  };
}

test('visible multi-step form snapshots replay and verify in a second page', async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(fixture);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true });
  } catch (error) {
    t.skip(`Chrome unavailable: ${error.message}`);
    return;
  }
  t.after(() => browser.close());

  const baseUrl = `http://127.0.0.1:${server.address().port}/form`;
  const source = await browser.newPage();
  await source.goto(baseUrl);
  await source.evaluate(installMirrorCapture);
  await source.evaluate(() => { window.__mirrorRecordingCapture = true; });
  await source.locator('[name="full_name"]').fill('Alice Example');
  await source.locator('[name="age"]').fill('42');
  await source.locator('[name="agree"]').check();
  const first = await source.evaluate(capturePageSnapshot);
  assert.equal(first.fields.length, 3, 'untouched global search and hidden controls must not be recorded');
  assert.ok(first.fields.every((field) => field.metadata.touchOrder > 0));

  await source.locator('#nextBtn').click();
  await source.locator('[name="plan"]').selectOption('pro');
  await source.locator('[name="contact"][value="phone"]').check();
  await source.locator('[name="notes"]').fill('Verified note');
  await source.locator('[role="combobox"]').click();
  await source.getByRole('option', { name: 'Dhaka' }).click();
  const second = await source.evaluate(capturePageSnapshot);
  assert.equal(second.fields.length, 4, 'custom dropdown state and only the selected radio option are recorded');

  const target = await browser.newPage();
  await target.goto(`${baseUrl}/different-route?targetSession=two`);
  await target.locator('[name="plan"] option[value="pro"]').evaluate((option) => { option.value = 'target-pro-id'; });
  await target.evaluate(() => {
    let resetOnce = false;
    document.querySelector('[name="agree"]').addEventListener('change', () => {
      if (resetOnce) return;
      resetOnce = true;
      setTimeout(() => {
        const name = document.querySelector('[name="full_name"]');
        name.value = '';
        name.dispatchEvent(new Event('input', { bubbles: true }));
      }, 120);
    });
  });
  const entry = {
    id: 'browser-entry',
    entry_no: 1,
    start_url: baseUrl,
    steps: [
      {
        url: first.url,
        form_signature: first.formSignature,
        fields: first.fields,
        next_action: { kind: 'click', selectors: ['#nextBtn'], text: 'Next' },
      },
      {
        url: second.url,
        form_signature: second.formSignature,
        fields: second.fields,
        next_action: { kind: 'click', selectors: ['button[name="submit"]'], text: 'Submit' },
      },
    ],
  };
  const statuses = [];
  const engine = new MirrorEngine({
    entryStore: {
      kind: 'test',
      nextPendingEntry: () => entry,
      markEntryStatus: (_id, status) => statuses.push(status),
      createReplayRun: () => ({ id: 'run-one' }),
      finishReplayRun: () => {},
      getEntry: () => entry,
    },
  });
  engine.targetCtx = {};
  engine.targetPage = target;
  await engine.replayNext({ followerProfile: { dir: 'unused' } });
  assert.deepEqual(statuses, ['replaying', 'done']);

  const result = JSON.parse(await target.locator('#result').textContent());
  assert.deepEqual(result, {
    full_name: 'Alice Example',
    age: '42',
    agree: 'yes',
    plan: 'pro',
    contact: 'phone',
    notes: 'Verified note',
  });

  const recoveryPage = await browser.newPage();
  await recoveryPage.goto(baseUrl);
  await recoveryPage.evaluate(installMirrorCapture);
  await recoveryPage.evaluate(() => { window.__mirrorRecordingCapture = true; });
  const recoveryEngine = new MirrorEngine();
  recoveryEngine.mode = 'recording';
  recoveryEngine.recorderPage = recoveryPage;
  recoveryEngine.recorderCtx = { pages: () => [recoveryPage] };
  recoveryEngine.recording = {
    steps: [],
    events: [{ event: { kind: 'input', selectors: ['input[name="full_name"]'] } }],
    baseline: await recoveryEngine._captureFullSnapshot(recoveryPage),
  };
  await recoveryPage.locator('[name="full_name"]').fill('Recovered Value');
  await recoveryPage.evaluate(() => {
    document.querySelectorAll('[data-mirror-touched], [data-mirror-touch-order]').forEach((element) => {
      element.removeAttribute('data-mirror-touched');
      element.removeAttribute('data-mirror-touch-order');
    });
  });
  await recoveryEngine._captureActiveSnapshot({ allowBaselineFallback: true });
  recoveryEngine._finalizeJournalStep(null);
  assert.equal(recoveryEngine.recording.steps.length, 1, 'baseline recovery must prevent an empty recording');
  assert.equal(recoveryEngine.recording.steps[0].fields.length, 1);
});

test('real recorder save captures fields inside an existing iframe', async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url === '/inner') {
      res.end(`<!doctype html><label for="tax-id">TIN</label><input id="tax-id" name="tin">`);
      return;
    }
    res.end(`<!doctype html><title>Framed form</title><iframe src="/inner"></iframe>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  const saved = captureStore();
  const engine = new MirrorEngine({ entryStore: saved.store });
  await wireRecorder(engine, context, page);
  await page.goto(`http://127.0.0.1:${server.address().port}/outer`);

  await engine.startRecording();
  await page.frameLocator('iframe').locator('[name="tin"]').fill('123456789');
  await engine.saveRecording();

  assert.ok(saved.saved, 'the entry must reach durable storage');
  assert.equal(saved.saved.steps.length, 1);
  assert.deepEqual(saved.saved.steps[0].fields.map((field) => field.name), ['tin']);
  assert.equal(saved.saved.steps[0].fields[0].metadata.frame.main, false);

  const target = await context.newPage();
  await target.goto(`http://127.0.0.1:${server.address().port}/target`);
  saved.setReplayEntry(asReplayEntry(saved.saved));
  engine.targetCtx = context;
  engine.targetPage = target;
  await engine.replayNext({ followerProfile: { dir: 'unused' } });
  assert.equal(await target.frameLocator('iframe').locator('[name="tin"]').inputValue(), '123456789');
});

test('real recorder save survives a reactive control being replaced after input', async (t) => {
  const html = `<!doctype html>
    <title>Reactive form</title>
    <label id="tin-label" for="tin-original">TIN</label>
    <input id="tin-original" aria-labelledby="tin-label">
    <script>
      document.querySelector('input').addEventListener('input', function replace() {
        const next = this.cloneNode();
        next.id = 'tin-replaced-' + Date.now();
        next.value = this.value;
        next.addEventListener('input', replace);
        this.replaceWith(next);
      });
    </script>`;
  const targetHtml = `<!doctype html><title>Reactive target</title>
    <label for="target-control">TIN</label><input id="target-control">`;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.url === '/target' ? targetHtml : html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  const saved = captureStore();
  const engine = new MirrorEngine({ entryStore: saved.store });
  await wireRecorder(engine, context, page);
  await page.goto(`http://127.0.0.1:${server.address().port}/forms/captcha-declaration`);

  await engine.startRecording();
  await page.locator('input').fill('987654321');
  await engine.saveRecording();

  assert.ok(saved.saved);
  assert.equal(saved.saved.steps.length, 1);
  assert.equal(saved.saved.steps[0].fields.length, 1);
  assert.equal(saved.saved.steps[0].fields[0].label, 'TIN');
  assert.ok(saved.saved.events.length > 0, 'captcha text in a legitimate URL must not suppress field events');

  const target = await context.newPage();
  await target.goto(`http://127.0.0.1:${server.address().port}/target`);
  saved.setReplayEntry(asReplayEntry(saved.saved));
  engine.targetCtx = context;
  engine.targetPage = target;
  await engine.replayNext({ followerProfile: { dir: 'unused' } });
  assert.equal(await target.locator('input').inputValue(), '987654321');
});

test('recorder stays pinned to its start tab when a same-origin background tab opens', async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url === '/background') {
      res.end('<!doctype html><title>Background</title><input name="search">');
      return;
    }
    res.end('<!doctype html><title>Main form</title><label>Name<input name="full_name"></label>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  const saved = captureStore();
  const engine = new MirrorEngine({ entryStore: saved.store });
  await wireRecorder(engine, context, page);
  const origin = `http://127.0.0.1:${server.address().port}`;
  await page.goto(`${origin}/form`);

  await engine.startRecording();
  await page.locator('[name="full_name"]').fill('Recorded Person');
  const background = await context.newPage();
  await background.goto(`${origin}/background`);
  await engine.saveRecording();

  assert.ok(saved.saved);
  assert.equal(new URL(saved.saved.start_url).pathname, '/form');
  assert.deepEqual(saved.saved.steps[0].fields.map((field) => field.name), ['full_name']);
});

test('ordinary helper buttons do not create fake form steps', async (t) => {
  const html = `<!doctype html><title>One page form</title>
    <label>Year<select name="year"><option>2025</option><option>2026</option></select></label>
    <button type="button" id="show-help">Show help</button>
    <label>TIN<input name="tin"></label>`;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  const saved = captureStore();
  const engine = new MirrorEngine({ entryStore: saved.store });
  await wireRecorder(engine, context, page);
  await page.goto(`http://127.0.0.1:${server.address().port}/form`);

  await engine.startRecording();
  await page.locator('[name="year"]').selectOption('2026');
  await page.locator('#show-help').click();
  await page.locator('[name="tin"]').fill('123456789');
  await engine.saveRecording();

  assert.equal(saved.saved.steps.length, 1);
  assert.equal(saved.saved.steps[0].nextAction, null);
  assert.deepEqual(saved.saved.steps[0].fields.map((field) => field.name), ['year', 'tin']);
});

test('real multi-page recording preserves interaction order and replays without duplicate steps', async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(fixture);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const context = await browser.newContext();
  t.after(() => context.close());
  const source = await context.newPage();
  const saved = captureStore();
  const engine = new MirrorEngine({ entryStore: saved.store });
  await wireRecorder(engine, context, source);
  const origin = `http://127.0.0.1:${server.address().port}`;
  await source.goto(`${origin}/record?source=one`);

  await engine.startRecording();
  await source.locator('[name="age"]').fill('42');
  await source.locator('[name="full_name"]').fill('Alice Example');
  await source.locator('[name="agree"]').check();
  await source.locator('#nextBtn').click();
  await source.locator('[role="combobox"]').click();
  await source.getByRole('option', { name: 'Dhaka' }).click();
  await source.locator('[name="plan"]').selectOption('pro');
  await source.locator('[name="contact"][value="phone"]').check();
  await source.locator('[name="notes"]').fill('Verified note');
  await engine.saveRecording();

  assert.equal(saved.saved.steps.length, 2);
  assert.deepEqual(
    saved.saved.steps[0].fields.map((field) => field.name || field.label),
    ['age', 'full_name', 'agree']
  );
  assert.deepEqual(
    saved.saved.steps[1].fields.map((field) => field.name || field.label),
    ['Office', 'plan', 'contact', 'notes']
  );
  assert.equal(saved.saved.steps[0].nextAction.selectors[0], '#nextBtn');
  assert.equal(saved.saved.steps[1].nextAction, null);
  for (const step of saved.saved.steps) {
    const identities = step.fields.map((field) => `${field.name}|${field.label}|${field.type}`);
    assert.equal(new Set(identities).size, identities.length, 'a logical field must be saved once per step');
  }
  const sequences = saved.saved.events.map((event) => event.event.captureSequence);
  assert.ok(sequences.every((value, index) => index === 0 || value > sequences[index - 1]));
  const notesEvent = saved.saved.events.find((event) =>
    (event.event.selectors || []).some((selector) => selector.includes('name="notes"'))
  );
  assert.equal(notesEvent.stepIndex, 1, 'raw events must retain their actual page-step index');

  const target = await context.newPage();
  await target.goto(`${origin}/target/different-path?session=two`);
  saved.setReplayEntry(asReplayEntry(saved.saved));
  engine.targetCtx = context;
  engine.targetPage = target;
  await engine.replayNext({ followerProfile: { dir: 'unused' } });

  assert.equal(await target.locator('[name="age"]').inputValue(), '42');
  assert.equal(await target.locator('[name="full_name"]').inputValue(), 'Alice Example');
  assert.equal(await target.locator('[name="agree"]').isChecked(), true);
  assert.equal(await target.locator('[name="plan"]').inputValue(), 'pro');
  assert.equal(await target.locator('[name="contact"][value="phone"]').isChecked(), true);
  assert.equal(await target.locator('[name="notes"]').inputValue(), 'Verified note');
  assert.equal(await target.locator('[role="combobox"]').getAttribute('aria-valuetext'), 'Dhaka');
});

test('a submit click creates one step boundary and Enter-style form submission remains replayable', async (t) => {
  const html = `<!doctype html><title>Submit boundary</title>
    <form id="form">
      <section id="one"><label>First<input name="first"></label><button type="submit">Continue</button></section>
      <section id="two" hidden><label>Second<input name="second"></label></section>
    </form>
    <script>
      document.getElementById('form').addEventListener('submit', (event) => {
        event.preventDefault();
        document.getElementById('one').hidden = true;
        document.getElementById('two').hidden = false;
        history.pushState({}, '', '#two');
      });
    </script>`;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const context = await browser.newContext();
  t.after(() => context.close());
  const source = await context.newPage();
  const saved = captureStore();
  const engine = new MirrorEngine({ entryStore: saved.store });
  await wireRecorder(engine, context, source);
  const origin = `http://127.0.0.1:${server.address().port}`;
  await source.goto(`${origin}/record`);

  await engine.startRecording();
  await source.locator('[name="first"]').fill('one');
  await source.getByRole('button', { name: 'Continue' }).click();
  await source.locator('[name="second"]').fill('two');
  await engine.saveRecording();

  assert.equal(saved.saved.steps.length, 2);
  assert.deepEqual(saved.saved.steps.map((step) => step.fields.map((field) => field.name)), [['first'], ['second']]);
  assert.equal(saved.saved.steps[0].nextAction.kind, 'click');

  const target = await context.newPage();
  await target.goto(`${origin}/target`);
  saved.setReplayEntry(asReplayEntry(saved.saved));
  engine.targetCtx = context;
  engine.targetPage = target;
  await engine.replayNext({ followerProfile: { dir: 'unused' } });
  assert.equal(await target.locator('[name="first"]').inputValue(), 'one');
  assert.equal(await target.locator('[name="second"]').inputValue(), 'two');
});

test('real record-save-replay preserves dynamic Tab, dropdown keys, Escape, and one Enter submit', async (t) => {
  const html = `<!doctype html><title>Keyboard workflow</title>
    <form id="workflow">
      <label for="tax">Tax ID</label><input id="tax" name="tin" aria-label="Tax ID">
      <label>Dependent<input id="dependent" name="dependent" aria-label="Dependent" hidden></label>
      <div id="office" role="combobox" tabindex="0" aria-label="Office" aria-expanded="false" aria-valuetext="">Office</div>
      <div id="office-list" role="listbox" hidden><div role="option" id="dhaka">Dhaka</div></div>
      <label>Amount<input id="amount" name="amount" aria-label="Amount" hidden></label>
      <button id="help" type="button">Open help</button>
      <div id="help-dialog" role="dialog" hidden>Help</div>
      <label>Final<input id="final" name="final" aria-label="Final"></label>
      <button id="submit" type="submit">Submit</button>
      <output id="done" hidden>Done</output>
    </form>
    <script>
      window.submitCount = 0;
      const targetMode = new URL(location.href).searchParams.get('target') === '1';
      const tax = document.getElementById('tax');
      tax.addEventListener('input', () => {
        if (!targetMode || window.taxReplaced) return;
        window.taxReplaced = true;
        const replacement = tax.cloneNode(true);
        replacement.id = 'runtime-tax';
        tax.replaceWith(replacement);
        replacement.focus();
      });
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Tab' && event.target.name === 'tin') {
          document.getElementById('dependent').hidden = false;
        }
        if (event.target.id === 'office' && event.key === 'ArrowDown') {
          event.preventDefault();
          event.target.setAttribute('aria-activedescendant', 'dhaka');
          event.target.setAttribute('aria-valuetext', 'Dhaka');
        }
        if (event.target.id === 'office' && event.key === 'Enter') {
          event.preventDefault();
          event.target.setAttribute('aria-expanded', 'false');
          document.getElementById('office-list').hidden = true;
          document.getElementById('amount').hidden = false;
        }
        if (event.key === 'Escape') document.getElementById('help-dialog').hidden = true;
      });
      document.getElementById('office').addEventListener('click', (event) => {
        event.currentTarget.setAttribute('aria-expanded', 'true');
        document.getElementById('office-list').hidden = false;
      });
      document.getElementById('help').addEventListener('click', () => {
        document.getElementById('help-dialog').hidden = false;
      });
      document.getElementById('workflow').addEventListener('submit', (event) => {
        event.preventDefault();
        window.submitCount++;
        document.getElementById('done').hidden = false;
        if (location.hash !== '#done') history.pushState({}, '', '#done');
      });
    </script>`;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const context = await browser.newContext();
  t.after(() => context.close());
  const source = await context.newPage();
  const saved = captureStore();
  const engine = new MirrorEngine({ entryStore: saved.store });
  await wireRecorder(engine, context, source);
  const origin = `http://127.0.0.1:${server.address().port}`;
  await source.goto(`${origin}/form?target=0`);

  await engine.startRecording();
  await source.locator('[name="tin"]').fill('123456');
  await source.locator('[name="tin"]').press('Tab');
  await source.locator('[name="dependent"]').fill('unlocked');
  await source.locator('#office').click();
  await source.locator('#office').press('ArrowDown');
  await source.locator('#office').press('Enter');
  await source.locator('[name="amount"]').fill('50');
  await source.locator('#help').click();
  await source.locator('#help').press('Escape');
  await source.locator('[name="final"]').fill('ready');
  await source.locator('[name="final"]').press('Enter');
  await source.waitForURL(/#done$/);
  await engine.saveRecording();

  const keys = saved.saved.events.filter((row) => row.event.kind === 'key').map((row) => row.event);
  assert.deepEqual(keys.map((event) => event.key), ['Tab', 'ArrowDown', 'Enter', 'Escape', 'Enter']);
  assert.deepEqual(keys.map((event) => !!event.keyOutcome), [true, true, true, true, false]);
  assert.equal(saved.saved.events.filter((row) => row.event.kind === 'submit').length, 0);

  const target = await context.newPage();
  await target.goto(`${origin}/form?target=1`);
  saved.setReplayEntry(asHistoryReplayEntry(saved.saved));
  engine.targetCtx = context;
  engine.targetPage = target;
  await engine.replayNext({ followerProfile: { dir: 'unused' } });

  assert.equal(await target.locator('[name="tin"]').inputValue(), '123456');
  assert.equal(await target.locator('[name="dependent"]').inputValue(), 'unlocked');
  assert.equal(await target.locator('#office').getAttribute('aria-valuetext'), 'Dhaka');
  assert.equal(await target.locator('[name="amount"]').inputValue(), '50');
  assert.equal(await target.locator('#help-dialog').isHidden(), true);
  assert.equal(await target.locator('[name="final"]').inputValue(), 'ready');
  assert.equal(await target.evaluate(() => window.submitCount), 1);
  assert.equal(await target.locator('#done').isVisible(), true);
});

test('real clipboard paste and selection replacement replay without target clipboard dependency', async (t) => {
  const html = `<!doctype html><title>Clipboard workflow</title>
    <label>Direct paste<input name="direct" aria-label="Direct paste"></label>
    <label>Replacement paste<input name="replacement" aria-label="Replacement paste"></label>
    <label>Copy source A<input name="copy_source_a" aria-label="Copy source A"></label>
    <label>Copy target A<input name="copy_target_a" aria-label="Copy target A"></label>
    <label>Copy source B<input name="copy_source_b" aria-label="Copy source B"></label>
    <label>Copy target B<input name="copy_target_b" aria-label="Copy target B"></label>
    <p id="document_copy_source">document-selection-state</p>
    <label>Document copy target<input name="document_copy_target" aria-label="Document copy target"></label>
    <label>Paste without beforeinput<input name="paste_without_beforeinput" aria-label="Paste without beforeinput"></label>`;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const context = await browser.newContext();
  t.after(() => context.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  const source = await context.newPage();
  const saved = captureStore();
  const engine = new MirrorEngine({ entryStore: saved.store });
  await wireRecorder(engine, context, source);
  await source.goto(`${origin}/form?profile=source`);

  await engine.startRecording();
  await source.evaluate(() => navigator.clipboard.writeText('clipboard-direct-value'));
  await source.locator('[name="direct"]').focus();
  await source.keyboard.press('Control+V');
  await source.locator('[name="replacement"]').fill('prefix-old-suffix');
  await source.locator('[name="replacement"]').evaluate((element) => element.setSelectionRange(7, 10));
  await source.evaluate(() => navigator.clipboard.writeText('new'));
  await source.keyboard.press('Control+V');
  await source.locator('[name="copy_source_a"]').fill('first-clipboard-state');
  await source.locator('[name="copy_source_a"]').selectText();
  await source.keyboard.press('Control+C');
  await source.locator('[name="copy_target_a"]').focus();
  await source.keyboard.press('Control+V');
  await source.locator('[name="copy_source_b"]').fill('second-clipboard-state');
  await source.locator('[name="copy_source_b"]').selectText();
  await source.keyboard.press('Control+C');
  await source.locator('[name="copy_target_b"]').focus();
  await source.keyboard.press('Control+V');
  await source.locator('#document_copy_source').evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await source.keyboard.press('Control+C');
  await source.locator('[name="document_copy_target"]').focus();
  await source.keyboard.press('Control+V');
  await source.locator('[name="paste_without_beforeinput"]').evaluate((element) => {
    element.focus();
    const transfer = new DataTransfer();
    transfer.setData('text/plain', 'paste-fallback-state');
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData: transfer }));
    element.value = 'paste-fallback-state';
    element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: '', data: null }));
  });
  await engine.saveRecording();

  assert.equal(
    saved.saved.events.some((row) =>
      row.event.kind === 'key' && ['c', 'x', 'v'].includes(String(row.event.key).toLowerCase())
    ),
    false,
    'clipboard shortcuts must not be replayed against the target clipboard'
  );
  const pasteEvents = saved.saved.events
    .map((row) => row.event)
    .filter((event) => event.kind === 'text-op' && event.inputType === 'insertFromPaste');
  assert.deepEqual(
    pasteEvents.map((event) => event.name),
    ['direct', 'replacement', 'copy_target_a', 'copy_target_b', 'document_copy_target', 'paste_without_beforeinput']
  );
  assert.ok(pasteEvents.every((event) =>
    event.field && event.field.name === event.name && event.field.selectors && event.field.selectors.length
  ), 'every paste must retain exact destination-field metadata');
  assert.deepEqual(
    pasteEvents.map((event) => event.historyIndex),
    pasteEvents.map((event) => event.historyIndex).slice().sort((a, b) => a - b)
  );

  const target = await context.newPage();
  await target.goto(`${origin}/form?profile=target`);
  await target.evaluate(() => navigator.clipboard.writeText('different-target-clipboard'));
  saved.setReplayEntry(asHistoryReplayEntry(saved.saved));
  engine.targetCtx = context;
  engine.targetPage = target;
  await engine.replayNext({ followerProfile: { dir: 'unused' } });

  assert.equal(await target.locator('[name="direct"]').inputValue(), 'clipboard-direct-value');
  assert.equal(await target.locator('[name="replacement"]').inputValue(), 'prefix-new-suffix');
  assert.equal(await target.locator('[name="copy_source_a"]').inputValue(), 'first-clipboard-state');
  assert.equal(await target.locator('[name="copy_target_a"]').inputValue(), 'first-clipboard-state');
  assert.equal(await target.locator('[name="copy_source_b"]').inputValue(), 'second-clipboard-state');
  assert.equal(await target.locator('[name="copy_target_b"]').inputValue(), 'second-clipboard-state');
  assert.equal(await target.locator('[name="document_copy_target"]').inputValue(), 'document-selection-state');
  assert.equal(await target.locator('[name="paste_without_beforeinput"]').inputValue(), 'paste-fallback-state');
});

test('Run Next opens the recorder start URL automatically before the first action', async (t) => {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (url.pathname === '/recorded-start') {
      res.end(`<!doctype html><title>Recorded start</title>
        <button id="run" aria-label="Run action">Run action</button>
        <script>document.getElementById('run').addEventListener('click', () => {
          document.body.dataset.replayed = 'yes';
        });</script>`);
      return;
    }
    res.end('<!doctype html><title>Target dashboard</title><main>Target is open</main>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const context = await browser.newContext();
  t.after(() => context.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const startUrl = `${origin}/recorded-start?recorded=one#begin`;
  const target = await context.newPage();
  await target.goto(`${origin}/dashboard?target=two`);
  const statuses = [];
  const entry = {
    id: 'auto-start-entry', entry_no: 1, status: 'pending', start_url: startUrl,
    steps: [{ url: startUrl, fields: [] }],
    events: [{
      stepIndex: 0,
      event: {
        kind: 'click', selectors: ['#run'], tag: 'button', role: 'button',
        ariaLabel: 'Run action', frame: { main: true, path: 'main' }, ts: 1,
      },
    }],
  };
  const engine = new MirrorEngine({
    entryStore: {
      kind: 'test',
      nextPendingEntry: () => entry,
      markEntryStatus: (_id, status) => statuses.push(status),
      createReplayRun: () => ({ id: 'auto-start-run' }),
      finishReplayRun: () => {},
      getEntry: () => entry,
    },
  });
  engine.targetCtx = context;
  engine.targetPage = target;

  const startedAt = Date.now();
  await engine.replayNext({ followerProfile: { dir: 'unused' } });
  const elapsed = Date.now() - startedAt;

  assert.equal(target.url(), startUrl);
  assert.equal(await target.locator('body').getAttribute('data-replayed'), 'yes');
  assert.deepEqual(statuses, ['replaying', 'done']);
  assert.ok(elapsed < 3000, `simple auto-start replay took ${elapsed}ms`);
});
