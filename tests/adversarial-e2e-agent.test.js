'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EntryStore } = require('../src/main/entry-store');
const { MirrorEngine } = require('../src/main/mirror-engine');

const fixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'adversarial-form-agent.html'));
const SYNTHETIC = Object.freeze({
  tax: 'agent-tax-value',
  branch: 'agent-branch-value',
  reference: 'agent-reference-value',
  duplicate: 'agent-duplicate-value',
  submission: 'agent-submission-value',
});

async function createFixtureServer(t) {
  const posts = { source: 0, target: 0, unknown: 0 };
  const server = http.createServer((req, res) => {
    const requestUrl = new URL(req.url, 'http://127.0.0.1');
    const respond = () => {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(fixture);
    };

    if (req.method === 'POST') {
      const profile = requestUrl.searchParams.get('profile');
      if (profile === 'source' || profile === 'target') posts[profile] += 1;
      else posts.unknown += 1;
      req.resume();
      req.once('end', respond);
      return;
    }
    respond();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close(resolve);
  }));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    posts,
  };
}

async function createRealProfileHarness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-mirror-adversarial-agent-'));
  const store = new EntryStore(path.join(root, 'store'));
  const engine = new MirrorEngine({ entryStore: store });

  t.after(async () => {
    await engine.stop().catch(() => {});
    if (store.db && typeof store.db.close === 'function') store.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  try {
    await engine.openRecorder({
      leaderProfile: { dir: path.join(root, 'profile-recorder') },
      leaderArgs: ['--disable-background-networking'],
      headless: true,
    });
  } catch (error) {
    if (/spawn EPERM|Access is denied/i.test(String(error && error.message || error))) {
      t.skip('Chrome process launch is blocked in this environment.');
      return null;
    }
    throw new Error(`real Chrome recorder launch failed: ${firstLine(error)}`);
  }

  return {
    engine,
    store,
    root,
    source: engine.recorderPage,
    async openTarget(url) {
      try {
        await engine.openTarget({
          followerProfile: { dir: path.join(root, 'profile-target') },
          followerArgs: ['--disable-background-networking'],
          headless: true,
        });
        await engine.targetPage.goto(url, { waitUntil: 'domcontentloaded' });
        return engine.targetPage;
      } catch (error) {
        throw new Error(`real Chrome target launch failed: ${firstLine(error)}`);
      }
    },
    async replayNext() {
      try {
        return await engine.replayNext({
          followerProfile: { dir: path.join(root, 'profile-target') },
          followerArgs: ['--disable-background-networking'],
          headless: true,
        });
      } catch (error) {
        throw new Error(`Profile 2 replay failed: ${firstLine(error)}`);
      }
    },
  };
}

function firstLine(error) {
  return String((error && error.message) || error).split(/\r?\n/, 1)[0];
}

async function eventually(predicate, message, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  assert.fail(message);
}

function logicalName(field) {
  return field.name || field.label || field.type;
}

function normalizeAuditSelector(selector) {
  return String(selector || '')
    .replace(/([#._-])\d{5,}/g, '$1#')
    .replace(/(["'=])\d{5,}(["'\]])/g, '$1#$2');
}

function auditKeys(item) {
  const frame = item.frame || {};
  const frameKey = frame.main === false ? `frame:${frame.path || frame.name || 'child'}` : 'frame:main';
  const tag = String(item.tag || '').toLowerCase();
  const type = String(item.type || item.role || '').toLowerCase();
  const keys = [];
  if (item.name) keys.push(`${frameKey}|name:${tag}|${type}|${item.name}`);
  for (const selector of item.selectors || []) keys.push(`${frameKey}|selector:${normalizeAuditSelector(selector)}`);
  return [...new Set(keys)];
}

function missingInteractionTopology(recording) {
  const savedKeys = new Set();
  for (const step of recording && recording.steps || []) {
    for (const field of step.fields || []) {
      for (const key of auditKeys({
        frame: field.metadata && field.metadata.frame,
        tag: field.tag,
        type: field.type,
        role: field.metadata && field.metadata.role,
        name: field.name,
        selectors: field.selectors,
      })) savedKeys.add(key);
    }
  }

  return (recording && recording.events || []).flatMap((row) => {
    const event = row.event || row;
    const isData = ['input', 'text-op', 'select', 'check'].includes(event.kind) ||
      (event.kind === 'click' && ['checkbox', 'radio', 'switch'].includes(String(event.role || '').toLowerCase()));
    if (!isData) return [];
    const keys = auditKeys(event);
    if (!keys.length || keys.some((key) => savedKeys.has(key))) return [];
    return [{
      step: row.stepIndex == null ? row.step_index : row.stepIndex,
      kind: event.kind || '',
      frame: event.frame && (event.frame.main === false ? event.frame.path || event.frame.name || 'child' : 'main'),
      name: event.name || '',
      tag: event.tag || '',
      type: event.type || event.role || '',
      selector: normalizeAuditSelector(event.selectors && event.selectors[0]),
    }];
  });
}

async function saveWithTopology(engine) {
  try {
    return await engine.saveRecording();
  } catch (error) {
    const missing = missingInteractionTopology(engine.recording);
    throw new Error(`${firstLine(error)} Missing interaction topology: ${JSON.stringify(missing)}`);
  }
}

function assertNoDuplicateLogicalFields(entry) {
  for (const [index, step] of entry.steps.entries()) {
    const names = step.fields.map((field) => [
      field.metadata && field.metadata.frame && field.metadata.frame.path,
      field.name,
      field.label,
      field.type,
      field.value && field.value.value,
    ].join('|'));
    assert.equal(new Set(names).size, names.length, `recording step ${index + 1} contains a duplicate logical field`);
  }
}

test('adversarial matrix: ordered dependent fields, navigation, custom dropdown, iframe, SPA rerender and query drift', { timeout: 90000 }, async (t) => {
  const web = await createFixtureServer(t);
  const harness = await createRealProfileHarness(t);
  if (!harness) return;
  const { engine, store, source } = harness;

  await source.goto(`${web.origin}/workflow-agent/step-one?profile=source&volatile=record`, { waitUntil: 'domcontentloaded' });
  await engine.startRecording();

  await source.getByLabel('Assessment year').selectOption({ label: '2026' });
  const sourceTax = source.getByRole('textbox', { name: 'Tax identifier' });
  await sourceTax.waitFor({ state: 'visible' });
  await sourceTax.fill(SYNTHETIC.tax);
  await eventually(() => source.getByRole('button', { name: 'Continue' }).isEnabled(), 'dependent Continue control did not unlock');
  await Promise.all([
    source.waitForURL(/\/workflow-agent\/step-two\?/),
    source.getByRole('button', { name: 'Continue' }).click(),
  ]);

  await source.getByRole('combobox', { name: 'Office' }).click();
  await source.getByRole('option', { name: 'North office' }).click();
  const sourceBranch = source.frameLocator('iframe[name="branch-frame-agent"]').getByRole('textbox', { name: 'Branch code' });
  await sourceBranch.waitFor({ state: 'visible' });
  await sourceBranch.fill(SYNTHETIC.branch);
  const sourceConfirm = source.getByRole('checkbox', { name: 'Confirm accuracy' });
  await eventually(() => sourceConfirm.isEnabled(), 'iframe dependency did not unlock the confirmation control');
  await sourceConfirm.check();
  await eventually(() => source.getByRole('button', { name: 'Review' }).isEnabled(), 'Review control did not unlock');
  await Promise.all([
    source.waitForURL(/\/workflow-agent\/review\?/),
    source.getByRole('button', { name: 'Review' }).click(),
  ]);

  await source.getByRole('textbox', { name: 'Reference code' }).fill(SYNTHETIC.reference);
  await eventually(
    async () => (await source.getByRole('textbox', { name: 'Reference code' }).inputValue()) === SYNTHETIC.reference,
    'reactive reference control did not retain its recorded state'
  );
  const savedSummary = await saveWithTopology(engine);
  const saved = store.getEntry(savedSummary.id);

  assert.equal(engine.status().recording, false, 'Save Entry did not stop recording');
  assert.equal(engine.status().recorderOpen, true, 'Save Entry unexpectedly closed Profile 1');
  assert.equal(saved.steps.length, 3, 'the chained workflow was not saved as exactly three page steps');
  assert.deepEqual(saved.steps[0].fields.map(logicalName), ['fiscal_year', 'tax_identifier'], 'step 1 interaction order was not preserved');
  assert.deepEqual(saved.steps[1].fields.map(logicalName), ['Office', 'branch_code', 'confirm_accuracy'], 'step 2 interaction order was not preserved');
  assert.deepEqual(saved.steps[2].fields.map(logicalName), ['reference_code'], 'SPA review field was not captured exactly once');
  assert.equal(saved.steps[0].next_action && saved.steps[0].next_action.text.trim(), 'Continue', 'full navigation transition was not recorded');
  assert.equal(saved.steps[1].next_action && saved.steps[1].next_action.text.trim(), 'Review', 'SPA transition was not recorded');
  assert.equal(saved.steps[2].next_action, null, 'the review step must not contain an automatic final submit');
  assertNoDuplicateLogicalFields(saved);

  const orderedEvents = saved.events.map((item) => item.event).filter(Boolean);
  assert.ok(orderedEvents.every((event, index) => event.historyIndex === index), 'history indexes are not canonical');
  const reviewClickIndex = orderedEvents.findIndex((event) => event.kind === 'click' && event.id === 'review-agent');
  const reviewNavigationIndex = orderedEvents.findIndex((event) => event.kind === 'nav' && /\/workflow-agent\/review/.test(event.href || ''));
  const reviewScrollIndex = orderedEvents.findIndex((event) => event.kind === 'scroll' && /\/workflow-agent\/review/.test(event.documentUrl || ''));
  assert.ok(reviewClickIndex >= 0 && reviewClickIndex < reviewNavigationIndex, 'review navigation was ordered before its click');
  assert.ok(reviewScrollIndex < 0 || reviewScrollIndex > reviewNavigationIndex, 'new-document scroll was ordered before its navigation');
  const branchEvent = saved.events.find((item) => item.event && item.event.frame && item.event.frame.main === false && ['input', 'text-op'].includes(item.event.kind));
  assert.equal(branchEvent && branchEvent.step_index, 1, 'iframe event was assigned to the wrong recorded step');

  const target = await harness.openTarget(`${web.origin}/alternate-start-agent?profile=target&volatile=mirror`);
  await harness.replayNext();

  assert.match(target.url(), /\/workflow-agent\/review\?/, 'Profile 2 did not reach the SPA review page');
  const targetStateMatches = await target.evaluate((expected) => ({
    year: sessionStorage.getItem('agent:year-label') === '2026',
    tax: sessionStorage.getItem('agent:tax') === expected.tax,
    office: sessionStorage.getItem('agent:office') === 'North office',
    branch: sessionStorage.getItem('agent:branch') === expected.branch,
    confirmed: sessionStorage.getItem('agent:confirmed') === 'yes',
    reference: sessionStorage.getItem('agent:reference') === expected.reference,
  }), SYNTHETIC);
  assert.deepEqual(targetStateMatches, {
    year: true,
    tax: true,
    office: true,
    branch: true,
    confirmed: true,
    reference: true,
  }, 'Profile 2 final state differs from the ordered Profile 1 recording');
  assert.equal(store.getEntry(saved.id).status, 'done', 'verified replay was not marked done');
  assert.deepEqual(web.posts, { source: 0, target: 0, unknown: 0 }, 'the non-submit workflow attempted an unexpected POST');
});

test('adversarial matrix: actual final POST creates no ghost confirmation step and replay reaches confirmation', { timeout: 90000 }, async (t) => {
  const web = await createFixtureServer(t);
  const harness = await createRealProfileHarness(t);
  if (!harness) return;
  const { engine, store, source } = harness;

  await source.goto(`${web.origin}/submit-agent?profile=source&volatile=record`, { waitUntil: 'domcontentloaded' });
  await engine.startRecording();
  await source.getByLabel('Submission code').fill(SYNTHETIC.submission);
  await Promise.all([
    source.waitForURL(/\/formResponse-agent\?profile=source/),
    source.getByRole('button', { name: 'Submit application' }).click(),
  ]);
  await source.locator('#confirmation-agent').waitFor({ state: 'visible' });
  await new Promise((resolve) => setTimeout(resolve, 500));

  const savedSummary = await saveWithTopology(engine);
  const saved = store.getEntry(savedSummary.id);
  assert.equal(web.posts.source, 1, 'Profile 1 did not perform exactly one local fixture POST');
  assert.equal(saved.steps.length, 1, 'submit navigation created a ghost confirmation step from old form controls');
  assert.deepEqual(saved.steps[0].fields.map(logicalName), ['submission_code'], 'the submit step did not contain exactly the interacted form field');
  assert.ok(saved.steps[0].next_action, 'final submit transition was not recorded');
  assert.equal(
    saved.steps.some((step, index) => index > 0 && /\/formResponse-agent/.test(step.url || '') && step.fields.length > 0),
    false,
    'old controls were attached to the confirmation URL as a ghost replay step'
  );

  const target = await harness.openTarget(`${web.origin}/submit-agent?profile=target&volatile=mirror`);
  assert.equal(
    await target.locator('#final-submit-agent').isVisible(),
    true,
    'the local submit control was not visible before Profile 2 replay started'
  );
  await harness.replayNext();
  await target.locator('#confirmation-agent').waitFor({ state: 'visible' });

  assert.match(target.url(), /\/formResponse-agent\?profile=target/, 'Profile 2 did not finish on the local confirmation page');
  assert.equal(web.posts.target, 1, 'Profile 2 did not perform exactly one local fixture POST');
  assert.equal(web.posts.unknown, 0, 'an unexpected local POST target was used');
  assert.equal(store.getEntry(saved.id).status, 'done', 'final-submit replay did not complete verification');
});

test('adversarial matrix: replay targets the active field when a visible disabled duplicate precedes it', { timeout: 90000 }, async (t) => {
  const web = await createFixtureServer(t);
  const harness = await createRealProfileHarness(t);
  if (!harness) return;
  const { engine, store, source } = harness;

  await source.goto(`${web.origin}/duplicate-agent?profile=source`, { waitUntil: 'domcontentloaded' });
  await engine.startRecording();
  await source.getByRole('textbox', { name: 'Account reference', exact: true }).fill(SYNTHETIC.duplicate);
  const savedSummary = await saveWithTopology(engine);
  const saved = store.getEntry(savedSummary.id);

  assert.equal(saved.steps.length, 1, 'duplicate-control recording produced an unexpected step count');
  assert.equal(saved.steps[0].fields.length, 1, 'duplicate-control recording saved the same logical field more than once');

  const target = await harness.openTarget(`${web.origin}/duplicate-agent?profile=target&volatile=mirror`);
  await harness.replayNext();
  const activeMatches = await target.getByRole('textbox', { name: 'Account reference', exact: true }).inputValue().then((value) => value === SYNTHETIC.duplicate);
  const staleRemainedEmpty = await target.locator('.disabled-clone').inputValue().then((value) => value === '');

  assert.equal(activeMatches, true, 'replay wrote to a stale duplicate instead of the active target field');
  assert.equal(staleRemainedEmpty, true, 'replay mutated a disabled stale duplicate control');
  assert.equal(store.getEntry(saved.id).status, 'done', 'duplicate-control replay was not marked done');
  assert.deepEqual(web.posts, { source: 0, target: 0, unknown: 0 }, 'duplicate-control replay attempted an unexpected POST');
});
