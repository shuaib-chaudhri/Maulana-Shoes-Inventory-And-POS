// One-time, non-destructive import of the legacy JSON store into SQLite.
//
// The database is built in a temporary file and renamed into place only after every record has been
// read back and compared with the source. So the store file either does not exist or holds a fully
// verified import: a failure at any point leaves nothing behind but the temporary file, and the JSON
// file is only ever read.
//
// "A SQLite file exists" does not mean "already migrated": earlier releases could leave a
// maulana_pos.sqlite in this folder that the app stopped using long ago. That file is never opened
// for writing; only the store file carrying a completed marker counts.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { SCHEMA_SQL, SCHEMA_VERSION, ENTITIES, JSON_SECTIONS, encodeRecord, decodeRow, insertSql } = require('./sqliteSchema.cjs');
const barcodeIds = require('./barcodeIds.cjs');

const STORE_FILE = 'maulana_pos_store.sqlite';
const LEGACY_JSON_FILE = 'maulana_pos_data.json';
const LEGACY_SQLITE_FILE = 'maulana_pos.sqlite';
const LEGACY_REGISTRY_FILE = 'barcode_id_registry.json';
const BACKUP_DIR = 'backups';
const STATUS_KEY = 'migration_status';
const REPORT_KEY = 'migration_report';
const STATUS_COMPLETE = 'complete';

class MigrationError extends Error {
  constructor(message, recovery) {
    super(message);
    this.name = 'MigrationError';
    this.recovery = recovery;
  }
}

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

function readStoreStatus(db) {
  try {
    const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get(STATUS_KEY);
    return row ? row.value : null;
  } catch (err) {
    return null;
  }
}

// Reads the complete application state back through the same codec the app uses
function readFullState(db) {
  const all = entity => db.prepare(`SELECT * FROM ${ENTITIES[entity].table} ORDER BY ${ENTITIES[entity].order}`).all().map(r => decodeRow(entity, r));
  const itemsBySale = new Map();
  for (const it of all('sale_items')) {
    if (!itemsBySale.has(it.sale_id)) itemsBySale.set(it.sale_id, []);
    itemsBySale.get(it.sale_id).push(it);
  }
  const settingsRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('store_settings');
  return {
    settings: settingsRow ? JSON.parse(settingsRow.value) : {},
    products: all('products'),
    variants: all('variants'),
    boxes: all('boxes'),
    box_items: all('box_items'),
    inventory_items: all('inventory_items'),
    sales: all('sales').map(s => ({ ...s, items: itemsBySale.get(s.id) || [] })),
    activities: all('activities')
  };
}

// Same ids twice with different content means the source cannot be trusted to say which is right.
// An exact repeat is harmless and is imported once.
function dedupeSection(section, rows) {
  const seen = new Map();
  const out = [];
  let repeats = 0;
  for (const r of rows) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      throw new MigrationError(`Section "${section}" contains an invalid record.`);
    }
    if (r.id === undefined || r.id === null || r.id === '') {
      if (section === 'activities') { out.push(r); continue; }
      throw new MigrationError(`Section "${section}" contains a record with no id.`);
    }
    const prior = seen.get(r.id);
    if (prior !== undefined) {
      if (JSON.stringify(prior) !== JSON.stringify(r)) {
        throw new MigrationError(`Section "${section}" has two different records with the id "${r.id}".`);
      }
      repeats++;
      continue;
    }
    seen.set(r.id, r);
    out.push(r);
  }
  return { rows: out, repeats };
}

/**
 * Writes state into an empty set of tables, inside the caller's transaction. Records whose required
 * parent is missing go to migration_quarantine. Returns the state as it should read back.
 */
