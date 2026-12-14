// Checks that every screen shows what is in the database as soon as it changes, in the real
// application (main.cjs, the local server, SQLite and the built UI) on a throwaway data directory.
//
//   npm run native:electron
//   npm run build
//   npx electron test/refresh.electron.cjs
//   (from a VS Code terminal, clear ELECTRON_RUN_AS_NODE first)

const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const APPDATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'maulana-refresh-'));
const DATA_DIR = path.join(APPDATA_DIR, 'maulana-shoes-inventory-pos');
fs.mkdirSync(DATA_DIR, { recursive: true });
app.setPath('appData', APPDATA_DIR);
app.setPath('userData', path.join(APPDATA_DIR, 'chromium-profile'));
process.env.PORT = process.env.PORT || '3961';

// No update check during a test
const updaterPath = require.resolve(path.join(ROOT, 'node_modules', 'electron-updater'));
require.cache[updaterPath] = new Module(updaterPath);
require.cache[updaterPath].loaded = true;
require.cache[updaterPath].exports = {
  autoUpdater: { on() {}, setFeedURL() {}, checkForUpdates: async () => null, downloadUpdate: async () => {}, quitAndInstall() {} }
};

const now = '2026-01-01T00:00:00.000Z';
const EXTRA_PRODUCTS = 130; // More than one page of the products list
function buildSeed() {
  const seed = {
    settings: { storeName: 'Refresh Test', enableTax: false, taxPercent: 5, barcodePrintMode: 'thermal', defaultLowStock: 5 },
    products: [], variants: [], box_items: [], inventory_items: [], sales: [], activities: [],
    boxes: [{ id: 'B1', box_number: 'BOX-001', barcode: 'BOX-8901001', created_at: now }]
  };
  const add = (id, name, pairs) => {
    seed.products.unshift({ id, name, sku: `SKU-${id}`, brand: 'Bata', category: 'Sports', cost: 500, price: 1000, mrp: 1200, low_stock_threshold: 5, created_at: now });
    seed.variants.push({ id: `${id}-V8`, product_id: id, size: '8', color: 'Black', variant_code: `${id}BLK8` });
    seed.box_items.push({ id: `BI-${id}`, box_id: 'B1', variant_id: `${id}-V8`, quantity: pairs });
    for (let n = 1; n <= pairs; n++) {
      seed.inventory_items.push({ id: `${id}-PC${n}`, variant_id: `${id}-V8`, product_id: id, piece_code: `${id}BLK8-00${n}`, barcode: `${id}BLK8-00${n}`, box_id: 'B1', status: 'In Stock', created_at: now });
    }
  };
  add('ALPHA', 'Alpha Runner', 4);
  add('BETA', 'Beta Classic', 4);
  for (let i = 0; i < EXTRA_PRODUCTS; i++) add(`X${i}`, `Filler Model ${i}`, 0);
  add('GAMMA', 'Gamma Loafer', 4);
  return seed;
}
fs.writeFileSync(path.join(DATA_DIR, 'maulana_pos_data.json'), JSON.stringify(buildSeed()));

const delay = ms => new Promise(r => setTimeout(r, ms));
let win;
let passed = 0;
let failed = 0;
const pageErrors = [];

const js = (code, w = win) => w.webContents.executeJavaScript(code);
const text = (id, w) => js(`document.getElementById('${id}').textContent`, w);
const settle = (ms = 350) => delay(ms);
const NAV = { dashboard: 0, products: 1, inventory: 2, billing: 3, barcode_labels: 4, barcodes: 5, sales_history: 6, reports: 7, settings: 8 };
const open = (page, w) => js(`showPage('${page}', document.querySelectorAll('nav.sidebar-nav button')[${NAV[page]}]); true`, w).then(() => settle());
const api = (p, options, w) => js(`fetch('/api/pos${p}', ${JSON.stringify(options || {})}).then(r => r.json())`, w);

async function waitFor(check, what, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`not shown after ${ms}ms: ${what}`);
    await delay(50);
  }
}
const shows = (id, expected, w) => waitFor(async () => (await text(id, w)).includes(expected), `"${expected}" in #${id}`);
const hides = (id, unexpected, w) => waitFor(async () => !(await text(id, w)).includes(unexpected), `"${unexpected}" gone from #${id}`);

