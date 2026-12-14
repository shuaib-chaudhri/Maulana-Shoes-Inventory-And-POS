// Database service. SQLite is the only store; the legacy JSON file is read once by the migration and
// never written. There is deliberately no fallback to JSON: if SQLite cannot be opened, the app stops
// taking writes and reports why (see BlockedError), because two stores would silently diverge.

const path = require('path');
const fs = require('fs');
const supabaseSync = require('./supabaseSync.cjs');
const barcodeIds = require('./barcodeIds.cjs');
const migration = require('./migration.cjs');
const search = require('./searchIndex.cjs');
const sectionLock = require('./sectionLock.cjs');
const changeFeed = require('./changeFeed.cjs');
const { SCHEMA_SQL, SCHEMA_VERSION, ENTITIES, encodeRecord, decodeRow, insertSql, updateSql } = require('./sqliteSchema.cjs');

const isElectron = Boolean(process.versions.electron);
const DAILY_BACKUPS_KEPT = 7;
const DEFAULT_PRODUCT_PAGE = 100;
const DEFAULT_PIECE_PAGE = 100;
const DEFAULT_SALES_PAGE = 50;
const MAX_PAGE = 1000;

class BlockedError extends Error {
  constructor(message, recovery) {
    super(message);
    this.name = 'BlockedError';
    this.blocked = true;
    this.recovery = recovery;
  }
}

class InsufficientStockError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InsufficientStockError';
    this.statusCode = 409;
  }
}

function getResolvedDataDir() {
  if (process.env.USER_DATA_PATH) {
    try {
      fs.mkdirSync(process.env.USER_DATA_PATH, { recursive: true });
      return process.env.USER_DATA_PATH;
    } catch (e) {}
  }
  if (process.env.APPDATA) {
    const p = path.join(process.env.APPDATA, 'maulana-shoes-inventory-pos');
    try {
      fs.mkdirSync(p, { recursive: true });
      return p;
    } catch (e) {}
  }
  return path.join(__dirname, '..');
}

const userDataDir = getResolvedDataDir();
const STORE_PATH = path.join(userDataDir, migration.STORE_FILE);
const JSON_ORIGINAL_PATH = path.join(userDataDir, migration.LEGACY_JSON_FILE);
const BACKUP_DIR = path.join(userDataDir, migration.BACKUP_DIR);

// The first-run template shipped with the app. Used only when this PC has no data at all.
function getBundledDataPath() {
  const candidates = [
    path.join(process.resourcesPath || '', migration.LEGACY_JSON_FILE),
    path.join(__dirname, '..', migration.LEGACY_JSON_FILE)
  ];
  return candidates.find(c => {
    try {
      return c !== JSON_ORIGINAL_PATH && fs.existsSync(c);
    } catch (e) {
      return false;
    }
  }) || null;
}

// Electron and plain Node need different builds of the native addon, because their ABIs differ. The
// Electron build is fetched by scripts/fetch_electron_sqlite.cjs and shipped outside the asar.
function driverOptions() {
  if (!isElectron) return {};
  const candidates = [
    path.join(process.resourcesPath || '', 'native', 'better_sqlite3.node'),
    path.join(__dirname, '..', 'native', 'better_sqlite3.node')
  ];
  const nativeBinding = candidates.find(c => fs.existsSync(c));
  if (!nativeBinding) {
    throw new Error('The SQLite engine for this version of the app is missing (native/better_sqlite3.node).');
  }
  return { nativeBinding };
}

let dbInstance = null;
let blockedError = null;
let lastMigrationReport = null;
let statements = new Map();
let indexCache = null;

// Test hook, forwarded to the migration
let migrationOptions = {};
function setMigrationOptionsForTest(options) {
  migrationOptions = options || {};
}

function openDatabaseFile(file, options) {
  const Database = require('better-sqlite3');
  return new Database(file, { ...driverOptions(), ...options });
}

function getDb() {
  if (dbInstance) return dbInstance;
  if (blockedError) throw blockedError;
  try {
    const result = migration.migrateIfNeeded({
      dir: userDataDir,
      openDatabase: openDatabaseFile,
      bundledPath: getBundledDataPath(),
      ...migrationOptions
    });
    lastMigrationReport = result.report || null;

    const db = openDatabaseFile(STORE_PATH);
    db.pragma('journal_mode = WAL');
    // A committed bill must survive a power cut, which is common at a shop counter. NORMAL would not.
    db.pragma('synchronous = FULL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    db.exec(SCHEMA_SQL);
    upgradeDefaults(db);
    barcodeIds.ensureBarcodeIds(db);
    dbInstance = db;
    scheduleDailyBackup();
    return db;
  } catch (err) {
    blockedError = new BlockedError(err.message, err.recovery || 'Nothing has been changed. Restart the app; if this repeats, contact support with this message.');
    console.error('Database unavailable:', err.message);
    throw blockedError;
  }
}

function upgradeDefaults(db) {
  const settings = readSettings(db);
  if (!settings.receiptPrinterName || settings.receiptPrinterName === 'RETSOL RTP-82UE') {
    settings.receiptPrinterName = 'RETSOL RTP82';
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('store_settings', JSON.stringify(settings));
  }
}

function closeDb() {
  if (dbInstance) {
    try {
      dbInstance.pragma('wal_checkpoint(TRUNCATE)');
    } catch (e) {}
    statements = new Map();
    indexCache = null;
    dbInstance.close();
    dbInstance = null;
  }
}

function stmt(sql) {
  const db = getDb();
  let s = statements.get(sql);
  if (!s) {
    s = db.prepare(sql);
    statements.set(sql, s);
  }
  return s;
}

function invalidateSearchIndex() {
  indexCache = null;
}

function getIndex() {
  if (!indexCache) indexCache = search.buildIndex(getDb());
  return indexCache;
}

const ids = list => JSON.stringify([...new Set(list.filter(x => x !== null && x !== undefined))]);
const IN_JSON = '(SELECT value FROM json_each(?))';

function readSettings(db) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('store_settings');
  return row ? JSON.parse(row.value) : {};
}

function getSettings() {
  const db = getDb();
  return { ...readSettings(db), barcodeIdNext: barcodeIds.getNextId(db) };
}

function decodeAll(entity, rows) {
  return rows.map(r => decodeRow(entity, r));
}

// Inserts a record, or merges it over the existing one so fields the caller does not know about survive
function upsert(entity, record) {
  const def = ENTITIES[entity];
  const existing = stmt(`SELECT * FROM ${def.table} WHERE id = ?`).get(record.id);
  if (existing) {
    stmt(updateSql(entity)).run(encodeRecord(entity, { ...decodeRow(entity, existing), ...record }));
  } else {
    stmt(insertSql(entity)).run(encodeRecord(entity, record));
  }
}

// ---------------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------------

function getFullState() {
  return { ...migration.readFullState(getDb()), settings: getSettings() };
}

