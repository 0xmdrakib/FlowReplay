'use strict';

const fs = require('node:fs');
const path = require('node:path');

function validateLicenseApiUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      url.pathname.replace(/\/$/, '') !== '/api/v1/license') {
    throw new Error('The official license server must use an HTTPS /api/v1/license URL.');
  }
  return url.href.replace(/\/$/, '');
}

function readLicenseEndpoint() {
  const file = path.join(__dirname, 'official-release.json');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  return validateLicenseApiUrl(JSON.parse(raw).licenseApiUrl);
}

module.exports = { validateLicenseApiUrl, readLicenseEndpoint };
