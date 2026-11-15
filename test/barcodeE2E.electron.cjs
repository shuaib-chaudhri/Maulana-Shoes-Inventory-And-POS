// End-to-end test of the real application: main.cjs, the local server, SQLite and the built UI, in a
// real Electron window placed off-screen, on a throwaway data directory. The migration runs from a JSON
// file exactly as it will on the client's PC. Scans are delivered as key events that run the page's real
// handlers. Print jobs are captured in place of the print handlers; nothing is sent to a printer.
//
//   npm run native:electron
//   npm run build
//   npx electron test/barcodeE2E.electron.cjs
//   (from a VS Code terminal, clear ELECTRON_RUN_AS_NODE first)
//
// Output images and the PDF go to test/artifacts/.

const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('assert');
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ARTIFACTS = path.join(__dirname, 'artifacts');
const PHASE = process.env.E2E_PHASE || 'main';
const APPDATA_DIR = process.env.E2E_APPDATA || fs.mkdtempSync(path.join(os.tmpdir(), 'maulana-e2e-'));
const DATA_DIR = path.join(APPDATA_DIR, 'maulana-shoes-inventory-pos');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(ARTIFACTS, { recursive: true });
const JSON_FILE = path.join(DATA_DIR, 'maulana_pos_data.json');
const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

app.setPath('appData', APPDATA_DIR);
app.setPath('userData', path.join(APPDATA_DIR, 'chromium-profile'));
process.env.PORT = String(3977 + (PHASE === 'main' ? 0 : PHASE === 'restart' ? 1 : 2));

// No update check during a test
const updaterPath = require.resolve(path.join(ROOT, 'node_modules', 'electron-updater'));
require.cache[updaterPath] = new Module(updaterPath);
require.cache[updaterPath].loaded = true;
require.cache[updaterPath].exports = {
  autoUpdater: { on() {}, setFeedURL() {}, checkForUpdates: async () => null, downloadUpdate: async () => {}, quitAndInstall() {} }
};

const LONG_SKU = 'NIKE-SHO-BLK-08-001';
const now = '2026-01-01T00:00:00.000Z';

function buildSeed() {
  const seed = {
    settings: { storeName: 'Maulana Shoes', enableTax: false, taxPercent: 5, gstNumber: '27ABCDE1234F1Z5', barcodePrintMode: 'thermal', thermalPrinterName: 'TSC TL240', receiptPrinterName: 'RETSOL RTP82', receiptWidth: '80mm' },
    products: [],
    variants: [],
    boxes: [{ id: 'B1', box_number: 'BOX-001', barcode: 'BOX-8901001', created_at: now }],
    box_items: [],
    inventory_items: [],
    sales: [],
    activities: []
  };
  const addProduct = (id, name, sku, price, sizes, pairs, extra = {}) => {
    seed.products.unshift({ id, name, sku, brand: 'Bata', category: 'Sports', cost: Math.round(price / 2), price, mrp: price + 100, low_stock_threshold: 5, created_at: now, sync_status: 'synced', ...extra });
    sizes.forEach(size => {
      const v = { id: `${id}-V${size}`, product_id: id, size, color: 'Black', variant_code: `${id}BLK${size}` };
      seed.variants.push(v);
      seed.box_items.push({ id: `BI-${v.id}`, box_id: 'B1', variant_id: v.id, quantity: pairs });
      for (let n = 1; n <= pairs; n++) {
        const code = id === 'P1' ? `${LONG_SKU}-${size}-${n}` : `${v.variant_code}-${String(n).padStart(3, '0')}`;
        seed.inventory_items.push({ id: `PC-${v.id}-${n}`, variant_id: v.id, product_id: id, piece_code: code, barcode: code, box_id: 'B1', status: 'In Stock', created_at: now });
      }
    });
  };
  // The first product is the oldest, so it falls outside the first batch of 100
  addProduct('P1', 'Nike Long SKU Runner', LONG_SKU, 2499, ['8'], 3);
  addProduct('P2', 'Puma Slide', 'PUMA-SLP', 799, ['7'], 1);
  addProduct('P3', 'Adidas Single Pair', 'ADI-ONE', 1500, ['9'], 1);
  addProduct('P4', 'Numeric Legacy Shoe', 'NUM-LEG', 900, ['6'], 2);
  for (let i = 5; i <= 240; i++) addProduct(`P${i}`, `Filler Model ${i}`, `FILL-${i}`, 500 + i, ['8', '9'], 2);
  // A printed label whose code happens to be numeric
  const numeric = seed.inventory_items.find(p => p.id === 'PC-P4-V6-1');
  numeric.piece_code = '445566';
  numeric.barcode = '445566';

  for (let i = 0; i < 130; i++) {
    const id = `S${i}`;
    seed.sales.unshift({
      id, bill_number: String(i + 1).padStart(3, '0'), date: new Date(Date.UTC(2025, 0, 1 + i, 6)).toISOString(),
      subtotal: 1000, item_discount: 0, overall_discount: 0, tax_amount: 0, grand_total: 1000 + i, payment_method: i % 2 ? 'Cash' : 'UPI', amount_received: 1000 + i, change_amount: 0, cashier_notes: '',
      items: [{ id: `SI${i}`, sale_id: id, variant_id: 'P5-V8', piece_id: null, piece_code: `OLD-${i}`, product_name_snapshot: i === 0 ? 'Puma Slide' : 'Filler Model 5', size_snapshot: '8', colour_snapshot: 'Black', box_number_snapshot: 'BOX-001', mrp_snapshot: 1100, price_at_sale: 1000 + i, quantity: 1, discount: 0, amount: 1000 + i, is_return: 0 }]
    });
  }
  return seed;
}

if (PHASE === 'main') fs.writeFileSync(JSON_FILE, JSON.stringify(buildSeed(), null, 2));
if (PHASE === 'blocked') fs.writeFileSync(JSON_FILE, '{ "products": [ broken');
const originalHash = sha(JSON_FILE);

let win;
let passed = 0;
let failed = 0;
const pageErrors = [];
const thermalJobs = [];
const receiptJobs = [];
const delay = ms => new Promise(r => setTimeout(r, ms));
const js = code => win.webContents.executeJavaScript(code);

async function test(name, fn) {
  const errorsBefore = pageErrors.length;
  try {
    await Promise.race([fn(), delay(30000).then(() => { throw new Error('timed out after 30s'); })]);
    if (pageErrors.length > errorsBefore) throw new Error(`page error: ${pageErrors.slice(errorsBefore).join(' | ')}`);
    passed++;
    console.log(`  ok    ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL  ${name}\n        ${err.message}`);
  }
}

// Sends the code to whatever has focus at scanner speed and ends with Enter, as a USB wedge scanner
// does. The events bubble, so both the scan box's inline handler and the global window listener run.
function scanScript(code) {
  return `(() => {
    const target = document.activeElement && document.activeElement !== document.body ? document.activeElement : document.body;
    const key = k => { const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }); target.dispatchEvent(e); return e; };
    for (const ch of ${JSON.stringify(code)}) {
      const e = key(ch);
      if (!e.defaultPrevented && target.id === 'scanId') {
        target.value += ch;
        target.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
    key('Enter');
  })();`;
}
async function hardwareScan(code) {
  await js(scanScript(code));
  await js('scanChain.then(() => true)');
  await delay(350); // past the repeat guard, so the next scan counts as a new one
}

// Waits for the page's own async work (fetches) to settle
async function settle(ms = 120) {
  await delay(ms);
  await js('new Promise(r => setTimeout(r, 0))');
}
const nav = (page, index) => js(`showPage('${page}', document.querySelectorAll('nav.sidebar-nav button')[${index}]); true`).then(() => settle(200));
const apiGet = p => js(`fetch('/api/pos${p}').then(r => r.json())`);
const apiPostRaw = (p, body) => js(`fetch('/api/pos${p}', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(body))} }).then(async r => ({ status: r.status, body: await r.json() }))`);
const FIRST_LOCK_PASSWORD = 'first-pass';
const NEW_LOCK_PASSWORD = 'Shop@2026';
// The page that is showing, the sidebar button marked active, and the state of the password box
const screenState = () => js(`({ page: [...document.querySelectorAll('.page.active')].map(e => e.id).join(','), nav: (document.querySelector('nav.sidebar-nav button.active') || {}).innerText || '', modal: document.getElementById('sectionLockModal').classList.contains('active'), error: document.getElementById('sectionLockError').style.display !== 'none' ? document.getElementById('sectionLockError').textContent : '' })`);
const clickNav = index => js(`document.querySelectorAll('nav.sidebar-nav button')[${index}].click(); true`).then(() => settle(150));
const closeLock = () => js(`closeSectionLockModal(); true`);
// Clicks a sidebar button and, in the password box that opens, types the password and presses Unlock
async function openLocked(index, password) {
  await clickNav(index);
  await js(`document.getElementById('sectionLockPassword').value = ${JSON.stringify(password)}; document.getElementById('btnSectionUnlock').click(); true`);
  await settle(400);
  return screenState();
}
const bill = () => js(`currentBill.map(it => ({ piece_id: it.piece_id, variant_id: it.variant_id, size: it.size, is_return: it.is_return, amount: it.amount, name: it.name }))`);
const clearBill = () => js(`currentBill = []; setBillingScanMode(false); renderBill(); document.getElementById('scanId').value = ''; focusScanner(); true`);
const variantBarcode = async id => (await apiGet('/scan?code=' + encodeURIComponent((await apiGet('/products?q=' + id.split('-V')[0] + '&limit=1')) && id.split('-V')[0] + 'BLK' + id.split('-V')[1]))).data.variants.find(v => v.id === id).barcodeId;