// Used by export only. Never sent to the renderer at startup.
function getBootstrapData() {
  return { success: true, data: getFullState() };
}

function getCategories() {
  return stmt('SELECT DISTINCT category FROM products WHERE category IS NOT NULL').all().map(r => r.category);
}

function getAppBootstrap() {
  getDb();
  return {
    success: true,
    data: {
      settings: getSettings(),
      boxes: decodeAll('boxes', stmt(`SELECT * FROM boxes ORDER BY ${ENTITIES.boxes.order}`).all()),
      categories: getCategories(),
      change: changeFeed.current(),
      salesCount: stmt('SELECT COUNT(*) AS c FROM sales').get().c,
      productCount: stmt('SELECT COUNT(*) AS c FROM products').get().c,
      pieceCount: stmt('SELECT COUNT(*) AS c FROM inventory_pieces').get().c,
      quarantined: stmt('SELECT COUNT(*) AS c FROM migration_quarantine').get().c,
      migration: lastMigrationReport ? { migrated: true, totals: lastMigrationReport.imported_totals } : null
    }
  };
}

function stockFor(productIds, variantIds) {
  const products = {};
  const variants = {};
  productIds.forEach(id => { products[id] = 0; });
  variantIds.forEach(id => { variants[id] = 0; });
  if (productIds.length) {
    for (const r of stmt(`SELECT product_id AS id, COUNT(*) AS c FROM inventory_pieces WHERE status = 'In Stock' AND product_id IN ${IN_JSON} GROUP BY product_id`).all(ids(productIds))) products[r.id] = r.c;
  }
  if (variantIds.length) {
    for (const r of stmt(`SELECT variant_id AS id, COUNT(*) AS c FROM inventory_pieces WHERE status = 'In Stock' AND variant_id IN ${IN_JSON} GROUP BY variant_id`).all(ids(variantIds))) variants[r.id] = r.c;
  }
  return { products, variants };
}

function productsByIds(list) {
  if (!list.length) return [];
  const rows = stmt(`SELECT * FROM products WHERE id IN ${IN_JSON}`).all(ids(list));
  const byId = new Map(rows.map(r => [r.id, decodeRow('products', r)]));
  return [...new Set(list)].map(id => byId.get(id)).filter(Boolean);
}

function variantsOfProducts(productIds) {
  if (!productIds.length) return [];
  return decodeAll('variants', stmt(`SELECT * FROM product_variants WHERE product_id IN ${IN_JSON} ORDER BY seq`).all(ids(productIds)));
}

function variantsByIds(list) {
  if (!list.length) return [];
  return decodeAll('variants', stmt(`SELECT * FROM product_variants WHERE id IN ${IN_JSON} ORDER BY seq`).all(ids(list)));
}

function boxCountsFor(productIds) {
  const out = {};
  productIds.forEach(id => { out[id] = 0; });
  if (productIds.length) {
    for (const r of stmt(`SELECT product_id AS id, COUNT(DISTINCT box_id) AS c FROM inventory_pieces WHERE status = 'In Stock' AND box_id IS NOT NULL AND product_id IN ${IN_JSON} GROUP BY product_id`).all(ids(productIds))) out[r.id] = r.c;
  }
  return out;
}

function clampPage(limit, fallback) {
  const n = Number(limit);
  return Number.isInteger(n) && n > 0 ? Math.min(n, MAX_PAGE) : fallback;
}

function productPagePayload(list, total, offset, limit) {
  const productIds = list.map(p => p.id);
  const variants = variantsOfProducts(productIds);
  return {
    success: true,
    data: {
      products: list,
      variants,
      stock: stockFor(productIds, variants.map(v => v.id)),
      boxCounts: boxCountsFor(productIds),
      total,
      offset,
      limit
    }
  };
}

/** A page of products in display order. With q, searches every product in the database. */
function queryProducts({ q = '', category = '', offset = 0, limit } = {}) {
  const pageSize = clampPage(limit, DEFAULT_PRODUCT_PAGE);
  const start = Math.max(0, Number(offset) || 0);
  const rawQuery = String(q).trim();

  if (!rawQuery) {
    const where = category ? 'WHERE category = ?' : '';
    const args = category ? [category] : [];
    const total = stmt(`SELECT COUNT(*) AS c FROM products ${where}`).get(...args).c;
    const rows = stmt(`SELECT * FROM products ${where} ORDER BY seq DESC LIMIT ? OFFSET ?`).all(...args, pageSize, start);
    return productPagePayload(decodeAll('products', rows), total, start, pageSize);
  }

  const index = getIndex();
  const pq = search.prepareQuery(rawQuery);
  const base = category ? index.products.filter(p => p.category === category) : index.products;

  // An exact SKU or name isolates that product, as it always has
  let found = pq.norm ? base.filter(p => p.skuNorm === pq.norm || p.skuLower === pq.q || p.nameNorm === pq.norm || p.nameLower === pq.q) : [];
  if (!found.length) {
    const id = barcodeIds.normalizeBarcodeId(rawQuery);
    const owner = id ? stmt('SELECT product_id FROM product_variants WHERE barcodeId = ?').get(id) : null;
    if (owner) found = base.filter(p => p.id === owner.product_id);
  }
  if (!found.length && pq.norm) found = base.filter(p => search.matches(p.lower, p.norm, pq));

  const pageIds = found.slice(start, start + pageSize).map(p => p.id);
  return productPagePayload(productsByIds(pageIds), found.length, start, pageSize);
}

function getProductBundle(productId) {
  const product = productsByIds([productId])[0];
  if (!product) return { success: true, data: { products: [], variants: [], inventory_items: [], stock: { products: {}, variants: {} } } };
  const variants = variantsOfProducts([productId]);
  return {
    success: true,
    data: {
      products: [product],
      variants,
      inventory_items: decodeAll('inventory_items', stmt(`SELECT * FROM inventory_pieces WHERE product_id = ? AND status = 'In Stock' ORDER BY seq`).all(productId)),
      stock: stockFor([productId], variants.map(v => v.id)),
      boxCounts: boxCountsFor([productId])
    }
  };
}

function piecesWithRelated(pieces) {
  const productIds = [...new Set(pieces.map(p => p.product_id))];
  const variantIds = [...new Set(pieces.map(p => p.variant_id))];
  return {
    inventory_items: pieces,
    products: productsByIds(productIds),
    variants: variantsByIds(variantIds),
    stock: stockFor(productIds, variantIds)
  };
}

function getPiecesByIds(pieceIds) {
  const list = Array.isArray(pieceIds) ? pieceIds : [];
  if (!list.length) return { success: true, data: piecesWithRelated([]) };
  const rows = stmt(`SELECT * FROM inventory_pieces WHERE id IN ${IN_JSON} ORDER BY seq`).all(ids(list));
  return { success: true, data: piecesWithRelated(decodeAll('inventory_items', rows)) };
}

