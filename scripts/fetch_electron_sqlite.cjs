// Fetches the build of better-sqlite3 that matches this project's Electron version into native/.
//
// Electron and plain Node have different ABIs, so one addon cannot serve both. node_modules keeps the
// Node build (tests, vite dev); the app loads this one through the nativeBinding option. The download
// happens in a temporary copy of the package, so the Node build in node_modules is left alone.

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..');
const electronVersion = require(path.join(root, 'node_modules', 'electron', 'package.json')).version;
const outDir = path.join(root, 'native');
const outFile = path.join(outDir, 'better_sqlite3.node');
const stampFile = path.join(outDir, 'build-info.json');
const sqliteVersion = require(path.join(root, 'node_modules', 'better-sqlite3', 'package.json')).version;

function electronBinary() {
  const pathTxt = fs.readFileSync(path.join(root, 'node_modules', 'electron', 'path.txt'), 'utf8').trim();
  return path.join(root, 'node_modules', 'electron', 'dist', pathTxt);
}

function verify() {
  // A CI install with --ignore-scripts has no Electron binary to verify against
  if (!fs.existsSync(path.join(root, 'node_modules', 'electron', 'path.txt'))) {
    console.log('Electron binary not installed here; skipping the load check.');
    return;
  }
  const code = `const D=require(${JSON.stringify(path.join(root, 'node_modules', 'better-sqlite3'))});` +
    `const d=new D(':memory:',{nativeBinding:${JSON.stringify(outFile)}});` +
    `console.log('SQLite '+d.prepare('select sqlite_version() v').get().v+' on Electron '+process.versions.electron);d.close();`;
  const out = cp.execFileSync(electronBinary(), ['-e', code], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8'
  });
  console.log(out.trim());
}

const wanted = { electronVersion, sqliteVersion, platform: process.platform, arch: 'x64' };
let current = null;
try {
  current = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
} catch (e) {}

if (current && JSON.stringify(current) === JSON.stringify(wanted) && fs.existsSync(outFile)) {
  console.log('native/better_sqlite3.node is up to date.');
  verify();
  process.exit(0);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-electron-'));
try {
  fs.copyFileSync(path.join(root, 'node_modules', 'better-sqlite3', 'package.json'), path.join(work, 'package.json'));
  const bin = path.join(root, 'node_modules', 'prebuild-install', 'bin.js');
  console.log(`Fetching better-sqlite3 ${sqliteVersion} for Electron ${electronVersion}...`);
  cp.execFileSync(process.execPath, [bin, '--runtime', 'electron', '--target', electronVersion, '--arch', 'x64', '--verbose'], { cwd: work, stdio: 'inherit' });
  const built = path.join(work, 'build', 'Release', 'better_sqlite3.node');
  if (!fs.existsSync(built)) throw new Error('prebuild-install did not produce the addon');
  fs.mkdirSync(outDir, { recursive: true });
  fs.copyFileSync(built, outFile);
  fs.writeFileSync(stampFile, JSON.stringify(wanted, null, 2));
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
verify();