function importState(db, source) {
  const insert = {};
  for (const entity of Object.keys(ENTITIES)) insert[entity] = db.prepare(insertSql(entity));
  const quarantine = db.prepare('INSERT INTO migration_quarantine (section, record_id, reason, record_json) VALUES (?, ?, ?, ?)');
  const toQuarantine = (section, r, reason, out) => {
    quarantine.run(section, r.id === undefined ? null : String(r.id), reason, JSON.stringify(r));
    out.push({ section, id: r.id, reason });
  };

  const expected = {};
  const quarantined = [];
  const repeats = {};
  const clean = {};
  for (const section of JSON_SECTIONS) {
    const rows = source[section] === undefined ? [] : source[section];
    if (!Array.isArray(rows)) throw new MigrationError(`Section "${section}" is not a list.`);
    const d = dedupeSection(section, rows);
    clean[section] = d.rows;
    if (d.repeats) repeats[section] = d.repeats;
  }

  const productIds = new Set(clean.products.map(r => r.id));
  const usableVariants = clean.variants.filter(v => {
    if (productIds.has(v.product_id)) return true;
    toQuarantine('variants', v, 'product does not exist', quarantined);
    return false;
  });
  const variantIds = new Set(usableVariants.map(r => r.id));
  const boxIds = new Set(clean.boxes.map(r => r.id));
  const usableBoxItems = clean.box_items.filter(b => {
    if (boxIds.has(b.box_id) && variantIds.has(b.variant_id)) return true;
    toQuarantine('box_items', b, 'box or variant does not exist', quarantined);
    return false;
  });
  const usablePieces = clean.inventory_items.filter(p => {
    if (productIds.has(p.product_id) && variantIds.has(p.variant_id)) return true;
    toQuarantine('inventory_items', p, 'product or variant does not exist', quarantined);
    return false;
  });

  // Newest-first lists are written oldest-first, so that "ORDER BY seq DESC" reproduces them and new
  // records land at the front, as they did in the JSON file
  const writeAll = (entity, rows) => {
    const ordered = ENTITIES[entity].order.endsWith('DESC') ? [...rows].reverse() : rows;
    for (const r of ordered) insert[entity].run(encodeRecord(entity, r));
  };
  writeAll('products', clean.products);
  writeAll('variants', usableVariants);
  writeAll('boxes', clean.boxes);
  writeAll('box_items', usableBoxItems);
  writeAll('inventory_items', usablePieces);
  writeAll('activities', clean.activities);

  for (const sale of [...clean.sales].reverse()) {
    const { items, ...saleFields } = sale;
    insert.sales.run(encodeRecord('sales', saleFields));
    for (const it of Array.isArray(items) ? items : []) {
      // sale_id is the link to the parent. If the item says something else, that value stays in extra_json
      const row = encodeRecord('sale_items', it);
      if (row.sale_id !== sale.id) {
        const extra = row.extra_json ? JSON.parse(row.extra_json) : {};
        if (it.sale_id !== undefined) extra.sale_id = it.sale_id;
        row.extra_json = Object.keys(extra).length ? JSON.stringify(extra) : null;
        row.sale_id = sale.id;
      }
      insert.sale_items.run(row);
    }
  }

  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('store_settings', JSON.stringify(source.settings || {}));

  expected.products = clean.products;
  expected.variants = usableVariants;
  expected.boxes = clean.boxes;
  expected.box_items = usableBoxItems;
  expected.inventory_items = usablePieces;
  expected.sales = clean.sales;
  expected.activities = clean.activities;
  expected.settings = source.settings || {};
  return { expected, quarantined, repeats };
}

function comparableSale(sale) {
  const items = (Array.isArray(sale.items) ? sale.items : []).map(it => {
    // An item with no sale_id of its own reads back carrying its parent's
    return it.sale_id === undefined ? { ...it, sale_id: sale.id } : it;
  });
  return { ...sale, items };
}

function totals(state) {
  const sum = (rows, f) => rows.reduce((a, r) => a + Number(f(r) || 0), 0);
  const inStock = state.inventory_items.filter(p => p.status === 'In Stock').length;
  return {
    products: state.products.length,
    variants: state.variants.length,
    boxes: state.boxes.length,
    box_items: state.box_items.length,
    pieces: state.inventory_items.length,
    pieces_in_stock: inStock,
    pieces_sold: state.inventory_items.filter(p => p.status === 'Sold').length,
    box_item_quantity: sum(state.box_items, b => b.quantity),
    sales: state.sales.length,
    sale_items: state.sales.reduce((a, s) => a + (Array.isArray(s.items) ? s.items.length : 0), 0),
    activities: state.activities.length,
    sales_grand_total: sum(state.sales, s => s.grand_total),
    sales_subtotal: sum(state.sales, s => s.subtotal),
    sales_tax: sum(state.sales, s => s.tax_amount)
  };
}