function inventoryCounts() {
  const row = stmt(`SELECT COUNT(*) AS total, COALESCE(SUM(status = 'In Stock'), 0) AS inStock, COALESCE(SUM(status = 'Sold'), 0) AS sold FROM inventory_pieces`).get();
  const low = stmt(`
    SELECT COUNT(*) AS c FROM product_variants v
    WHERE (SELECT COUNT(*) FROM inventory_pieces p WHERE p.variant_id = v.id AND p.status = 'In Stock') <= 2
  `).get().c;
  return { total: row.total, inStock: row.inStock, sold: row.sold, lowVariants: low };
}

/**
 * A page of inventory pieces. scope 'inventory' treats an exact SKU or variant code as an exact hit;
 * scope 'labels' only an exact piece code, barcode or Barcode ID, matching those two screens.
 * With idsOnly, returns every matching piece id (for "select all filtered").
 */
function queryPieces({ q = '', status = '', category = '', product_id = '', variant_code = '', size = '', box_id = '', scope = 'inventory', offset = 0, limit, idsOnly = false } = {}) {
  const pageSize = clampPage(limit, DEFAULT_PIECE_PAGE);
  const start = Math.max(0, Number(offset) || 0);
  const rawQuery = String(q).trim();

  const clauses = [];
  const args = [];
  if (status) { clauses.push('pi.status = ?'); args.push(status); }
  if (product_id) { clauses.push('pi.product_id = ?'); args.push(product_id); }
  if (box_id) { clauses.push('pi.box_id = ?'); args.push(box_id); }
  if (category) { clauses.push('pr.category = ?'); args.push(category); }
  if (variant_code) { clauses.push('v.variant_code = ?'); args.push(variant_code); }
  if (size) { clauses.push('v.size = ?'); args.push(size); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const from = `FROM inventory_pieces pi
    LEFT JOIN products pr ON pr.id = pi.product_id
    LEFT JOIN product_variants v ON v.id = pi.variant_id`;

  let matchedIds = null;
  let total;
  if (rawQuery) {
    const index = getIndex();
    const pq = search.prepareQuery(rawQuery);
    const qId = barcodeIds.normalizeBarcodeId(rawQuery);
    const exact = [];
    const fuzzy = [];
    const iter = stmt(`SELECT pi.id, pi.piece_code, pi.barcode, pi.variant_id, pi.product_id, pi.box_id ${from} ${where} ORDER BY pi.seq`).iterate(...args);
    for (const r of iter) {
      const pc = r.piece_code || '';
      const bc = r.barcode || '';
      const pcNorm = search.normalizeSearchStr(pc);
      const bcNorm = search.normalizeSearchStr(bc);
      const v = index.variantById.get(r.variant_id);
      const p = index.productById.get(r.product_id);

      let isExact = pq.norm && (pcNorm === pq.norm || pc.trim().toLowerCase() === pq.q || bcNorm === pq.norm || bc.trim().toLowerCase() === pq.q);
      if (!isExact && qId && v && v.barcodeId === qId) isExact = true;
      if (!isExact && pq.norm && scope === 'inventory') {
        const sku = (p && p.sku) || '';
        const vc = (v && v.variant_code) || '';
        isExact = search.normalizeSearchStr(sku) === pq.norm || sku.trim().toLowerCase() === pq.q || Boolean(v && v.codeNorm === pq.norm) || vc.trim().toLowerCase() === pq.q;
      }
      if (isExact) {
        exact.push(r.id);
      } else if (!exact.length && pq.norm) {
        const b = index.boxText.get(r.box_id);
        const lower = `${pc.toLowerCase()} ${bc.toLowerCase()} ${v ? v.lower : ''} ${b ? b.lower : ''}`;
        const norm = `${pcNorm}${bcNorm}${v ? v.norm : ''}${b ? b.norm : ''}`;
        if (search.matches(lower, norm, pq)) fuzzy.push(r.id);
      }
    }
    matchedIds = exact.length ? exact : fuzzy;
    total = matchedIds.length;
    if (idsOnly) return { success: true, data: { ids: matchedIds, total } };
  } else {
    if (idsOnly) {
      const all = stmt(`SELECT pi.id ${from} ${where} ORDER BY pi.seq`).all(...args).map(r => r.id);
      return { success: true, data: { ids: all, total: all.length } };
    }
    total = stmt(`SELECT COUNT(*) AS c ${from} ${where}`).get(...args).c;
  }

  let rows;
  if (matchedIds) {
    const page = matchedIds.slice(start, start + pageSize);
    rows = page.length ? stmt(`SELECT * FROM inventory_pieces WHERE id IN ${IN_JSON} ORDER BY seq`).all(ids(page)) : [];
  } else {
    rows = stmt(`SELECT pi.* ${from} ${where} ORDER BY pi.seq LIMIT ? OFFSET ?`).all(...args, pageSize, start);
  }
  return {
    success: true,
    data: {
      ...piecesWithRelated(decodeAll('inventory_items', rows)),
      total,
      offset: start,
      limit: pageSize,
      counts: inventoryCounts()
    }
  };
}

function getLabelFilters() {
  return {
    success: true,
    data: {
      products: stmt('SELECT id, name FROM products ORDER BY seq DESC').all(),
      variantCodes: stmt(`SELECT DISTINCT variant_code AS c FROM product_variants WHERE variant_code IS NOT NULL AND variant_code <> ''`).all().map(r => r.c).sort(),
      sizes: stmt(`SELECT DISTINCT size AS s FROM product_variants WHERE size IS NOT NULL AND size <> ''`).all().map(r => r.s)
    }
  };
}

function getVariantCodes() {
  return { success: true, data: stmt('SELECT id, variant_code FROM product_variants').all() };
}

// Existing codes and ids that a product save must not generate again
function getUsedPieceCodes({ variantCodes = [], variantIds = [] } = {}) {
  const codes = new Set();
  const pieceIds = new Set();
  const byPrefix = stmt('SELECT piece_code, barcode FROM inventory_pieces WHERE piece_code >= ? AND piece_code < ?');
  for (const code of variantCodes) {
    for (const r of byPrefix.all(`${code}-`, `${code}.`)) {
      if (r.piece_code) codes.add(r.piece_code);
      if (r.barcode) codes.add(r.barcode);
    }
  }
  if (variantIds.length) {
    for (const r of stmt(`SELECT id, piece_code, barcode FROM inventory_pieces WHERE variant_id IN ${IN_JSON}`).all(ids(variantIds))) {
      pieceIds.add(r.id);
      if (r.piece_code) codes.add(r.piece_code);
      if (r.barcode) codes.add(r.barcode);
    }
  }
  return { success: true, data: { codes: [...codes], pieceIds: [...pieceIds] } };
}

function getBoxesSummary() {
  const counts = {};
  for (const r of stmt(`SELECT box_id AS id, COUNT(*) AS c FROM inventory_pieces WHERE status = 'In Stock' AND box_id IS NOT NULL GROUP BY box_id`).all()) counts[r.id] = r.c;
  return { success: true, data: { counts } };
}

function getBoxContents(boxId) {
  const pieces = decodeAll('inventory_items', stmt(`SELECT * FROM inventory_pieces WHERE box_id = ? AND status = 'In Stock' ORDER BY seq`).all(boxId));
  return { success: true, data: piecesWithRelated(pieces) };
}

// ---------------------------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------------------------

/**
 * Resolves a scanned code to the small set of records the bill logic needs, in the established order:
 * exact piece, compact Barcode ID, then the legacy lookups. Stops at the first tier that hits, so the
 * renderer's lookup over this subset reaches the same answer it would over the whole store.
 */
function scanContext(rawCode) {
  const code = String(rawCode || '').trim().toLowerCase();
  const norm = code.replace(/[^a-z0-9]/gi, '');
  const result = { code, products: [], variants: [], boxes: [], inventory_items: [], stock: { products: {}, variants: {} }, barcode: null };
  if (!code) return { success: true, data: result };

  const addPieces = (rows) => { result.inventory_items.push(...decodeAll('inventory_items', rows)); };
  const withPiece = (row) => {
    addPieces([row]);
    const product = productsByIds([row.product_id])[0];
    if (product) result.products.push(product);
    result.variants.push(...variantsByIds([row.variant_id]));
  };
  const withProduct = (productId) => {
    const product = productsByIds([productId])[0];
    if (product) result.products.push(product);
    result.variants.push(...variantsOfProducts([productId]));
    addPieces(stmt('SELECT * FROM inventory_pieces WHERE product_id = ? ORDER BY seq').all(productId));
  };
  const withVariant = (variant) => {
    result.variants.push(variant);
    const product = productsByIds([variant.product_id])[0];
    if (product) result.products.push(product);
    addPieces(stmt('SELECT * FROM inventory_pieces WHERE variant_id = ? ORDER BY seq').all(variant.id));
  };
  const variantRow = id => decodeRow('variants', stmt('SELECT * FROM product_variants WHERE id = ?').get(id));
  const finish = () => {
    const boxIds = [...new Set(result.inventory_items.map(p => p.box_id).filter(Boolean))];
    if (boxIds.length) {
      result.boxes.push(...decodeAll('boxes', stmt(`SELECT * FROM boxes WHERE id IN ${IN_JSON}`).all(ids(boxIds))));
    }
    const dedupe = list => [...new Map(list.map(x => [x.id, x])).values()];
    result.boxes = dedupe(result.boxes);
    result.products = dedupe(result.products);
    result.variants = dedupe(result.variants);
    result.inventory_items = dedupe(result.inventory_items);
    result.stock = stockFor(result.products.map(p => p.id), result.variants.map(v => v.id));
    return { success: true, data: result };
  };

  // 1. Exact piece barcode or code, through the indexes. A printed piece barcode always wins.
  const exactPiece = stmt('SELECT * FROM inventory_pieces WHERE piece_code = ? COLLATE NOCASE OR barcode = ? COLLATE NOCASE ORDER BY seq LIMIT 1').get(code, code);
  if (exactPiece) {
    withPiece(exactPiece);
    return finish();
  }

  // 2. Compact Barcode ID, a direct index lookup
  const barcodeId = barcodeIds.normalizeBarcodeId(code);
  if (barcodeId) {
    const idRow = stmt('SELECT * FROM product_variants WHERE barcodeId = ?').get(barcodeId);
    const skuOwner = stmt('SELECT id FROM products WHERE sku = ? COLLATE NOCASE LIMIT 1').get(code);
    const codeOwner = stmt('SELECT product_id FROM product_variants WHERE variant_code = ? COLLATE NOCASE LIMIT 1').get(code);
    const legacyProductId = skuOwner ? skuOwner.id : (codeOwner ? codeOwner.product_id : null);
    if (idRow) {
      withVariant(decodeRow('variants', idRow));
      result.barcode = { variantId: idRow.id, conflict: Boolean(legacyProductId && legacyProductId !== idRow.product_id) };
      return finish();
    }
    // An issued ID with no variant belongs to a deleted product. Stop here: the partial-match lookups
    // below could otherwise bill an unrelated item.
    if (!legacyProductId && stmt('SELECT 1 FROM barcode_id_registry WHERE barcode_id = ?').get(barcodeId)) {
      result.barcode = { retired: true, id: barcodeId };
      return finish();
    }
  }

  const index = getIndex();

  // Normalized piece code (the scanner or the cashier dropped the punctuation)
  if (norm) {
    let hit = null;
    for (const r of stmt('SELECT id, piece_code, barcode FROM inventory_pieces ORDER BY seq').iterate()) {
      if (search.normalizeSearchStr(r.piece_code) === norm || search.normalizeSearchStr(r.barcode) === norm) {
        hit = r.id;
        break;
      }
    }
    if (hit) {
      withPiece(stmt('SELECT * FROM inventory_pieces WHERE id = ?').get(hit));
      return finish();
    }
  }

  // 3. Variant code
  const variantHit = index.variantList.find(v => v.codeLower === code || (norm && v.codeNorm === norm));
  if (variantHit) {
    withVariant(variantRow(variantHit.id));
    return finish();
  }

  // 4. Box barcode or number
  for (const [boxId, b] of index.boxText) {
    const barLower = String(b.barcode).toLowerCase();
    const numLower = String(b.box_number).toLowerCase();
    if (barLower === code || numLower === code || (norm && (search.normalizeSearchStr(b.barcode) === norm || search.normalizeSearchStr(b.box_number) === norm))) {
      result.boxes.push(decodeRow('boxes', stmt('SELECT * FROM boxes WHERE id = ?').get(boxId)));
      const pieces = stmt('SELECT * FROM inventory_pieces WHERE box_id = ? ORDER BY seq').all(boxId);
      addPieces(pieces);
      result.products.push(...productsByIds([...new Set(pieces.map(p => p.product_id))]));
      result.variants.push(...variantsByIds([...new Set(pieces.map(p => p.variant_id))]));
      return finish();
    }
  }

  // 5. Product SKU or id
  const productHit = index.products.find(x => x.sku.toLowerCase() === code || x.idLower === code || (norm && (x.skuNorm === norm || x.idNorm === norm)));
  if (productHit) {
    withProduct(productHit.id);
    return finish();
  }

  // 6. SKU joined with a colour or variant code (e.g. NIK-232BLK)
  const composite = index.variantList.find(v => {
    const { skuNorm, colorNorm, codeNorm } = v;
    return (skuNorm && colorNorm && norm === skuNorm + colorNorm) ||
      (skuNorm && codeNorm && norm === skuNorm + codeNorm) ||
      (skuNorm && norm.startsWith(skuNorm) && (norm.includes(colorNorm) || norm.includes(codeNorm)));
  });
  if (composite) {
    withVariant(variantRow(composite.id));
    return finish();
  }

  // 7. Partial matches. The first matching piece may turn out to be unavailable, so the first matching
  // product is included as well.
  const pq = search.prepareQuery(code);
  let partial = null;
  for (const r of stmt('SELECT id, piece_code, barcode FROM inventory_pieces ORDER BY seq').iterate()) {
    const text = `${r.piece_code} ${r.barcode}`;
    if (search.matches(text.toLowerCase(), search.normalizeSearchStr(text), pq)) {
      partial = r.id;
      break;
    }
  }
  if (partial) withPiece(stmt('SELECT * FROM inventory_pieces WHERE id = ?').get(partial));
  const productMatch = index.products.find(x => {
    const text = `${x.sku} ${x.name} ${x.brand}`;
    return search.matches(text.toLowerCase(), search.normalizeSearchStr(text), pq);
  });
  if (productMatch) withProduct(productMatch.id);
  return finish();
}

// All pieces of one variant or product, for adding to the bill from the catalog
function getPiecesFor({ variantId, productId }) {
  let rows = [];
  let product = null;
  let variants = [];
  if (variantId) {
    variants = variantsByIds([variantId]);
    rows = stmt('SELECT * FROM inventory_pieces WHERE variant_id = ? ORDER BY seq').all(variantId);
    product = variants[0] ? productsByIds([variants[0].product_id])[0] : null;
  } else if (productId) {
    product = productsByIds([productId])[0];
    variants = variantsOfProducts([productId]);
    rows = stmt('SELECT * FROM inventory_pieces WHERE product_id = ? ORDER BY seq').all(productId);
  }
  const pieces = decodeAll('inventory_items', rows);
  const boxIds = [...new Set(pieces.map(p => p.box_id).filter(Boolean))];
  return {
    success: true,
    data: {
      inventory_items: pieces,
      variants,
      products: product ? [product] : [],
      boxes: boxIds.length ? decodeAll('boxes', stmt(`SELECT * FROM boxes WHERE id IN ${IN_JSON}`).all(ids(boxIds))) : [],
      stock: stockFor(product ? [product.id] : [], variants.map(v => v.id))
    }
  };
}

// ---------------------------------------------------------------------------------------------
// Sales
// ---------------------------------------------------------------------------------------------

function dateRange(prefix) {
  return [prefix, `${prefix}~`];
}

function salesSummaries(saleRows) {
  if (!saleRows.length) return [];
  const saleIds = saleRows.map(s => s.id);
  const stats = new Map();
  for (const r of stmt(`SELECT sale_id AS id, COUNT(*) AS c, MAX(CASE WHEN is_return THEN 1 WHEN amount < 0 THEN 1 ELSE 0 END) AS ex FROM sale_items WHERE sale_id IN ${IN_JSON} GROUP BY sale_id`).all(ids(saleIds))) {
    stats.set(r.id, r);
  }
  return saleRows.map(row => {
    const s = decodeRow('sales', row);
    const st = stats.get(s.id);
    return { ...s, item_count: st ? st.c : 0, has_exchange: Boolean(st && st.ex) };
  });
}

/** One page of bills, newest first. total and turnover cover the whole filtered set. */
function listSales({ q = '', date = '', preset = 'all', payment = '', page = 1, pageSize } = {}) {
  const size = clampPage(pageSize, DEFAULT_SALES_PAGE);
  const pageNo = Math.max(1, Number(page) || 1);
  const rawQuery = String(q).trim();
  const pq = search.prepareQuery(rawQuery);
  const allBills = stmt('SELECT COUNT(*) AS c FROM sales').get().c;

  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);

  const clauses = [];
  const args = [];
  const addPrefix = (prefix) => {
    const [from, to] = dateRange(prefix);
    clauses.push('date >= ? AND date < ?');
    args.push(from, to);
  };
  if (date) addPrefix(date);
  if (!date && !rawQuery) {
    if (preset === 'today') addPrefix(todayStr);
    else if (preset === 'yesterday') addPrefix(new Date(now.getTime() - 86400000).toISOString().slice(0, 10));
    else if (preset === 'week') { clauses.push('date >= ?'); args.push(new Date(now.getTime() - 7 * 86400000).toISOString()); }
    else if (preset === 'month') addPrefix(todayStr.slice(0, 7));
  }
  if (payment) { clauses.push('payment_method = ?'); args.push(payment); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  let pageRows;
  let total;
  let turnover;

  if (!rawQuery) {
    const agg = stmt(`SELECT COUNT(*) AS c, COALESCE(SUM(grand_total), 0) AS t FROM sales ${where}`).get(...args);
    total = agg.c;
    turnover = agg.t;
    pageRows = stmt(`SELECT * FROM sales ${where} ORDER BY seq DESC LIMIT ? OFFSET ?`).all(...args, size, (pageNo - 1) * size);
  } else {
    const rows = stmt(`SELECT id, bill_number, grand_total, payment_method, cashier_notes FROM sales ${where} ORDER BY seq DESC`).all(...args);

    // An exact bill number isolates that bill
    let matched = pq.norm ? rows.filter(s => search.normalizeSearchStr(s.bill_number) === pq.norm || String(s.bill_number || '').trim().toLowerCase() === pq.q) : [];

    if (!matched.length) {
      const index = getIndex();
      let itemText = null;
      const loadItemText = () => {
        itemText = new Map();
        for (const it of stmt('SELECT sale_id, variant_id, piece_code, product_name_snapshot, size_snapshot, colour_snapshot, extra_json FROM sale_items ORDER BY seq').iterate()) {
          const v = index.variantById.get(it.variant_id);
          const p = (v && index.productById.get(v.product_id)) || index.firstProductByName.get(it.product_name_snapshot) || {};
          const extra = it.extra_json ? JSON.parse(it.extra_json) : {};
          const text = `${it.product_name_snapshot || ''} ${extra.sku || p.sku || ''} ${it.piece_code || ''} ${v ? v.variant_code : ''} ${it.size_snapshot || ''} ${it.colour_snapshot || ''} ${p.brand || ''} ${p.category || ''}`;
          itemText.set(it.sale_id, `${itemText.get(it.sale_id) || ''} ${text}`);
        }
      };
      matched = rows.filter(s => {
        const bn = s.bill_number || '';
        if (pq.norm && search.normalizeSearchStr(bn).includes(pq.norm)) return true;
        if (bn.toLowerCase().includes(pq.q)) return true;
        if (!itemText) loadItemText();
        const full = `${s.payment_method || ''} ${s.cashier_notes || ''} ${itemText.get(s.id) || ''}`;
        return search.matches(full.toLowerCase(), search.normalizeSearchStr(full), pq);
      });
    }

    total = matched.length;
    turnover = matched.reduce((sum, s) => sum + Number(s.grand_total || 0), 0);
    const slice = matched.slice((pageNo - 1) * size, pageNo * size);
    const byId = new Map(slice.length ? stmt(`SELECT * FROM sales WHERE id IN ${IN_JSON}`).all(ids(slice.map(s => s.id))).map(r => [r.id, r]) : []);
    pageRows = slice.map(s => byId.get(s.id));
  }

  return {
    success: true,
    data: {
      bills: salesSummaries(pageRows),
      total,
      turnover,
      page: pageNo,
      pageSize: size,
      pageCount: Math.max(1, Math.ceil(total / size)),
      allBills
    }
  };
}

function getSale(saleId) {
  const row = stmt('SELECT * FROM sales WHERE id = ?').get(saleId);
  if (!row) return { success: true, data: { sale: null } };
  const items = decodeAll('sale_items', stmt('SELECT * FROM sale_items WHERE sale_id = ? ORDER BY seq').all(saleId));
  // The receipt prints each item's current SKU, matched by name
  const names = [...new Set(items.map(it => it.product_name_snapshot).filter(Boolean))];
  const receiptProducts = names.length
    ? stmt(`SELECT id, name, sku FROM products WHERE lower(name) IN (SELECT lower(value) FROM json_each(?)) ORDER BY seq DESC`).all(JSON.stringify(names))
    : [];
  return { success: true, data: { sale: { ...decodeRow('sales', row), items }, products: receiptProducts } };
}

// Everything the Reports screen calculates from. Loaded when Reports is opened and released on leaving.
function getReportDataset() {
  const state = migration.readFullState(getDb());
  const inStockByProduct = {};
  const inStockByVariant = {};
  state.inventory_items.forEach(pi => {
    if (pi.status !== 'In Stock') return;
    inStockByProduct[pi.product_id] = (inStockByProduct[pi.product_id] || 0) + 1;
    inStockByVariant[pi.variant_id] = (inStockByVariant[pi.variant_id] || 0) + 1;
  });
  return {
    success: true,
    data: {
      sales: state.sales,
      products: state.products,
      variants: state.variants,
      stock: { products: inStockByProduct, variants: inStockByVariant }
    }
  };
}

/** The Dashboard's figures, calculated here over the complete data instead of in the renderer. */
function getDashboard({ timeframe = 'today' } = {}) {
  const settings = getSettings();
  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);
  let where = '';
  let args = [];
  if (timeframe === 'today') {
    where = 'WHERE date >= ? AND date < ?';
    args = dateRange(todayStr);
  } else if (timeframe === 'week') {
    where = 'WHERE date >= ?';
    args = [new Date(now.getTime() - 7 * 86400000).toISOString()];
  } else if (timeframe === 'month') {
    where = 'WHERE date >= ? AND date < ?';
    args = dateRange(todayStr.slice(0, 7));
  }

  const productRows = stmt('SELECT id, name, category, cost, low_stock_threshold FROM products ORDER BY seq DESC').all();
  const firstByLowerName = new Map();
  const positionById = new Map();
  productRows.forEach((p, i) => {
    positionById.set(p.id, i);
    const key = String(p.name || '').toLowerCase();
    if (!firstByLowerName.has(key)) firstByLowerName.set(key, i);
  });
  const productForItem = (nameLower, productId) => {
    const a = firstByLowerName.get(nameLower);
    const b = productId === undefined || productId === null ? undefined : positionById.get(productId);
    if (a === undefined && b === undefined) return null;
    return productRows[Math.min(a === undefined ? Infinity : a, b === undefined ? Infinity : b)];
  };

  let revenue = 0;
  let billCount = 0;
  const payMap = { Cash: 0, UPI: 0, Card: 0, Other: 0 };
  for (const s of stmt(`SELECT grand_total, payment_method, extra_json FROM sales ${where} ORDER BY seq DESC`).iterate(...args)) {
    const extra = s.extra_json ? JSON.parse(s.extra_json) : {};
    const total = Number((s.grand_total !== null ? s.grand_total : extra.grand_total) || 0);
    const method = s.payment_method || extra.payment_method || 'Cash';
    revenue += total;
    billCount++;
    payMap[method] = (payMap[method] || 0) + total;
  }

  let grossProfit = 0;
  const itemWhere = where ? `WHERE si.sale_id IN (SELECT id FROM sales ${where})` : '';
  for (const it of stmt(`SELECT si.product_name_snapshot AS name, si.quantity, si.amount, si.is_return, si.extra_json FROM sale_items si ${itemWhere}`).iterate(...args)) {
    const extra = it.extra_json ? JSON.parse(it.extra_json) : {};
    const product = productForItem(String(it.name || '').toLowerCase(), extra.product_id);
    const cost = product ? Number(product.cost || 0) : 0;
    const qty = it.quantity || 1;
    const itemAmt = Number(it.amount || 0);
    if (it.is_return || extra.is_return || itemAmt < 0) grossProfit -= (Math.abs(itemAmt) - (cost * qty));
    else grossProfit += (itemAmt - (cost * qty));
  }

  const stockByProduct = new Map(stmt(`SELECT product_id AS id, COUNT(*) AS c FROM inventory_pieces WHERE status = 'In Stock' GROUP BY product_id`).all().map(r => [r.id, r.c]));
  const isLow = (p) => (stockByProduct.get(p.id) || 0) <= Number(p.low_stock_threshold || settings.defaultLowStock || 5);
  const lowProducts = productRows.filter(isLow);

  const catCounts = {};
  let totalItemsInStock = 0;
  productRows.forEach(p => {
    const count = stockByProduct.get(p.id) || 0;
    catCounts[p.category] = (catCounts[p.category] || 0) + count;
    totalItemsInStock += count;
  });

  const recentRows = stmt(`SELECT * FROM sales ${where} ORDER BY seq DESC LIMIT 5`).all(...args);
  const lowProductIds = lowProducts.slice(0, 5).map(p => p.id);
  const recentProductIds = productRows.slice(0, 5).map(p => p.id);
  const shownIds = [...new Set([...lowProductIds, ...recentProductIds])];

  return {
    success: true,
    data: {
      productCount: productRows.length,
      stockPairs: [...stockByProduct.values()].reduce((a, b) => a + b, 0),
      stockValue: stmt(`SELECT COALESCE(SUM(pr.price), 0) AS v FROM inventory_pieces pi JOIN products pr ON pr.id = pi.product_id WHERE pi.status = 'In Stock'`).get().v,
      revenue,
      billCount,
      grossProfit,
      lowStockCount: lowProducts.length,
      payMap,
      catCounts,
      totalItemsInStock,
      recentSales: salesSummaries(recentRows),
      lowProductIds,
      recentProductIds,
      products: productsByIds(shownIds),
      stock: stockFor(shownIds, []),
      boxCounts: boxCountsFor(shownIds)
    }
  };
}

