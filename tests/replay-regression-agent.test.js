'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { chromium } = require('playwright-core');
const {
  applyRecordedField,
  hasRecordedField,
  replayTransition,
  verifyRecordedField,
} = require('../src/main/replay');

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

async function localServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

function mainFrame(url) {
  return { main: true, name: '', path: 'main', url };
}

test('Google-style ARIA controls replay in dependency order and remain verified', async (t) => {
  const html = `<!doctype html><title>ARIA form</title>
    <div role="listitem" data-question-id="year-question">
      <div>Filing year</div>
      <div id="runtime-year-9182" role="listbox" tabindex="0" aria-label="Choose an option"
        aria-expanded="false" aria-valuetext=""><span>Select</span></div>
    </div>
    <div id="option-portal" hidden>
      <div role="option" aria-label="2025" data-value="runtime-2025">2025</div>
      <div role="option" aria-label="2026" data-value="runtime-2026">2026</div>
    </div>
    <div role="listitem" data-question-id="documents-question">
      <div>Documents</div>
      <div id="runtime-check-441" role="checkbox" tabindex="0" aria-label="Certificate"
        data-answer-value="Certificate" aria-checked="false" aria-disabled="true">Certificate</div>
    </div>
    <div role="listitem" data-question-id="contact-question">
      <div>Contact method</div>
      <div role="radiogroup">
        <div id="runtime-radio-email" role="radio" tabindex="0" aria-label="Email"
          data-answer-value="Email" aria-checked="false" aria-disabled="true">Email</div>
        <div role="radio" tabindex="0" aria-label="Collection"
          data-answer-value="Collection" aria-checked="false" aria-disabled="true">Collection</div>
      </div>
    </div>
    <div role="listitem" data-question-id="notify-question">
      <div>Notifications</div>
      <div id="runtime-switch" role="switch" tabindex="0" aria-label="Notify me"
        aria-checked="false" aria-disabled="true">Notify me</div>
    </div>
    <div role="listitem" data-question-id="first-details">
      <div>First details</div><textarea aria-label="Your answer"></textarea>
    </div>
    <div role="listitem" data-question-id="second-details">
      <div>Second details</div><textarea id="runtime-answer-1" aria-label="Your answer" disabled></textarea>
    </div>
    <script>
      window.replayOrder = [];
      const year = document.querySelector('[role="listbox"]');
      const portal = document.getElementById('option-portal');
      year.addEventListener('click', () => {
        year.setAttribute('aria-expanded', 'true');
        portal.hidden = false;
      });
      portal.addEventListener('click', (event) => {
        const option = event.target.closest('[role="option"]');
        if (!option) return;
        window.replayOrder.push('year');
        year.setAttribute('aria-valuetext', option.getAttribute('aria-label'));
        year.setAttribute('aria-expanded', 'false');
        portal.hidden = true;
        setTimeout(() => {
          document.querySelector('[role="checkbox"]').setAttribute('aria-disabled', 'false');
          document.querySelectorAll('[role="radio"]').forEach((node) => node.setAttribute('aria-disabled', 'false'));
          document.querySelector('[role="switch"]').setAttribute('aria-disabled', 'false');
          const oldAnswer = document.querySelector('[data-question-id="second-details"] textarea');
          const replacement = oldAnswer.cloneNode();
          replacement.id = 'runtime-answer-' + Date.now();
          replacement.disabled = false;
          replacement.addEventListener('input', function replaceOnce() {
            const next = this.cloneNode();
            next.id = 'runtime-answer-' + (Date.now() + 1);
            next.value = this.value;
            this.replaceWith(next);
          }, { once: true });
          oldAnswer.replaceWith(replacement);
        }, 240);
      });
      document.querySelector('[role="checkbox"]').addEventListener('click', function () {
        window.replayOrder.push('checkbox');
        this.setAttribute('aria-checked', this.getAttribute('aria-checked') !== 'true' ? 'true' : 'false');
      });
      document.querySelectorAll('[role="radio"]').forEach((control) => control.addEventListener('click', function () {
        window.replayOrder.push('radio');
        this.closest('[role="radiogroup"]').querySelectorAll('[role="radio"]').forEach((node) => node.setAttribute('aria-checked', 'false'));
        this.setAttribute('aria-checked', 'true');
      }));
      document.querySelector('[role="switch"]').addEventListener('click', function () {
        window.replayOrder.push('switch');
        this.setAttribute('aria-checked', this.getAttribute('aria-checked') !== 'true' ? 'true' : 'false');
      });
    </script>`;
  const origin = await localServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.goto(`${origin}/forms/runtime-target?session=target`);
  const recordedUrl = `${origin}/forms/recorded-source?session=source`;
  const fields = [
    {
      tag: 'div', type: 'listbox', id: 'recorded-year-1', label: 'Choose an option',
      selectors: ['#recorded-year-1'], value: { kind: 'custom-select', value: '2026' },
      metadata: { role: 'listbox', questionText: 'Filing year', frame: mainFrame(recordedUrl), touchOrder: 1 },
    },
    {
      tag: 'div', type: 'checkbox', id: 'recorded-check-1', label: 'Certificate',
      selectors: ['#recorded-check-1'], value: { kind: 'checked', checked: true, value: 'Certificate' },
      metadata: { role: 'checkbox', questionText: 'Documents', frame: mainFrame(recordedUrl), touchOrder: 2 },
    },
    {
      tag: 'div', type: 'radio', id: 'recorded-radio-1', label: 'Email',
      selectors: ['#recorded-radio-1'], value: { kind: 'radio', checked: true, value: 'Email' },
      metadata: { role: 'radio', questionText: 'Contact method', frame: mainFrame(recordedUrl), touchOrder: 3 },
    },
    {
      tag: 'div', type: 'switch', id: 'recorded-switch-1', label: 'Notify me',
      selectors: ['#recorded-switch-1'], value: { kind: 'checked', checked: true, value: 'on' },
      metadata: { role: 'switch', questionText: 'Notifications', frame: mainFrame(recordedUrl), touchOrder: 4 },
    },
    {
      tag: 'textarea', type: 'textarea', id: 'recorded-answer-2', label: 'Your answer',
      selectors: ['#recorded-answer-2'], value: { kind: 'text', value: 'Synthetic second response' },
      metadata: { role: '', questionText: 'Second details', frame: mainFrame(recordedUrl), touchOrder: 5 },
    },
  ];

  for (const field of fields.sort((a, b) => a.metadata.touchOrder - b.metadata.touchOrder)) {
    await applyRecordedField(page, field);
    await verifyRecordedField(page, field);
  }

  assert.equal(await page.getByRole('checkbox', { name: 'Certificate' }).getAttribute('aria-checked'), 'true');
  assert.equal(await page.getByRole('radio', { name: 'Email' }).getAttribute('aria-checked'), 'true');
  assert.equal(await page.getByRole('switch', { name: 'Notify me' }).getAttribute('aria-checked'), 'true');
  assert.equal(await page.getByText('First details').locator('xpath=ancestor::*[@role="listitem"][1]').getByLabel('Your answer').inputValue(), '');
  assert.equal(
    await page.getByText('Second details').locator('xpath=ancestor::*[@role="listitem"][1]').getByLabel('Your answer').inputValue(),
    'Synthetic second response'
  );
  assert.deepEqual(await page.evaluate(() => window.replayOrder), ['year', 'checkbox', 'radio', 'switch']);
});

