'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright-core');
const installMirrorCapture = require('../src/main/capture-script');
const { capturePageSnapshot } = require('../src/main/capture-script');
const { MirrorEngine, buildActionHistory } = require('../src/main/mirror-engine');
const { replayEvent } = require('../src/main/replay');

const MAIN_FRAME = { main: true, path: 'main' };
const FORM_URL = 'https://example.test/form';

function row(event, stepIndex = 0) {
  return { stepIndex, event };
}

function textEvent({
  selector = '#account',
  name = 'account',
  valueBefore = '',
  value = '',
  inputType = 'insertText',
  ts = 1,
  documentUrl = FORM_URL,
  frame = MAIN_FRAME,
} = {}) {
  return {
    kind: 'text-op',
    tag: 'input',
    type: 'text',
    role: 'textbox',
    name,
    ariaLabel: name,
    selectors: [selector],
    valueBefore,
    value,
    inputType,
    data: value.slice(valueBefore.length) || null,
    selectionBefore: { start: valueBefore.length, end: valueBefore.length },
    documentUrl,
    frame,
    ts,
    captureSequence: ts,
  };
}

function longTypingRows(text, initialValue = '') {
  let value = initialValue;
  return Array.from(text).map((character, index) => {
    const valueBefore = value;
    value += character;
    return row(textEvent({
      valueBefore,
      value,
      ts: index + 1,
    }));
  });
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
  await context.addInitScript('window.__mirrorSnapshotPage = ' + capturePageSnapshot.toString() + ';');
  await context.addInitScript(installMirrorCapture);
  engine.recorderCtx = context;
  engine.recorderPage = page;
  engine._trackRecorderPage(page);
}

test('long uninterrupted same-field typing collapses to one exact operation', () => {
  const initialValue = 'seed:';
  const typed = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const history = buildActionHistory(longTypingRows(typed, initialValue));

  assert.equal(history.length, 1);
  assert.equal(history[0].event.kind, 'text-op');
  assert.equal(history[0].event.inputType, 'insertReplacementText');
  assert.equal(history[0].event.valueBefore, initialValue);
  assert.equal(history[0].event.value, initialValue + typed);
  assert.equal(history[0].event.coalescedTextOps, typed.length);
  assert.equal(history[0].event.textSequence.length, typed.length);
  assert.deepEqual(history[0].event.textSequence.map((operation) => operation.value),
    longTypingRows(typed, initialValue).map((item) => item.event.value));
  assert.deepEqual(history[0].event.selectionBefore, {
    start: initialValue.length,
    end: initialValue.length,
  });
});

test('field and click boundaries prevent text-operation merging', () => {
  const fieldHistory = buildActionHistory([
    row(textEvent({ selector: '#first', name: 'first', valueBefore: '', value: 'A', ts: 1 })),
    row(textEvent({ selector: '#second', name: 'second', valueBefore: '', value: 'B', ts: 2 })),
    row(textEvent({ selector: '#first', name: 'first', valueBefore: 'A', value: 'AC', ts: 3 })),
  ]);
  assert.deepEqual(fieldHistory.map((item) => item.event.selectors[0]), ['#first', '#second', '#first']);

  const clickHistory = buildActionHistory([
    row(textEvent({ valueBefore: '', value: 'A', ts: 1 })),
    row({
      kind: 'click', tag: 'button', role: 'button', selectors: ['#unlock'],
      ariaLabel: 'Unlock', documentUrl: FORM_URL, frame: MAIN_FRAME, ts: 2,
    }),
    row(textEvent({ valueBefore: 'A', value: 'AB', ts: 3 })),
  ]);
  assert.deepEqual(clickHistory.map((item) => item.event.kind), ['text-op', 'click', 'text-op']);
});

test('page, frame, and step boundaries prevent text-operation merging', () => {
  const pageHistory = buildActionHistory([
    row(textEvent({ valueBefore: '', value: 'A', documentUrl: FORM_URL, ts: 1 })),
    row(textEvent({ valueBefore: 'A', value: 'AB', documentUrl: `${FORM_URL}/review`, ts: 2 })),
  ]);
  assert.equal(pageHistory.length, 2, 'a new document must start a new text operation');

  const frameHistory = buildActionHistory([
    row(textEvent({
      valueBefore: '', value: 'A', ts: 1,
      frame: { main: false, path: '0', name: 'first-frame', url: `${FORM_URL}/frame` },
    })),
    row(textEvent({
      valueBefore: 'A', value: 'AB', ts: 2,
      frame: { main: false, path: '1', name: 'second-frame', url: `${FORM_URL}/frame` },
    })),
  ]);
  assert.equal(frameHistory.length, 2, 'a different frame must start a new text operation');

  const stepHistory = buildActionHistory([
    row(textEvent({ valueBefore: '', value: 'A', ts: 1 }), 0),
    row(textEvent({ valueBefore: 'A', value: 'AB', ts: 2 }), 1),
  ]);
  assert.equal(stepHistory.length, 2, 'a different saved step must start a new text operation');
  assert.deepEqual(stepHistory.map((item) => item.stepIndex), [0, 1]);
});

