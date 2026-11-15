// Measures the real app (main.cjs + built UI) on a generated store. Works on any build of the app that
// has these page functions, so the same harness measures before and after a change.
//
//   PERF_TARGET=<app folder>  PERF_SIZE=medium|large  npx electron test/perf.electron.cjs
//   (from a VS Code terminal, clear ELECTRON_RUN_AS_NODE first)

const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const TARGET = path.resolve(process.env.PERF_TARGET || path.join(__dirname, '..'));
const SIZE = process.env.PERF_SIZE || 'medium';
const SIZES = {
  tiny: { products: 20, sizes: 6, pairs: 3, sales: 200 },
  small: { products: 60, sizes: 6, pairs: 3, sales: 1000 },
  medium: { products: 300, sizes: 6, pairs: 3, sales: 5000 },
  large: { products: 1000, sizes: 6, pairs: 3, sales: 20000 }
};
const cfg = SIZES[SIZE];
const REUSE_DIR = process.env.PERF_APPDATA || null; // Set to measure a later launch of the same store
const APPDATA_DIR = REUSE_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'maulana-perf-'));
const DATA_DIR = path.join(APPDATA_DIR, 'maulana-shoes-inventory-pos');
fs.mkdirSync(DATA_DIR, { recursive: true });
app.setPath('appData', APPDATA_DIR);
app.setPath('userData', path.join(APPDATA_DIR, 'chromium-profile'));
app.commandLine.appendSwitch('enable-precise-memory-info');
app.commandLine.appendSwitch('js-flags', '--expose-gc');
process.env.PORT = process.env.PERF_PORT || '3991';

const updaterPath = require.resolve(path.join(TARGET, 'node_modules', 'electron-updater'));
require.cache[updaterPath] = new Module(updaterPath);
require.cache[updaterPath].loaded = true;
require.cache[updaterPath].exports = { autoUpdater: { on() {}, setFeedURL() {}, checkForUpdates: async () => null, downloadUpdate: async () => {}, quitAndInstall() {} } };

function saveResults() {
  if (process.env.PERF_OUT) fs.writeFileSync(process.env.PERF_OUT, JSON.stringify(results, null, 2));
}

function generate() {
  const now = '2026-01-01T00:00:00.000Z';
  const store = { settings: { storeName: 'Perf', enableTax: false, barcodePrintMode: 'thermal', defaultLowStock: 5 }, products: [], variants: [], boxes: [], box_items: [], inventory_items: [], sales: [], activities: [] };
  for (let b = 0; b < 40; b++) store.boxes.push({ id: `B${b}`, box_number: `BOX-${b}`, barcode: `BOX-89${b}`, created_at: now });
  for (let i = 0; i < cfg.products; i++) {
    const id = `P${i}`;
    store.products.unshift({ id, name: i === 0 ? 'Oldest Zebra Runner' : `Model ${i} ${['Runner', 'Classic', 'Sport', 'Loafer'][i % 4]}`, sku: `SKU-${i}`, brand: ['Nike', 'Bata', 'Puma', 'Adidas'][i % 4], category: ['Sports', 'Casual', 'Formal', 'Sneakers'][i % 4], cost: 500, price: 1000 + i, mrp: 1500, low_stock_threshold: 5, created_at: now });
    for (let s = 0; s < cfg.sizes; s++) {
      const vid = `V${i}-${s}`;
      store.variants.push({ id: vid, product_id: id, size: String(5 + s), color: 'Black', variant_code: `CODE${i}S${s}` });
      const box = `B${i % 40}`;
      store.box_items.push({ id: `BI-${vid}`, box_id: box, variant_id: vid, quantity: cfg.pairs });
      for (let n = 0; n < cfg.pairs; n++) {
        store.inventory_items.push({ id: `PC-${vid}-${n}`, variant_id: vid, product_id: id, piece_code: `CODE${i}S${s}-${n}`, barcode: `CODE${i}S${s}-${n}`, box_id: box, status: 'In Stock', created_at: now });
      }
    }
  }
  for (let i = 0; i < cfg.sales; i++) {
    const id = `S${i}`;
    const items = [0, 1].map(k => {
      const pi = (i + k) % cfg.products;
      return { id: `SI${i}-${k}`, sale_id: id, variant_id: `V${pi}-0`, piece_id: null, piece_code: `OLD-${i}-${k}`, product_name_snapshot: pi === 0 ? 'Oldest Zebra Runner' : `Model ${pi} ${['Runner', 'Classic', 'Sport', 'Loafer'][pi % 4]}`, size_snapshot: '5', colour_snapshot: 'Black', box_number_snapshot: 'BOX-1', mrp_snapshot: 1500, price_at_sale: 1000, quantity: 1, discount: 0, amount: 1000, is_return: 0 };
    });
    store.sales.unshift({ id, bill_number: String(i + 1).padStart(3, '0'), date: new Date(Date.UTC(2024, 0, 1) + i * 3600000).toISOString(), subtotal: 2000, item_discount: 0, overall_discount: 0, tax_amount: 0, grand_total: 2000, payment_method: i % 2 ? 'Cash' : 'UPI', amount_received: 2000, change_amount: 0, cashier_notes: '', items });
  }
  return store;
}

