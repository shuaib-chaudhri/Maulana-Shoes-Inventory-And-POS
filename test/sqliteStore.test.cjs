// Migration, transaction and query tests for the SQLite store. Uses throwaway data directories only.
//
//   Plain Node:          node test/sqliteStore.test.cjs
//   Electron's runtime:  $env:ELECTRON_RUN_AS_NODE=1; npx electron test/sqliteStore.test.cjs; Remove-Item Env:ELECTRON_RUN_AS_NODE
//   (Run npm run native:electron first for the Electron run.)

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const runtime = process.versions.electron ? `Electron ${process.versions.electron}` : `Node ${process.version}`;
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
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'maulana-sqlite-test-'));
  tempDirs.push(d);
  return d;
}
const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

let current = null;
function startApp(dir, migrationOptions) {
  stopApp();
  Object.keys(require.cache).forEach(k => {
    if (k.startsWith(path.join(ROOT, 'server'))) delete require.cache[k];
  });
  process.env.USER_DATA_PATH = dir;
  current = require(path.join(ROOT, 'server', 'db.cjs'));
  if (migrationOptions) current.setMigrationOptionsForTest(migrationOptions);
  return current;
}
function stopApp() {
  if (current) current.closeDb();
  current = null;
}

const NOW = '2026-01-01T00:00:00.000Z';
const product = (id, sku, extra = {}) => ({ id, name: `Shoe ${id}`, sku, brand: 'Bata', category: 'Sports', cost: 100.5, price: 250.75, mrp: 300, low_stock_threshold: 5, created_at: NOW, ...extra });
const variant = (id, productId, size = '9', extra = {}) => ({ id, product_id: productId, size, color: 'Black', variant_code: `CODE-${id}`, ...extra });
const piece = (id, v, status = 'In Stock', extra = {}) => ({ id, variant_id: v.id, product_id: v.product_id, piece_code: `${v.variant_code}-${id}`, barcode: `${v.variant_code}-${id}`, box_id: 'B1', status, created_at: NOW, ...extra });
const box = { id: 'B1', box_number: 'BOX-001', barcode: 'BOX-8901001', created_at: NOW };

// Shaped like real data, including what the current releases really leave behind: columns the old
// schema had (sync_status...), explicit nulls, duplicate SKUs and bill numbers, negative totals from
// exchanges, a bill item whose variant was deleted, and a piece with no box.
function fixture() {
  const p1 = product('P1', 'SKU-1', { sync_status: 'synced', last_synced_at: null, updated_at: null, deleted_at: null });
  const p2 = product('P2', 'SKU-1');
  const p3 = product('P3', '100050', { cost: 99.99 });
  const v1 = variant('V1', 'P1', '8', { sync_status: 'pending' });
  const v2 = variant('V2', 'P1', '9');
  const v3 = variant('V3', 'P2', '7');
  const v4 = { ...variant('V4', 'P3', '6'), variant_code: 'CODE-V3' };
  return {
    settings: { storeName: 'Maulana Shoes', enableTax: true, taxPercent: 5, gstNumber: '27ABCDE1234F1Z5', receiptPrinterName: 'RETSOL RTP82', thermalPrinterName: 'TSC TL240', termsAndConditions: 'x', customSetting: { nested: [1, 2] } },
    // Newest first, as the app keeps them
    products: [p3, p2, p1],
    variants: [v1, v2, v3, v4],
    boxes: [box, { id: 'B2', box_number: 'MAIN', barcode: 'BOX-8901001', created_at: NOW, sync_status: 'synced' }],
    box_items: [
      { id: 'BI1', box_id: 'B1', variant_id: 'V1', quantity: 3, deleted_at: null },
      { id: 'BI2', box_id: 'B1', variant_id: 'V2', quantity: 2 },
      { id: 'BI3', box_id: 'B2', variant_id: 'V3', quantity: 1 }
    ],
    inventory_items: [
      piece('A', v1), piece('B', v1), piece('C', v1, 'Sold'),
      piece('D', v2), piece('E', v2, 'Sold'),
      piece('F', v3, 'In Stock', { box_id: null }),
      piece('G', v4, 'In Stock', { sync_status: 'x' })
    ],
    sales: [
      {
        id: 'S3', bill_number: '002', date: '2026-03-03T10:00:00.000Z', subtotal: 0, item_discount: 0, overall_discount: 0, tax_amount: 0, grand_total: -250, payment_method: 'Cash', amount_received: -250, change_amount: 0, cashier_notes: 'Exchange return credit: ₹250',
        items: [{ id: 'I3', sale_id: 'S3', variant_id: 'V1', piece_id: 'PC-GONE', piece_code: 'old', product_name_snapshot: 'Shoe P1', size_snapshot: '8', colour_snapshot: 'Black', box_number_snapshot: 'BOX-001', mrp_snapshot: 300, price_at_sale: 250, quantity: 1, discount: 0, amount: -250, is_return: 1 }]
      },
      {
        id: 'S2', bill_number: '002', date: '2026-03-02T10:00:00.000Z', subtotal: 500.5, item_discount: 10, overall_discount: 0.5, tax_amount: 24.5, grand_total: 514.5, payment_method: 'UPI', amount_received: 514.5, change_amount: 0, cashier_notes: '', sync_status: 'synced', deleted_at: null,
        items: [
          { id: 'I2a', sale_id: 'S2', variant_id: 'V-DELETED', piece_id: null, piece_code: 'gone', product_name_snapshot: 'Deleted Shoe', size_snapshot: '', colour_snapshot: '', box_number_snapshot: '', mrp_snapshot: 0, price_at_sale: 250.25, quantity: 2, discount: 0, amount: 500.5, is_return: 0, sync_status: 'synced' },
          { id: 'I2b', sale_id: 'S2', variant_id: 'V2', piece_id: 'PC-X', piece_code: 'E', product_name_snapshot: 'Shoe P1', size_snapshot: '9', colour_snapshot: 'Black', box_number_snapshot: 'BOX-001', mrp_snapshot: 300, price_at_sale: 0, quantity: 1, discount: 0, amount: 0, is_return: 0 }
        ]
      },
      { id: 'S1', bill_number: '001', date: '2026-01-05T10:00:00.000Z', subtotal: 100, item_discount: 0, overall_discount: 0, tax_amount: 0, grand_total: 100, payment_method: 'Cash', amount_received: 100, change_amount: 0, cashier_notes: '', items: [] }
    ],
    activities: [
      { id: 'A2', type: 'sale', title: 'Bill', size: '1', qty_change: '₹1', time: NOW, details: 'd' },
      { id: 'A1', type: 'add', title: 'Add', size: '-', qty_change: '+1', time: NOW, details: '' }
    ],
    saved_at: NOW
  };
}