// ---------------------------------------------------------------------------------------------
// Writes. Every multi-step change is one transaction.
// ---------------------------------------------------------------------------------------------

// Every write to the store returns through here, after its transaction has committed
function writeResult(extra = {}) {
  return {
    success: true,
    data: {
      change: changeFeed.recordChange(),
      settings: getSettings(),
      categories: getCategories(),
      salesCount: stmt('SELECT COUNT(*) AS c FROM sales').get().c,
      pieceCount: stmt('SELECT COUNT(*) AS c FROM inventory_pieces').get().c,
      boxes: decodeAll('boxes', stmt(`SELECT * FROM boxes ORDER BY ${ENTITIES.boxes.order}`).all()),
      ...extra
    }
  };
}

function saveProduct(data) {
  const db = getDb();
  const { product, variants = [], boxes = [], box_items = [], inventory_pieces = [], is_non_footwear = false } = data;

  db.transaction(() => {
    if (product && product.id) upsert('products', product);
    // Barcode IDs are only ever issued by barcodeIds.ensureBarcodeIds(); a value from a client is ignored
    variants.forEach(({ barcodeId, ...v }) => upsert('variants', v));
    boxes.forEach(b => upsert('boxes', b));
    box_items.forEach(bi => upsert('box_items', bi));

    if (is_non_footwear && product && product.id) {
      const keep = ids(inventory_pieces.map(pi => pi.id));
      stmt(`DELETE FROM inventory_pieces WHERE product_id = ? AND status = 'In Stock' AND id NOT IN ${IN_JSON}`).run(product.id, keep);
    } else if (product && product.id) {
      // Footwear: remove in-stock pieces dropped from an edited box/size so stock decreases persist
      const keepIds = new Set(inventory_pieces.map(pi => pi.id));
      const cell = stmt(`SELECT id FROM inventory_pieces WHERE product_id = ? AND box_id = ? AND variant_id = ? AND status = 'In Stock'`);
      const remove = stmt('DELETE FROM inventory_pieces WHERE id = ?');
      for (const bi of box_items) {
        for (const row of cell.all(product.id, bi.box_id, bi.variant_id)) {
          if (!keepIds.has(row.id)) remove.run(row.id);
        }
      }
    }

    inventory_pieces.forEach(pi => upsert('inventory_items', pi));
    barcodeIds.ensureBarcodeIds(db);
  })();

  invalidateSearchIndex();
  supabaseSync.syncProductSave(data);
  return writeResult({ savedProductId: product && product.id });
}

