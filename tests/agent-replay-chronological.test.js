'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright-core');
const {
  replayEvent,
  __historyReplayTest,
} = require('../src/main/replay');

const { candidateScore, historyEventDescriptor } = __historyReplayTest;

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

test('history descriptors preserve semantics without treating entered text as a label', () => {
  const input = historyEventDescriptor({
    kind: 'input',
    tag: 'input',
    type: 'text',
    name: 'tin',
    ariaLabel: 'TIN',
    text: 'synthetic-entered-value',
    value: '12345',
  }, false);
  assert.equal(input.action, false);
  assert.equal(input.label, 'TIN');
  assert.deepEqual(input.value, { kind: 'text', value: '12345', contentEditable: false });
  assert.equal(input.metadata.role, 'textbox');

  const check = historyEventDescriptor({
    kind: 'check',
    tag: 'input',
    type: 'checkbox',
    name: 'agree',
    ariaLabel: 'Accept terms',
    checked: true,
    value: 'yes',
  }, false);
  assert.deepEqual(check.value, { kind: 'checked', checked: true, value: 'yes', group: undefined });
  assert.equal(check.metadata.role, 'checkbox');

  const click = historyEventDescriptor({
    kind: 'click',
    tag: 'button',
    text: 'Continue',
  }, true);
  assert.equal(click.action, true);
  assert.equal(click.metadata.role, 'button');
  assert.equal(click.label, 'Continue');
});

test('action scoring rejects a semantically conflicting unique selector', () => {
  const descriptor = historyEventDescriptor({
    kind: 'click',
    tag: 'button',
    ariaLabel: 'Continue',
  }, true);
  const correct = {
    tag: 'button', type: '', role: 'button', name: '', id: 'runtime-next',
    href: '', label: 'Continue', text: 'Continue',
  };
  const wrong = { ...correct, label: 'Delete entry', text: 'Delete entry' };
  assert.ok(candidateScore(correct, descriptor) > 0);
  assert.equal(candidateScore(wrong, descriptor), -Infinity);
});

test('covered structural click activates its handler before a dependent text field', async (t) => {
  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<!doctype html>
    <div style="position:relative;width:260px;height:44px">
      <div id="recorded-surface" style="position:absolute;inset:0;background:#eee"></div>
      <input id="runtime-field" disabled aria-label="Dependent field"
        style="position:absolute;inset:0;z-index:2;width:100%;height:100%">
    </div>
    <script>
      window.structuralActivations = 0;
      document.getElementById('recorded-surface').addEventListener('click', () => {
        window.structuralActivations++;
        document.getElementById('runtime-field').disabled = false;
      });
    </script>`);

  const click = await replayEvent(page, {
    kind: 'click', tag: 'div', selectors: ['#recorded-surface'], documentUrl: page.url(),
    frame: { main: true, path: 'main' },
  }, { resolveAttempts: 2 });
  assert.equal(click.ok, true);
  assert.equal(click.how, 'covered-structural-target');
  assert.equal(await page.evaluate(() => window.structuralActivations), 1);

  const input = await replayEvent(page, {
    kind: 'input', tag: 'input', type: 'text', selectors: ['#runtime-field'],
    ariaLabel: 'Dependent field', value: 'synthetic-dependent-value',
    documentUrl: page.url(), frame: { main: true, path: 'main' },
  }, { resolveAttempts: 2, syncFullFieldValues: true });
  assert.equal(input.ok, true);
  assert.equal(await page.locator('#runtime-field').inputValue(), 'synthetic-dependent-value');
});

test('covered command control remains strict and is never DOM-activated', async (t) => {
  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<!doctype html>
    <div style="position:relative;width:220px;height:44px">
      <button id="strict-command" style="position:absolute;inset:0">Continue</button>
      <div style="position:absolute;inset:0;z-index:2"></div>
    </div>
    <script>
      window.commandActivations = 0;
      document.getElementById('strict-command').addEventListener('click', () => window.commandActivations++);
    </script>`);

  await assert.rejects(replayEvent(page, {
    kind: 'click', tag: 'button', role: 'button', selectors: ['#strict-command'],
    ariaLabel: 'Continue', documentUrl: page.url(), frame: { main: true, path: 'main' },
  }, { resolveAttempts: 2 }), /history click replay failed: target is covered by another element/);
  assert.equal(await page.evaluate(() => window.commandActivations), 0);
});

test('replay.js contains no coordinate fallback path', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'replay.js'), 'utf8');
  assert.doesNotMatch(source, /coordFallback|clickByFraction|mouse\.click/);
});