async function test(name, fn) {
  const before = pageErrors.length;
  try {
    await Promise.race([fn(), delay(30000).then(() => { throw new Error('timed out after 30s'); })]);
    if (pageErrors.length > before) throw new Error(`page error: ${pageErrors.slice(before).join(' | ')}`);
    passed++;
    console.log(`  ok    ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL  ${name}\n        ${err.message}`);
  }
  // Leave nothing of this check behind for the next one
  await js(`document.querySelectorAll('.modal-backdrop.active').forEach(m => m.classList.remove('active'));
    window.__slow = null; currentBill = []; renderBill();
    ['prodSearchInput', 'invSearch', 'salesSearchInput', 'lblSearchInput', 'catalogFilterInput', 'scanId'].forEach(id => { document.getElementById(id).value = ''; }); true`);
}

// Fills in the real product form and presses its real Save action
async function addProduct(name) {
  await js(`openAddProductModal().then(() => {
    document.getElementById('pName').value = ${JSON.stringify(name)};
    document.getElementById('pBrand').value = 'Nike';
    document.getElementById('pPrice').value = 900;
    document.getElementById('pCost').value = 400;
    updateFormBoxQty(formBoxes[0].id, formVariants[0].id, 2);
    return saveProductAction();
  })`);
}
// Sells one pair through the real scan box and Complete Sale action
const scanAndSell = code => js(`addScannedCodeToBill(${JSON.stringify(code)}).then(() => completeSaleAction()).then(() => true)`);

