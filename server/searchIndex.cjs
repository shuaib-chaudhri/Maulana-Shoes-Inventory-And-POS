// Text matching shared by the database service. Substring and multi-word matching cannot use a b-tree
// index, so this holds prepared per-product and per-variant search text in memory, built once and
// rebuilt only after the catalog changes. Exact lookups (SKU, Barcode ID, bill number) use SQLite indexes.

function normalizeSearchStr(str) {
  return String(str || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function prepareQuery(query) {
  const q = String(query || '').trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean).map(w => ({ raw: w, norm: normalizeSearchStr(w) }));
  return { q, norm: normalizeSearchStr(q), words };
}

// Same rules as smartSearchMatch() in index.html, against already lower-cased and normalized text
function matches(lower, norm, pq) {
  if (!pq.q) return true;
  if (lower.includes(pq.q)) return true;
  if (pq.norm && norm.includes(pq.norm)) return true;
  if (pq.words.length > 1) {
    return pq.words.every(w => lower.includes(w.raw) || (w.norm && norm.includes(w.norm)));
  }
  return false;
}

function buildIndex(db) {
  const products = db.prepare('SELECT id, name, sku, brand, category FROM products ORDER BY seq DESC').all();
  const productById = new Map(products.map(p => [p.id, p]));
  const firstProductByName = new Map();
  products.forEach(p => {
    if (p.name && !firstProductByName.has(p.name)) firstProductByName.set(p.name, p);
  });

  const boxText = new Map();
  for (const b of db.prepare('SELECT id, box_number, barcode FROM boxes').iterate()) {
    const text = `${b.box_number || ''} ${b.barcode || ''}`;
    boxText.set(b.id, { lower: text.toLowerCase(), norm: normalizeSearchStr(text), box_number: b.box_number || '', barcode: b.barcode || '' });
  }

  const variantById = new Map();
  const variantList = [];
  const productParts = new Map(products.map(p => [p.id, []]));
  for (const v of db.prepare('SELECT id, product_id, size, color, variant_code, barcodeId FROM product_variants ORDER BY seq').iterate()) {
    const p = productById.get(v.product_id) || {};
    const sku = p.sku || '';
    const code = v.variant_code || '';
    const composite = `${sku}-${v.color || ''} ${sku}${v.color || ''} ${sku}-${code} ${sku}${code} ${sku}-${v.size || ''} ${sku}${v.size || ''}`;
    const text = `${code} ${v.barcodeId || ''} ${p.name || ''} ${sku} ${p.brand || ''} ${p.category || ''} ${v.size || ''} Sz ${v.size || ''} Size ${v.size || ''} ${v.color || ''} ${composite}`;
    const entry = {
      id: v.id,
      product_id: v.product_id,
      size: v.size,
      color: v.color,
      variant_code: code,
      barcodeId: v.barcodeId,
      lower: text.toLowerCase(),
      norm: normalizeSearchStr(text),
      codeLower: code.toLowerCase(),
      codeNorm: normalizeSearchStr(code),
      skuNorm: normalizeSearchStr(sku),
      colorNorm: normalizeSearchStr(v.color)
    };
    variantById.set(v.id, entry);
    variantList.push(entry);
    if (productParts.has(v.product_id)) productParts.get(v.product_id).push(`${code} ${v.barcodeId || ''} ${v.size || ''} Sz ${v.size || ''} ${v.color || ''} ${composite}`);
  }

  const productBoxes = new Map();
  for (const pi of db.prepare('SELECT product_id, piece_code, barcode, box_id FROM inventory_pieces').iterate()) {
    if (productParts.has(pi.product_id)) {
      const parts = productParts.get(pi.product_id);
      parts.push(pi.piece_code || '');
      if (pi.barcode !== pi.piece_code) parts.push(pi.barcode || '');
    }
    if (pi.box_id) {
      if (!productBoxes.has(pi.product_id)) productBoxes.set(pi.product_id, new Set());
      productBoxes.get(pi.product_id).add(pi.box_id);
    }
  }

  const productEntries = products.map(p => {
    const boxesText = [...(productBoxes.get(p.id) || [])].map(id => (boxText.get(id) || {}).lower || '').join(' ');
    const text = `${p.name || ''} ${p.brand || ''} ${p.category || ''} ${p.sku || ''} ${productParts.get(p.id).join(' ')} ${boxesText}`;
    return {
      id: p.id,
      category: p.category,
      name: p.name || '',
      sku: p.sku || '',
      brand: p.brand || '',
      lower: text.toLowerCase(),
      norm: normalizeSearchStr(text),
      skuLower: (p.sku || '').trim().toLowerCase(),
      skuNorm: normalizeSearchStr(p.sku),
      nameLower: (p.name || '').trim().toLowerCase(),
      nameNorm: normalizeSearchStr(p.name),
      idLower: String(p.id).toLowerCase(),
      idNorm: normalizeSearchStr(p.id)
    };
  });

  return { products: productEntries, productById, firstProductByName, variantById, variantList, boxText };
}

module.exports = { normalizeSearchStr, prepareQuery, matches, buildIndex };