function deleteProduct(productId) {
  const db = getDb();
  db.transaction(() => {
    stmt('DELETE FROM inventory_pieces WHERE product_id = ?').run(productId);
    stmt(`DELETE FROM box_items WHERE variant_id IN (SELECT id FROM product_variants WHERE product_id = ?)`).run(productId);
    stmt('DELETE FROM product_variants WHERE product_id = ?').run(productId);
    stmt('DELETE FROM products WHERE id = ?').run(productId);
  })();
  invalidateSearchIndex();
  supabaseSync.syncProductDelete(productId);
  return writeResult();
}

function deleteInventoryPiece(pieceId) {
  const db = getDb();
  db.transaction(() => {
    const piece = stmt('SELECT * FROM inventory_pieces WHERE id = ?').get(pieceId);
    if (!piece) return;
    if (piece.box_id && piece.variant_id) {
      stmt('UPDATE box_items SET quantity = MAX(0, COALESCE(quantity, 1) - 1) WHERE box_id = ? AND variant_id = ?').run(piece.box_id, piece.variant_id);
    }
    stmt('DELETE FROM inventory_pieces WHERE id = ?').run(pieceId);
  })();
  invalidateSearchIndex();
  return writeResult();
}

function logActivity(type, title, size, qtyChange, details) {
  stmt(insertSql('activities')).run(encodeRecord('activities', {
    id: 'ACT-' + Date.now(), type, title, size, qty_change: qtyChange, time: new Date().toISOString(), details
  }));
}