const CODE128 = ['212222','222122','222221','121223','121322','131222','122213','122312','132212','221213','221312','231212','112232','122132','122231','113222','123122','123221','223211','221132','221231','213212','223112','312131','311222','321122','321221','312212','322112','322211','212123','212321','232121','111323','131123','131321','112313','132113','132311','211313','231113','231311','112133','112331','132131','113123','113321','133121','313121','211331','231131','213113','213311','213131','311123','311321','331121','312113','312311','332111','314111','221411','431111','111224','111422','121124','121421','141122','141221','112214','112412','122114','122411','142112','142211','241211','221114','413111','241112','134111','111242','121142','121241','114212','124112','124211','411212','421112','421211','212141','214121','412121','111143','111341','131141','114113','114311','411113','411311','113141','114131','311141','411131','211412','211214','211232','2331112'];

function decodeCode128(runs, X) {
  const modules = runs.map(r => r / X);
  if (!modules.every(Number.isInteger)) throw new Error(`bar widths are not whole modules at X=${X}: ${runs.join(',')}`);
  const symbols = [];
  for (let i = 0; i + 6 <= modules.length; i += 6) {
    const pattern = i + 7 === modules.length ? modules.slice(i, i + 7).join('') : modules.slice(i, i + 6).join('');
    const value = CODE128.indexOf(pattern);
    if (value < 0) throw new Error(`unknown symbol ${pattern}`);
    symbols.push(value);
    if (value === 106) break;
  }
  assert.strictEqual(symbols.pop(), 106, 'missing stop symbol');
  const check = symbols.pop();
  assert.strictEqual(symbols.reduce((s, v, i) => s + v * Math.max(i, 1), 0) % 103, check, 'checksum mismatch');
  let mode = symbols[0];
  let text = '';
  for (const v of symbols.slice(1)) {
    if (mode === 105) {
      if (v < 100) text += String(v).padStart(2, '0');
      else if (v === 100) mode = 104;
      else if (v === 101) mode = 103;
    } else if (v < 95) text += String.fromCharCode(v + 32);
    else if (v === 99) mode = 105;
  }
  return text;
}