test('frame targeting survives dynamic IDs and same-origin path/query variation', async (t) => {
  let origin;
  origin = await localServer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url.startsWith('/embedded-target')) {
      res.end('<!doctype html><div role="listitem"><div>Framed question</div><textarea id="runtime-frame-answer" aria-label="Your answer"></textarea></div>');
      return;
    }
    res.end(`<!doctype html><div role="listitem"><div>Framed question</div><textarea id="main-distractor" aria-label="Your answer"></textarea></div>
      <iframe name="answer-frame" src="${origin}/embedded-target?session=target"></iframe>`);
  });
  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.goto(`${origin}/outer-target?profile=target`);
  const field = {
    tag: 'textarea', type: 'textarea', id: 'recorded-frame-answer', label: 'Your answer',
    selectors: ['#recorded-frame-answer'], value: { kind: 'text', value: 'Synthetic framed response' },
    metadata: {
      questionText: 'Framed question',
      frame: { main: false, name: 'answer-frame', path: '0', url: `${origin}/embedded-recorded?session=source` },
    },
  };

  await applyRecordedField(page, field);
  await verifyRecordedField(page, field);

  assert.equal(await page.locator('#main-distractor').inputValue(), '');
  assert.equal(await page.frameLocator('iframe').getByLabel('Your answer').inputValue(), 'Synthetic framed response');
});

test('final ARIA submit action resolves and a legacy confirmation ghost is not replayed', async (t) => {
  let confirmations = 0;
  let origin;
  origin = await localServer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url.startsWith('/formResponse')) {
      confirmations++;
      res.end('<!doctype html><title>Complete</title><main>Response recorded</main>');
      return;
    }
    res.end(`<!doctype html><title>Local form</title>
      <textarea aria-label="Your answer"></textarea>
      <div id="runtime-submit" role="button" tabindex="0" aria-label="Submit">Submit</div>
      <script>document.getElementById('runtime-submit').addEventListener('click', () => location.href = '${origin}/formResponse?profile=target')</script>`);
  });
  const browser = await launchChromeOrSkip(t);
  if (!browser) return;
  const page = await browser.newPage();
  t.after(() => page.close());
  const sourceUrl = `${origin}/viewform?profile=source`;
  await page.goto(`${origin}/viewform?profile=target`);
  assert.equal(await page.locator('div[aria-label="Submit"]').count(), 1);

  await replayTransition(page, {
    kind: 'click',
    tag: 'div',
    role: 'button',
    text: 'Submit',
    selectors: ['div[aria-label="Submit"]'],
    frame: mainFrame(sourceUrl),
    expectedUrl: `${origin}/formResponse?profile=source`,
  });

  assert.equal(new URL(page.url()).pathname, '/formResponse');
  assert.equal(confirmations, 1, 'the final transition must execute exactly once');

  const staleField = {
    tag: 'textarea', type: 'textarea', label: 'Your answer', selectors: ['textarea[aria-label="Your answer"]'],
    value: { kind: 'text', value: 'Synthetic stale response' },
    metadata: { frame: mainFrame(sourceUrl) },
  };
  assert.equal(await hasRecordedField(page, staleField), true, 'legacy pre-submit snapshot should be recognized as stale');
  assert.equal((await applyRecordedField(page, staleField)).skipped, true);
  assert.equal(await verifyRecordedField(page, staleField), true);
});