/**
 * Records a bill and its stock movement as one transaction. The totals are calculated by the billing
 * screen and stored as given. If a pair is no longer available, nothing at all is saved.
 */
function completeSale(saleData) {
  const db = getDb();
  const { sale, items = [], soldPieceIds = [], returnedPieceIds = [] } = saleData;
  if (!sale || !sale.id) throw new Error('Sale record is missing.');

  db.transaction(() => {
    const getPiece = stmt('SELECT id, piece_code, status FROM inventory_pieces WHERE id = ?');
    for (const pieceId of soldPieceIds) {
      if (!pieceId) continue;
      const piece = getPiece.get(pieceId);
      if (!piece) throw new InsufficientStockError(`A pair on this bill no longer exists in inventory (${pieceId}). The bill was not saved.`);
      if (piece.status !== 'In Stock') throw new InsufficientStockError(`Pair ${piece.piece_code} is already ${piece.status}. The bill was not saved.`);
    }
    for (const pieceId of returnedPieceIds) {
      if (pieceId && !getPiece.get(pieceId)) throw new InsufficientStockError(`A returned pair no longer exists in inventory (${pieceId}). The bill was not saved.`);
    }

    const { items: ignored, ...saleFields } = sale;
    stmt(insertSql('sales')).run(encodeRecord('sales', saleFields));
    const insertItem = stmt(insertSql('sale_items'));
    for (const item of items) insertItem.run(encodeRecord('sale_items', { ...item, sale_id: sale.id }));

    const setStatus = stmt('UPDATE inventory_pieces SET status = ? WHERE id = ?');
    for (const pieceId of soldPieceIds) if (pieceId) setStatus.run('Sold', pieceId);
    for (const pieceId of returnedPieceIds) if (pieceId) setStatus.run('In Stock', pieceId);

    const hasExchange = items.some(it => it.is_return);
    logActivity(hasExchange ? 'exchange' : 'sale', `Bill #${sale.bill_number}${hasExchange ? ' (Exchange)' : ''}`, `${items.length} items`, `₹${sale.grand_total}`,
      hasExchange ? `Product exchange processed via ${sale.payment_method}` : `Paid via ${sale.payment_method}`);
  })();

  supabaseSync.syncSaleComplete(saleData);
  return writeResult();
}

