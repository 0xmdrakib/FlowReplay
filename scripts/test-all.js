'use strict';

const { readdirSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { spawnSync } = require('node:child_process');

const root = resolve(__dirname, '..');
const testsDir = join(root, 'tests');
const browserSuite = 'post-mirror-browser.test.js';
const browserCases = [
  'visible multi-step form snapshots',
  'real recorder save captures fields inside an existing iframe',
  'real recorder save survives a reactive control being replaced after input',
  'recorder stays pinned to its start tab',
  'ordinary helper buttons do not create fake form steps',
  'real multi-page recording',
  'submit click creates',
  'real record-save-replay preserves',
  'real clipboard paste',
  'Run Next opens',
];

const testFiles = readdirSync(testsDir)
  .filter((name) => name.endsWith('.test.js') && name !== browserSuite)
  .sort();

function run(args, label) {
  process.stdout.write(`\n=== ${label} ===\n`);
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}

for (const file of testFiles) {
  run(['--test', '--test-force-exit', join('tests', file)], file);
}

for (const pattern of browserCases) {
  run(
    ['--test', '--test-force-exit', `--test-name-pattern=${pattern}`, join('tests', browserSuite)],
    `${browserSuite}: ${pattern}`,
  );
}

process.stdout.write('\nAll isolated test suites passed.\n');