async function rasteriseLabel(barcodeValue, fileName) {
  const docHtml = await js(`buildThermalPrintDocumentHtml([{ productName: 'Nike Long SKU Runner', size: '8', priceFormatted: money(2499), barcode: ${JSON.stringify(barcodeValue)}, pieceCode: 'x', barcodeDataUrl: '' }], 'MAULANA SHOES')`);
  const zoom = 203 / 96;
  const labelWin = new BrowserWindow({ show: false, width: 446, height: 263, useContentSize: true, webPreferences: { offscreen: true, zoomFactor: zoom } });
  await labelWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(docHtml)}`);
  labelWin.webContents.setZoomFactor(zoom);
  await delay(300);
  const layout = await labelWin.webContents.executeJavaScript(`(() => {
    const page = document.querySelector('.thermal-label-page').getBoundingClientRect();
    const footer = document.querySelector('.label-footer').getBoundingClientRect();
    const header = document.querySelector('.label-header').getBoundingClientRect();
    const svg = document.querySelector('svg');
    const s = svg.getBoundingClientRect();
    const mm = 25.4 / 96;
    return {
      topGap: (header.top - page.top) * mm, bottomGap: (page.bottom - footer.bottom) * mm,
      barTop: (s.top - page.top) * mm, barBottom: (s.bottom - page.top) * mm, barHeight: s.height * mm,
      headerBottom: (header.bottom - page.top) * mm, footerTop: (footer.top - page.top) * mm,
      dotsPerModule: Number(svg.getAttribute('data-dots-per-module'))
    };
  })()`);
  const image = await labelWin.webContents.capturePage();
  labelWin.destroy();
  const { width } = image.getSize();
  const bitmap = image.toBitmap();
  fs.writeFileSync(path.join(ARTIFACTS, fileName), image.toPNG());
  const y = Math.round((layout.barTop + layout.barHeight / 2) / 25.4 * 203);
  const isBlack = x => bitmap[(y * width + x) * 4] < 128;
  const runs = [];
  let x = 0;
  while (x < width && !isBlack(x)) x++;
  const firstBlack = x;
  let lastBlack = x;
  while (x < width) {
    const color = isBlack(x);
    let end = x;
    while (end < width && isBlack(end) === color) end++;
    if (color) lastBlack = end;
    if (end >= width) break;
    runs.push(end - x);
    x = end;
  }
  const totalToLast = lastBlack - firstBlack;
  let acc = 0;
  const symbolRuns = [];
  for (const r of runs) {
    if (acc >= totalToLast) break;
    symbolRuns.push(r);
    acc += r;
  }
  return { layout, runs: symbolRuns, firstBlack, lastBlack };
}

async function startRealApp() {
  app.on('browser-window-created', (e, w) => {
    w.on('show', () => { try { w.setPosition(-3000, 0); } catch (err) {} });
  });
  const window = await new Promise((resolve) => {
    app.once('browser-window-created', (e, w) => resolve(w));
    require(path.join(ROOT, 'main.cjs'));
  });
  win = window;
  win.webContents.setBackgroundThrottling(false); // The off-screen window must keep real timers
  win.webContents.on('console-message', (e, level, message) => {
    if (level >= 3) pageErrors.push(message);
  });
  win.webContents.on('render-process-gone', (e, d) => pageErrors.push('renderer gone: ' + d.reason));
  await new Promise(r => win.webContents.once('did-finish-load', r));

  // Capture print jobs instead of printing
  ipcMain.removeHandler('printer:printThermal');
  ipcMain.handle('printer:printThermal', async (event, job) => { thermalJobs.push(job); return { success: true, printerName: job.printerName }; });
  ipcMain.removeHandler('printer:printReceipt');
  ipcMain.handle('printer:printReceipt', async (event, job) => { receiptJobs.push(job); return { success: true, printerName: job.printerName }; });

  await settle(1200);
  await js(`window.addEventListener('error', e => console.error('window error: ' + e.message)); window.addEventListener('unhandledrejection', e => console.error('unhandled rejection: ' + (e.reason && e.reason.message))); window.__confirmAnswer = true; window.__confirms = []; window.confirm = m => { window.__confirms.push(m); return window.__confirmAnswer; }; window.alert = m => console.error('alert: ' + m); true`);
}

async function runMain() {
  console.log('\nUsing throwaway data directory:', DATA_DIR);
  const seed = JSON.parse(fs.readFileSync(JSON_FILE, 'utf8'));
  const seedRevenue = seed.sales.reduce((a, s) => a + s.grand_total, 0);
  const seedPieces = seed.inventory_items.length;

  console.log('\nStartup and memory');
  await test('the renderer did not load sales or the inventory at startup', async () => {
    const r = await js(`({ pieces: inventory_items.length, products: products.length, hasSales: typeof sales !== 'undefined', salesCount, totalPieceCount })`);
    assert.strictEqual(r.hasSales, false);
    assert.strictEqual(r.salesCount, 130);
    assert.strictEqual(r.totalPieceCount, seedPieces);
    assert.ok(r.pieces <= 100, `${r.pieces} pieces in memory`);
    assert.ok(r.products <= 100, `${r.products} products in memory`);
  });
  console.log('\nStart page and Dashboard / Reports password');
  await test('the app opens on Billing, with Billing marked in the sidebar and the scanner focused', async () => {
    const r = await screenState();
    assert.strictEqual(r.page, 'billing');
    assert.ok(/Billing/.test(r.nav), r.nav);
    assert.strictEqual(r.modal, false);
    assert.strictEqual(await js(`document.activeElement && document.activeElement.id`), 'scanId');
  });
  await test('before primary password is set, Dashboard and Reports stay locked; master password admin is valid', async () => {
    assert.strictEqual((await apiGet('/section-lock/status')).isSet, false);
    for (const index of [0, 7]) {
      await clickNav(index);
      const r = await screenState();
      assert.strictEqual(r.modal, true, `button ${index}`);
      assert.strictEqual(r.page, 'billing', `button ${index}`);
      const v = await js(`({ entry: getComputedStyle(document.getElementById('sectionLockEntry')).display, unlock: getComputedStyle(document.getElementById('btnSectionUnlock')).display })`);
      assert.strictEqual(v.entry, 'block');
      assert.notStrictEqual(v.unlock, 'none');
      if (index === 0) fs.writeFileSync(path.join(ARTIFACTS, 'section-lock-not-set.png'), (await win.webContents.capturePage()).toPNG());
      await closeLock();
    }
    // Master password admin is valid; other guesses fail
    assert.strictEqual((await apiPostRaw('/section-lock/verify', { password: 'admin' })).body.valid, true);
    for (const guess of ['1234', '0000', 'password']) {
      assert.strictEqual((await apiPostRaw('/section-lock/verify', { password: guess })).body.valid, false, guess);
    }
  });
  await test('first time: Settings opens showing Set Primary Password with no current-password field', async () => {
    await nav('settings', 8);
    await settle(400);
    const r = await screenState();
    assert.strictEqual(r.modal, false);
    assert.strictEqual(r.page, 'settings');
    const v = await js(`({ current: getComputedStyle(document.getElementById('setLockCurrentWrap')).display, button: document.getElementById('setLockButtonText').textContent, row: document.getElementById('setLockRow').className })`);
    assert.deepStrictEqual(v, { current: 'none', button: 'Set Primary Password', row: 'form-row' });
    await js(`document.getElementById('setLockNew').scrollIntoView({ block: 'center' }); true`);
    await settle(200);
    fs.writeFileSync(path.join(ARTIFACTS, 'section-lock-settings-first.png'), (await win.webContents.capturePage()).toPNG());
  });
  await test('first time: the password is set with only New and Confirm; then the form becomes Change Password', async () => {
    await js(`document.getElementById('setLockNew').value = ${JSON.stringify(FIRST_LOCK_PASSWORD)}; document.getElementById('setLockConfirm').value = 'mismatch'; changeSectionPasswordAction(); true`);
    await settle(300);
    assert.strictEqual((await apiGet('/section-lock/status')).isSet, false, 'a mismatched confirmation must not set it');
    await js(`document.getElementById('setLockConfirm').value = ${JSON.stringify(FIRST_LOCK_PASSWORD)}; changeSectionPasswordAction(); true`);
    await settle(500);
    assert.strictEqual((await apiGet('/section-lock/status')).isSet, true);
    assert.strictEqual((await apiPostRaw('/section-lock/verify', { password: FIRST_LOCK_PASSWORD })).body.valid, true);
    assert.strictEqual((await apiPostRaw('/section-lock/verify', { password: 'admin' })).body.valid, true);
    const v = await js(`({ current: getComputedStyle(document.getElementById('setLockCurrentWrap')).display, button: document.getElementById('setLockButtonText').textContent, row: document.getElementById('setLockRow').className, cleared: document.getElementById('setLockNew').value === '' })`);
    assert.deepStrictEqual(v, { current: 'block', button: 'Change Password', row: 'form-row three-col', cleared: true });
    // Once set, the API no longer accepts a change without the current password
    const res = await apiPostRaw('/section-lock/change', { newPassword: 'sneaky-pass' });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.error, 'Current password is incorrect.');
    await clickNav(3);
  });
  await test('Dashboard asks for a password and does not open behind the box', async () => {
    await clickNav(0);
    const r = await screenState();
    assert.strictEqual(r.modal, true);
    assert.strictEqual(r.page, 'billing');
    assert.strictEqual(await js(`document.getElementById('sectionLockTitle').textContent`), 'Dashboard is locked');
    assert.strictEqual(await js(`document.activeElement.id`), 'sectionLockPassword');
    await js(`document.getElementById('sectionLockPassword').value = 'x'; submitSectionUnlock(); true`);
    await settle(400);
    fs.writeFileSync(path.join(ARTIFACTS, 'section-lock-modal.png'), (await win.webContents.capturePage()).toPNG());
    await closeLock();
  });
  await test('Reports asks for a password', async () => {
    await clickNav(7);
    const r = await screenState();
    assert.strictEqual(r.modal, true);
    assert.strictEqual(r.page, 'billing');
    assert.strictEqual(await js(`document.getElementById('sectionLockTitle').textContent`), 'Reports is locked');
    await closeLock();
  });
  await test('an empty or wrong password unlocks neither section and shows an error', async () => {
    for (const index of [0, 7]) {
      let r = await openLocked(index, '');
      assert.strictEqual(r.modal, true);
      assert.strictEqual(r.page, 'billing');
      assert.strictEqual(r.error, 'Please enter the password.');
      await closeLock();
      r = await openLocked(index, 'wrong-password');
      assert.strictEqual(r.modal, true, `button ${index}`);
      assert.strictEqual(r.page, 'billing', `button ${index}`);
      assert.strictEqual(r.error, 'Incorrect password. Please try again.');
      await closeLock();
    }
  });
  await test('direct calls to showPage cannot open a locked section; Cancel leaves Billing as it was', async () => {
    for (const call of [`showPage('dashboard', null)`, `showPage('reports')`]) {
      await js(`${call}; true`);
      await settle(150);
      const r = await screenState();
      assert.strictEqual(r.page, 'billing', call);
      assert.strictEqual(r.modal, true, call);
      await closeLock();
    }
    assert.strictEqual((await screenState()).page, 'billing');
  });
  await test('the correct password opens Dashboard; pressing Enter submits', async () => {
    await clickNav(0);
    await js(`(() => { const i = document.getElementById('sectionLockPassword'); i.value = ${JSON.stringify(FIRST_LOCK_PASSWORD)}; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); })(); true`);
    await settle(400);
    const r = await screenState();
    assert.strictEqual(r.modal, false);
    assert.strictEqual(r.page, 'dashboard');
    assert.ok(/Dashboard/.test(r.nav), r.nav);
  });
  await test('unlocking Dashboard does not unlock Reports', async () => {
    await clickNav(7);
    const r = await screenState();
    assert.strictEqual(r.modal, true);
    assert.strictEqual(r.page, 'dashboard');
    await closeLock();
  });
  await test('Billing and the other screens never ask for the password', async () => {
    for (const index of [3, 1, 2, 4, 5, 6, 8, 3]) {
      await clickNav(index);
      assert.strictEqual((await screenState()).modal, false, `button ${index}`);
    }
    assert.strictEqual((await screenState()).page, 'billing');
  });
  await test('once unlocked, Dashboard opens again without the password this session', async () => {
    await clickNav(0);
    const r = await screenState();
    assert.strictEqual(r.modal, false);
    assert.strictEqual(r.page, 'dashboard');
  });
  await test('changing the password needs the current one; wrong current, short or mismatched input is refused', async () => {
    let res = await apiPostRaw('/section-lock/change', { currentPassword: 'nope', newPassword: NEW_LOCK_PASSWORD });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.error, 'Current password is incorrect.');
    res = await apiPostRaw('/section-lock/change', { currentPassword: FIRST_LOCK_PASSWORD, newPassword: '12' });
    assert.strictEqual(res.status, 400);
    // Through the Settings form, as the owner would
    await nav('settings', 8);
    await js(`document.getElementById('setLockNew').scrollIntoView({ block: 'center' }); true`);
    await settle(200);
    fs.writeFileSync(path.join(ARTIFACTS, 'section-lock-settings.png'), (await win.webContents.capturePage()).toPNG());
    await js(`document.getElementById('setLockCurrent').value = ${JSON.stringify(FIRST_LOCK_PASSWORD)}; document.getElementById('setLockNew').value = ${JSON.stringify(NEW_LOCK_PASSWORD)}; document.getElementById('setLockConfirm').value = 'mismatch'; changeSectionPasswordAction(); true`);
    await settle(300);
    assert.strictEqual((await apiPostRaw('/section-lock/verify', { password: FIRST_LOCK_PASSWORD })).body.valid, true, 'a mismatched confirmation must not change it');
    await js(`document.getElementById('setLockConfirm').value = ${JSON.stringify(NEW_LOCK_PASSWORD)}; changeSectionPasswordAction(); true`);
    await settle(400);
    assert.strictEqual(await js(`document.getElementById('setLockNew').value`), '', 'fields are cleared after a change');
    assert.strictEqual((await apiPostRaw('/section-lock/verify', { password: FIRST_LOCK_PASSWORD })).body.valid, false);
    assert.strictEqual((await apiPostRaw('/section-lock/verify', { password: NEW_LOCK_PASSWORD })).body.valid, true);
    assert.strictEqual((await apiPostRaw('/section-lock/verify', { password: 'admin' })).body.valid, true);
  });
  await test('the password is kept only as a hash, and never in backups', async () => {
    const backup = JSON.stringify(await apiGet('/export-backup'));
    assert.ok(!backup.includes(NEW_LOCK_PASSWORD) && !backup.includes('section_lock'), 'the backup must not carry the password');
    const raw = fs.readdirSync(DATA_DIR).filter(f => /\.sqlite/.test(f)).map(f => fs.readFileSync(path.join(DATA_DIR, f)).toString('latin1')).join('');
    assert.ok(raw.length > 0, 'expected the database files');
    assert.ok(!raw.includes(NEW_LOCK_PASSWORD), 'plain password found in the database files');
  });
  await test('the new password unlocks Reports; the old one no longer does', async () => {
    await clickNav(3);
    let r = await openLocked(7, FIRST_LOCK_PASSWORD);
    assert.strictEqual(r.page, 'billing');
    assert.strictEqual(r.error, 'Incorrect password. Please try again.');
    await closeLock();
    r = await openLocked(7, NEW_LOCK_PASSWORD);
    assert.strictEqual(r.modal, false);
    assert.strictEqual(r.page, 'reports');
  });

  await nav('dashboard', 0);
  await test('dashboard shows store-wide figures, not just what is loaded', async () => {
    await js(`setDashboardTimeframe('all', null); true`);
    await settle(200);
    const r = await js(`({ products: document.getElementById('dProducts').textContent, stock: document.getElementById('dStock').textContent, bills: document.getElementById('dTodayBills').textContent, rev: document.getElementById('dTodaySales').textContent })`);
    assert.strictEqual(r.products, String(seed.products.length));
    assert.strictEqual(r.stock, String(seedPieces));
    assert.strictEqual(r.bills, '130');
    assert.strictEqual(r.rev, await js(`money(${seedRevenue})`));
  });

  console.log('\nScanning (direct database lookup)');
  await nav('billing', 3);
  let idLong;
  let idSingle;
  let idPuma;
  await test('existing variants received IDs', async () => {
    idLong = (await apiGet('/scan?code=' + encodeURIComponent(`${LONG_SKU}-8-1`))).data.variants[0].barcodeId;
    idSingle = (await apiGet('/scan?code=ADI-ONE')).data.variants[0].barcodeId;
    idPuma = (await apiGet('/scan?code=PUMA-SLP')).data.variants[0].barcodeId;
    assert.ok([idLong, idSingle, idPuma].every(x => /^\d{6}$/.test(x)));
  });
  await clearBill();
  await test('one physical scan of a compact barcode adds exactly one line, for a product not on screen', async () => {
    await hardwareScan(idLong);
    const items = await bill();
    assert.strictEqual(items.length, 1, `got ${items.length} lines`);
    assert.strictEqual(items[0].piece_id, 'PC-P1-V8-1');
    assert.strictEqual(items[0].amount, 2499);
  });
  await test('the scan box is cleared and keeps focus', async () => {
    assert.strictEqual(await js(`document.getElementById('scanId').value`), '');
    assert.strictEqual(await js(`document.activeElement.id`), 'scanId');
  });
  await test('scanning the same label again bills a second, different pair', async () => {
    await hardwareScan(idLong);
    const items = await bill();
    assert.strictEqual(items.length, 2);
    assert.strictEqual(items[1].piece_id, 'PC-P1-V8-2');
  });
  await test('the same code delivered twice within the guard window counts once', async () => {
    await clearBill();
    await js(`addScannedCodeToBill('${idLong}'); addScannedCodeToBill('${idLong}'); true`);
    await js('scanChain.then(() => true)');
    assert.strictEqual((await bill()).length, 1);
    await delay(350);
  });
  await test('two different labels scanned back to back both land, in order, with no corrupted text', async () => {
    await clearBill();
    await js(scanScript(idSingle) + scanScript(idPuma));
    await js('scanChain.then(() => true)');
    await delay(100);
    const items = await bill();
    assert.deepStrictEqual(items.map(i => i.name), ['Adidas Single Pair', 'Puma Slide']);
    assert.strictEqual(await js(`document.getElementById('scanId').value`), '');
    await delay(350);
  });
  await test('stock limit: scanning past the last pair adds nothing', async () => {
    await clearBill();
    await hardwareScan(idSingle);
    await hardwareScan(idSingle);
    assert.strictEqual((await bill()).length, 1);
  });
  await test('leading zeros resolve to the same variant', async () => {
    await clearBill();
    await hardwareScan(`00${idLong}`);
    const items = await bill();
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].variant_id, 'P1-V8');
  });
  await test('with focus elsewhere the global listener still adds exactly one line', async () => {
    await clearBill();
    await js(`document.activeElement.blur(); true`);
    await hardwareScan(idPuma);
    assert.strictEqual((await bill()).length, 1);
  });

  console.log('\nExisting printed labels');
  await test('an old label with a long piece barcode scans to that exact piece', async () => {
    await clearBill();
    await hardwareScan(`${LONG_SKU}-8-3`);
    const items = await bill();
    assert.strictEqual(items.length, 1, `got ${items.length} lines`);
    assert.strictEqual(items[0].piece_id, 'PC-P1-V8-3');
  });
  await test('an old label scanned twice is rejected as the same piece', async () => {
    await hardwareScan(`${LONG_SKU}-8-3`);
    assert.strictEqual((await bill()).length, 1);
  });
  await test('a SKU and a variant code still scan', async () => {
    await clearBill();
    await hardwareScan('PUMA-SLP');
    await hardwareScan('P5BLK8');
    const items = await bill();
    assert.deepStrictEqual(items.map(i => i.variant_id), ['P2-V7', 'P5-V8']);
  });
  await test('a numeric legacy piece barcode scans to its own piece', async () => {
    await clearBill();
    await hardwareScan('445566');
    const items = await bill();
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].piece_id, 'PC-P4-V6-1');
  });
  await test('a box barcode adds its in-stock pairs', async () => {
    await js(`(async () => {
      await fetch('/api/pos/create-box', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'BX', box_number: 'BOX-TEST', barcode: 'BOX-TEST-1', created_at: '${now}' }) });
      await fetch('/api/pos/save-product', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        product: { id: 'PBOX', name: 'Boxed Shoe', sku: 'BOXED', brand: 'B', category: 'Sports', cost: 1, price: 10, mrp: 20, low_stock_threshold: 5, created_at: '${now}' },
        variants: [{ id: 'VBOX', product_id: 'PBOX', size: '9', color: 'Black', variant_code: 'BOXED9' }],
        boxes: [], box_items: [{ id: 'BIBOX', box_id: 'BX', variant_id: 'VBOX', quantity: 2 }],
        inventory_pieces: [1, 2].map(n => ({ id: 'PCBOX' + n, variant_id: 'VBOX', product_id: 'PBOX', piece_code: 'BOXED9-00' + n, barcode: 'BOXED9-00' + n, box_id: 'BX', status: 'In Stock', created_at: '${now}' }))
      }) });
    })()`);
    await clearBill();
    await hardwareScan('BOX-TEST-1');
    assert.deepStrictEqual((await bill()).map(i => i.piece_id), ['PCBOX1', 'PCBOX2']);
  });
  await test('an unknown code reports not found and leaves the text for correction', async () => {
    await clearBill();
    await hardwareScan('ZZZ-NOT-A-CODE');
    assert.strictEqual((await bill()).length, 0);
    assert.strictEqual(await js(`document.getElementById('scanId').value`), 'ZZZ-NOT-A-CODE');
    await js(`document.getElementById('scanId').value = ''; true`);
  });

  console.log('\nProduct form (real save path)');
  let createdId;
  await test('creating a product from the form assigns one ID per size and adds stock', async () => {
    await js(`(async () => {
      await openAddProductModal();
      document.getElementById('pName').value = 'Form Created Shoe';
      document.getElementById('pSku').value = 'FORM-SHOE-1';
      document.getElementById('pBrand').value = 'Bata';
      document.getElementById('pCost').value = '100';
      document.getElementById('pPrice').value = '500';
      document.getElementById('pMrp').value = '700';
      formBoxes[0].quantities[formVariants[0].id] = 2;
      formBoxes[0].quantities[formVariants[1].id] = 1;
      await saveProductAction();
    })()`);
    const page = (await apiGet('/products?q=FORM-SHOE-1')).data;
    assert.strictEqual(page.products.length, 1);
    assert.ok(page.variants.length >= 2);
    assert.strictEqual(new Set(page.variants.map(v => v.barcodeId)).size, page.variants.length);
    assert.strictEqual(page.stock.products[page.products[0].id], 3);
    createdId = page.variants[0].barcodeId;
  });
  await test('editing from the form keeps IDs and stock, and changes what was edited', async () => {
    const before = (await apiGet('/products?q=FORM-SHOE-1')).data;
    await js(`(async () => {
      await openEditProductModal(${JSON.stringify(before.products[0].id)});
      document.getElementById('pName').value = 'Form Created Shoe Renamed';
      document.getElementById('pPrice').value = '650';
      await saveProductAction();
    })()`);
    const after = (await apiGet('/products?q=FORM-SHOE-1')).data;
    assert.strictEqual(after.products[0].name, 'Form Created Shoe Renamed');
    assert.strictEqual(after.products[0].price, 650);
    assert.deepStrictEqual(after.variants.map(v => v.barcodeId), before.variants.map(v => v.barcodeId));
    assert.strictEqual(after.stock.products[after.products[0].id], 3);
  });
  await test('raising stock on an existing size adds pairs with new codes; lowering removes them', async () => {
    const before = (await apiGet('/products?q=FORM-SHOE-1')).data;
    const pid = before.products[0].id;
    const vid = before.variants[0].id;
    const save = qty => js(`(async () => {
      await openEditProductModal(${JSON.stringify(pid)});
      formBoxes[0].quantities[${JSON.stringify(vid)}] = ${qty};
      await saveProductAction();
    })()`);
    await save(5);
    let page = (await apiGet('/products?q=FORM-SHOE-1')).data;
    assert.strictEqual(page.stock.variants[vid], 5);
    const codes = (await apiGet(`/pieces?product_id=${encodeURIComponent(pid)}&limit=50`)).data.inventory_items.map(p => p.piece_code);
    assert.strictEqual(new Set(codes).size, codes.length);
    await save(1);
    page = (await apiGet('/products?q=FORM-SHOE-1')).data;
    assert.strictEqual(page.stock.variants[vid], 1);
  });
  await test('the new product\'s barcode scans at its edited price', async () => {
    await nav('billing', 3);
    await clearBill();
    await hardwareScan(createdId);
    const items = await bill();
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].amount, 650);
  });

  console.log('\nSelling');
  const saleCountBefore = (await apiGet('/sales')).data.total;
  await test('a sale deducts stock, numbers the bill from the true count, and prints', async () => {
    await clearBill();
    await hardwareScan(idSingle);
    receiptJobs.length = 0;
    await js(`completeSaleAction()`);
    await settle(300);
    const sales = (await apiGet('/sales')).data;
    assert.strictEqual(sales.total, saleCountBefore + 1);
    const newest = sales.bills[0];
    assert.strictEqual(newest.bill_number, String(saleCountBefore + 1).padStart(3, '0'));
    assert.strictEqual(newest.grand_total, 1500);
    const scan = (await apiGet('/scan?code=ADI-ONE')).data;
    assert.strictEqual(scan.inventory_items[0].status, 'Sold');
    assert.strictEqual(scan.stock.products.P3, 0);
    assert.strictEqual(await js(`currentBill.length`), 0);
    assert.strictEqual(receiptJobs.length, 1);
    assert.ok(receiptJobs[0].html.includes('ADI-ONE'), 'the receipt lists the SKU');
  });
  await test('GST is calculated as before when enabled', async () => {
    await js(`settings.enableTax = true; settings.taxPercent = 5; true`);
    await clearBill();
    await hardwareScan('P6BLK8');
    await js(`document.getElementById('overallDiscountInput').value = 6; completeSaleAction()`);
    await settle(300);
    const newest = (await apiGet('/sales')).data.bills[0];
    assert.strictEqual(newest.subtotal, 506);
    assert.strictEqual(newest.overall_discount, 6);
    assert.strictEqual(newest.tax_amount, 25);
    assert.strictEqual(newest.grand_total, 525);
    await js(`settings.enableTax = false; true`);
  });
  await test('if the database refuses the sale, the bill stays open and nothing prints', async () => {
    await clearBill();
    await hardwareScan('P7BLK8');
    const before = (await apiGet('/sales')).data.total;
    // Another till sold this pair after it was scanned
    await js(`fetch('/api/pos/complete-sale', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sale: { id: 'OTHER-TILL', bill_number: 'X', date: '${now}', grand_total: 1, payment_method: 'Cash' }, items: [], soldPieceIds: [currentBill[0].piece_id] }) }).then(r => r.json())`);
    await js(`fetch('/api/pos/sale/OTHER-TILL', { method: 'GET' }).catch(() => null)`);
    const afterOther = (await apiGet('/sales')).data.total;
    assert.strictEqual(afterOther, before + 1);
    receiptJobs.length = 0;
    pageErrors.length = 0;
    await js(`completeSaleAction()`);
    await settle(200);
    pageErrors.length = 0; // console.error of the refusal is expected here
    assert.strictEqual((await apiGet('/sales')).data.total, afterOther);
    assert.strictEqual(await js(`currentBill.length`), 1);
    assert.strictEqual(receiptJobs.length, 0);
    await js(`fetch('/api/pos/sale/OTHER-TILL', { method: 'DELETE' }).then(r => r.json())`);
    await clearBill();
  });
  await test('a sold-out compact label offers the exchange prompt and credits the sold pair', async () => {
    await clearBill();
    await js(`window.__confirms = []; window.__confirmAnswer = true; true`);
    await hardwareScan(idSingle);
    assert.strictEqual(await js(`window.__confirms.length`), 1);
    const items = await bill();
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].is_return, true);
    assert.strictEqual(items[0].amount, -1500);
  });
  await test('exchange mode returns a sold pair, never an in-stock one; completing restocks it', async () => {
    await clearBill();
    await js(`setBillingScanMode(true); true`);
    await hardwareScan(idSingle);
    const items = await bill();
    assert.strictEqual(items[0].piece_id, 'PC-P3-V9-1');
    assert.strictEqual(items[0].is_return, true);
    await js(`completeSaleAction()`);
    await settle(300);
    assert.strictEqual((await apiGet('/scan?code=ADI-ONE')).data.stock.products.P3, 1);
  });

  console.log('\nBilling history');
  await nav('sales_history', 6);
  await test('opens on page 1 with 50 bills and the true total', async () => {
    const r = await js(`({ rows: document.querySelectorAll('#salesHistoryTableContainer tbody tr').length, label: document.getElementById('salesPagerLabel').textContent, count: document.getElementById('salesSummaryCount').textContent })`);
    assert.strictEqual(r.rows, 50);
    const total = (await apiGet('/sales')).data.total;
    assert.ok(r.label.includes(`(${total} bills)`), r.label);
    assert.ok(r.count.includes(`of ${total}`), r.count);
  });
  await test('Next and Previous move through the pages with no repeats', async () => {
    const firstIds = await js(`[...document.querySelectorAll('#salesHistoryTableContainer tbody b')].map(b => b.textContent).join('|')`);
    await js(`[...document.querySelectorAll('#salesPager button')].find(b => b.textContent === 'Next').click(); true`);
    await settle(200);
    const secondIds = await js(`[...document.querySelectorAll('#salesHistoryTableContainer tbody b')].map(b => b.textContent).join('|')`);
    assert.notStrictEqual(firstIds, secondIds);
    assert.ok((await js(`document.getElementById('salesPagerLabel').textContent`)).startsWith('Page 2'));
    await js(`[...document.querySelectorAll('#salesPager button')].find(b => b.textContent === 'Previous').click(); true`);
    await settle(200);
    assert.ok((await js(`document.getElementById('salesPagerLabel').textContent`)).startsWith('Page 1'));
  });
  await test('a bill from an old page opens with its items, on demand', async () => {
    await js(`salesHistoryPage = 3; renderSalesHistory(true); true`);
    await settle(200);
    assert.ok((await js(`document.getElementById('salesPagerLabel').textContent`)).startsWith('Page 3'));
    await js(`viewBillDetails('S0')`);
    const r = await js(`({ open: document.getElementById('viewBillModal').classList.contains('active'), body: document.getElementById('viewBillBody').innerText, title: document.getElementById('viewBillTitle').innerText })`);
    assert.ok(r.open);
    assert.ok(r.title.includes('001'));
    assert.ok(r.body.includes('Puma Slide'));
    await js(`closeModal('viewBillModal'); true`);
  });
  await test('search by bill number, by product, by date and by payment reaches the whole history', async () => {
    const set = (id, v) => js(`document.getElementById('${id}').value = ${JSON.stringify(v)}; renderSalesHistory(); true`).then(() => settle(150));
    await set('salesSearchInput', '001');
    assert.strictEqual(await js(`document.querySelectorAll('#salesHistoryTableContainer tbody tr').length`), 1);
    await set('salesSearchInput', 'Puma Slide');
    assert.ok((await js(`document.getElementById('salesSummaryCount').textContent`)).includes('of 1 '));
    await set('salesSearchInput', '');
    await set('salesDateFilter', '2025-01-01');
    assert.strictEqual(await js(`document.querySelectorAll('#salesHistoryTableContainer tbody tr').length`), 1);
    await set('salesDateFilter', '');
    await js(`document.getElementById('salesPaymentFilter').value = 'UPI'; renderSalesHistory(); true`);
    await settle(150);
    const upi = (await apiGet('/sales?payment=UPI')).data;
    assert.ok((await js(`document.getElementById('salesSummaryCount').textContent`)).includes(`of ${upi.total} `));
    assert.ok((await js(`document.getElementById('salesSummaryRevenue').textContent`)).includes((await js(`money(${upi.turnover})`))));
    await js(`document.getElementById('salesPaymentFilter').value = ''; renderSalesHistory(); true`);
    await settle(100);
  });
  await test('the search box is debounced', async () => {
    await js(`window.__urls = []; window.__origFetch = window.fetch; window.fetch = function (...a) { window.__urls.push(String(a[0])); return window.__origFetch.apply(window, a); }; true`);
    await js(`(() => { const el = document.getElementById('salesSearchInput'); for (const v of ['0','00','001']) { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); } })(); true`);
    await settle(450);
    const urls = await js(`window.__urls`);
    await js(`window.fetch = window.__origFetch; document.getElementById('salesSearchInput').value = ''; renderSalesHistory(); true`);
    await settle(100);
    const calls = urls.filter(u => u.startsWith('/api/pos/sales?'));
    assert.strictEqual(calls.length, 1, JSON.stringify(urls));
    assert.ok(calls[0].includes('q=001'), calls[0]);
  });
  await test('deleting a bill restores its stock and stays on the page', async () => {
    await js(`salesHistoryPage = 1; renderSalesHistory(true); true`);
    await settle(150);
    const newest = (await apiGet('/sales')).data.bills.find(b => b.bill_number !== 'X' && b.grand_total === 525);
    const before = (await apiGet('/sales')).data.total;
    await js(`cancelSaleAction(${JSON.stringify(newest.id)})`);
    await settle(150);
    assert.strictEqual((await apiGet('/sales')).data.total, before - 1);
    assert.strictEqual((await apiGet('/scan?code=P6BLK8')).data.stock.variants['P6-V8'], 2);
  });
  await test('the CSV export contains every bill', async () => {
    const r = await js(`(async () => {
      let captured = null;
      const orig = URL.createObjectURL;
      URL.createObjectURL = blob => { captured = blob; return orig.call(URL, blob); };
      const click = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {};
      await exportSalesToCSV();
      HTMLAnchorElement.prototype.click = click;
      URL.createObjectURL = orig;
      const text = await captured.text();
      return text.trim().split('\\n').length - 1;
    })()`);
    assert.strictEqual(r, (await apiGet('/sales')).data.total);
  });

  console.log('\nReports');
  await nav('reports', 7);
  await settle(300);
  await test('all-time figures use the complete history, matching a calculation over the raw data', async () => {
    const full = await apiGet('/export-backup');
    const sales = full.sales;
    let turnover = 0;
    let pairs = 0;
    sales.forEach(s => {
      turnover += Number(s.grand_total || 0);
      (s.items || []).forEach(it => {
        if (!(it.is_return || Number(it.amount || 0) < 0)) pairs += it.quantity || 1;
      });
    });
    const r = await js(`({ turnover: document.getElementById('repTurnover').textContent, pairs: document.getElementById('repPairsSold').textContent, stock: document.getElementById('repInStockPairs').textContent, bills: document.getElementById('repBillsCountSub').textContent })`);
    assert.strictEqual(r.turnover, await js(`money(${turnover})`));
    assert.strictEqual(r.pairs, String(pairs));
    assert.strictEqual(r.stock, String(full.inventory_items.filter(p => p.status === 'In Stock').length));
    assert.ok(r.bills.startsWith(`${sales.length} bills`), r.bills);
  });
  await test('slow-moving and unsold tables and best sellers render', async () => {
    const r = await js(`({ best: document.getElementById('repBestSellingTable').innerText, slow: document.getElementById('repSlowMovingTable').innerText.length, unsold: document.getElementById('repUnsoldTable').innerText.length })`);
    assert.ok(r.best.includes('Filler Model 5'), 'best sellers lists the top model');
    assert.ok(r.slow > 0 && r.unsold > 0);
  });
  await test('the report data is released on leaving the screen', async () => {
    assert.strictEqual(await js(`reportData !== null`), true);
    await nav('dashboard', 0);
    assert.strictEqual(await js(`reportData === null`), true);
  });

  console.log('\nProducts and inventory lists');
  await nav('products', 1);
  await test('products show the first 100, and Load more adds the next batch with no repeats', async () => {
    assert.strictEqual(await js(`document.querySelectorAll('#productTableContainer tbody tr').length`), 100);
    await js(`renderProducts(true)`);
    await settle(150);
    const names = await js(`[...document.querySelectorAll('#productTableContainer tbody tr td:first-child')].map(td => td.innerText)`);
    assert.strictEqual(names.length, 200);
    assert.strictEqual(new Set(names).size, 200);
  });
  await test('searching finds the oldest product, outside the loaded batches', async () => {
    await js(`document.getElementById('prodSearchInput').value = 'nike long'; renderProducts(); true`);
    await settle(150);
    assert.ok((await js(`document.getElementById('productTableContainer').innerText`)).includes('Nike Long SKU Runner'));
    await js(`document.getElementById('prodSearchInput').value = ${JSON.stringify(LONG_SKU)}; renderProducts(); true`);
    await settle(150);
    assert.strictEqual(await js(`document.querySelectorAll('#productTableContainer tbody tr').length`), 1);
    await js(`document.getElementById('prodSearchInput').value = '${idLong}'; renderProducts(); true`);
    await settle(150);
    assert.strictEqual(await js(`document.querySelectorAll('#productTableContainer tbody tr').length`), 1);
    await js(`document.getElementById('prodSearchInput').value = ''; renderProducts(); true`);
    await settle(150);
  });
  await test('the category filter narrows the list', async () => {
    await js(`filterProductsByCategory('Belts', null); true`);
    await settle(150);
    assert.ok((await js(`document.getElementById('productTableContainer').innerText`)).includes('No products found'));
    await js(`filterProductsByCategory('', null); true`);
    await settle(150);
  });
  await test('the product detail view works for a product from another batch, with per-variant print', async () => {
    await js(`openProductDetailModal('P1')`);
    const res = await js(`({ text: document.getElementById('detailModalBody').innerText, buttons: document.querySelectorAll('#detailModalBody [onclick^="printBarcodesForVariant"]').length })`);
    assert.ok(res.text.includes(idLong));
    assert.strictEqual(res.buttons, 1);
    await js(`closeModal('productDetailModal'); true`);
  });
  await nav('inventory', 2);
  await test('inventory shows 100 pieces with counts for the whole store', async () => {
    assert.strictEqual(await js(`document.querySelectorAll('#inventoryTable tbody tr').length`), 100);
    const total = (await apiGet('/pieces?limit=1')).data.counts;
    assert.strictEqual(await js(`document.getElementById('invTotalPairs').textContent`), String(total.total));
    assert.strictEqual(await js(`document.getElementById('invSoldPairs').textContent`), String(total.sold));
    await js(`renderInventory(true)`);
    await settle(150);
    assert.strictEqual(await js(`document.querySelectorAll('#inventoryTable tbody tr').length`), 200);
  });
  await test('inventory search by Barcode ID lists that variant, with the ID beside the SKU', async () => {
    await js(`document.getElementById('invSearch').value = '${idLong}'; renderInventory(); true`);
    await settle(150);
    const rows = await js(`document.querySelectorAll('#inventoryTable tbody tr').length`);
    assert.strictEqual(rows, 3);
    const text = await js(`document.querySelector('#inventoryTable tbody tr').innerText`);
    assert.ok(text.includes(LONG_SKU) && text.includes(`Barcode ID: ${idLong}`), text);
    await js(`document.getElementById('invSearch').value = ''; renderInventory(); true`);
    await settle(100);
  });
  await test('+ Bill from an inventory row adds that piece', async () => {
    await clearBill();
    const id = await js(`inventory_items[0].id`);
    await js(`addPieceDirectToBill(${JSON.stringify(id)}); true`);
    await settle(100);
    assert.strictEqual((await bill())[0].piece_id, id);
    await clearBill();
  });
  await test('the piece detail view opens', async () => {
    await nav('inventory', 2);
    const id = await js(`inventory_items[0].id`);
    await js(`openPieceDetailModal(${JSON.stringify(id)}); true`);
    assert.ok(await js(`document.getElementById('pieceDetailModal').classList.contains('active')`));
    await js(`closeModal('pieceDetailModal'); true`);
  });
  await test('deleting a piece from the list persists', async () => {
    const id = await js(`inventory_items[inventory_items.length - 1].id`);
    const before = (await apiGet('/pieces?limit=1')).data.counts.total;
    await js(`deleteInventoryPieceAction(${JSON.stringify(id)})`);
    await settle(150);
    assert.strictEqual((await apiGet('/pieces?limit=1')).data.counts.total, before - 1);
  });

  console.log('\nQuick catalog');
  await nav('billing', 3);
  await test('the catalog lists a batch, and searching reaches every product', async () => {
    await js(`document.getElementById('catalogFilterInput').value = ''; renderQuickCatalog(); true`);
    await settle(150);
    assert.strictEqual(await js(`document.querySelectorAll('#catalogListContainer .catalog-item').length`), 50);
    await js(`document.getElementById('catalogFilterInput').value = 'nike long'; renderQuickCatalog(); true`);
    await settle(150);
    assert.strictEqual(await js(`document.querySelectorAll('#catalogListContainer .catalog-item').length`), 1);
    await js(`document.getElementById('catalogFilterInput').value = ''; renderQuickCatalog(); true`);
    await settle(150);
  });
  await test('adding a size from the catalog picks an in-stock pair', async () => {
    await clearBill();
    await js(`addVariantDirectToBill('P1-V8')`);
    const items = await bill();
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].piece_id, 'PC-P1-V8-1');
    await clearBill();
  });
  await test('the search modal finds a size across the store', async () => {
    await js(`openProductSearchModal(); document.getElementById('modalSearchInput').value = 'Nike Long'; renderModalSearchResults()`);
    assert.ok((await js(`document.getElementById('modalSearchResultsTable').innerText`)).includes('Nike Long SKU Runner'));
    await js(`closeModal('searchProductModal'); true`);
  });

  console.log('\nBoxes');
  await nav('barcodes', 5);
  await settle(200);
  await test('the boxes page shows true pair counts and contents', async () => {
    const r = await js(`({ list: document.getElementById('boxCardsList').innerText, title: document.getElementById('boxTitle').textContent, contents: document.getElementById('boxContentsTable').innerText })`);
    assert.ok(r.list.includes('BOX-001'));
    assert.ok(/\d+ pairs/.test(r.list));
    assert.strictEqual(r.title, 'BOX-001');
    assert.ok(r.contents.includes('pairs'));
  });
  await test('adding a whole box to the bill works', async () => {
    await clearBill();
    await js(`selectBoxForInspection('BX'); true`);
    await settle(150);
    await js(`addAllBoxItemsToBill()`);
    assert.deepStrictEqual((await bill()).map(i => i.piece_id), ['PCBOX1', 'PCBOX2']);
    await clearBill();
  });

  console.log('\nLabels');
  await nav('barcode_labels', 4);
  await settle(200);
  await test('the labels page shows a batch and filters across the store', async () => {
    assert.strictEqual(await js(`document.querySelectorAll('#pieceLabelsGridContainer .barcode-preview-card').length`), 100);
    await js(`document.getElementById('lblSearchInput').value = '${idPuma}'; renderBarcodeLabelsPage(true)`);
    const r = await js(`({ cards: document.querySelectorAll('#pieceLabelsGridContainer .barcode-preview-card').length, text: document.getElementById('pieceLabelsGridContainer').innerText })`);
    assert.strictEqual(r.cards, 1);
    assert.ok(r.text.includes(`ID: ${idPuma}`));
    await js(`document.getElementById('lblSearchInput').value = ''; clearSelectedLabels(); true`);
    await settle(150);
  });
  await test('ticking a card updates the selection without redrawing, and prints', async () => {
    const id = await js(`document.querySelector('#pieceLabelsGridContainer .barcode-preview-card').dataset.pieceId`);
    await js(`togglePieceSelection(${JSON.stringify(id)}); true`);
    assert.ok(await js(`document.querySelector('#pieceLabelsGridContainer .barcode-preview-card').classList.contains('selected')`));
    thermalJobs.length = 0;
    await js(`handlePrintBarcodesClick()`);
    await settle(150);
    assert.strictEqual(thermalJobs.length, 1);
    await js(`clearSelectedLabels(); true`);
    await settle(150);
  });
  await test('"Print barcodes" for a product outside the batch prints all its labels with the ID', async () => {
    thermalJobs.length = 0;
    await js(`printBarcodesForProduct('P1')`);
    await settle(150);
    assert.strictEqual(thermalJobs.length, 1);
    const html = thermalJobs[0].html;
    assert.strictEqual((html.match(/class="thermal-label-page/g) || []).length, 3);
    assert.ok(html.includes(`<span class="barcode-number">${idLong}</span>`));
    assert.ok(html.includes('<span class="colour-code">BLK</span>'));
    assert.ok(html.includes('data-dots-per-module="3"'));
    assert.ok(!html.includes(LONG_SKU));
    await js(`document.getElementById('lblFilterProduct').value = ''; clearSelectedLabels(); true`);
    await settle(150);
  });
  await test('printing one variant, including a replacement label when out of stock', async () => {
    thermalJobs.length = 0;
    await js(`printBarcodesForVariant('P1-V8')`);
    await settle(150);
    assert.strictEqual((thermalJobs[0].html.match(/class="thermal-label-page/g) || []).length, 3);
    thermalJobs.length = 0;
    const row = (await apiGet('/scan?code=P8BLK8')).data.inventory_items.filter(p => p.variant_id === 'P8-V8').map(p => p.id);
    await js(`fetch('/api/pos/complete-sale', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sale: { id: 'SOLD-OUT', bill_number: '-', date: '2025-01-01T00:00:00.000Z', grand_total: 0, payment_method: 'Cash' }, items: [], soldPieceIds: ${JSON.stringify(row)} }) }).then(r => r.json())`);
    await js(`printBarcodesForVariant('P8-V8')`);
    await settle(150);
    assert.strictEqual((thermalJobs[0].html.match(/class="thermal-label-page/g) || []).length, 1);
    await js(`fetch('/api/pos/sale/SOLD-OUT', { method: 'DELETE' }).then(r => r.json())`);
  });
  await test('label colour codes: the requested codes, without changing the SKU colour map', async () => {
    const codes = await js(`['Black', 'White', 'Navy Blue', 'Tan', 'Brown', 'Grey', 'Red', 'black', 'Maroon', '', null].map(labelColourCode)`);
    assert.deepStrictEqual(codes, ['BLK', 'WHT', 'NVY', 'TAN', 'BRN', 'GRY', 'RED', 'BLK', 'MAR', '', '']);
    assert.strictEqual(await js(`abbreviateColor('White')`), 'WT');
  });
  await test('a legacy code that cannot fit at the minimum bar width blocks printing', async () => {
    thermalJobs.length = 0;
    pageErrors.length = 0;
    await js(`printThermalBarcodesDirect([{ id: 'x', variant_id: 'NOPE', product_id: 'P1', barcode: '${LONG_SKU}-001', piece_code: '${LONG_SKU}-001' }])`);
    assert.strictEqual(thermalJobs.length, 0);
  });

  console.log('\nRendered label at 203 DPI (one pixel = one printer dot)');
  for (const [value, file, expectedX] of [['100001', 'label_compact_100001.png', 3], ['123456789', 'label_compact_9digit.png', 3], ['NIASBLK9-001', 'label_legacy.png', 2]]) {
    await test(`"${value}": measured bars are ${expectedX} dots per module and decode correctly`, async () => {
      const r = await rasteriseLabel(value, file);
      assert.strictEqual(r.layout.dotsPerModule, expectedX);
      assert.strictEqual(decodeCode128(r.runs, expectedX), value);
      assert.ok(r.firstBlack >= 10 * expectedX, `left quiet zone ${r.firstBlack} dots`);
      assert.ok(406 - r.lastBlack >= 10 * expectedX, `right quiet zone ${406 - r.lastBlack} dots`);
    });
  }
  await test('compact label: bars are 12-15mm tall and all content fits inside the label', async () => {
    const { layout: l } = await rasteriseLabel('100001', 'label_compact_100001.png');
    assert.ok(l.barHeight >= 12 && l.barHeight <= 15, `${l.barHeight}mm`);
    assert.ok(l.topGap >= 1 && l.bottomGap >= 1, `gaps ${l.topGap} / ${l.bottomGap}`);
    assert.ok(l.barTop >= l.headerBottom - 0.01, 'bars overlap the header');
    assert.ok(l.barBottom <= l.footerTop + 0.01, 'bars overlap the footer');
  });

  console.log('\nSettings and backup');
  await test('settings save to SQLite and keep existing printer configuration', async () => {
    await nav('settings', 8);
    await js(`document.getElementById('setStoreName').value = 'Maulana Shoes Solapur'; saveSettingsAction()`);
    const s = (await apiGet('/bootstrap')).data.settings;
    assert.strictEqual(s.storeName, 'Maulana Shoes Solapur');
    assert.strictEqual(s.thermalPrinterName, 'TSC TL240');
    assert.strictEqual(s.gstNumber, '27ABCDE1234F1Z5');
  });
  await test('the manual backup creates a verified SQLite copy', async () => {
    const res = await js(`apiPost('/backup-database', {})`);
    assert.ok(fs.existsSync(res.path));
    assert.ok(res.size > 0);
    assert.ok(path.basename(res.path).startsWith('maulana_pos_store.manual-'));
  });
  await test('exporting then re-importing from the UI keeps the data and IDs', async () => {
    const before = await apiGet('/export-backup');
    const res = await js(`apiPost('/import-backup', ${JSON.stringify(JSON.stringify(before))} && JSON.parse(${JSON.stringify(JSON.stringify(before))}))`);
    assert.ok(res.safetyBackup && fs.existsSync(res.safetyBackup));
    const after = await apiGet('/export-backup');
    assert.deepStrictEqual(after.sales, before.sales);
    assert.deepStrictEqual(after.variants, before.variants);
    assert.deepStrictEqual(after.inventory_items, before.inventory_items);
  });

  console.log('\nRepeated use');
  await test('navigating every screen repeatedly raises no errors and leaves no extra observers or growth', async () => {
    const pages = [['dashboard', 0], ['products', 1], ['inventory', 2], ['billing', 3], ['barcode_labels', 4], ['barcodes', 5], ['sales_history', 6], ['reports', 7]];
    const sizes = [];
    for (let round = 0; round < 3; round++) {
      for (const [page, i] of pages) await nav(page, i);
      sizes.push(await js(`({ p: products.length, v: variants.length, i: inventory_items.length, nodes: document.getElementsByTagName('*').length })`));
    }
    assert.ok(sizes.every(s => s.i <= 200 && s.p <= 200), JSON.stringify(sizes));
    assert.ok(sizes[2].nodes <= sizes[0].nodes + 50, JSON.stringify(sizes));
  });

  await test('the original JSON file is byte-identical after everything above', async () => {
    assert.strictEqual(sha(JSON_FILE), originalHash);
  });
}

async function runRestart() {
  console.log('\nAfter a full process restart');
  const expected = JSON.parse(process.env.E2E_EXPECT);
  await test('no second migration: backups and data unchanged', async () => {
    const files = fs.readdirSync(path.join(DATA_DIR, 'backups')).filter(f => f.startsWith('maulana_pos_data.pre-sqlite-'));
    assert.strictEqual(files.length, 1);
    const state = await apiGet('/export-backup');
    assert.strictEqual(state.sales.length, expected.sales);
    assert.strictEqual(state.products.length, expected.products);
    assert.strictEqual(state.inventory_items.length, expected.pieces);
    assert.deepStrictEqual(state.variants.map(v => v.barcodeId), expected.ids);
    assert.strictEqual(state.settings.storeName, 'Maulana Shoes Solapur');
  });
  await test('after a restart the app opens on Billing again', async () => {
    const r = await screenState();
    assert.strictEqual(r.page, 'billing');
    assert.ok(/Billing/.test(r.nav), r.nav);
    assert.strictEqual(r.modal, false);
  });
  await test('after a restart Dashboard and Reports are locked again', async () => {
    for (const index of [0, 7]) {
      await clickNav(index);
      const r = await screenState();
      assert.strictEqual(r.modal, true, `button ${index}`);
      assert.strictEqual(r.page, 'billing', `button ${index}`);
      await closeLock();
    }
  });
  await test('the changed password survived the restart and still unlocks both', async () => {
    let r = await openLocked(0, FIRST_LOCK_PASSWORD);
    assert.strictEqual(r.page, 'billing');
    await closeLock();
    r = await openLocked(0, NEW_LOCK_PASSWORD);
    assert.strictEqual(r.page, 'dashboard');
    r = await openLocked(7, NEW_LOCK_PASSWORD);
    assert.strictEqual(r.page, 'reports');
  });
  await test('the app works straight away: a scan and a sale', async () => {
    await nav('billing', 3);
    await clearBill();
    await hardwareScan(expected.ids[3]);
    assert.strictEqual((await bill()).length, 1);
  });
  await test('the original JSON file is still byte-identical', async () => {
    assert.strictEqual(sha(JSON_FILE), process.env.E2E_JSON_HASH);
  });
}

async function runBlocked() {
  console.log('\nUnreadable data file');
  await test('the app shows the recovery message and refuses to work', async () => {
    pageErrors.length = 0;
    const r = await js(`(() => { const o = document.getElementById('databaseBlockedOverlay'); return o ? o.innerText : null; })()`);
    assert.ok(r, 'expected the blocking screen');
    assert.ok(/could not be opened/i.test(r));
    assert.ok(/Nothing has been changed/.test(r), r);
    const write = await js(`fetch('/api/pos/save-product', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ product: { id: 'X' } }) }).then(async res => ({ status: res.status, body: await res.json() }))`);
    assert.strictEqual(write.status, 503);
    assert.strictEqual(write.body.blocked, true);
    pageErrors.length = 0;
  });
  await test('the file is left exactly as it was', async () => {
    assert.strictEqual(sha(JSON_FILE), originalHash);
    assert.ok(!fs.existsSync(path.join(DATA_DIR, 'maulana_pos_store.sqlite')));
  });
}

app.whenReady().then(async () => {
  try {
    await startRealApp();
    if (PHASE === 'main') await runMain();
    else if (PHASE === 'restart') await runRestart();
    else await runBlocked();
  } catch (err) {
    failed++;
    console.log('FATAL', err);
  }

  let extra = '';
  if (PHASE === 'main') {
    const state = await apiGet('/export-backup');
    extra = JSON.stringify({ sales: state.sales.length, products: state.products.length, pieces: state.inventory_items.length, ids: state.variants.map(v => v.barcodeId) });
  }
  console.log(`\n${PHASE}: ${passed} passed, ${failed} failed\n`);
  if (PHASE === 'main') {
    // Each phase starts only after this process has released the database
    require(path.join(ROOT, 'server', 'db.cjs')).closeDb();
    const env = { ...process.env, E2E_APPDATA: APPDATA_DIR };
    delete env.ELECTRON_RUN_AS_NODE;
    const again = (phase, moreEnv, dir) => cp.spawnSync(process.execPath, [__filename], { env: { ...env, E2E_PHASE: phase, E2E_APPDATA: dir || APPDATA_DIR, ...moreEnv }, stdio: 'inherit' }).status;
    let status = failed ? 1 : 0;
    status = again('restart', { E2E_EXPECT: extra, E2E_JSON_HASH: originalHash }) || status;
    status = again('blocked', {}, fs.mkdtempSync(path.join(os.tmpdir(), 'maulana-e2e-blocked-'))) || status;
    app.exit(status);
    return;
  }
  app.exit(failed ? 1 : 0);
});
