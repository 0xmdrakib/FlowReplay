'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { migrateLegacyUserData, MIGRATION_MARKER } = require('../src/main/data-migration');

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flowreplay-migration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('FlowReplay copies legacy profiles and storage with rewritten profile paths', (t) => {
  const appData = workspace(t);
  const legacy = path.join(appData, 'Chrome Mirror Local');
  const current = path.join(appData, 'FlowReplay');
  const profiles = [
    { id: 'profile-one', name: 'Profile 1', dir: path.join(legacy, 'profiles', 'profile-one') },
    { id: 'profile-two', name: 'Profile 2', dir: path.join(legacy, 'profiles', 'profile-two') },
  ];
  for (const profile of profiles) {
    fs.mkdirSync(profile.dir, { recursive: true });
    fs.writeFileSync(path.join(profile.dir, 'Local State'), profile.id);
  }
  fs.writeFileSync(path.join(legacy, 'mirror-config.json'), JSON.stringify({
    profiles,
    leaderId: 'profile-one',
    followerId: 'profile-two',
    settings: {},
  }));
  fs.writeFileSync(path.join(legacy, 'entries.sqlite3'), 'database');
  fs.writeFileSync(path.join(legacy, 'entries.sqlite3-wal'), 'wal');

  const result = migrateLegacyUserData({ appDataPath: appData, currentUserDataPath: current });

  assert.equal(result.migrated, true);
  const migrated = JSON.parse(fs.readFileSync(path.join(current, 'mirror-config.json'), 'utf8'));
  assert.deepEqual(migrated.profiles.map((profile) => profile.dir), [
    path.join(current, 'profiles', 'profile-one'),
    path.join(current, 'profiles', 'profile-two'),
  ]);
  assert.equal(migrated.leaderId, 'profile-one');
  assert.equal(migrated.followerId, 'profile-two');
  assert.equal(fs.readFileSync(path.join(current, 'profiles', 'profile-one', 'Local State'), 'utf8'), 'profile-one');
  assert.equal(fs.readFileSync(path.join(current, 'entries.sqlite3'), 'utf8'), 'database');
  assert.equal(fs.readFileSync(path.join(current, 'entries.sqlite3-wal'), 'utf8'), 'wal');
  assert.equal(fs.existsSync(path.join(current, MIGRATION_MARKER)), true);
  assert.equal(fs.existsSync(path.join(legacy, 'mirror-config.json')), true, 'legacy data must not be deleted');
  assert.equal(migrateLegacyUserData({ appDataPath: appData, currentUserDataPath: current }).migrated, false);
});

test('FlowReplay never overwrites an existing current config', (t) => {
  const appData = workspace(t);
  const legacy = path.join(appData, 'Chrome Mirror Local');
  const current = path.join(appData, 'FlowReplay');
  fs.mkdirSync(legacy, { recursive: true });
  fs.mkdirSync(current, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'mirror-config.json'), JSON.stringify({ profiles: [{ id: 'legacy' }] }));
  fs.writeFileSync(path.join(current, 'mirror-config.json'), JSON.stringify({ profiles: [{ id: 'current' }] }));

  const result = migrateLegacyUserData({ appDataPath: appData, currentUserDataPath: current });

  assert.equal(result.migrated, false);
  const config = JSON.parse(fs.readFileSync(path.join(current, 'mirror-config.json'), 'utf8'));
  assert.equal(config.profiles[0].id, 'current');
});
