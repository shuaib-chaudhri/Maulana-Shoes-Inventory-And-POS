const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const sectionLock = require(path.join(ROOT, 'server', 'sectionLock.cjs'));

let passed = 0;
let failed = 0;
const tempDirs = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok    ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL  ${name}\n        ${err.stack.split('\n').slice(0, 3).join('\n        ')}`);
  }
}

function makeDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'maulana-lock-test-'));
  tempDirs.push(d);
  return d;
}

let currentDb = null;
function startApp(dir) {
  stopApp();
  Object.keys(require.cache).forEach(k => {
    if (k.startsWith(path.join(ROOT, 'server'))) delete require.cache[k];
  });
  process.env.USER_DATA_PATH = dir;
  const dbModule = require(path.join(ROOT, 'server', 'db.cjs'));
  currentDb = dbModule.getDb();
  return dbModule;
}

function stopApp() {
  if (currentDb) {
    try {
      const dbModule = require(path.join(ROOT, 'server', 'db.cjs'));
      dbModule.closeDb();
    } catch {}
  }
  currentDb = null;
}

(async () => {
  console.log('\nMaster Password & Password Recovery Tests');

  const dir = makeDir();
  const app = startApp(dir);

  await test('initially no primary password is set, but master password "admin" is valid', async () => {
    const status = app.getSectionLockStatus();
    assert.strictEqual(status.isSet, false);
    assert.strictEqual(status.hasPrimary, false);

    // Random guesses fail
    for (const guess of ['1234', '0000', 'password', 'root']) {
      const res = app.verifySectionPassword(guess);
      assert.strictEqual(res.valid, false, guess);
      assert.strictEqual(res.isMaster, false);
    }

    // Master password "admin" succeeds
    const masterRes = app.verifySectionPassword('admin');
    assert.strictEqual(masterRes.valid, true);
    assert.strictEqual(masterRes.isMaster, true);
  });

  await test('master password "admin" cannot be chosen as primary password', async () => {
    assert.throws(() => {
      app.changeSectionPassword({ currentPassword: '', newPassword: 'admin' });
    }, /reserved/);

    assert.throws(() => {
      app.resetSectionPassword({ masterPassword: 'admin', newPassword: 'admin' });
    }, /reserved/);
  });

  await test('owner can configure their own primary password', async () => {
    const result = app.changeSectionPassword({ currentPassword: '', newPassword: 'ownerPass123' });
    assert.strictEqual(result.success, true);

    const status = app.getSectionLockStatus();
    assert.strictEqual(status.isSet, true);
    assert.strictEqual(status.hasPrimary, true);
  });

  await test('both primary password and master password unlock Dashboard and Reports', async () => {
    // Primary password unlocks
    const primaryRes = app.verifySectionPassword('ownerPass123');
    assert.strictEqual(primaryRes.valid, true);
    assert.strictEqual(primaryRes.isMaster, false);

    // Master password also unlocks
    const masterRes = app.verifySectionPassword('admin');
    assert.strictEqual(masterRes.valid, true);
    assert.strictEqual(masterRes.isMaster, true);

    // Incorrect password fails
    const wrongRes = app.verifySectionPassword('wrongPassword');
    assert.strictEqual(wrongRes.valid, false);
    assert.strictEqual(wrongRes.isMaster, false);
  });

  await test('if owner forgets primary password, admin allows resetting primary password', async () => {
    // Master password resets primary password via resetSectionPassword
    const resetRes = app.resetSectionPassword({ masterPassword: 'admin', newPassword: 'newOwnerPass456' });
    assert.strictEqual(resetRes.success, true);

    // Old primary password no longer unlocks
    assert.strictEqual(app.verifySectionPassword('ownerPass123').valid, false);

    // New primary password unlocks
    const newRes = app.verifySectionPassword('newOwnerPass456');
    assert.strictEqual(newRes.valid, true);
    assert.strictEqual(newRes.isMaster, false);

    // Master password still permanently unlocks
    assert.strictEqual(app.verifySectionPassword('admin').valid, true);
  });

  await test('admin can also be used as currentPassword in changeSectionPassword', async () => {
    const changeRes = app.changeSectionPassword({ currentPassword: 'admin', newPassword: 'thirdPassword789' });
    assert.strictEqual(changeRes.success, true);

    assert.strictEqual(app.verifySectionPassword('thirdPassword789').valid, true);
    assert.strictEqual(app.verifySectionPassword('newOwnerPass456').valid, false);
    assert.strictEqual(app.verifySectionPassword('admin').valid, true);
  });

  await test('master password remains "admin" permanently and is not changeable', async () => {
    assert.strictEqual(app.verifySectionPassword('admin').valid, true);
    assert.strictEqual(sectionLock.MASTER_PASSWORD, 'admin');
  });

  await test('html does not display master password "admin" in visible text or markup', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf-8');
    // Look for occurrences of "admin"
    // Case-insensitive regex
    const matches = html.match(/\badmin\b/gi) || [];
    assert.strictEqual(matches.length, 0, `Found "admin" in index.html: ${matches.join(', ')}`);
  });

  stopApp();
  tempDirs.forEach(d => {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
})();