const delay = ms => new Promise(r => setTimeout(r, ms));
let win;
const results = { target: path.basename(TARGET), size: SIZE, dataset: { ...cfg, pieces: cfg.products * cfg.sizes * cfg.pairs, jsonMB: 0 }, ms: {}, memoryMB: {} };

async function memory(label) {
  await delay(1500);
  try { await win.webContents.executeJavaScript('window.gc ? gc() : 0'); } catch (e) {}
  const metrics = app.getAppMetrics();
  const sum = f => Math.round(metrics.filter(f).reduce((a, m) => a + (m.memory.workingSetSize || 0), 0) / 1024);
  const heap = await win.webContents.executeJavaScript('performance.memory.usedJSHeapSize');
  results.memoryMB[label] = {
    total: sum(() => true),
    renderer: sum(m => m.type === 'Tab'),
    main: sum(m => m.type === 'Browser'),
    rendererJsHeap: Math.round(heap / 1048576),
    mainJsHeap: Math.round(process.memoryUsage().heapUsed / 1048576)
  };
  saveResults();
}

// Runs inside the page: starts the action, then waits until it is done and the page has rendered.
async function measure(label, actionJs, doneJs = 'true', timeoutMs = 120000) {
  const t = await Promise.race([
    win.webContents.executeJavaScript(`(async () => {
      const t0 = performance.now();
      await (async () => { ${actionJs} })();
      while (!(${doneJs})) await new Promise(r => setTimeout(r, 2));
      await new Promise(r => setTimeout(r, 0));
      return performance.now() - t0;
    })()`),
    delay(timeoutMs).then(() => -1)
  ]);
  results.ms[label] = t < 0 ? `>${timeoutMs / 1000}s` : Math.round(t * 10) / 10;
  console.log(`  ${label}: ${results.ms[label]}`);
  saveResults();
  if (t < 0) throw new Error(`gave up on ${label}`);
}

const NAV = { dashboard: 0, products: 1, inventory: 2, billing: 3, barcode_labels: 4, barcodes: 5, sales_history: 6, reports: 7 };
// Dashboard and Reports are password-locked; these runs time rendering, so both are unlocked up front
const show = page => `unlockedPages.add('dashboard'); unlockedPages.add('reports'); showPage('${page}', document.querySelectorAll('nav.sidebar-nav button')[${NAV[page]}]);`;
const rows = sel => `document.querySelectorAll('${sel}').length > 0`;

