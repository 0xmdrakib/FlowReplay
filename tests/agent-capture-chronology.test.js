'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { chromium } = require('playwright-core');
const installMirrorCapture = require('../src/main/capture-script');
const { capturePageSnapshot } = require('../src/main/capture-script');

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

async function waitForCapture(page) {
  await page.waitForTimeout(220);
}

test('pure capture flushes scroll before synchronous SPA history mutations', () => {
  const originals = new Map();
  const keys = ['window', 'document', 'location', 'history', 'CSS'];
  for (const key of keys) originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));

  const emitted = [];
  const windowListeners = {};
  const documentElement = {
    nodeType: 1,
    tagName: 'HTML',
    id: '',
    scrollLeft: 0,
    scrollTop: 640,
    isContentEditable: false,
    getAttribute() { return null; },
    closest() { return null; },
    matches() { return false; },
  };
  const fakeLocation = { href: 'https://capture.test/start' };
  const fakeHistory = {
    pushState(_state, _title, href) {
      fakeLocation.href = new URL(href, fakeLocation.href).href;
    },
    replaceState(_state, _title, href) {
      fakeLocation.href = new URL(href, fakeLocation.href).href;
    },
  };
  const fakeWindow = {
    __mirrorRecordingCapture: true,
    innerWidth: 1000,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 640,
    CSS: { escape: (value) => String(value) },
    addEventListener(type, listener) {
      windowListeners[type] = listener;
    },
    __mirrorEmit(data) {
      emitted.push(JSON.parse(data));
    },
  };
  const fakeDocument = {
    documentElement,
    scrollingElement: documentElement,
    body: documentElement,
    addEventListener() {},
    querySelectorAll() { return []; },
  };

  try {
    Object.defineProperties(globalThis, {
      window: { configurable: true, writable: true, value: fakeWindow },
      document: { configurable: true, writable: true, value: fakeDocument },
      location: { configurable: true, writable: true, value: fakeLocation },
      history: { configurable: true, writable: true, value: fakeHistory },
      CSS: { configurable: true, writable: true, value: fakeWindow.CSS },
    });
    installMirrorCapture();
    windowListeners.scroll({ timeStamp: 1 });
    fakeHistory.pushState({}, '', '/one?token=1');
    fakeHistory.replaceState({}, '', '/two?token=2');

    assert.deepEqual(emitted.map((event) => event.kind), ['scroll', 'nav', 'nav']);
    assert.equal(emitted[1].href, 'https://capture.test/one?token=1');
    assert.equal(emitted[2].href, 'https://capture.test/two?token=2');
    assert.deepEqual(emitted.map((event) => event.historyOrder), [1, 2, 3]);
  } finally {
    for (const key of keys) {
      const descriptor = originals.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test('pure capture fails closed before file replay and scrubs password values', () => {
  const installSource = installMirrorCapture.toString();
  const fileGate = installSource.indexOf("blockedFile.kind = 'unsupported'");
  const replayableClick = installSource.indexOf("d.kind = 'click'");
  assert.ok(fileGate > 0 && fileGate < replayableClick);
  assert.match(installSource, /blockedPassword\.reason = 'password-input'/);
  const sensitiveGuard = installSource.indexOf("sensitiveType !== 'password' && sensitiveType !== 'file'");
  const sensitiveValueRead = installSource.indexOf('el.innerText || el.value');
  assert.ok(sensitiveGuard > 0 && sensitiveGuard < sensitiveValueRead);
  const snapshotSource = capturePageSnapshot.toString();
  assert.match(snapshotSource, /type === 'password'.*unsupported: true/);
  assert.doesNotMatch(snapshotSource, /files: Array\.prototype\.map/);
});

test('capture history keeps canonical controls, DOM replacements and action order', { skip: process.env.CAPTURE_PURE_ONLY === '1' }, async (t) => {
  const html = [
    '<!doctype html><meta charset="utf-8"><title>Capture chronology</title>',
    '<style>body{min-height:2200px} [role="checkbox"],[role="combobox"],[role="option"]{display:block;min-width:120px;min-height:24px;padding:4px;margin:4px}</style>',
    '<label for="native-choice"><span>Native choice</span></label>',
    '<input id="native-choice" name="nativeChoice" type="checkbox">',
    '<div id="duplicates"></div>',
    '<div id="office" role="combobox" tabindex="0" aria-label="Office" aria-controls="office-list" aria-valuetext=""></div>',
    '<div id="office-list" role="listbox"><div role="option" data-value="Dhaka"><span id="office-option-text">Dhaka</span></div></div>',
    '<input id="amount" name="amount" type="range" min="0" max="100" value="0">',
    '<input id="attachment" name="attachment" type="file">',
    '<div id="scroll-panel" style="height:100px;overflow:auto"><div style="height:600px">Panel content</div></div>',
    '<button id="route" type="button">Route</button>',
    '<script>',
    'var chosenDuplicate = -1;',
    'function renderDuplicates(){',
    '  duplicates.innerHTML = [0,1].map(function(index){',
    '    return "<div role=\\"checkbox\\" aria-label=\\"Same\\" aria-checked=\\"" + (chosenDuplicate === index ? "true" : "false") + "\\" data-index=\\"" + index + "\\">Same</div>";',
    '  }).join("");',
    '}',
    'renderDuplicates();',
    'duplicates.addEventListener("click", function(event){',
    '  var control = event.target.closest("[role=checkbox]");',
    '  if (!control) return;',
    '  chosenDuplicate = Number(control.getAttribute("data-index"));',
    '  renderDuplicates();',
    '});',
    'document.querySelector("[role=option]").addEventListener("click", function(){',
    '  office.setAttribute("aria-valuetext", "Dhaka");',
    '  office.textContent = "Dhaka";',
    '});',
    'office.addEventListener("keydown", function(event){',
    '  if (event.key === "ArrowDown") office.setAttribute("aria-valuetext", "Chattogram");',
    '});',
    'route.addEventListener("click", function(){',
    '  history.pushState({}, "", "/route-one?token=1");',
    '  history.pushState({}, "", "/route-two?token=2");',
    '});',
    '</script>',
  ].join('');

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
  const events = [];
  await context.exposeBinding('__mirrorEmit', (_source, data) => {
    events.push(JSON.parse(data));
  });
  await context.addInitScript('window.__mirrorSnapshotPage = ' + capturePageSnapshot.toString() + ';');
  await context.addInitScript(installMirrorCapture);
  const page = await context.newPage();
  await page.goto('http://127.0.0.1:' + server.address().port + '/start');
  await page.evaluate(() => { window.__mirrorRecordingCapture = true; });

  await page.locator('label[for="native-choice"]').click();
  await waitForCapture(page);
  let segment = events.splice(0);
  assert.equal(segment.filter((event) => event.kind === 'click').length, 1);
  assert.equal(segment.filter((event) => event.kind === 'check').length, 0);
  assert.equal(segment.find((event) => event.kind === 'click').tag, 'input');
  const nativeCheckpoint = segment.find((event) => event.kind === 'checkpoint');
  assert.ok(nativeCheckpoint);
  assert.equal(nativeCheckpoint.snapshot.fields.find((field) => field.name === 'nativeChoice').value.checked, true);

  await page.getByRole('checkbox', { name: 'Same' }).nth(1).click();
  await waitForCapture(page);
  segment = events.splice(0);
  const duplicateCheckpoint = segment.find((event) => event.kind === 'checkpoint');
  assert.ok(duplicateCheckpoint, 'rerendered control lost its checkpoint');
  const duplicateFields = duplicateCheckpoint.snapshot.fields.filter((field) => field.metadata.ariaChecked === 'true');
  assert.equal(duplicateFields.length, 1);
  assert.equal(duplicateFields[0].metadata.touchOrder > 0, true);

  await page.locator('#office-option-text').click();
  await waitForCapture(page);
  segment = events.splice(0);
  const optionClick = segment.find((event) => event.kind === 'click');
  assert.equal(optionClick.role, 'option');
  assert.notEqual(optionClick.tag, 'span');
  const optionCheckpoint = segment.find((event) => event.kind === 'checkpoint');
  assert.ok(optionCheckpoint);
  assert.equal(
    optionCheckpoint.snapshot.fields.find((field) => field.id === 'office').value.value,
    'Dhaka'
  );

  await page.locator('#office').press('ArrowDown');
  await waitForCapture(page);
  segment = events.splice(0);
  const keyboardAction = segment.find((event) => event.kind === 'key' && event.key === 'ArrowDown');
  const keyboardCheckpoint = segment.find((event) => event.kind === 'checkpoint' && event.snapshot);
  const keyboardOutcome = segment.find((event) => event.kind === 'checkpoint' && event.keyOutcome);
  assert.ok(keyboardAction);
  assert.equal(keyboardAction.keyMode, 'control-navigation');
  assert.ok(keyboardCheckpoint);
  assert.equal(keyboardCheckpoint.sourceToken, keyboardAction.historyToken);
  assert.ok(keyboardOutcome);
  assert.equal(keyboardOutcome.sourceToken, keyboardAction.historyToken);
  assert.equal(
    keyboardCheckpoint.snapshot.fields.find((field) => field.id === 'office').value.value,
    'Chattogram'
  );

  await page.locator('#scroll-panel').evaluate((element) => { element.scrollTop = 240; });
  await waitForCapture(page);
  segment = events.splice(0);
  const panelScroll = segment.find((event) => event.kind === 'scroll' && event.scope === 'element');
  assert.ok(panelScroll);
  assert.equal(panelScroll.scope, 'element');
  assert.equal(panelScroll.y, 240);
  assert.equal(panelScroll.selectors[0], '#scroll-panel');

  await page.locator('#amount').focus();
  await page.keyboard.press('Tab');
  await waitForCapture(page);
  segment = events.splice(0);
  const tabAction = segment.find((event) => event.kind === 'key' && event.key === 'Tab');
  assert.ok(tabAction);
  assert.equal(tabAction.keyMode, 'focus-traversal');
  const tabCheckpoint = segment.find((event) => event.kind === 'checkpoint' && event.sourceToken === tabAction.historyToken);
  assert.ok(tabCheckpoint && tabCheckpoint.keyOutcome);
  assert.equal(tabCheckpoint.keyOutcome.focusChanged, true);

  await page.evaluate(() => {
    document.scrollingElement.scrollTop = 800;
    window.dispatchEvent(new Event('scroll'));
    document.getElementById('route').click();
  });
  await waitForCapture(page);
  segment = events.splice(0);
  const ordered = segment.filter((event) => ['scroll', 'click', 'nav'].includes(event.kind));
  assert.deepEqual(ordered.slice(0, 4).map((event) => event.kind), ['scroll', 'click', 'nav', 'nav']);
  assert.equal(Number.isFinite(ordered[0].maxY), true);
  assert.equal(Number.isFinite(ordered[0].progressY), true);
  assert.equal(Number.isFinite(ordered[0].viewportHeight), true);
  assert.equal(typeof ordered[0].atBottom, 'boolean');
  assert.equal(ordered[2].href.endsWith('/route-one?token=1'), true);
  assert.equal(ordered[3].href.endsWith('/route-two?token=2'), true);
  assert.deepEqual(ordered.slice(0, 4).map((event) => event.historyOrder), [
    ordered[0].historyOrder,
    ordered[0].historyOrder + 1,
    ordered[0].historyOrder + 2,
    ordered[0].historyOrder + 3,
  ]);

  await page.locator('#amount').evaluate((element) => {
    element.value = '77';
    element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText' }));
  });
  await page.locator('#attachment').setInputFiles({
    name: 'not-persisted.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('synthetic'),
  });
  await waitForCapture(page);
  segment = events.splice(0);
  const range = segment.find((event) => ['input', 'text-op'].includes(event.kind) && event.name === 'amount');
  assert.ok(range, `range event missing: ${JSON.stringify(segment.map((event) => ({ kind: event.kind, name: event.name, reason: event.reason })))}`);
  assert.equal(range.value, '77');
  const file = segment.find((event) => event.kind === 'unsupported' && event.reason === 'file-input');
  assert.ok(file);
  assert.equal(file.fileCount, 1);
  assert.equal(JSON.stringify(file).includes('not-persisted.txt'), false);
});