test('click, input, select, check, key and scroll replay semantically and verify state', async (t) => {
  const html = `<!doctype html>
    <meta charset="utf-8">
    <button id="runtime-open-91" aria-label="Open panel">Open</button>
    <section id="panel" hidden>
      <label>Account <input id="runtime-account-32" name="account" aria-label="Account"></label>
      <label>Year
        <select id="runtime-year-73" name="year" aria-label="Year">
          <option value="">Choose</option>
          <option value="2025">2025</option>
          <option value="2026">2026</option>
        </select>
      </label>
      <label><input id="runtime-agree-44" name="agree" type="checkbox" value="yes" aria-label="Accept terms"> Accept</label>
    </section>
    <div style="height:2200px"></div>
    <script>
      window.replayLog = [];
      document.querySelector('[aria-label="Open panel"]').addEventListener('click', () => {
        panel.hidden = false;
        replayLog.push('open');
      });
      document.querySelector('[name="account"]').addEventListener('input', (event) => {
        replayLog.push('input:' + event.target.value);
      });
      document.querySelector('[name="account"]').addEventListener('keydown', (event) => {
        if (event.key === 'Enter') replayLog.push('key:Enter');
      });
      document.querySelector('[name="year"]').addEventListener('change', (event) => {
        replayLog.push('select:' + event.target.value);
      });
      document.querySelector('[name="agree"]').addEventListener('change', (event) => {
        replayLog.push('check:' + event.target.checked);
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
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.goto('http://127.0.0.1:' + server.address().port);

  const settings = {
    syncFullFieldValues: true,
    resolveAttempts: 2,
  };
  const events = [
    {
      kind: 'click', tag: 'button', ariaLabel: 'Open panel',
      selectors: ['#recorded-open'], frac: { x: 0.99, y: 0.99 },
    },
    {
      kind: 'input', tag: 'input', type: 'text', name: 'account', ariaLabel: 'Account',
      selectors: ['#recorded-account'], value: 'AB',
    },
    {
      kind: 'select', tag: 'select', name: 'year', ariaLabel: 'Year',
      selectors: ['#recorded-year'], value: '2026',
    },
    {
      kind: 'check', tag: 'input', type: 'checkbox', name: 'agree', ariaLabel: 'Accept terms',
      selectors: ['#recorded-agree'], value: 'yes', checked: true,
    },
    {
      kind: 'key', tag: 'input', type: 'text', name: 'account', ariaLabel: 'Account',
      selectors: ['#recorded-account'], key: 'Enter',
    },
    { kind: 'scroll', selectors: [], x: 0, y: 400 },
  ];

  for (const event of events) {
    const result = await replayEvent(page, event, settings);
    assert.equal(result.ok, true, event.kind + ' should replay');
  }

  assert.equal(await page.locator('[name="account"]').inputValue(), 'AB');
  assert.equal(await page.locator('[name="year"]').inputValue(), '2026');
  assert.equal(await page.locator('[name="agree"]').isChecked(), true);
  assert.equal(await page.evaluate(() => window.scrollY), 400);
  assert.deepEqual(await page.evaluate(() => window.replayLog), [
    'open',
    'input:AB',
    'select:2026',
    'check:true',
    'key:Enter',
  ]);

  const unresolved = await replayEvent(page, {
    kind: 'click',
    tag: 'button',
    ariaLabel: 'Missing action',
    selectors: ['#recorded-missing'],
    frac: { x: 0.5, y: 0.5 },
  }, { resolveAttempts: 1 });
  assert.deepEqual(unresolved, { ok: false, reason: 'not-found' });
  assert.deepEqual(await page.evaluate(() => window.replayLog), [
    'open',
    'input:AB',
    'select:2026',
    'check:true',
    'key:Enter',
  ]);
});

test('clamped scroll preserves single-page dependency order without weakening field verification', async (t) => {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const height = url.searchParams.get('profile') === 'target' ? 1100 : 3000;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><style>body{min-height:${height}px}</style>
      <button id="continue" aria-label="Continue" hidden>Continue</button>
      <label>Unlocked value <input name="unlocked" aria-label="Unlocked value" hidden></label>
      <script>
        window.actionLog = [];
        addEventListener('scroll', () => {
          if (scrollY >= 300) { document.getElementById('continue').hidden = false; actionLog.push('scroll-unlock'); }
        });
        document.getElementById('continue').onclick = () => { document.querySelector('[name=unlocked]').hidden = false; actionLog.push('continue'); };
        document.querySelector('[name=unlocked]').oninput = event => actionLog.push('input:' + event.target.value);
      </script>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.goto(`http://127.0.0.1:${server.address().port}/?profile=target`);

  const scroll = await replayEvent(page, {
    kind: 'scroll', x: 0, y: 1800, selectors: [],
    frame: { main: true, path: 'main' },
  }, {});
  assert.equal(scroll.ok, true);
  assert.equal(scroll.clamped, true);
  assert.equal(await page.getByRole('button', { name: 'Continue' }).isVisible(), true);

  const click = await replayEvent(page, {
    kind: 'click', tag: 'button', role: 'button', ariaLabel: 'Continue', selectors: ['#recorded-continue'],
  }, { resolveAttempts: 2 });
  assert.equal(click.ok, true);

  const input = await replayEvent(page, {
    kind: 'input', tag: 'input', type: 'text', name: 'unlocked', ariaLabel: 'Unlocked value',
    selectors: ['#recorded-unlocked'], value: 'verified',
  }, { syncFullFieldValues: true, resolveAttempts: 2 });
  assert.equal(input.ok, true);
  assert.equal(await page.locator('[name=unlocked]').inputValue(), 'verified');
  assert.deepEqual(await page.evaluate(() => window.actionLog), ['scroll-unlock', 'continue', 'input:verified']);
});

