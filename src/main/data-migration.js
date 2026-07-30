'use strict';

const fs = require('fs');
const path = require('path');

const LEGACY_APP_NAME = 'Chrome Mirror Local';
const MIGRATION_MARKER = '.flowreplay-migration-v1.json';

function copyIfMissing(source, destination) {
  if (!fs.existsSync(source) || fs.existsSync(destination)) return false;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination);
  return true;
}

function migratedConfig(sourcePath, currentRoot) {
  const config = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
  config.profiles = Array.isArray(config.profiles) ? config.profiles.map((profile) => ({
    ...profile,
    dir: path.join(currentRoot, 'profiles', profile.id),
  })) : [];
  return config;
}

function writeJsonAtomic(destination, value) {
  const temporary = `${destination}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2));
  fs.renameSync(temporary, destination);
}

function migrateLegacyUserData({ appDataPath, currentUserDataPath, legacyAppName = LEGACY_APP_NAME }) {
  const currentRoot = path.resolve(currentUserDataPath);
  const legacyRoot = path.resolve(appDataPath, legacyAppName);
  const markerPath = path.join(currentRoot, MIGRATION_MARKER);
  const currentConfig = path.join(currentRoot, 'mirror-config.json');
  const legacyConfig = path.join(legacyRoot, 'mirror-config.json');

  if (currentRoot === legacyRoot || fs.existsSync(markerPath) || fs.existsSync(currentConfig) ||
      !fs.existsSync(legacyConfig)) {
    return { migrated: false, legacyRoot, currentRoot };
  }

  fs.mkdirSync(currentRoot, { recursive: true });
  const legacyProfiles = path.join(legacyRoot, 'profiles');
  const currentProfiles = path.join(currentRoot, 'profiles');
  if (fs.existsSync(legacyProfiles) && !fs.existsSync(currentProfiles)) {
    fs.cpSync(legacyProfiles, currentProfiles, { recursive: true, force: false, errorOnExist: false });
  }

  for (const file of ['entries.sqlite3', 'entries.sqlite3-wal', 'entries.sqlite3-shm', 'entries.jsonl']) {
    copyIfMissing(path.join(legacyRoot, file), path.join(currentRoot, file));
  }

  const config = migratedConfig(legacyConfig, currentRoot);
  writeJsonAtomic(currentConfig, config);
  writeJsonAtomic(markerPath, {
    version: 1,
    source: legacyAppName,
    migratedAt: new Date().toISOString(),
    profileCount: config.profiles.length,
  });
  return { migrated: true, legacyRoot, currentRoot, profileCount: config.profiles.length };
}

module.exports = { migrateLegacyUserData, LEGACY_APP_NAME, MIGRATION_MARKER };
