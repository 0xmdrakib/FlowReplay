'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { chromium } = require('playwright-core');
const installMirrorCapture = require('../src/main/capture-script');
const { capturePageSnapshot } = require('../src/main/capture-script');
const { MirrorEngine } = require('../src/main/mirror-engine');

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

async function serve(t, html) {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/form`;
}

function captureStore() {
  let saved = null;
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
    },
    get saved() {
      return saved;
    },
  };
}

async function recorderFor(t, html) {
  const browser = await launchChromeOrSkip(t);
  if (!browser) return null;
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  const saved = captureStore();
  const engine = new MirrorEngine({ entryStore: saved.store });

  await context.exposeBinding('__mirrorEmit', (source, data) => {
    engine._onRecordEvent(source.page, data, source.frame);
  });
  await context.addInitScript(`window.__mirrorSnapshotPage = ${capturePageSnapshot.toString()};`);
  await context.addInitScript(installMirrorCapture);
  engine.recorderCtx = context;
  engine.recorderPage = page;
  engine._trackRecorderPage(page);
  await page.goto(await serve(t, html));

  return { context, page, engine, saved };
}

test('Google-style repeated generic textarea labels save as distinct questions', async (t) => {
  const questions = ['Registration reason', 'Business details', 'Address details', 'Additional notes'];
  const html = `<!doctype html><meta charset="utf-8"><title>Repeated labels</title><form>
    ${questions.map((question, index) => `
      <div role="listitem" data-question-id="question-${index + 1}">
        <div role="heading" aria-level="3">${question}</div>
        <textarea aria-label="Your answer"></textarea>
      </div>`).join('')}
  </form>`;
  const recorder = await recorderFor(t, html);
  if (!recorder) return;

  await recorder.engine.startRecording();
  for (let i = 0; i < questions.length; i++) {
    await recorder.page.locator('textarea').nth(i).fill(`synthetic-answer-${i + 1}`);
  }
  await recorder.engine.saveRecording();

  assert.ok(recorder.saved.saved);
  assert.equal(recorder.saved.saved.steps.length, 1);
  const fields = recorder.saved.saved.steps[0].fields;
  assert.equal(fields.length, 4, 'generic aria labels must not collapse four separate questions');
  assert.deepEqual(fields.map((field) => field.label), questions);
  assert.equal(new Set(fields.map((field) => field.fieldKey)).size, 4);
  assert.deepEqual(fields.map((field) => field.metadata.touchOrder), [1, 2, 3, 4]);
});

test('ARIA checkbox, radio, and rerendered listbox save state in first-touch order', async (t) => {
  const html = `<!doctype html><title>ARIA questions</title>
    <style>
      [role="listbox"], [role="checkbox"], [role="radio"], [role="option"] {
        display: block; min-width: 120px; min-height: 24px; margin: 4px; padding: 4px;
      }
    </style>
    <div role="listitem" data-question-id="year-question">
      <div role="heading" aria-level="3">Assessment year</div>
      <div id="yearMount"></div><div id="yearOverlay"></div>
    </div>
    <div role="listitem" data-question-id="service-question">
      <div role="heading" aria-level="3">Requested services</div>
      <div role="checkbox" tabindex="0" aria-label="Certificate" aria-checked="false" data-answer-value="Certificate"></div>
      <div role="checkbox" tabindex="0" aria-label="Statement" aria-checked="false" data-answer-value="Statement"></div>
    </div>
    <div role="listitem" data-question-id="delivery-question">
      <div role="heading" aria-level="3">Delivery method</div>
      <div role="radiogroup">
        <div role="radio" tabindex="0" aria-label="Email" aria-checked="false" data-answer-value="Email"></div>
        <div role="radio" tabindex="0" aria-label="Collection" aria-checked="false" data-answer-value="Collection"></div>
      </div>
    </div>
    <script>
      const yearMount = document.getElementById('yearMount');
      const yearOverlay = document.getElementById('yearOverlay');
      let selectedYear = '';
      function renderYear(open) {
        yearMount.innerHTML = '<div role="listbox" tabindex="0" aria-label="Choose an option" aria-expanded="' + open +
          '" aria-valuetext="' + selectedYear + '">' + (selectedYear || 'Choose') + '</div>';
        const listbox = yearMount.firstElementChild;
        listbox.addEventListener('click', () => renderYear(true));
        yearOverlay.innerHTML = open
          ? '<div role="option" data-value="2026">2026</div><div role="option" data-value="2027">2027</div>'
          : '';
        yearOverlay.querySelectorAll('[role="option"]').forEach((option) => {
          option.addEventListener('click', () => {
            selectedYear = option.getAttribute('data-value');
            yearOverlay.innerHTML = '';
            renderYear(false);
          });
        });
      }
      renderYear(false);
      document.querySelectorAll('[role="checkbox"]').forEach((control) => {
        control.addEventListener('click', () => {
          control.setAttribute('aria-checked', control.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
        });
      });
      document.querySelectorAll('[role="radio"]').forEach((control) => {
        control.addEventListener('click', () => {
          control.closest('[role="radiogroup"]').querySelectorAll('[role="radio"]').forEach((radio) => {
            radio.setAttribute('aria-checked', radio === control ? 'true' : 'false');
          });
        });
      });
    </script>`;
  const recorder = await recorderFor(t, html);
  if (!recorder) return;

  await recorder.engine.startRecording();
  await recorder.page.getByRole('listbox').click();
  await recorder.page.getByRole('option', { name: '2027' }).click();
  await recorder.page.getByRole('checkbox', { name: 'Statement' }).click();
  await recorder.page.getByRole('radio', { name: 'Email' }).click();
  await recorder.engine.saveRecording();

  const fields = recorder.saved.saved.steps[0].fields;
  assert.equal(fields.length, 3);
  assert.deepEqual(fields.map((field) => field.metadata.questionLabel), [
    'Assessment year',
    'Requested services',
    'Delivery method',
  ]);
  assert.deepEqual(fields.map((field) => field.value.kind), ['custom-select', 'checked', 'radio']);
  assert.equal(fields[0].value.value, '2027');
  assert.equal(fields[1].value.checked, true);
  assert.equal(fields[2].value.checked, true);
  assert.deepEqual(fields.map((field) => field.metadata.touchOrder), [1, 2, 3]);
  assert.equal(new Set(fields.map((field) => field.fieldKey)).size, 3);
});

test('nested option listitems use the outer question and keep duplicate Yes choices distinct', async (t) => {
  const html = `<!doctype html><title>Nested Google-style choices</title>
    <style>[role="checkbox"] { display: block; min-width: 80px; min-height: 24px; padding: 4px; }</style>
    <div role="listitem" data-question-id="declaration-one">
      <div role="heading" aria-level="3">First declaration</div>
      <div role="group">
        <div role="listitem"><div role="checkbox" tabindex="0" aria-label="Yes" aria-checked="false" data-answer-value="Yes">Yes</div></div>
        <div role="listitem"><div role="checkbox" tabindex="0" aria-label="No" aria-checked="false" data-answer-value="No">No</div></div>
      </div>
    </div>
    <div role="listitem" data-question-id="declaration-two">
      <div role="heading" aria-level="3">Second declaration</div>
      <div role="group">
        <div role="listitem"><div role="checkbox" tabindex="0" aria-label="Yes" aria-checked="false" data-answer-value="Yes">Yes</div></div>
        <div role="listitem"><div role="checkbox" tabindex="0" aria-label="No" aria-checked="false" data-answer-value="No">No</div></div>
      </div>
    </div>
    <script>
      document.querySelectorAll('[role="checkbox"]').forEach((control) => {
        control.addEventListener('click', () => control.setAttribute(
          'aria-checked',
          control.getAttribute('aria-checked') === 'true' ? 'false' : 'true'
        ));
      });
    </script>`;
  const recorder = await recorderFor(t, html);
  if (!recorder) return;

  await recorder.engine.startRecording();
  const questions = recorder.page.locator('[data-question-id]');
  await questions.nth(0).getByRole('checkbox', { name: 'Yes', exact: true }).click();
  await questions.nth(1).getByRole('checkbox', { name: 'Yes', exact: true }).click();
  await recorder.engine.saveRecording();

  const fields = recorder.saved.saved.steps[0].fields;
  assert.equal(fields.length, 2);
  assert.deepEqual(fields.map((field) => field.metadata.questionLabel), ['First declaration', 'Second declaration']);
  assert.deepEqual(fields.map((field) => field.metadata.questionKey), ['declaration-one', 'declaration-two']);
  assert.deepEqual(fields.map((field) => field.metadata.controlLabel), ['Yes', 'Yes']);
  assert.deepEqual(fields.map((field) => field.label), ['First declaration: Yes', 'Second declaration: Yes']);
  assert.ok(fields.every((field) => field.value.checked));
  assert.equal(new Set(fields.map((field) => field.fieldKey)).size, 2);
});

test('stopped capture saves the touched dynamic-iframe question only', async (t) => {
  const html = `<!doctype html><title>Frame stop save</title>
    <div role="listitem" data-question-id="untouched-main">
      <div role="heading" aria-level="3">Untouched main question</div>
      <textarea aria-label="Your answer"></textarea>
    </div>
    <button type="button" id="addFrame">Add framed question</button>
    <script>
      document.getElementById('addFrame').addEventListener('click', () => {
        const frame = document.createElement('iframe');
        frame.srcdoc = '<!doctype html><div role="listitem" data-question-id="framed-question">' +
          '<div role="heading" aria-level="3">Framed answer</div>' +
          '<textarea aria-label="Your answer"></textarea>' +
          '<div role="checkbox" aria-label="Untouched choice" aria-checked="false"></div></div>';
        document.body.appendChild(frame);
      });
    </script>`;
  const recorder = await recorderFor(t, html);
  if (!recorder) return;

  await recorder.engine.startRecording();
  await recorder.page.locator('#addFrame').click();
  const frame = recorder.page.frameLocator('iframe');
  await frame.locator('textarea').fill('synthetic-framed-answer');
  await recorder.page.waitForTimeout(50);
  await Promise.all(recorder.page.frames().map((item) => item.evaluate(() => {
    window.__mirrorRecordingCapture = false;
  })));
  await recorder.engine.saveRecording();

  const fields = recorder.saved.saved.steps[0].fields;
  assert.equal(fields.length, 1, 'stopping capture must not turn untouched visible controls into recorded fields');
  assert.equal(fields[0].label, 'Framed answer');
  assert.equal(fields[0].metadata.frame.main, false);
});