test('paste, cut, history, and composition operations never coalesce', () => {
  const excludedInputTypes = [
    'insertFromPaste',
    'deleteByCut',
    'historyUndo',
    'insertCompositionText',
  ];

  for (const inputType of excludedInputTypes) {
    const history = buildActionHistory([
      row(textEvent({ valueBefore: '', value: 'A', inputType, ts: 1 })),
      row(textEvent({ valueBefore: 'A', value: 'AB', inputType, ts: 2 })),
    ]);
    assert.equal(history.length, 2, `${inputType} operations must stay independent`);
    assert.deepEqual(history.map((item) => item.event.inputType), [inputType, inputType]);
    assert.ok(history.every((item) => item.event.coalescedTextOps === undefined));
  }
});

test('coalesced typing replays and verifies the exact target value', async (t) => {
  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const page = await browser.newPage();
  t.after(() => page.close());

  const initialValue = 'seed:';
  const typed = 'a-long-value-that-was-entered-character-by-character-1234567890';
  const expected = initialValue + typed;
  const history = buildActionHistory(longTypingRows(typed, initialValue));
  assert.equal(history.length, 1);

  await page.setContent(`<label>account<input id="account" name="account" aria-label="account" value="${initialValue}"></label>
    <button id="continue" disabled>Continue</button><output id="result"></output>
    <script>
      window.inputProgression = [];
      const account = document.getElementById('account');
      account.addEventListener('input', event => {
        window.inputProgression.push(event.target.value);
        document.getElementById('continue').disabled = event.target.value !== ${JSON.stringify(expected)};
      });
      document.getElementById('continue').addEventListener('click', () => {
        document.getElementById('result').textContent = 'continued';
      });
    </script>`);
  const startedAt = Date.now();
  const result = await replayEvent(page, history[0].event, {
    syncFullFieldValues: true,
    resolveAttempts: 2,
  });
  const replayMs = Date.now() - startedAt;
  assert.equal(result.ok, true);
  assert.equal(result.how, 'batched-text-sequence');
  assert.equal(await page.locator('#account').inputValue(), expected);
  assert.equal(await page.evaluate(() => window.inputProgression.length), typed.length,
    'every recorded input progression must still be dispatched inside the fast batch');
  assert.ok(replayMs < 1000, `batched typing replay took ${replayMs}ms`);

  const click = await replayEvent(page, {
    kind: 'click', tag: 'button', role: 'button', selectors: ['#continue'], ariaLabel: 'Continue',
  }, { resolveAttempts: 2 });
  assert.equal(click.ok, true, 'the final typed value must unlock the dependent action');
  assert.equal(await page.locator('#result').textContent(), 'continued');

  await page.setContent(`<label>account<input id="account" name="account" aria-label="account" value="${initialValue}"></label>
    <script>
      document.getElementById('account').addEventListener('input', event => {
        event.target.value = 'unexpected-target-state';
      });
    </script>`);
  await assert.rejects(
    replayEvent(page, history[0].event, {
      syncFullFieldValues: true,
      resolveAttempts: 2,
    }),
    /target state did not remain stable/,
    'replay must fail closed when the DOM does not retain the exact value'
  );
});

test('real recorder keeps long typing responsive and saves an editable field', async (t) => {
  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await context.route('http://typing.test/form', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><title>Typing speed</title><label>Account<input id="account" name="account" aria-label="Account"></label>',
  }));

  let savedRecord = null;
  const store = {
    kind: 'typing-test',
    createEntry(record) {
      savedRecord = record;
      return {
        id: 'typing-entry', entry_no: 1, step_count: record.steps.length,
        field_count: record.steps.reduce((sum, step) => sum + step.fields.length, 0),
      };
    },
  };
  const engine = new MirrorEngine({ entryStore: store });
  await wireRecorder(engine, context, page);
  await page.goto('http://typing.test/form');
  await engine.startRecording();

  const typed = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const startedAt = Date.now();
  await page.locator('#account').pressSequentially(typed);
  const typingMs = Date.now() - startedAt;
  await page.waitForTimeout(120);
  assert.equal(engine.status().fieldCount, 1, 'the live recorder count must not duplicate the provisional field');
  await engine.saveRecording();

  assert.ok(typingMs < 2000, `recording ${typed.length} characters took ${typingMs}ms`);
  assert.ok(savedRecord, 'the entry must be saved');
  assert.equal(savedRecord.events.length, 1, 'the saved history must contain one compact typing burst');
  assert.equal(savedRecord.events[0].event.textSequence.length, typed.length);
  assert.equal(savedRecord.events[0].event.value, typed);
  assert.ok(savedRecord.steps.some((step) => step.fields.some((field) =>
    field.name === 'account' && field.value && field.value.value === typed
  )), 'the typed field must remain available for edit and replay');
});