function cancelSale(saleId) {
  const db = getDb();
  let items = [];
  db.transaction(() => {
    items = decodeAll('sale_items', stmt('SELECT * FROM sale_items WHERE sale_id = ?').all(saleId));
    const setStatus = stmt('UPDATE inventory_pieces SET status = ? WHERE id = ?');
    for (const it of items) {
      // Cancelling an exchange return puts that pair back to Sold; a normal sold pair returns to stock
      if (it.piece_id) setStatus.run(it.is_return ? 'Sold' : 'In Stock', it.piece_id);
    }
    stmt('DELETE FROM sale_items WHERE sale_id = ?').run(saleId);
    stmt('DELETE FROM sales WHERE id = ?').run(saleId);
    logActivity('adjust', `Cancelled Sale ${saleId}`, `${items.length} items`, `+${items.length} pairs`, 'Bill cancelled and inventory adjusted');
  })();
  supabaseSync.syncSaleCancel(saleId, items);
  return writeResult();
}

function createBox(boxData) {
  const db = getDb();
  db.transaction(() => upsert('boxes', boxData))();
  invalidateSearchIndex();
  supabaseSync.syncBoxCreate(boxData);
  return writeResult();
}

function updateSettings(incoming) {
  const db = getDb();
  // The counter lives in app_meta. A copy in settings can only raise it, never lower it.
  const { barcodeIdNext, ...fields } = incoming || {};
  db.transaction(() => {
    const merged = { ...readSettings(db), ...fields };
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('store_settings', JSON.stringify(merged));
    if (Number(barcodeIdNext)) barcodeIds.raiseNextId(db, Number(barcodeIdNext));
  })();
  supabaseSync.syncSettings(readSettings(db));
  return writeResult();
}

