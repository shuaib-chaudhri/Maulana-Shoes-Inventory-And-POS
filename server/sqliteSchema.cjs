// SQLite schema, plus the codec that maps application records to rows without losing anything.
//
// A record field goes into its column only if its type fits. Anything else (a field with no column
// such as sync_status, an explicit null, a string in a numeric column) is kept in extra_json and
// merged back on read, so a record always reads back exactly as it was written. Order is preserved
// by the seq column: VACUUM may renumber plain rowids, and the UI depends on array order.

const SCHEMA_VERSION = 1;

const ENTITIES = {
  products: {
    table: 'products',
    columns: { id: 'text', name: 'text', sku: 'text', brand: 'text', category: 'text', cost: 'real', price: 'real', mrp: 'real', low_stock_threshold: 'real', created_at: 'text' },
    // New records are added at the front of the list, so the newest row reads first
    order: 'seq DESC'
  },
  variants: {
    table: 'product_variants',
    columns: { id: 'text', product_id: 'text', size: 'text', color: 'text', variant_code: 'text', barcodeId: 'text' },
    order: 'seq ASC'
  },
  boxes: {
    table: 'boxes',
    columns: { id: 'text', box_number: 'text', barcode: 'text', created_at: 'text' },
    order: 'seq ASC'
  },
  box_items: {
    table: 'box_items',
    columns: { id: 'text', box_id: 'text', variant_id: 'text', quantity: 'real' },
    order: 'seq ASC'
  },
  inventory_items: {
    table: 'inventory_pieces',
    columns: { id: 'text', variant_id: 'text', product_id: 'text', piece_code: 'text', barcode: 'text', box_id: 'text', status: 'text', created_at: 'text' },
    order: 'seq ASC'
  },
  sales: {
    table: 'sales',
    columns: {
      id: 'text', bill_number: 'text', date: 'text', subtotal: 'real', item_discount: 'real', overall_discount: 'real',
      tax_amount: 'real', grand_total: 'real', payment_method: 'text', amount_received: 'real', change_amount: 'real', cashier_notes: 'text'
    },
    order: 'seq DESC'
  },
  sale_items: {
    table: 'sale_items',
    columns: {
      id: 'text', sale_id: 'text', variant_id: 'text', piece_id: 'text', piece_code: 'text', product_name_snapshot: 'text',
      size_snapshot: 'text', colour_snapshot: 'text', box_number_snapshot: 'text', mrp_snapshot: 'real', price_at_sale: 'real',
      quantity: 'real', discount: 'real', amount: 'real', is_return: 'real'
    },
    order: 'seq ASC'
  },
  activities: {
    table: 'activities',
    columns: { id: 'text', type: 'text', title: 'text', size: 'text', qty_change: 'text', time: 'text', details: 'text' },
    order: 'seq DESC'
  }
};