// Every record, in order, must read back identical to its source. Throws on the first difference.
function verifyImport(db, imported) {
  const { expected } = imported;
  const actual = readFullState(db);
  const check = (section, want, got) => {
    if (want.length !== got.length) {
      throw new MigrationError(`Verification failed: "${section}" has ${got.length} records, expected ${want.length}.`);
    }
    for (let i = 0; i < want.length; i++) {
      try {
        assert.deepStrictEqual(got[i], want[i]);
      } catch (err) {
        throw new MigrationError(`Verification failed: "${section}" record "${want[i].id}" differs after import.`);
      }
    }
  };
  for (const section of ['products', 'variants', 'boxes', 'box_items', 'inventory_items', 'activities']) {
    check(section, expected[section], actual[section]);
  }
  check('sales', expected.sales.map(comparableSale), actual.sales);
  try {
    assert.deepStrictEqual(actual.settings, expected.settings);
  } catch (err) {
    throw new MigrationError('Verification failed: store settings differ after import.');
  }

  const sourceTotals = totals(expected);
  const importedTotals = totals(actual);
  for (const key of Object.keys(sourceTotals)) {
    if (Math.abs(sourceTotals[key] - importedTotals[key]) > 1e-6) {
      throw new MigrationError(`Verification failed: total "${key}" is ${importedTotals[key]}, expected ${sourceTotals[key]}.`);
    }
  }

  // An independent check of the money totals, computed by SQLite rather than through the codec
  const sqlTotal = db.prepare('SELECT COALESCE(SUM(grand_total), 0) AS t, COUNT(*) AS c FROM sales').get();
  const nonNumeric = expected.sales.filter(s => typeof s.grand_total !== 'number').length;
  if (!nonNumeric && (sqlTotal.c !== sourceTotals.sales || Math.abs(sqlTotal.t - sourceTotals.sales_grand_total) > 1e-6)) {
    throw new MigrationError(`Verification failed: SQL sales total ${sqlTotal.t} differs from source ${sourceTotals.sales_grand_total}.`);
  }

  const violations = db.prepare('PRAGMA foreign_key_check').all();
  if (violations.length) throw new MigrationError(`Verification failed: ${violations.length} foreign key violation(s).`);
  const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
  if (integrity !== 'ok') throw new MigrationError(`Verification failed: integrity check reported "${integrity}".`);

  return { sourceTotals, importedTotals };
}

function importLegacyRegistry(db, dir, settings) {
  const file = path.join(dir, LEGACY_REGISTRY_FILE);
  let nextId = Number(settings && settings.barcodeIdNext) || 0;
  let imported = 0;
  if (fs.existsSync(file)) {
    let parsed = null;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      // Variant records and settings.barcodeIdNext still carry the IDs and the counter
      console.warn('Legacy barcode registry unreadable, continuing from the variant records:', err.message);
    }
    if (parsed && parsed.assignments) {
      const add = db.prepare('INSERT OR IGNORE INTO barcode_id_registry (variant_id, barcode_id) VALUES (?, ?)');
      for (const [variantId, id] of Object.entries(parsed.assignments)) {
        const canonical = barcodeIds.normalizeBarcodeId(id);
        if (canonical) imported += add.run(variantId, canonical).changes;
      }
      nextId = Math.max(nextId, Number(parsed.nextId) || 0);
    }
  }
  barcodeIds.raiseNextId(db, nextId);
  return imported;
}

function locateSource(dir, bundledPath) {
  const jsonPath = path.join(dir, LEGACY_JSON_FILE);
  if (fs.existsSync(jsonPath)) return { kind: 'json', path: jsonPath };
  const stale = path.join(dir, LEGACY_SQLITE_FILE);
  if (fs.existsSync(stale) && fs.statSync(stale).size > 0) {
    throw new MigrationError(
      `Found the old database ${LEGACY_SQLITE_FILE} but no ${LEGACY_JSON_FILE} in ${dir}. The app cannot tell which data is current.`,
      `Nothing has been changed. Restore ${LEGACY_JSON_FILE} to this folder and start the app again.`
    );
  }
  if (bundledPath && fs.existsSync(bundledPath)) return { kind: 'template', path: bundledPath };
  return { kind: 'empty' };
}

/**
 * Brings dir to the state where the store file exists and is verified.
 * Test hook: options.afterImport(db) runs inside the import transaction, before it commits.
 */
