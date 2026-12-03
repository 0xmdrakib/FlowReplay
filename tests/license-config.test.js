'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateLicenseApiUrl } = require('../src/main/license-endpoint');
const { licensePageForState } = require('../src/main/license-routing');
const { formatLicenseKey } = require('../src/renderer/license-key');

test('official builds only accept an HTTPS license endpoint without credentials or URL overrides', () => {
  const url = 'https://flowreplay.example/api/v1/license';
  assert.equal(validateLicenseApiUrl(url + '/'), url);
  assert.throws(() => validateLicenseApiUrl('http://flowreplay.example/api/v1/license'));
  assert.throws(() => validateLicenseApiUrl('https://name@flowreplay.example/api/v1/license'));
  assert.throws(() => validateLicenseApiUrl(url + '?next=/other'));
});

test('license pages and key formatting match the FlowReplay activation flow', () => {
  assert.equal(licensePageForState('active'), 'index.html');
  assert.equal(licensePageForState('needs_activation'), 'activate.html');
  assert.equal(licensePageForState('blocked'), 'blocked.html');
  assert.equal(formatLicenseKey('frly abcd efgh jklm npqr'), 'FRLY-ABCD-EFGH-JKLM-NPQR');
});