async function run() {
  console.log('\nOne window: every module after a change');

  await test('products: an added product appears', async () => {
    await open('products');
    await addProduct('Delta New Shoe');
    await shows('productTableContainer', 'Delta New Shoe');
  });

  await test('products: an added product appears even when a search was hiding it', async () => {
    await open('products');
    await js(`document.getElementById('prodSearchInput').value = 'Gamma Loafer'; renderProducts()`);
    await addProduct('Epsilon New Shoe');
    await shows('productTableContainer', 'Epsilon New Shoe');
  });

  await test('products: an edited price and stock appear', async () => {
    await open('products');
    await js(`openEditProductModal('GAMMA').then(() => {
      document.getElementById('pPrice').value = 1777;
      updateFormBoxQty('B1', 'GAMMA-V8', 6);
      return saveProductAction();
    })`);
    await shows('productTableContainer', '₹1,777');
    await shows('productTableContainer', '6 in stock');
  });

  await test('products: a refresh is not lost when "Load more" fires during it', async () => {
    await open('products');
    await js(`window.__slow = /\\/products\\?/; true`);
    await js(`openEditProductModal('GAMMA').then(() => {
      document.getElementById('pPrice').value = 1888;
      return saveProductAction();
    }).then(() => { renderProducts(true); return true; })`);
    await shows('productTableContainer', '₹1,888');
  });

  await test('products: buttons work when a slower screen answers after leaving it', async () => {
    await open('products');
    await js(`window.__slow = /\\/products\\?.*limit=50/; true`);
    await js(`showPage('billing', document.querySelectorAll('nav.sidebar-nav button')[3]); showPage('products', document.querySelectorAll('nav.sidebar-nav button')[1]); true`);
    await settle(1200);
    await js(`document.getElementById('prodSearchInput').value = 'Alpha'; renderProducts()`);
    await js(`showPage('billing', document.querySelectorAll('nav.sidebar-nav button')[3]); showPage('products', document.querySelectorAll('nav.sidebar-nav button')[1]); true`);
    await settle(1200);
    assert.strictEqual(await js(`Boolean(products.find(p => p.id === 'ALPHA'))`), true, 'Delete on a listed product would do nothing: its record was replaced by another screen');
  });

  await test('products: a deleted product disappears', async () => {
    await open('products');
    await shows('productTableContainer', 'Delta New Shoe');
    const id = (await api('/products?q=Delta%20New%20Shoe')).data.products[0].id;
    await js(`window.confirm = () => true; deleteProductAction('${id}')`);
    await hides('productTableContainer', 'Delta New Shoe');
  });

  await test('product form: a failed load does not leave Save dead until a restart', async () => {
    await open('products');
    await js(`openAddProductModal().then(() => {
      document.getElementById('pName').value = 'Zeta New Shoe';
      document.getElementById('pBrand').value = 'Nike';
      document.getElementById('pPrice').value = 900;
      formVariantCodes = null;
      window.__fail = /variant-codes/;
      return saveProductAction().catch(() => null);
    }).then(() => { window.__fail = null; return saveProductAction(); })`);
    await shows('productTableContainer', 'Zeta New Shoe');
  });

  await test('inventory: deleting a piece updates the table and the totals', async () => {
    await open('inventory');
    const before = Number(await text('invInStockPairs'));
    await js(`window.confirm = () => true; deleteInventoryPieceAction('BETA-PC1')`);
    await hides('inventoryTable', 'BETABLK8-001');
    await waitFor(async () => Number(await text('invInStockPairs')) === before - 1, 'one fewer pair in stock');
  });

  await test('billing: a sale lowers the stock shown in the catalog', async () => {
    await open('billing');
    await js(`document.getElementById('catalogFilterInput').value = 'Alpha'; renderQuickCatalog()`);
    await shows('catalogListContainer', '4');
    await scanAndSell('ALPHABLK8-001');
    await waitFor(() => js(`getProductTotalStock('ALPHA') === 3 && /\\b3\\b/.test(document.getElementById('catalogListContainer').textContent)`), '3 pairs in the catalog');
  });

  await test('dashboard: a sale and its cancellation change the figures', async () => {
    await js(`unlockedPages.add('dashboard'); unlockedPages.add('reports'); true`);
    await open('dashboard');
    const bills = Number(await text('dTodayBills'));
    const stock = Number(await text('dStock'));
    await scanAndSell('ALPHABLK8-002');
    await waitFor(async () => Number(await text('dTodayBills')) === bills + 1, 'one more bill');
    await waitFor(async () => Number(await text('dStock')) === stock - 1, 'one fewer pair');
    const id = (await api('/sales')).data.bills[0].id;
    await js(`window.confirm = () => true; cancelSaleAction('${id}')`);
    await waitFor(async () => Number(await text('dTodayBills')) === bills, 'the bill gone');
  });

  await test('sales history: a bill completed with F8 from that screen appears', async () => {
    await open('sales_history');
    const count = await text('salesSummaryCount');
    await scanAndSell('ALPHABLK8-002');
    await waitFor(async () => (await text('salesSummaryCount')) !== count, 'the new bill');
  });

  await test('reports: a bill completed from that screen changes the figures', async () => {
    await open('reports');
    const sold = Number(await text('repPairsSold'));
    await scanAndSell('ALPHABLK8-003');
    await waitFor(async () => Number(await text('repPairsSold')) === sold + 1, 'one more pair sold');
  });

  await test('inventory: a bill completed from that screen marks the piece sold', async () => {
    await open('inventory');
    const sold = Number(await text('invSoldPairs'));
    await scanAndSell('GAMMABLK8-001');
    await waitFor(async () => Number(await text('invSoldPairs')) === sold + 1, 'one more sold pair');
  });

  await test('boxes: a bill completed from that screen lowers the box count', async () => {
    await open('barcodes');
    const before = await text('boxCardsList');
    await scanAndSell('GAMMABLK8-002');
    await waitFor(async () => (await text('boxCardsList')) !== before, 'a lower pair count');
  });

  await test('boxes: a created box appears in the list and the label filter', async () => {
    await open('barcodes');
    await js(`openCreateBoxModal(); document.getElementById('newBoxNumberInput').value = 'BOX-NEW'; submitCreateBox()`);
    await shows('boxCardsList', 'BOX-NEW');
    await open('barcode_labels');
    await shows('lblFilterBox', 'BOX-NEW');
  });

  await test('labels: a sold piece leaves the in-stock labels', async () => {
    await open('barcode_labels');
    await js(`document.getElementById('lblFilterStatus').value = 'In Stock'; document.getElementById('lblSearchInput').value = 'GAMMABLK8'; renderBarcodeLabelsPage(true)`);
    await shows('pieceLabelsGridContainer', 'GAMMABLK8-003');
    await scanAndSell('GAMMABLK8-003');
    await hides('pieceLabelsGridContainer', 'GAMMABLK8-003');
  });

  await test('search window (F4): open results follow a sale', async () => {
    await open('billing');
    await js(`openProductSearchModal(); document.getElementById('modalSearchInput').value = 'Beta Classic'; renderModalSearchResults()`);
    await shows('modalSearchResultsTable', '3 pairs');
    await scanAndSell('BETABLK8-002');
    await shows('modalSearchResultsTable', '2 pairs');
  });

  await test('settings: a save that fails leaves the settings in use unchanged', async () => {
    await open('settings');
    await js(`window.__fail = /\\/settings$/; document.getElementById('setStoreName').value = 'Never Saved'; saveSettingsAction().then(() => { window.__fail = null; })`);
    assert.strictEqual(await js(`settings.storeName`), 'Refresh Test');
    assert.strictEqual(await text('navStoreName'), 'Refresh Test');
  });

  await test('settings: a saved change is applied at once', async () => {
    await open('settings');
    await js(`document.getElementById('setStoreName').value = 'Renamed Store'; saveSettingsAction()`);
    await shows('navStoreName', 'Renamed Store');
  });

  await test('settings: a restored backup fills the form and the rest of the app', async () => {
    await open('settings');
    await js(`fetch('/api/pos/export-backup').then(r => r.json()).then(data => {
      data.settings.storeName = 'Restored Store';
      data.products[0].category = 'Restored Category';
      data.boxes.push({ id: 'B-RESTORED', box_number: 'BOX-RESTORED', barcode: 'BOX-R', created_at: '${now}' });
      window.confirm = () => true;
      importBackupAction({ target: { files: [new Blob([JSON.stringify(data)])], value: '' } });
    })`);
    await shows('navStoreName', 'Restored Store');
    assert.strictEqual(await js(`document.getElementById('setStoreName').value`), 'Restored Store', 'saving the form now would undo the restored settings');
    await open('inventory');
    await waitFor(() => js(`[...document.getElementById('invCatFilter').options].some(o => o.value === 'Restored Category')`), 'the restored category in the filter');
  });

  console.log('\nA second window of the same store (for example a browser tab on the app\'s address)');
  const second = new BrowserWindow({ show: false, width: 1280, height: 800 });
  await second.loadURL(`http://127.0.0.1:${process.env.PORT}`);
  await delay(800);
  await js(`window.print = () => {}; true`, second); // A plain window prints through the browser dialog

  await test('a product added in one window appears in the other', async () => {
    await open('products', second);
    await open('products');
    await addProduct('Seen Everywhere');
    await shows('productTableContainer', 'Seen Everywhere', second);
  });

  await test('the next bill number is not repeated by the other window', async () => {
    await open('billing');
    await scanAndSell('BETABLK8-003');
    await delay(600);
    await js(`addScannedCodeToBill('BETABLK8-004').then(() => completeSaleAction()).then(() => true)`, second);
    const bills = (await api('/sales')).data.bills;
    assert.notStrictEqual(bills[0].bill_number, bills[1].bill_number);
  });

  await test('a change elsewhere does not disturb a bill being edited', async () => {
    await open('billing');
    await js(`addBillItem({ piece_id: null, piece_code: '', product_id: null, variant_id: null, name: 'Manual', brand: 'Manual', size: '-', color: '', box_number: '-', mrp: 100, selling_price: 100, quantity: 1, discount: 0, is_manual: true }, false);
      window.__input = document.querySelector('.editable-price-input'); __input.focus(); __input.value = '55'; true`);
    await open('products', second);
    await js(`openEditProductModal('ALPHA').then(() => { document.getElementById('pPrice').value = 4321; return saveProductAction(); })`, second);
    await js(`document.getElementById('catalogFilterInput').value = 'Alpha'; true`);
    await delay(800);
    assert.deepStrictEqual(await js(`({ kept: document.activeElement === __input && __input.isConnected, value: __input.value, rows: currentBill.length })`), { kept: true, value: '55', rows: 1 });
  });
  second.destroy();
}