function getSectionLockStatus() {
  return sectionLock.status(getDb());
}

function verifySectionPassword(password) {
  return sectionLock.verify(getDb(), password);
}

function changeSectionPassword(body) {
  const { currentPassword, newPassword } = body || {};
  return sectionLock.change(getDb(), currentPassword, newPassword);
}

function resetSectionPassword(body) {
  const masterPassword = (body && (body.masterPassword || body.currentPassword)) || '';
  const newPassword = body && body.newPassword;
  return sectionLock.resetPrimary(getDb(), masterPassword, newPassword);
}

/**
 * Restores a JSON backup: replaces the store in one transaction, verified before it commits. Sections
 * the file does not contain are kept. The API layer takes a SQLite backup of the current data first.
 * Variants already known keep their Barcode IDs even if the file predates them.
 */
function replaceAll(payload) {
  const db = getDb();
  const current = migration.readFullState(db);
  const source = { settings: current.settings };
  for (const section of ['products', 'variants', 'boxes', 'box_items', 'inventory_items', 'sales', 'activities']) {
    source[section] = Array.isArray(payload[section]) ? payload[section] : current[section];
  }
  let counterFloor = 0;
  if (payload.settings) {
    const { barcodeIdNext, ...settings } = payload.settings;
    source.settings = { ...current.settings, ...settings };
    counterFloor = Number(barcodeIdNext) || 0;
  }
  // The unique index would reject an ID repeated in the file: keep the first, the allocator reissues the rest
  const seenIds = new Set();
  source.variants = source.variants.map(v => {
    const id = barcodeIds.normalizeBarcodeId(v.barcodeId);
    if (id && seenIds.has(id)) {
      const { barcodeId, ...rest } = v;
      return rest;
    }
    if (id) seenIds.add(id);
    return v;
  });

  let report;
  db.transaction(() => {
    // Children first, so foreign keys stay enforced throughout
    for (const table of ['sale_items', 'sales', 'inventory_pieces', 'box_items', 'product_variants', 'boxes', 'products', 'activities']) {
      db.prepare(`DELETE FROM ${table}`).run();
    }
    const imported = migration.importState(db, source);
    report = migration.verifyImport(db, imported);
    if (counterFloor) barcodeIds.raiseNextId(db, counterFloor);
    barcodeIds.ensureBarcodeIds(db);
  })();
  invalidateSearchIndex();
  supabaseSync.syncFullState(payload);
  return writeResult({ report });
}

// ---------------------------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------------------------

/**
 * A consistent copy through SQLite's online backup API, which includes anything still in the WAL.
 * Never copy the .sqlite file on its own while the app is running.
 */
async function backupDatabase(reason = 'manual') {
  const db = getDb();
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stampText = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(BACKUP_DIR, `maulana_pos_store.${reason}-${stampText}.sqlite`);
  await db.backup(target);
  // Leaving WAL mode makes the backup one self-contained file, with no -wal or -shm beside it
  const check = openDatabaseFile(target);
  check.pragma('journal_mode = DELETE');
  const integrity = check.prepare('PRAGMA integrity_check').get().integrity_check;
  check.close();
  if (integrity !== 'ok') {
    fs.rmSync(target, { force: true });
    throw new Error(`Backup failed its integrity check: ${integrity}`);
  }
  return { path: target, size: fs.statSync(target).size };
}

function scheduleDailyBackup() {
  const today = new Date().toISOString().slice(0, 10);
  const timer = setTimeout(async () => {
    try {
      if (!dbInstance) return;
      const existing = fs.existsSync(BACKUP_DIR) ? fs.readdirSync(BACKUP_DIR) : [];
      if (existing.some(f => f.startsWith(`maulana_pos_store.daily-${today}`))) return;
      await backupDatabase('daily');
      // Only the rolling daily copies are pruned. Migration, manual and pre-restore backups are kept.
      const daily = fs.readdirSync(BACKUP_DIR).filter(f => f.startsWith('maulana_pos_store.daily-')).sort();
      daily.slice(0, Math.max(0, daily.length - DAILY_BACKUPS_KEPT)).forEach(f => fs.rmSync(path.join(BACKUP_DIR, f), { force: true }));
    } catch (err) {
      console.warn('Daily database backup failed:', err.message);
    }
  }, 5000);
  if (timer.unref) timer.unref();
}

function getSystemStorageInfo() {
  const exists = fs.existsSync(STORE_PATH);
  const jsonExists = fs.existsSync(JSON_ORIGINAL_PATH);
  return {
    success: true,
    sqlitePath: STORE_PATH,
    sqliteSize: exists ? fs.statSync(STORE_PATH).size : 0,
    jsonPath: JSON_ORIGINAL_PATH,
    jsonSize: jsonExists ? fs.statSync(JSON_ORIGINAL_PATH).size : 0,
    backupDir: BACKUP_DIR,
    lastUpdated: new Date().toISOString()
  };
}

module.exports = {
  BlockedError,
  InsufficientStockError,
  getDb,
  closeDb,
  getBootstrapData,
  getAppBootstrap,
  getFullState,
  getSettings,
  queryProducts,
  getProductBundle,
  getPiecesByIds,
  queryPieces,
  getLabelFilters,
  getVariantCodes,
  getUsedPieceCodes,
  getBoxesSummary,
  getBoxContents,
  scanContext,
  getPiecesFor,
  listSales,
  getSale,
  getReportDataset,
  getDashboard,
  saveProduct,
  deleteProduct,
  deleteInventoryPiece,
  completeSale,
  cancelSale,
  createBox,
  updateSettings,
  getSectionLockStatus,
  verifySectionPassword,
  changeSectionPassword,
  resetSectionPassword,
  replaceAll,
  backupDatabase,
  getSystemStorageInfo,
  setMigrationOptionsForTest,
  SCHEMA_VERSION
};