function seedJson(dir, state = fixture()) {
  fs.writeFileSync(path.join(dir, 'maulana_pos_data.json'), JSON.stringify(state, null, 2));
  return path.join(dir, 'maulana_pos_data.json');
}

const stripIds = rows => rows.map(({ barcodeId, ...r }) => r);
const withSaleId = sales => sales.map(s => ({ ...s, items: s.items }));

function bigStock(productIds) {
  return { products: productIds.length };
}

(async () => {
  console.log(`\nRuntime: ${runtime}\n`);

  // ---------------------------------------------------------------------------------------------
  console.log('Migration');
  const dir = makeDir();
  const source = fixture();
  const jsonPath = seedJson(dir, source);
  const originalHash = sha(jsonPath);
  // A stale database from an earlier release sits in the same folder, with an unrelated table
  const staleDb = path.join(dir, 'maulana_pos.sqlite');
  {
    const Database = require('better-sqlite3');
    const d = new Database(staleDb, process.versions.electron ? { nativeBinding: path.join(ROOT, 'native', 'better_sqlite3.node') } : {});
    d.exec('CREATE TABLE products (id TEXT); INSERT INTO products VALUES (\'STALE\');');
    d.close();
  }
  const staleHash = sha(staleDb);
  let db = startApp(dir);
  let state;

  await test('a stale SQLite file does not count as "already migrated": JSON data is imported', async () => {
    state = db.getFullState();
    assert.strictEqual(state.products.length, 3);
    assert.ok(!state.products.some(p => p.id === 'STALE'));
  });
  await test('every record reads back identical, in the same order, unknown fields and nulls included', async () => {
    assert.deepStrictEqual(state.products, source.products);
    assert.deepStrictEqual(stripIds(state.variants), source.variants);
    assert.deepStrictEqual(state.boxes, source.boxes);
    assert.deepStrictEqual(state.box_items, source.box_items);
    assert.deepStrictEqual(state.inventory_items, source.inventory_items);
    assert.deepStrictEqual(state.sales, source.sales);
    assert.deepStrictEqual(state.activities, source.activities);
  });
  await test('settings are preserved, including GST number and fields the code does not know', async () => {
    const { barcodeIdNext, ...settings } = state.settings;
    assert.deepStrictEqual(settings, source.settings);
    assert.strictEqual(settings.gstNumber, '27ABCDE1234F1Z5');
  });
  await test('duplicate bill numbers, SKUs and variant codes survive', async () => {
    assert.strictEqual(state.sales.filter(s => s.bill_number === '002').length, 2);
    assert.strictEqual(state.products.filter(p => p.sku === 'SKU-1').length, 2);
    assert.strictEqual(state.variants.filter(v => v.variant_code === 'CODE-V3').length, 2);
  });
  await test('financial totals match, computed independently by SQL', async () => {
    const row = db.getDb().prepare('SELECT SUM(grand_total) t, SUM(tax_amount) x, COUNT(*) c FROM sales').get();
    assert.strictEqual(row.t, source.sales.reduce((a, s) => a + s.grand_total, 0));
    assert.strictEqual(row.x, 24.5);
    assert.strictEqual(row.c, 3);
    const stock = db.getDb().prepare("SELECT COUNT(*) c FROM inventory_pieces WHERE status = 'In Stock'").get().c;
    assert.strictEqual(stock, source.inventory_items.filter(p => p.status === 'In Stock').length);
  });
  await test('every variant has a unique Barcode ID, skipping the numeric SKU already in use', async () => {
    const ids = state.variants.map(v => v.barcodeId);
    assert.deepStrictEqual(ids, ['100001', '100002', '100003', '100004']);
    const d2 = makeDir();
    const s2 = fixture();
    s2.products[0].sku = '100001';
    seedJson(d2, s2);
    const a = startApp(d2).getFullState().variants.map(v => v.barcodeId);
    assert.ok(!a.includes('100001'));
    db = startApp(dir);
  });
  await test('the original JSON and the stale database are untouched', async () => {
    assert.strictEqual(sha(jsonPath), originalHash);
    assert.strictEqual(sha(staleDb), staleHash);
  });
  await test('a byte-identical backup and a verification report are written', async () => {
    const files = fs.readdirSync(path.join(dir, 'backups'));
    const backup = files.find(f => f.startsWith('maulana_pos_data.pre-sqlite-'));
    assert.ok(backup);
    assert.strictEqual(sha(path.join(dir, 'backups', backup)), originalHash);
    const report = JSON.parse(fs.readFileSync(path.join(dir, 'backups', files.find(f => f.startsWith('migration_report-'))), 'utf8'));
    assert.strictEqual(report.source_sha256, originalHash);
    assert.deepStrictEqual(report.source_totals, report.imported_totals);
    assert.strictEqual(report.source_totals.sales, 3);
  });
  await test('foreign keys and WAL are on; integrity check passes', async () => {
    const d = db.getDb();
    assert.strictEqual(d.pragma('foreign_keys', { simple: true }), 1);
    assert.strictEqual(d.pragma('journal_mode', { simple: true }), 'wal');
    assert.strictEqual(d.pragma('integrity_check', { simple: true }), 'ok');
    assert.strictEqual(d.pragma('foreign_key_check').length, 0);
    assert.ok(d.pragma('busy_timeout', { simple: true }) >= 5000);
  });
  await test('re-opening many times imports nothing again and makes no new backup', async () => {
    const before = fs.readdirSync(path.join(dir, 'backups')).length;
    for (let i = 0; i < 3; i++) {
      const s = startApp(dir).getFullState();
      assert.deepStrictEqual(s.sales, source.sales);
      assert.strictEqual(s.products.length, 3);
    }
    assert.strictEqual(fs.readdirSync(path.join(dir, 'backups')).length, before);
    db = startApp(dir);
  });
  await test('changed JSON after migration is never re-imported over SQLite', async () => {
    db.saveProduct({ product: product('P9', 'NEW'), variants: [], boxes: [], box_items: [], inventory_pieces: [] });
    const altered = fixture();
    altered.products = [];
    const d = makeDir();
    const p = seedJson(d, fixture());
    const app = startApp(d);
    app.saveProduct({ product: product('P9', 'NEW'), variants: [], boxes: [], box_items: [], inventory_pieces: [] });
    fs.writeFileSync(p, JSON.stringify(altered));
    const reopened = startApp(d).getFullState();
    assert.strictEqual(reopened.products.length, 4);
    assert.ok(reopened.products.some(x => x.id === 'P9'));
    db = startApp(dir);
    db.deleteProduct('P9');
  });

  console.log('\nMigration failure');
  await test('a failure mid-import rolls back: no store file, no marker, JSON untouched', async () => {
    const d = makeDir();
    const p = seedJson(d);
    const hash = sha(p);
    const app = startApp(d, { afterImport: () => { throw new Error('simulated disk failure'); } });
    assert.throws(() => app.getFullState(), /simulated disk failure/);
    assert.ok(!fs.existsSync(path.join(d, 'maulana_pos_store.sqlite')));
    assert.ok(!fs.existsSync(path.join(d, 'maulana_pos_store.sqlite.migrating')));
    assert.strictEqual(sha(p), hash);
    // The app stays blocked rather than continuing, and every call says so
    assert.throws(() => app.queryProducts({}), e => e.blocked === true);
    assert.throws(() => app.saveProduct({ product: product('X', 'X') }), e => e.blocked === true);
    // The next launch succeeds
    const again = startApp(d).getFullState();
    assert.strictEqual(again.sales.length, 3);
    db = startApp(dir);
  });
  await test('corrupt JSON blocks the app with a recovery message and is left in place', async () => {
    const d = makeDir();
    const f = path.join(d, 'maulana_pos_data.json');
    fs.writeFileSync(f, '{ "products": [ {"id":');
    const app = startApp(d);
    assert.throws(() => app.getFullState(), e => e.blocked && /cannot be read/.test(e.message) && /Nothing has been changed/.test(e.recovery));
    assert.strictEqual(fs.readFileSync(f, 'utf8'), '{ "products": [ {"id":');
    assert.ok(!fs.existsSync(path.join(d, 'maulana_pos_store.sqlite')));
    db = startApp(dir);
  });
  await test('two different records with one id stop the migration', async () => {
    const d = makeDir();
    const s = fixture();
    s.products.push({ ...s.products[0], name: 'Conflict' });
    seedJson(d, s);
    const app = startApp(d);
    assert.throws(() => app.getFullState(), /two different records/);
    db = startApp(dir);
  });
  await test('an old database with no JSON stops rather than starting empty', async () => {
    const d = makeDir();
    fs.copyFileSync(staleDb, path.join(d, 'maulana_pos.sqlite'));
    const app = startApp(d);
    assert.throws(() => app.getFullState(), /no maulana_pos_data\.json/);
    db = startApp(dir);
  });
  await test('a store file without the completed marker is refused, not overwritten', async () => {
    const d = makeDir();
    seedJson(d);
    const f = path.join(d, 'maulana_pos_store.sqlite');
    fs.copyFileSync(staleDb, f);
    const hash = sha(f);
    const app = startApp(d);
    assert.throws(() => app.getFullState(), /not marked as a completed migration/);
    assert.strictEqual(sha(f), hash);
    db = startApp(dir);
  });
  await test('records whose parent is missing are quarantined with a report, not lost', async () => {
    const d = makeDir();
    const s = fixture();
    s.variants.push(variant('ORPHAN', 'NO-PRODUCT'));
    s.box_items.push({ id: 'BI-ORPHAN', box_id: 'NO-BOX', variant_id: 'V1', quantity: 9 });
    s.inventory_items.push(piece('ORPH', { id: 'NO-VARIANT', product_id: 'P1', variant_code: 'Z' }));
    seedJson(d, s);
    const app = startApp(d);
    const got = app.getFullState();
    assert.strictEqual(got.variants.length, 4);
    const rows = app.getDb().prepare('SELECT section, record_id, record_json FROM migration_quarantine ORDER BY seq').all();
    assert.deepStrictEqual(rows.map(r => r.record_id), ['ORPHAN', 'BI-ORPHAN', 'PC-ORPH'.replace('PC-', '')]);
    assert.strictEqual(JSON.parse(rows[0].record_json).product_id, 'NO-PRODUCT');
    assert.strictEqual(app.getAppBootstrap().data.quarantined, 3);
    db = startApp(dir);
  });
  await test('Barcode IDs and retired IDs from the JSON era carry over', async () => {
    const d = makeDir();
    const s = fixture();
    s.variants[0].barcodeId = '100500';
    s.settings.barcodeIdNext = 100900;
    seedJson(d, s);
    fs.writeFileSync(path.join(d, 'barcode_id_registry.json'), JSON.stringify({ version: 1, nextId: 100800, assignments: { V1: '100500', 'V-DELETED': '100700' } }));
    const app = startApp(d);
    const got = app.getFullState();
    assert.strictEqual(got.variants.find(v => v.id === 'V1').barcodeId, '100500');
    assert.ok(Number(got.variants.find(v => v.id === 'V2').barcodeId) >= 100900);
    const scan = app.scanContext('100700').data;
    assert.strictEqual(scan.barcode.retired, true);
    db = startApp(dir);
  });

  // ---------------------------------------------------------------------------------------------
  console.log('\nCreate, edit, delete');
  const d3 = makeDir();
  const jsonD3 = seedJson(d3);
  const hashD3 = sha(jsonD3);
  db = startApp(d3);

  const newProduct = (id, sizes) => {
    const p = product(id, `SKU-${id}`);
    const vs = sizes.map(s => variant(`${id}-${s}`, id, s));
    return {
      product: p,
      variants: vs,
      boxes: [box],
      box_items: vs.map(v => ({ id: `BI-${v.id}`, box_id: 'B1', variant_id: v.id, quantity: 1 })),
      inventory_pieces: vs.map(v => piece(`${v.id}-1`, v))
    };
  };

  await test('create a product: IDs assigned, stock added, first in the list', async () => {
    db.saveProduct(newProduct('N1', ['6', '7']));
    const page = db.queryProducts({}).data;
    assert.strictEqual(page.products[0].id, 'N1');
    const vs = page.variants.filter(v => v.product_id === 'N1');
    assert.strictEqual(new Set(vs.map(v => v.barcodeId)).size, 2);
    assert.strictEqual(page.stock.products.N1, 2);
  });
  await test('edit a product: fields change, ID and unknown fields stay', async () => {
    const before = db.getFullState().variants.find(v => v.id === 'V1');
    db.saveProduct({
      product: { id: 'P1', name: 'Renamed', sku: 'SKU-1', brand: 'Bata', category: 'Casual', cost: 1, price: 2, mrp: 3, low_stock_threshold: 5, created_at: NOW },
      variants: [{ id: 'V1', product_id: 'P1', size: '10', color: 'White', variant_code: 'CODE-V1', barcodeId: '999999' }],
      boxes: [], box_items: [], inventory_pieces: []
    });
    const s = db.getFullState();
    const p = s.products.find(x => x.id === 'P1');
    assert.strictEqual(p.name, 'Renamed');
    assert.strictEqual(p.sync_status, 'synced');
    const v = s.variants.find(x => x.id === 'V1');
    assert.strictEqual(v.size, '10');
    assert.strictEqual(v.barcodeId, before.barcodeId);
    assert.strictEqual(v.sync_status, 'pending');
  });
  await test('add a variant to an existing product', async () => {
    db.saveProduct({ product: { id: 'P1' }, variants: [variant('V1-NEW', 'P1', '11')], boxes: [], box_items: [], inventory_pieces: [] });
    const v = db.getFullState().variants.find(x => x.id === 'V1-NEW');
    assert.ok(/^\d+$/.test(v.barcodeId));
  });
  await test('update stock: more pairs added, removed pairs deleted, sold pairs untouched', async () => {
    const v = db.getFullState().variants.find(x => x.id === 'V2');
    db.saveProduct({
      product: { id: 'P1' },
      variants: [],
      boxes: [],
      box_items: [{ id: 'BI2', box_id: 'B1', variant_id: 'V2', quantity: 1 }],
      inventory_pieces: [piece('NEW1', v)]
    });
    const pieces = db.getFullState().inventory_items.filter(p => p.variant_id === 'V2').map(p => [p.id, p.status]);
    assert.deepStrictEqual(pieces, [['E', 'Sold'], ['NEW1', 'In Stock']]);
  });
  await test('delete a piece: box quantity follows', async () => {
    const res = db.deleteInventoryPiece('A');
    assert.ok(res.success);
    const s = db.getFullState();
    assert.ok(!s.inventory_items.some(p => p.id === 'A'));
    assert.strictEqual(s.box_items.find(b => b.id === 'BI1').quantity, 2);
  });
  await test('delete a product: its stock goes, bills that sold it stay, its IDs are never reused', async () => {
    const before = db.getFullState();
    const retired = before.variants.filter(v => v.product_id === 'N1').map(v => v.barcodeId);
    db.deleteProduct('N1');
    const s = db.getFullState();
    assert.ok(!s.products.some(p => p.id === 'N1'));
    assert.ok(!s.inventory_items.some(p => p.product_id === 'N1'));
    assert.strictEqual(s.sales.length, before.sales.length);
    db = startApp(d3);
    db.saveProduct(newProduct('N2', ['6']));
    const id = db.getFullState().variants.find(v => v.id === 'N2-6').barcodeId;
    assert.ok(Number(id) > Math.max(...retired.map(Number)));
    assert.strictEqual(db.scanContext(retired[0]).data.barcode.retired, true);
  });
  await test('a failed save changes nothing', async () => {
    const before = JSON.stringify(db.getFullState());
    assert.throws(() => db.saveProduct({
      product: product('BAD', 'BAD'),
      variants: [variant('BAD-V', 'BAD', '1')],
      boxes: [],
      box_items: [],
      // Foreign key failure on the last step
      inventory_pieces: [piece('BAD-P', { id: 'NO-SUCH-VARIANT', product_id: 'BAD', variant_code: 'X' })]
    }));
    assert.strictEqual(JSON.stringify(db.getFullState()), before);
  });
  await test('everything persists across a restart', async () => {
    const before = db.getFullState();
    db = startApp(d3);
    assert.deepStrictEqual(db.getFullState(), before);
  });

  console.log('\nBilling');
  const bill = (id, soldPieceIds, returnedPieceIds = [], extra = {}) => ({
    sale: { id, bill_number: String(id), date: new Date().toISOString(), subtotal: 500, item_discount: 20, overall_discount: 30, tax_amount: 23, grand_total: 473, payment_method: 'UPI', amount_received: 473, change_amount: 0, cashier_notes: '', ...extra },
    items: soldPieceIds.map((pid, i) => ({ id: `${id}-I${i}`, sale_id: id, variant_id: 'V3', piece_id: pid, piece_code: pid, product_name_snapshot: 'Shoe P2', size_snapshot: '7', colour_snapshot: 'Black', box_number_snapshot: '', mrp_snapshot: 300, price_at_sale: 250, quantity: 1, discount: 20, amount: 230, is_return: 0 })),
    soldPieceIds,
    returnedPieceIds
  });

  await test('a sale stores the bill with its GST, discounts, payment and totals, and deducts stock', async () => {
    const count = db.queryPieces({ status: 'In Stock', idsOnly: true }).data.total;
    const res = db.completeSale(bill('SALE-1', ['F']));
    assert.ok(res.success);
    const { sale } = db.getSale('SALE-1').data;
    assert.strictEqual(sale.tax_amount, 23);
    assert.strictEqual(sale.item_discount, 20);
    assert.strictEqual(sale.overall_discount, 30);
    assert.strictEqual(sale.grand_total, 473);
    assert.strictEqual(sale.payment_method, 'UPI');
    assert.strictEqual(sale.amount_received, 473);
    assert.strictEqual(sale.items.length, 1);
    assert.strictEqual(db.getFullState().inventory_items.find(p => p.id === 'F').status, 'Sold');
    assert.strictEqual(db.queryPieces({ status: 'In Stock', idsOnly: true }).data.total, count - 1);
    assert.strictEqual(res.data.salesCount, db.getFullState().sales.length);
  });
  await test('a pair already sold is refused: no bill, no stock change, nothing partial', async () => {
    const before = JSON.stringify(db.getFullState());
    assert.throws(() => db.completeSale(bill('SALE-2', ['B', 'F'])), e => e.statusCode === 409 && /already Sold/.test(e.message));
    assert.strictEqual(JSON.stringify(db.getFullState()), before);
  });
  await test('a failure at any later step rolls back the whole bill', async () => {
    const before = JSON.stringify(db.getFullState());
    const raw = db.getDb();
    // Fail the stock deduction itself, the last step that matters
    raw.exec(`CREATE TRIGGER fail_stock BEFORE UPDATE OF status ON inventory_pieces BEGIN SELECT RAISE(ABORT, 'simulated stock failure'); END;`);
    assert.throws(() => db.completeSale(bill('SALE-3', ['B'])), /simulated stock failure/);
    raw.exec('DROP TRIGGER fail_stock');
    assert.strictEqual(JSON.stringify(db.getFullState()), before);
    // And failing the bill items leaves no bill header behind
    raw.exec(`CREATE TRIGGER fail_items BEFORE INSERT ON sale_items BEGIN SELECT RAISE(ABORT, 'simulated item failure'); END;`);
    assert.throws(() => db.completeSale(bill('SALE-4', ['B'])), /simulated item failure/);
    raw.exec('DROP TRIGGER fail_items');
    assert.strictEqual(JSON.stringify(db.getFullState()), before);
    assert.strictEqual(db.getSale('SALE-4').data.sale, null);
  });
  await test('an exchange restocks the returned pair; cancelling reverses both directions', async () => {
    db.completeSale(bill('SALE-5', ['B'], ['F']));
    let s = db.getFullState();
    assert.strictEqual(s.inventory_items.find(p => p.id === 'B').status, 'Sold');
    assert.strictEqual(s.inventory_items.find(p => p.id === 'F').status, 'In Stock');
    db.cancelSale('SALE-5');
    s = db.getFullState();
    assert.strictEqual(s.inventory_items.find(p => p.id === 'B').status, 'In Stock');
    assert.strictEqual(db.getSale('SALE-5').data.sale, null);
  });

  console.log('\nQueries');
  // A larger store, to prove results are not limited to a batch
  const d4 = makeDir();
  const large = { settings: { storeName: 'Big' }, products: [], variants: [], boxes: [box], box_items: [], inventory_items: [], sales: [], activities: [] };
  for (let i = 0; i < 350; i++) {
    const p = product(`LP${i}`, `LSKU-${i}`, { name: i === 0 ? 'Oldest Rare Zebra Runner' : `Model ${i}`, category: i % 2 ? 'Sports' : 'Casual' });
    large.products.unshift(p);
    const v = variant(`LV${i}`, p.id, String(5 + (i % 8)));
    large.variants.push(v);
    for (let j = 0; j < 3; j++) large.inventory_items.push(piece(`${i}-${j}`, v, j === 0 && i % 5 === 0 ? 'Sold' : 'In Stock'));
  }
  for (let i = 0; i < 130; i++) {
    large.sales.unshift({
      id: `LS${i}`, bill_number: String(i + 1).padStart(3, '0'), date: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(), subtotal: 10 * i, item_discount: 0, overall_discount: 0, tax_amount: 0, grand_total: 10 * i + 0.5,
      payment_method: i % 2 ? 'Cash' : 'UPI', amount_received: 10 * i, change_amount: 0, cashier_notes: '',
      items: [{ id: `LI${i}`, sale_id: `LS${i}`, variant_id: `LV${i}`, piece_id: `${i}-0`, piece_code: `c${i}`, product_name_snapshot: i === 0 ? 'Oldest Rare Zebra Runner' : `Model ${i}`, size_snapshot: '9', colour_snapshot: 'Black', box_number_snapshot: '', mrp_snapshot: 0, price_at_sale: 10, quantity: 1, discount: 0, amount: 10 * i + 0.5, is_return: 0 }]
    });
  }
  seedJson(d4, large);
  db = startApp(d4);

  await test('products load in batches of 100 with no repeats and a correct total', async () => {
    const seen = new Set();
    let offset = 0;
    for (;;) {
      const page = db.queryProducts({ offset }).data;
      assert.strictEqual(page.total, 350);
      assert.ok(page.products.length <= 100);
      page.products.forEach(p => { assert.ok(!seen.has(p.id)); seen.add(p.id); });
      offset += page.products.length;
      if (offset >= page.total) break;
    }
    assert.strictEqual(seen.size, 350);
    assert.strictEqual(db.queryProducts({}).data.products[0].id, 'LP349');
  });
  await test('search reaches products far outside the first batch', async () => {
    assert.deepStrictEqual(db.queryProducts({ q: 'zebra' }).data.products.map(p => p.id), ['LP0']);
    assert.deepStrictEqual(db.queryProducts({ q: 'LSKU-0' }).data.products.map(p => p.id), ['LP0']);
    assert.deepStrictEqual(db.queryProducts({ q: 'lsku0' }).data.products.map(p => p.id), ['LP0']);
    const id = db.getFullState().variants.find(v => v.id === 'LV0').barcodeId;
    assert.deepStrictEqual(db.queryProducts({ q: id }).data.products.map(p => p.id), ['LP0']);
    assert.deepStrictEqual(db.queryProducts({ q: 'CODE-LV0-0-0' }).data.products.map(p => p.id), ['LP0']);
    assert.ok(db.queryProducts({ q: 'zebra runner oldest' }).data.products.some(p => p.id === 'LP0'));
    assert.strictEqual(db.queryProducts({ q: 'no such thing at all' }).data.total, 0);
  });
  await test('category filtering counts across all products', async () => {
    assert.strictEqual(db.queryProducts({ category: 'Sports' }).data.total, 175);
  });
  await test('search sees a product straight after it is created or deleted', async () => {
    db.queryProducts({ q: 'zebra' });
    const s = db.saveProduct({ product: product('FRESH', 'FRESH-1', { name: 'Fresh Giraffe' }), variants: [], boxes: [], box_items: [], inventory_pieces: [] });
    assert.ok(s.success);
    assert.strictEqual(db.queryProducts({ q: 'giraffe' }).data.total, 1);
    db.deleteProduct('FRESH');
    assert.strictEqual(db.queryProducts({ q: 'giraffe' }).data.total, 0);
  });
  await test('inventory counts describe the whole store, whatever batch is loaded', async () => {
    const page = db.queryPieces({ limit: 10 }).data;
    assert.strictEqual(page.inventory_items.length, 10);
    assert.strictEqual(page.total, 1050);
    assert.strictEqual(page.counts.total, 1050);
    assert.strictEqual(page.counts.sold, 70);
    assert.strictEqual(page.counts.inStock, 980);
  });
  await test('inventory search: exact SKU, Barcode ID, piece code, partial text, filters', async () => {
    assert.strictEqual(db.queryPieces({ q: 'LSKU-0' }).data.total, 3);
    const id = db.getFullState().variants.find(v => v.id === 'LV7').barcodeId;
    assert.strictEqual(db.queryPieces({ q: id }).data.total, 3);
    assert.strictEqual(db.queryPieces({ q: 'CODE-LV7-7-1' }).data.total, 1);
    assert.strictEqual(db.queryPieces({ q: 'zebra' }).data.total, 3);
    assert.strictEqual(db.queryPieces({ q: 'zebra', status: 'Sold' }).data.total, 1);
    assert.strictEqual(db.queryPieces({ status: 'Sold', category: 'Casual' }).data.total, 35);
  });
  await test('labels: all matching ids are available for "select all"', async () => {
    assert.strictEqual(db.queryPieces({ idsOnly: true, scope: 'labels' }).data.ids.length, 1050);
    assert.strictEqual(db.queryPieces({ idsOnly: true, scope: 'labels', product_id: 'LP3' }).data.ids.length, 3);
  });
  await test('bills page 50 at a time, with no repeats, totals over the whole set, and every bill reachable', async () => {
    const seen = new Set();
    let total = 0;
    for (let page = 1; page <= 3; page++) {
      const res = db.listSales({ page }).data;
      assert.strictEqual(res.total, 130);
      assert.strictEqual(res.pageCount, 3);
      assert.strictEqual(res.bills.length, page < 3 ? 50 : 30);
      res.bills.forEach(b => { assert.ok(!seen.has(b.id)); seen.add(b.id); total += b.grand_total; assert.strictEqual(b.item_count, 1); });
      assert.strictEqual(res.turnover, large.sales.reduce((a, s) => a + s.grand_total, 0));
    }
    assert.strictEqual(seen.size, 130);
    assert.strictEqual(total, large.sales.reduce((a, s) => a + s.grand_total, 0));
    assert.strictEqual(db.listSales({}).data.bills[0].id, 'LS129');
  });
  await test('bill search: exact number, partial number, product, date and payment filters', async () => {
    assert.deepStrictEqual(db.listSales({ q: '007' }).data.bills.map(b => b.id), ['LS6']);
    assert.ok(db.listSales({ q: '01' }).data.total > 1);
    assert.deepStrictEqual(db.listSales({ q: 'zebra' }).data.bills.map(b => b.id), ['LS0']);
    assert.deepStrictEqual(db.listSales({ date: '2026-01-03' }).data.bills.map(b => b.id), ['LS2']);
    assert.strictEqual(db.listSales({ payment: 'UPI' }).data.total, 65);
  });
  await test('a bill opens with all its items', async () => {
    const { sale, products } = db.getSale('LS0').data;
    assert.strictEqual(sale.items.length, 1);
    assert.strictEqual(sale.items[0].product_name_snapshot, 'Oldest Rare Zebra Runner');
    assert.strictEqual(products[0].sku, 'LSKU-0');
  });
  await test('report data contains every sale', async () => {
    const data = db.getReportDataset().data;
    assert.strictEqual(data.sales.length, 130);
    assert.strictEqual(data.sales.reduce((a, s) => a + s.items.length, 0), 130);
    assert.strictEqual(Object.values(data.stock.products).reduce((a, b) => a + b, 0), 980);
  });
  await test('dashboard figures equal the previous client-side calculation over the full data', async () => {
    const full = db.getFullState();
    const d = db.getDashboard({ timeframe: 'all' }).data;
    // The previous updateDashboard() logic, verbatim
    const filteredSales = full.sales;
    const rev = filteredSales.reduce((sum, s) => sum + Number(s.grand_total || 0), 0);
    let grossProfit = 0;
    filteredSales.forEach(s => {
      (s.items || []).forEach(it => {
        const p = full.products.find(x => x.name.toLowerCase() === (it.product_name_snapshot || '').toLowerCase() || x.id === it.product_id);
        const cost = p ? Number(p.cost || 0) : 0;
        const qty = it.quantity || 1;
        const itemAmt = Number(it.amount || 0);
        if (it.is_return || itemAmt < 0) grossProfit -= (Math.abs(itemAmt) - (cost * qty));
        else grossProfit += (itemAmt - (cost * qty));
      });
    });
    const stockOf = id => full.inventory_items.filter(pi => pi.product_id === id && pi.status === 'In Stock').length;
    const low = full.products.filter(p => stockOf(p.id) <= Number(p.low_stock_threshold || 5)).length;
    let stockVal = 0;
    full.inventory_items.filter(pi => pi.status === 'In Stock').forEach(pi => {
      stockVal += Number(full.products.find(x => x.id === pi.product_id).price || 0);
    });
    assert.strictEqual(d.revenue, rev);
    assert.strictEqual(d.billCount, filteredSales.length);
    assert.ok(Math.abs(d.grossProfit - grossProfit) < 1e-6);
    assert.strictEqual(d.lowStockCount, low);
    assert.ok(Math.abs(d.stockValue - stockVal) < 1e-6);
    assert.strictEqual(d.stockPairs, 980);
    assert.strictEqual(d.productCount, 350);
    assert.strictEqual(d.recentSales.length, 5);
    assert.strictEqual(db.getDashboard({ timeframe: 'month' }).data.billCount, full.sales.filter(s => s.date.slice(0, 7) === new Date().toISOString().slice(0, 7)).length);
  });

  console.log('\nScanning');
  await test('a compact ID, a legacy piece barcode, a SKU and a variant code each resolve', async () => {
    const id = db.getFullState().variants.find(v => v.id === 'LV3').barcodeId;
    assert.strictEqual(db.scanContext(id).data.barcode.variantId, 'LV3');
    assert.strictEqual(db.scanContext(`00${id}`).data.barcode.variantId, 'LV3');
    assert.deepStrictEqual(db.scanContext('code-lv3-3-1').data.inventory_items.map(p => p.id), ['3-1']);
    assert.ok(db.scanContext('LSKU-3').data.products.some(p => p.id === 'LP3'));
    assert.ok(db.scanContext('CODE-LV3').data.variants.some(v => v.id === 'LV3'));
    assert.strictEqual(db.scanContext('nothing-matches-this').data.products.length, 0);
  });
  await test('exact piece lookups and Barcode ID lookups use their indexes', async () => {
    const plan = sql => db.getDb().prepare(`EXPLAIN QUERY PLAN ${sql}`).all('x', 'x').map(r => r.detail).join(' | ');
    assert.ok(/idx_pieces_(code|barcode)/.test(plan('SELECT * FROM inventory_pieces WHERE piece_code = ? COLLATE NOCASE OR barcode = ? COLLATE NOCASE')));
    const one = sql => db.getDb().prepare(`EXPLAIN QUERY PLAN ${sql}`).all('x').map(r => r.detail).join(' | ');
    assert.ok(/idx_variants_barcode_id/.test(one('SELECT * FROM product_variants WHERE barcodeId = ?')));
    assert.ok(/idx_products_sku/.test(one('SELECT id FROM products WHERE sku = ? COLLATE NOCASE')));
    assert.ok(/idx_sales_bill/.test(one('SELECT id FROM sales WHERE bill_number = ? COLLATE NOCASE')));
    assert.ok(/idx_products_name/.test(one('SELECT id FROM products WHERE name = ? COLLATE NOCASE')));
  });

  console.log('\nBackup and restore');
  const d5 = makeDir();
  seedJson(d5);
  db = startApp(d5);
  await test('a backup taken with changes still in the WAL contains them, and passes integrity', async () => {
    db.saveProduct({ product: product('IN-WAL', 'IN-WAL'), variants: [], boxes: [], box_items: [], inventory_pieces: [] });
    assert.ok(fs.statSync(path.join(d5, 'maulana_pos_store.sqlite-wal')).size > 0, 'expected data in the WAL');
    const { path: copy } = await db.backupDatabase('manual');
    const Database = require('better-sqlite3');
    const check = new Database(copy, { readonly: true, ...(process.versions.electron ? { nativeBinding: path.join(ROOT, 'native', 'better_sqlite3.node') } : {}) });
    assert.ok(check.prepare("SELECT 1 FROM products WHERE id = 'IN-WAL'").get());
    assert.strictEqual(check.pragma('integrity_check', { simple: true }), 'ok');
    check.close();
    assert.ok(!fs.existsSync(`${copy}-wal`) && !fs.existsSync(`${copy}-shm`), 'a backup must be one self-contained file');
  });
  await test('restoring from a JSON export gives back the same data and IDs', async () => {
    const exported = JSON.parse(JSON.stringify(db.getBootstrapData().data));
    db.saveProduct({ product: product('AFTER-EXPORT', 'AE'), variants: [], boxes: [], box_items: [], inventory_pieces: [] });
    const res = db.replaceAll(exported);
    assert.ok(res.success);
    const s = db.getFullState();
    assert.ok(!s.products.some(p => p.id === 'AFTER-EXPORT'));
    assert.deepStrictEqual(s.variants, exported.variants);
    assert.deepStrictEqual(s.sales, exported.sales);
    assert.deepStrictEqual(s.inventory_items, exported.inventory_items);
  });
  await test('restoring a backup older than Barcode IDs keeps the IDs the variants already have', async () => {
    const before = db.getFullState().variants.map(v => [v.id, v.barcodeId]);
    const old = fixture();
    db.replaceAll(old);
    assert.deepStrictEqual(db.getFullState().variants.map(v => [v.id, v.barcodeId]), before);
  });
  await test('a restore that fails verification or a constraint changes nothing', async () => {
    const before = JSON.stringify(db.getFullState());
    const bad = fixture();
    bad.products.push({ ...bad.products[0], name: 'Conflict' });
    assert.throws(() => db.replaceAll(bad));
    assert.strictEqual(JSON.stringify(db.getFullState()), before);
  });
  await test('settings can only raise the Barcode ID counter', async () => {
    const next = db.getSettings().barcodeIdNext;
    db.updateSettings({ barcodeIdNext: 5, storeName: 'Changed' });
    assert.strictEqual(db.getSettings().barcodeIdNext, next);
    assert.strictEqual(db.getSettings().storeName, 'Changed');
    db.updateSettings({ barcodeIdNext: next + 100 });
    assert.strictEqual(db.getSettings().barcodeIdNext, next + 100);
  });
  await test('the original JSON is byte-identical after all of the above', async () => {
    assert.strictEqual(sha(jsonD3), hashD3);
  });

  stopApp();
  for (const d of tempDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {}
  }
  console.log(`\n${runtime}: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})();