app.whenReady().then(async () => {
  for (let i = 0; i < 200 && !win; i++) {
    win = BrowserWindow.getAllWindows()[0];
    await delay(50);
  }
  ipcMain.removeHandler('printer:printReceipt');
  ipcMain.handle('printer:printReceipt', async () => ({ success: true }));
  win.webContents.on('console-message', (e, level, message) => { if (/^Uncaught/.test(message)) pageErrors.push(message); });
  for (let i = 0; i < 200; i++) {
    if (await js(`document.readyState === 'complete' && typeof isServerConnected !== 'undefined' && isServerConnected`).catch(() => false)) break;
    await delay(50);
  }
  // Answers matching __slow arrive late, and requests matching __fail do not arrive
  await js(`(() => {
    const real = window.fetch;
    window.fetch = async (url, options) => {
      if (window.__fail && window.__fail.test(url)) throw new TypeError('Failed to fetch');
      const slow = window.__slow && window.__slow.test(url);
      const res = await real(url, options);
      if (slow) await new Promise(r => setTimeout(r, 600));
      return res;
    };
  })(); true`);
  try {
    await run();
  } catch (err) {
    failed++;
    console.error(err);
  }
  console.log(`\nrefresh: ${passed} passed, ${failed} failed\n`);
  app.exit(failed ? 1 : 0);
});

require(path.join(ROOT, 'main.cjs'));