// The arrays of the legacy JSON file, in foreign-key order
const JSON_SECTIONS = ['products', 'variants', 'boxes', 'box_items', 'inventory_items', 'sales', 'activities'];

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT);

  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE IF NOT EXISTS products (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    name TEXT, sku TEXT, brand TEXT, category TEXT,
    cost REAL, price REAL, mrp REAL, low_stock_threshold REAL,
    created_at TEXT,
    extra_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_products_sku ON products(sku COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_products_name ON products(name COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_products_category ON products(category);

  CREATE TABLE IF NOT EXISTS product_variants (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    size TEXT, color TEXT, variant_code TEXT,
    barcodeId TEXT,
    extra_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_variants_product ON product_variants(product_id);
  CREATE INDEX IF NOT EXISTS idx_variants_code ON product_variants(variant_code COLLATE NOCASE);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_variants_barcode_id ON product_variants(barcodeId) WHERE barcodeId IS NOT NULL;

  CREATE TABLE IF NOT EXISTS boxes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    box_number TEXT, barcode TEXT, created_at TEXT,
    extra_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_boxes_barcode ON boxes(barcode COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_boxes_number ON boxes(box_number COLLATE NOCASE);

  CREATE TABLE IF NOT EXISTS box_items (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    box_id TEXT NOT NULL REFERENCES boxes(id) ON DELETE CASCADE,
    variant_id TEXT NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
    quantity REAL,
    extra_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_box_items_box ON box_items(box_id);
  CREATE INDEX IF NOT EXISTS idx_box_items_variant ON box_items(variant_id);

  -- box_id deliberately has no foreign key: a piece may have no box, and boxes are never deleted
  CREATE TABLE IF NOT EXISTS inventory_pieces (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    variant_id TEXT NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    piece_code TEXT, barcode TEXT, box_id TEXT, status TEXT, created_at TEXT,
    extra_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_pieces_code ON inventory_pieces(piece_code COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_pieces_barcode ON inventory_pieces(barcode COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_pieces_variant_status ON inventory_pieces(variant_id, status);
  CREATE INDEX IF NOT EXISTS idx_pieces_product_status ON inventory_pieces(product_id, status);
  CREATE INDEX IF NOT EXISTS idx_pieces_box_status ON inventory_pieces(box_id, status);
  CREATE INDEX IF NOT EXISTS idx_pieces_status ON inventory_pieces(status);

  -- bill_number is not unique: numbering is based on the bill count, so deleting a bill can repeat a
  -- number, and such bills already exist in the field
  CREATE TABLE IF NOT EXISTS sales (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    bill_number TEXT, date TEXT,
    subtotal REAL, item_discount REAL, overall_discount REAL, tax_amount REAL, grand_total REAL,
    payment_method TEXT, amount_received REAL, change_amount REAL, cashier_notes TEXT,
    extra_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_sales_bill ON sales(bill_number COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_sales_date ON sales(date);
  CREATE INDEX IF NOT EXISTS idx_sales_payment ON sales(payment_method);

  -- variant_id and piece_id have no foreign key on purpose: a bill must survive the deletion of the
  -- product it sold, and it keeps its own name, size and price snapshots
  CREATE TABLE IF NOT EXISTS sale_items (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT,
    sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
    variant_id TEXT, piece_id TEXT, piece_code TEXT, product_name_snapshot TEXT,
    size_snapshot TEXT, colour_snapshot TEXT, box_number_snapshot TEXT,
    mrp_snapshot REAL, price_at_sale REAL, quantity REAL, discount REAL, amount REAL, is_return REAL,
    extra_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_sale_items_sale ON sale_items(sale_id);

  CREATE TABLE IF NOT EXISTS activities (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT,
    type TEXT, title TEXT, size TEXT, qty_change TEXT, time TEXT, details TEXT,
    extra_json TEXT
  );

  -- Every Barcode ID ever issued. Rows are never deleted and there is deliberately no foreign key:
  -- this is what keeps the ID of a deleted product from being reused.
  CREATE TABLE IF NOT EXISTS barcode_id_registry (
    variant_id TEXT PRIMARY KEY,
    barcode_id TEXT NOT NULL UNIQUE
  );

  -- Legacy records whose required parent no longer exists: unusable by the app, never discarded
  CREATE TABLE IF NOT EXISTS migration_quarantine (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    section TEXT NOT NULL,
    record_id TEXT,
    reason TEXT NOT NULL,
    record_json TEXT NOT NULL
  );
`;

function fits(kind, value) {
  if (kind === 'text') return typeof value === 'string';
  return typeof value === 'number' && Number.isFinite(value);
}

function encodeRecord(entity, record) {
  const def = ENTITIES[entity];
  const row = {};
  for (const col of Object.keys(def.columns)) row[col] = null;
  const extra = {};
  for (const key of Object.keys(record)) {
    const kind = def.columns[key];
    if (kind && fits(kind, record[key])) row[key] = record[key];
    else if (record[key] !== undefined) extra[key] = record[key];
  }
  row.extra_json = Object.keys(extra).length ? JSON.stringify(extra) : null;
  return row;
}

function decodeRow(entity, row) {
  const record = {};
  for (const col of Object.keys(ENTITIES[entity].columns)) {
    if (row[col] !== null && row[col] !== undefined) record[col] = row[col];
  }
  return row.extra_json ? Object.assign(record, JSON.parse(row.extra_json)) : record;
}

function insertSql(entity) {
  const def = ENTITIES[entity];
  const cols = [...Object.keys(def.columns), 'extra_json'];
  return `INSERT INTO ${def.table} (${cols.join(', ')}) VALUES (${cols.map(c => '@' + c).join(', ')})`;
}

function updateSql(entity) {
  const def = ENTITIES[entity];
  const cols = [...Object.keys(def.columns).filter(c => c !== 'id'), 'extra_json'];
  return `UPDATE ${def.table} SET ${cols.map(c => `${c} = @${c}`).join(', ')} WHERE id = @id`;
}

module.exports = { SCHEMA_VERSION, SCHEMA_SQL, ENTITIES, JSON_SECTIONS, encodeRecord, decodeRow, insertSql, updateSql };