test('iframe scroll clamps in the recorded frame and rejects a missing frame', async (t) => {
  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent('<!doctype html><iframe name="work-frame" srcdoc="<style>body{min-height:900px}</style><p>Frame</p>"></iframe>');
  await page.locator('iframe').contentFrame().locator('body').waitFor();

  const applied = await replayEvent(page, {
    kind: 'scroll', x: 0, y: 5000, selectors: [],
    frame: { main: false, path: '0', name: 'work-frame', url: 'about:srcdoc' },
  }, {});
  assert.equal(applied.ok, true);
  assert.equal(applied.clamped, true);

  const missing = await replayEvent(page, {
    kind: 'scroll', x: 0, y: 500, selectors: [],
    frame: { main: false, path: '9', name: 'missing-frame', url: 'https://invalid.example/frame' },
  }, {});
  assert.deepEqual(missing, { ok: true, skipped: true, reason: 'recorded scroll frame is unavailable' });

  const requiredAfterMissingFrame = await replayEvent(page, {
    kind: 'input', tag: 'input', type: 'text', name: 'required-after-scroll',
    ariaLabel: 'Required after scroll', selectors: ['#missing-required'], value: 'verified',
    frame: { main: false, path: '9', name: 'missing-frame', url: 'https://invalid.example/frame' },
  }, { syncFullFieldValues: true, resolveAttempts: 1 });
  assert.deepEqual(requiredAfterMissingFrame, { ok: false, reason: 'not-found' });
});

test('nested scrollable element uses its own range and a missing visual scroller is nonfatal', async (t) => {
  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent('<!doctype html><div id="panel" style="height:100px;overflow:auto"><div style="height:300px">Panel</div></div>');

  const applied = await replayEvent(page, {
    kind: 'scroll', scope: 'element', selectors: ['#panel'], x: 0, y: 500,
    maxY: 500, progressY: 1, atBottom: true, frame: { main: true, path: 'main' },
  }, {});
  assert.equal(applied.ok, true);
  assert.equal(applied.clamped, true);
  assert.equal(await page.locator('#panel').evaluate((element) => element.scrollTop), 200);

  const missing = await replayEvent(page, {
    kind: 'scroll', scope: 'element', selectors: ['#missing-panel'], x: 0, y: 200,
    frame: { main: true, path: 'main' },
  }, { resolveAttempts: 1 });
  assert.deepEqual(missing, { ok: true, skipped: true, reason: 'recorded scroll element is unavailable' });
});

