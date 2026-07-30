'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function extractFunction(source, name, nextName) {
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf(`\nfunction ${nextName}(`, start);
  assert.ok(start >= 0 && end > start, `could not extract ${name}`);
  return vm.runInNewContext(`(${source.slice(start, end).trim()})`);
}

test('scroll failures route to layout diagnostics before transition matching', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  const diagnosticCode = extractFunction(main, 'diagnosticCode', 'entryReplayPhase');
  const pages = [{ address: 'https://example.test/form' }];

  assert.equal(
    diagnosticCode(
      'replay:next',
      'Action 20 (scroll): history scroll replay failed: document did not reach the recorded position',
      {}, pages, pages
    ),
    'CM-ENTRY-LAYOUT'
  );
  assert.equal(
    diagnosticCode('replay:next', 'Action 21: recorded navigation did not reach the result page within 15 seconds', {}, pages, pages),
    'CM-ENTRY-TRANSITION-WAIT'
  );
  assert.equal(
    diagnosticCode('replay:next', 'Action 112 (key Tab): not-found', {}, pages, pages),
    'CM-ENTRY-ACTION-MATCH'
  );

  const renderer = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'renderer.js'), 'utf8');
  assert.match(renderer, /layout_positioning[\s\S]*CM-ENTRY-LAYOUT/);
  assert.match(renderer, /CM-ENTRY-LAYOUT'\) return 'Replay stopped during page positioning'/);
});
