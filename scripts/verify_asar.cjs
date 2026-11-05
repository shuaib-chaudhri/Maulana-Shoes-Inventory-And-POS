// Checks that release/win-unpacked holds exactly the current application, byte for byte. electron-builder
// runs with --prepackaged, so it zips whatever that folder contains without looking at the source; this
// check runs before it so a stale app.asar stops the build instead of shipping under a new version number.

const asar = require('@electron/asar');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const resDir = path.join(rootDir, 'release', 'win-unpacked', 'resources');
const asarFile = path.join(resDir, 'app.asar');

// What goes into app.asar. scripts/repack_asar.cjs stages from these same lists.
const APP_FILES = [
  'main.cjs',
  'preload.cjs',
  'server.cjs',
  'maulana_pos_data.json',
  'logo.png',
  'receipt_logo_thermal.png',
  'package.json'
];
const APP_DIRS = ['dist', 'server', 'build'];

// What `vite build` turns into dist/
const FRONTEND_INPUTS = ['index.html', 'vite.config.ts', 'src', 'public'];

function walk(relPath) {
  const full = path.join(rootDir, relPath);
  if (!fs.existsSync(full)) return [];
  if (!fs.statSync(full).isDirectory()) return [relPath];
  return fs.readdirSync(full).flatMap(name => walk(path.join(relPath, name)));
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function verifyAsar() {
  const problems = [];
  const builtHtml = path.join(rootDir, 'dist', 'index.html');

  if (!fs.existsSync(asarFile)) problems.push(`missing ${asarFile}`);
  if (!fs.existsSync(builtHtml)) problems.push('missing dist/index.html');
  if (problems.length) return { ok: false, problems };

  // dist/ itself must be newer than the source it was built from
  const builtAt = fs.statSync(builtHtml).mtimeMs;
  for (const rel of FRONTEND_INPUTS.flatMap(walk)) {
    if (fs.statSync(path.join(rootDir, rel)).mtimeMs > builtAt) {
      problems.push(`${rel} changed after dist/ was built`);
    }
  }

  const expected = [...APP_FILES.flatMap(walk), ...APP_DIRS.flatMap(walk)];
  for (const rel of expected) {
    let packed;
    try {
      packed = asar.extractFile(asarFile, rel);
    } catch (e) {
      problems.push(`${rel} is missing from app.asar`);
      continue;
    }
    if (!packed.equals(fs.readFileSync(path.join(rootDir, rel)))) {
      problems.push(`${rel} in app.asar differs from the source`);
    }
  }

  // The reverse direction: files that were deleted from the source must not linger in the package
  for (const entry of asar.listPackage(asarFile)) {
    const rel = entry.replace(/^[\\/]+/, '');
    if (APP_DIRS.includes(rel.split(/[\\/]/)[0]) && !fs.existsSync(path.join(rootDir, rel))) {
      problems.push(`${rel} is in app.asar but no longer in the source`);
    }
  }

  const nativeSrc = path.join(rootDir, 'native', 'better_sqlite3.node');
  const nativePacked = path.join(resDir, 'native', 'better_sqlite3.node');
  if (!fs.existsSync(nativeSrc) || !fs.existsSync(nativePacked)) {
    problems.push('native/better_sqlite3.node is missing from the source or the package');
  } else if (!fs.readFileSync(nativeSrc).equals(fs.readFileSync(nativePacked))) {
    problems.push('resources/native/better_sqlite3.node differs from native/better_sqlite3.node');
  }

  return { ok: problems.length === 0, problems, checked: expected.length };
}

function runVerification() {
  const result = verifyAsar();
  if (!result.ok) {
    console.error('FATAL: release/win-unpacked does not match the current source:');
    result.problems.forEach(p => console.error(`  - ${p}`));
    console.error('Run "npm run dist" to rebuild the app and the installer.');
    process.exit(1);
  }

  const version = JSON.parse(asar.extractFile(asarFile, 'package.json').toString()).version;
  console.log(`ASAR_CONTENT_VERIFIED: ${result.checked} files match the source (app version ${version})`);
  for (const rel of walk('dist').filter(f => /\.(html|js)$/.test(f))) {
    console.log(`  ${sha256(asar.extractFile(asarFile, rel)).slice(0, 16)}  ${rel.replace(/\\/g, '/')}`);
  }
}

if (require.main === module) {
  runVerification();
}

module.exports = { APP_FILES, APP_DIRS, runVerification };