test('bottom scroll follows lazy layout growth before the dependent action continues', async (t) => {
  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<!doctype html><style>body{min-height:1200px}</style>
    <button id="after-lazy" hidden>After lazy load</button>
    <script>
      let expanded = false;
      addEventListener('scroll', () => {
        const max = document.scrollingElement.scrollHeight - innerHeight;
        if (!expanded && scrollY >= max - 2) {
          expanded = true;
          const more = document.createElement('div');
          more.style.height = '1800px';
          document.body.append(more);
        } else if (expanded && scrollY >= max - 2) {
          document.getElementById('after-lazy').hidden = false;
        }
      });
    </script>`);

  const result = await replayEvent(page, {
    kind: 'scroll', x: 0, y: 900, maxY: 900, atBottom: true, selectors: [],
    frame: { main: true, path: 'main' },
  }, {});
  assert.equal(result.ok, true);
  const position = await page.evaluate(() => ({
    y: scrollY,
    maxY: document.scrollingElement.scrollHeight - innerHeight,
    unlocked: !document.getElementById('after-lazy').hidden,
  }));
  assert.ok(Math.abs(position.y - position.maxY) <= 2);
  assert.equal(position.unlocked, true);
});

test('keyboard replay follows verified semantic replacements and fails closed on ambiguous Enter', async (t) => {
  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<!doctype html>
    <input id="replacement" name="source" aria-label="Source field">
    <input id="after-tab" aria-label="After Tab" hidden>
    <button id="runtime-submit" name="continue" aria-label="Continue">Continue</button>
    <input id="unrelated" aria-label="Unrelated field">
    <div id="overlay" role="dialog">Overlay</div>
    <script>
      window.keyLog = [];
      addEventListener('keydown', event => {
        keyLog.push(event.key);
        if (event.key === 'Tab') document.getElementById('after-tab').hidden = false;
        if (event.key === 'Escape') document.getElementById('overlay').hidden = true;
      });
      document.getElementById('runtime-submit').addEventListener('keydown', event => {
        if (event.key === 'Enter') event.currentTarget.dataset.entered = 'yes';
      });
    </script>`);

  const exactEnter = await replayEvent(page, {
    kind: 'key', key: 'Enter', keyMode: 'activation', tag: 'button', role: 'button',
    name: 'continue', ariaLabel: 'Continue', selectors: ['#recorded-submit'],
    frame: { main: true, path: 'main' },
  }, { resolveAttempts: 1 });
  assert.equal(exactEnter.ok, true);
  assert.equal(await page.locator('#runtime-submit').getAttribute('data-entered'), 'yes');

  await page.locator('#replacement').focus();
  const tab = await replayEvent(page, {
    kind: 'key', key: 'Tab', keyMode: 'focus-traversal', tag: 'input', type: 'text',
    name: 'source', ariaLabel: 'Source field', selectors: ['#removed-recorded-input'],
    frame: { main: true, path: 'main' },
    keyOutcome: {
      focusAfter: { tag: 'input', type: 'text', ariaLabel: 'After Tab', documentFocus: false },
      uiBefore: { popupCount: 1 },
      uiAfter: { popupCount: 1 },
    },
  }, { resolveAttempts: 1 });
  assert.equal(tab.ok, true);
  assert.equal(tab.how, 'verified-focused-key');
  assert.equal(await page.getByLabel('After Tab').isVisible(), true);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'after-tab');

  const escape = await replayEvent(page, {
    kind: 'key', key: 'Escape', keyMode: 'dismiss', tag: 'div', selectors: ['#closed-popup'],
    frame: { main: true, path: 'main' },
    keyOutcome: {
      focusAfter: { tag: 'body', documentFocus: true },
      uiBefore: { popupCount: 1 },
      uiAfter: { popupCount: 0 },
    },
  }, { resolveAttempts: 1 });
  assert.equal(escape.ok, true);
  assert.equal(await page.locator('#overlay').isHidden(), true);

  await page.locator('#unrelated').focus();
  const missingEnter = await replayEvent(page, {
    kind: 'key', key: 'Enter', keyMode: 'control-command', tag: 'button', role: 'button',
    ariaLabel: 'Missing submit', selectors: ['#missing-submit'], frame: { main: true, path: 'main' },
  }, { resolveAttempts: 1 });
  assert.deepEqual(missingEnter, { ok: false, reason: 'not-found' });
  assert.equal(await page.locator('#unrelated').getAttribute('data-entered'), null);
});

test('keyboard replay stays in the recorded semantic iframe when frame order changes', async (t) => {
  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const page = await browser.newPage();
  t.after(() => page.close());
  const child = `<button id="run" aria-label="Run action">Run</button>
    <script>document.getElementById('run').addEventListener('keydown', event => {
      if (event.key === 'Enter') event.currentTarget.dataset.entered = 'yes';
    });</script>`;
  await page.setContent(`<!doctype html>
    <iframe name="decoy" srcdoc="${child.replace(/"/g, '&quot;')}"></iframe>
    <iframe name="recorded-frame" srcdoc="${child.replace(/"/g, '&quot;')}"></iframe>`);

  const result = await replayEvent(page, {
    kind: 'key', key: 'Enter', keyMode: 'activation', tag: 'button', role: 'button',
    ariaLabel: 'Run action', selectors: ['#run'],
    frame: { main: false, path: '0', name: 'recorded-frame', url: 'about:srcdoc' },
  }, { resolveAttempts: 1 });

  assert.equal(result.ok, true);
  const decoy = page.frame({ name: 'decoy' });
  const recorded = page.frame({ name: 'recorded-frame' });
  assert.equal(await decoy.locator('#run').getAttribute('data-entered'), null);
  assert.equal(await recorded.locator('#run').getAttribute('data-entered'), 'yes');
});