async function run() {
  if (!fs.existsSync(path.join(DATA_DIR, 'maulana_pos_data.json'))) {
    const store = generate();
    const json = JSON.stringify(store, null, 2);
    fs.writeFileSync(path.join(DATA_DIR, 'maulana_pos_data.json'), json);
    results.dataset.jsonMB = Math.round(json.length / 1048576 * 10) / 10;
  }

  const started = Date.now();
  win = await new Promise(resolve => {
    app.once('browser-window-created', (e, w) => resolve(w));
    require(path.join(TARGET, 'main.cjs'));
  });
  win.webContents.setBackgroundThrottling(false);
  win.on('show', () => { try { win.setPosition(-3000, 0); } catch (e) {} });
  ipcMain.removeHandler('printer:printReceipt');
  ipcMain.handle('printer:printReceipt', async () => ({ success: true }));
  await new Promise(r => win.webContents.once('did-finish-load', r));

  // First launch, so this includes the migration in the SQLite build
  for (;;) {
    const ready = await Promise.race([
      win.webContents.executeJavaScript(`(() => { const e = document.getElementById('dProducts'); return !!e && e.textContent !== '' && e.textContent !== '0' && typeof focusScanner === 'function'; })()`).catch(() => false),
      delay(300000).then(() => 'timeout')
    ]);
    if (ready === true) break;
    if (ready === 'timeout') throw new Error('startup timed out');
    await delay(10);
  }
  results.ms.startToReady = Date.now() - started;
  // Work queued by startup (old build: drawing every label) must finish before the app is really usable
  await win.webContents.executeJavaScript('new Promise(r => setTimeout(r, 100))');
  results.ms.startToIdle = Date.now() - started - 100;
  console.log(`  startToReady: ${results.ms.startToReady}  startToIdle: ${results.ms.startToIdle}`);
  await win.webContents.executeJavaScript(`window.confirm = () => true; window.alert = () => {}; true`);
  await memory('afterStartup');
  if (process.env.PERF_STARTUP_ONLY) return;

  await measure('openInventory', show('inventory'), rows('#inventoryTable tbody tr'));
  await measure('openProducts', show('products'), rows('#productTableContainer tbody tr'));
  await measure('openBillingHistory', show('sales_history'), rows('#salesHistoryTableContainer tbody tr'));
  await measure('openBilling', show('billing'), rows('#catalogListContainer .catalog-item'));

  await measure('searchProduct', `await renderProducts0('zebra')`.replace('renderProducts0', `(async q => { ${show('products')} document.getElementById('prodSearchInput').value = q; await renderProducts(); })`), `document.getElementById('productTableContainer').innerText.includes('Zebra')`);
  await measure('searchProductExactSku', `document.getElementById('prodSearchInput').value = 'SKU-3'; await renderProducts();`, `document.querySelectorAll('#productTableContainer tbody tr').length === 1`);
  await win.webContents.executeJavaScript(`document.getElementById('prodSearchInput').value = ''; true`);
  await measure('searchInventory', `${show('inventory')} document.getElementById('invSearch').value = 'zebra'; await renderInventory();`, `document.getElementById('inventoryTable').innerText.includes('Zebra')`);
  await win.webContents.executeJavaScript(`document.getElementById('invSearch').value = ''; true`);
  await measure('searchBill', `${show('sales_history')} document.getElementById('salesSearchInput').value = '000042'.slice(-3); await renderSalesHistory();`, `document.getElementById('salesHistoryTableContainer').innerText.includes('042')`);
  await win.webContents.executeJavaScript(`document.getElementById('salesSearchInput').value = ''; true`);

  await win.webContents.executeJavaScript(`${show('billing')} true`);
  await delay(300);
  const code = 'CODE5S1-0';
  await measure('scanLegacyBarcode', `currentBill = []; await addScannedCodeToBill('${code}');`, 'currentBill.length === 1');
  await delay(350);
  await measure('scanLegacyBarcodeWarm', `currentBill = []; await addScannedCodeToBill('CODE8S1-0');`, 'currentBill.length === 1');
  const compactId = await win.webContents.executeJavaScript(`fetch('/api/pos/scan?code=CODE9S1').then(r => r.json()).then(r => { const v = r.data && r.data.variants && r.data.variants[0]; return v ? v.barcodeId : null; }).catch(() => null)`);
  if (compactId) {
    await delay(350);
    await measure('scanCompactId', `currentBill = []; await addScannedCodeToBill('${compactId}');`, 'currentBill.length === 1');
  }
  await delay(350);
  await measure('scanVariantCode', `currentBill = []; await addScannedCodeToBill('CODE6S1');`, 'currentBill.length === 1');
  await measure('scanUnknownCode', `currentBill = []; await addScannedCodeToBill('NOTHING-MATCHES-THIS');`, 'true');
  await win.webContents.executeJavaScript(`document.getElementById('scanId').value = ''; currentBill = []; addScannedCodeToBill('CODE7S1-0'); true`);
  await delay(300);
  await win.webContents.executeJavaScript(`printBillDirect = async () => {}; true`);
  await measure('completeSale', `await completeSaleAction();`, 'currentBill.length === 0');

  await measure('openReports', show('reports'), `document.getElementById('repTurnover').textContent !== '' && document.getElementById('repTurnover').textContent !== '₹0'`, 180000);
  await memory('onReports');

  await measure('openDashboard', show('dashboard'), `document.getElementById('dTodaySales') !== null`);
  await memory('afterLeavingReports');

  if (process.env.PERF_SKIP_LABELS !== '1') {
    await measure('openLabels', show('barcode_labels'), rows('#pieceLabelsGridContainer .barcode-preview-card'), 180000);
  }

  // Extended use: repeated navigation, then see whether memory keeps climbing or levels off
  const rounds = Number(process.env.PERF_NAV_ROUNDS || 15);
  for (let block = 1; block <= Number(process.env.PERF_NAV_BLOCKS || 3); block++) {
    const loopStart = Date.now();
    for (let round = 0; round < rounds; round++) {
      for (const page of ['dashboard', 'products', 'inventory', 'billing', 'sales_history']) {
        await win.webContents.executeJavaScript(`${show(page)} true`);
        await delay(150);
      }
    }
    results.ms['navigationBlock' + block] = Date.now() - loopStart;
    await memory('afterNavBlock' + block);
    console.log('  nav block', block, JSON.stringify(results.memoryMB['afterNavBlock' + block]));
  }
}

app.whenReady().then(async () => {
  try {
    await run();
  } catch (err) {
    results.error = err.message;
    console.log('ERROR', err.message);
  }
  try { saveResults(); } catch (e) {}
  console.log(JSON.stringify(results, null, 2));
  try { require(path.join(TARGET, 'server', 'db.cjs')).closeDb && require(path.join(TARGET, 'server', 'db.cjs')).closeDb(); } catch (e) {}
  if (!REUSE_DIR) {
    try { fs.rmSync(APPDATA_DIR, { recursive: true, force: true }); } catch (e) {}
  }
  app.exit(0);
});