function migrateIfNeeded({ dir, openDatabase, bundledPath, afterImport }) {
  const storePath = path.join(dir, STORE_FILE);

  if (fs.existsSync(storePath)) {
    const db = openDatabase(storePath, { readonly: true });
    const status = readStoreStatus(db);
    db.close();
    if (status !== STATUS_COMPLETE) {
      throw new MigrationError(
        `The database ${storePath} exists but is not marked as a completed migration.`,
        'Nothing has been changed. Contact support: keep this folder as it is.'
      );
    }
    return { migrated: false, storePath };
  }

  const source = locateSource(dir, bundledPath);
  let raw = null;
  let parsed = {};
  if (source.kind !== 'empty') {
    raw = fs.readFileSync(source.path);
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch (err) {
      throw new MigrationError(
        `The data file ${source.path} cannot be read: ${err.message}`,
        'Nothing has been changed. Restore a good copy of the file, or a backup from the backups folder, and start the app again.'
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new MigrationError(`The data file ${source.path} does not contain store data.`, 'Nothing has been changed. Restore a good copy of the file and start the app again.');
    }
  }

  const backupDir = path.join(dir, BACKUP_DIR);
  let backupPath = null;
  const runStamp = stamp();
  if (source.kind === 'json') {
    fs.mkdirSync(backupDir, { recursive: true });
    backupPath = path.join(backupDir, `maulana_pos_data.pre-sqlite-${runStamp}.json`);
    fs.copyFileSync(source.path, backupPath);
    if (sha256(fs.readFileSync(backupPath)) !== sha256(raw)) {
      throw new MigrationError(`The backup ${backupPath} does not match the original.`, 'Nothing has been changed. Check free disk space and start the app again.');
    }
  }

  const tempPath = `${storePath}.migrating`;
  fs.rmSync(tempPath, { force: true });
  fs.rmSync(`${tempPath}-journal`, { force: true });

  let db = null;
  try {
    db = openDatabase(tempPath);
    db.pragma('foreign_keys = ON');
    db.exec(SCHEMA_SQL);

    let imported;
    let verified;
    let registryRows = 0;
    db.transaction(() => {
      imported = importState(db, parsed);
      verified = verifyImport(db, imported);
      registryRows = importLegacyRegistry(db, dir, parsed.settings);

      const extras = {};
      for (const key of Object.keys(parsed)) {
        if (!JSON_SECTIONS.includes(key) && key !== 'settings') extras[key] = parsed[key];
      }
      const meta = db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)');
      if (Object.keys(extras).length) meta.run('source_extras', JSON.stringify(extras));
      meta.run('schema_version', String(SCHEMA_VERSION));

      const report = {
        migrated_at: new Date().toISOString(),
        source: source.kind,
        source_path: source.path || null,
        source_sha256: raw ? sha256(raw) : null,
        backup_path: backupPath,
        source_totals: verified.sourceTotals,
        imported_totals: verified.importedTotals,
        quarantined: imported.quarantined,
        exact_repeats_skipped: imported.repeats,
        legacy_registry_rows: registryRows
      };
      meta.run(REPORT_KEY, JSON.stringify(report));
      if (afterImport) afterImport(db);
      // Last statement of the transaction: the marker cannot exist without everything above
      meta.run(STATUS_KEY, STATUS_COMPLETE);
    })();

    const report = JSON.parse(db.prepare('SELECT value FROM app_meta WHERE key = ?').get(REPORT_KEY).value);
    db.close();
    db = null;
    fs.renameSync(tempPath, storePath);

    if (source.kind === 'json') {
      fs.writeFileSync(path.join(backupDir, `migration_report-${runStamp}.json`), JSON.stringify(report, null, 2));
    }
    return { migrated: true, storePath, report };
  } catch (err) {
    try { if (db) db.close(); } catch (e) {}
    fs.rmSync(tempPath, { force: true });
    fs.rmSync(`${tempPath}-journal`, { force: true });
    if (err instanceof MigrationError) {
      if (!err.recovery) err.recovery = `Your data file has not been changed${backupPath ? ` and a copy is at ${backupPath}` : ''}. Contact support with this message.`;
      throw err;
    }
    throw new MigrationError(`Migration failed: ${err.message}`, `Your data file has not been changed${backupPath ? ` and a copy is at ${backupPath}` : ''}. Start the app again; if this repeats, contact support with this message.`);
  }
}

module.exports = {
  STORE_FILE, LEGACY_JSON_FILE, LEGACY_SQLITE_FILE, BACKUP_DIR, REPORT_KEY, STATUS_KEY, STATUS_COMPLETE,
  MigrationError, migrateIfNeeded, readFullState, importState, verifyImport, totals
};
