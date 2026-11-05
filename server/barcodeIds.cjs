// Compact numeric Barcode IDs for product variants, stored in SQLite.
//
// barcode_id_registry is append-only: a row is never removed, which keeps the IDs of deleted products
// from being reused and gives a variant the same ID again if an older backup without IDs is restored.

const BARCODE_ID_START = 100001;
const COUNTER_KEY = 'barcode_next_id';

// Canonical form of a numeric ID (no leading zeros), or null when the value is not purely numeric.
// Keep in sync with normalizeBarcodeId() in index.html.
function normalizeBarcodeId(value) {
  const text = String(value === undefined || value === null ? '' : value).trim();
  if (!/^\d+$/.test(text)) return null;
  return text.replace(/^0+(?=\d)/, '');
}

// Numeric codes the legacy data already uses (SKUs, variant codes, piece and box barcodes). A new ID
// must not equal any of them, so a legacy label can never be mistaken for a compact one.
function collectReservedCodes(db) {
  const reserved = new Set();
  const add = (value) => {
    if (!value) return;
    const id = normalizeBarcodeId(String(value).replace(/[^a-z0-9]/gi, ''));
    if (id) reserved.add(id);
  };
  for (const r of db.prepare('SELECT sku FROM products').iterate()) add(r.sku);
  for (const r of db.prepare('SELECT variant_code FROM product_variants').iterate()) add(r.variant_code);
  for (const r of db.prepare('SELECT barcode, box_number FROM boxes').iterate()) { add(r.barcode); add(r.box_number); }
  for (const r of db.prepare('SELECT piece_code, barcode FROM inventory_pieces').iterate()) { add(r.piece_code); add(r.barcode); }
  return reserved;
}

function getNextId(db) {
  const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get(COUNTER_KEY);
  return Math.max(BARCODE_ID_START, Number(row && row.value) || 0);
}

// Raises the counter; it can never move backwards
function raiseNextId(db, nextId) {
  if (nextId > getNextId(db)) {
    db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(COUNTER_KEY, String(nextId));
  } else if (!db.prepare('SELECT 1 FROM app_meta WHERE key = ?').get(COUNTER_KEY)) {
    db.prepare('INSERT INTO app_meta (key, value) VALUES (?, ?)').run(COUNTER_KEY, String(getNextId(db)));
  }
}

/**
 * Gives every variant its permanent Barcode ID. Idempotent: when all variants already hold their
 * registered ID, this is a single query and writes nothing. Call inside a transaction, or it wraps
 * itself in one.
 * @returns {{assigned: number, restored: number, nextId: number}}
 */
function ensureBarcodeIds(db) {
  const work = db.prepare(`
    SELECT v.id, v.barcodeId, r.barcode_id AS registered
    FROM product_variants v LEFT JOIN barcode_id_registry r ON r.variant_id = v.id
    WHERE v.barcodeId IS NULL OR r.barcode_id IS NULL OR v.barcodeId <> r.barcode_id
    ORDER BY v.seq
  `).all();
  if (!work.length) return { assigned: 0, restored: 0, nextId: getNextId(db) };

  const run = db.transaction(() => {
    const clear = db.prepare('UPDATE product_variants SET barcodeId = NULL WHERE id = ?');
    const stamp = db.prepare('UPDATE product_variants SET barcodeId = ? WHERE id = ?');
    const register = db.prepare('INSERT INTO barcode_id_registry (variant_id, barcode_id) VALUES (?, ?)');
    const owner = db.prepare('SELECT variant_id FROM barcode_id_registry WHERE barcode_id = ?');

    // Release everything being changed first, so the unique index cannot trip on a swap
    work.forEach(w => { if (w.barcodeId !== null) clear.run(w.id); });

    let restored = 0;
    const pending = [];
    for (const w of work) {
      if (w.registered) {
        stamp.run(w.registered, w.id);
        restored++;
        continue;
      }
      // Not registered but carrying an ID (a restored backup): keep it unless another variant owns it
      const carried = normalizeBarcodeId(w.barcodeId);
      if (carried && !owner.get(carried)) {
        register.run(w.id, carried);
        stamp.run(carried, w.id);
        restored++;
      } else {
        pending.push(w);
      }
    }

    const highest = db.prepare('SELECT MAX(CAST(barcode_id AS INTEGER)) AS m FROM barcode_id_registry').get().m || 0;
    let next = Math.max(getNextId(db), highest + 1);
    if (pending.length) {
      const reserved = collectReservedCodes(db);
      for (const w of pending) {
        while (reserved.has(String(next)) || owner.get(String(next))) next++;
        const id = String(next);
        next++;
        register.run(w.id, id);
        stamp.run(id, w.id);
      }
    }
    raiseNextId(db, next);
    return { assigned: pending.length, restored, nextId: Math.max(next, getNextId(db)) };
  });
  return run();
}

module.exports = { BARCODE_ID_START, COUNTER_KEY, normalizeBarcodeId, collectReservedCodes, getNextId, raiseNextId, ensureBarcodeIds };
