const db = require('./db.cjs');
const changeFeed = require('./changeFeed.cjs');

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk.toString();
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.end(JSON.stringify(data));
}

function sendError(res, err, statusCode = 500) {
  if (err && err.blocked) {
    return sendJson(res, 503, { success: false, blocked: true, error: err.message, recovery: err.recovery });
  }
  return sendJson(res, (err && err.statusCode) || statusCode, { success: false, error: err ? err.message : 'Unknown error' });
}

function apiMiddleware(req, res, next) {
  const fullUrl = req.url || '';

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    return res.end();
  }

  if (!fullUrl.startsWith('/api/pos')) {
    return next ? next() : false;
  }

  const parsed = new URL(fullUrl, 'http://localhost');
  const url = parsed.pathname;
  const query = Object.fromEntries(parsed.searchParams.entries());

  const get = (route, handler) => {
    if (url !== route || req.method !== 'GET') return false;
    try {
      sendJson(res, 200, handler());
    } catch (err) {
      sendError(res, err);
    }
    return true;
  };
  const post = (route, handler) => {
    if (url !== route || req.method !== 'POST') return false;
    parseJsonBody(req)
      .then(body => handler(body))
      .then(result => sendJson(res, 200, result))
      .catch(err => sendError(res, err, 400));
    return true;
  };
  const del = (prefix, handler) => {
    if (!url.startsWith(prefix) || req.method !== 'DELETE') return false;
    try {
      sendJson(res, 200, handler(decodeURIComponent(url.slice(prefix.length))));
    } catch (err) {
      sendError(res, err);
    }
    return true;
  };

  if (url === '/api/pos/changes' && req.method === 'GET') return changeFeed.subscribe(req, res);

  // Reads
  if (get('/api/pos/bootstrap', () => db.getAppBootstrap())) return undefined;
  if (get('/api/pos/dashboard', () => db.getDashboard(query))) return undefined;
  if (get('/api/pos/products', () => db.queryProducts(query))) return undefined;
  if (get('/api/pos/product-bundle', () => db.getProductBundle(query.id))) return undefined;
  if (get('/api/pos/pieces', () => db.queryPieces({ ...query, idsOnly: query.idsOnly === '1' }))) return undefined;
  if (get('/api/pos/pieces-for', () => db.getPiecesFor(query))) return undefined;
  if (get('/api/pos/label-filters', () => db.getLabelFilters())) return undefined;
  if (get('/api/pos/variant-codes', () => db.getVariantCodes())) return undefined;
  if (get('/api/pos/boxes-summary', () => db.getBoxesSummary())) return undefined;
  if (get('/api/pos/box-contents', () => db.getBoxContents(query.id))) return undefined;
  if (get('/api/pos/scan', () => db.scanContext(query.code))) return undefined;
  if (get('/api/pos/sales', () => db.listSales(query))) return undefined;
  if (get('/api/pos/sale', () => db.getSale(query.id))) return undefined;
  if (get('/api/pos/report-dataset', () => db.getReportDataset())) return undefined;
  if (get('/api/pos/system-storage-status', () => db.getSystemStorageInfo())) return undefined;
  if (get('/api/pos/section-lock/status', () => db.getSectionLockStatus())) return undefined;

  if (post('/api/pos/pieces-by-ids', body => db.getPiecesByIds(body.ids))) return undefined;
  if (post('/api/pos/used-piece-codes', body => db.getUsedPieceCodes(body))) return undefined;

  // Writes
  if (post('/api/pos/save-product', body => db.saveProduct(body))) return undefined;
  if (del('/api/pos/product/', id => db.deleteProduct(id))) return undefined;
  if (del('/api/pos/inventory-piece/', id => db.deleteInventoryPiece(id))) return undefined;
  if (del('/api/pos/sale/', id => db.cancelSale(id))) return undefined;
  if (post('/api/pos/complete-sale', body => db.completeSale(body))) return undefined;
  if (post('/api/pos/cancel-sale', body => db.cancelSale(body.saleId))) return undefined;
  if (post('/api/pos/create-box', body => db.createBox(body))) return undefined;
  if (post('/api/pos/settings', body => db.updateSettings(body))) return undefined;
  if (post('/api/pos/section-lock/verify', body => db.verifySectionPassword(body.password))) return undefined;
  if (post('/api/pos/section-lock/change', body => db.changeSectionPassword(body))) return undefined;
  if (post('/api/pos/section-lock/reset', body => db.resetSectionPassword(body))) return undefined;

  // Backups
  if (url === '/api/pos/export-backup' && req.method === 'GET') {
    try {
      const result = db.getBootstrapData();
      res.setHeader('Content-Disposition', `attachment; filename="maulana_shoe_center_backup_${Date.now()}.json"`);
      return sendJson(res, 200, result.data);
    } catch (err) {
      return sendError(res, err);
    }
  }

  if (post('/api/pos/backup-database', async () => {
    const backup = await db.backupDatabase('manual');
    return { success: true, message: 'Database backup created', data: { ...backup, ...db.getSystemStorageInfo() } };
  })) return undefined;

  if (post('/api/pos/import-backup', async body => {
    const safety = await db.backupDatabase('pre-restore');
    const result = db.replaceAll(body);
    return { success: true, message: 'Backup restored successfully', data: { ...result.data, safetyBackup: safety.path } };
  })) return undefined;

  if (url === '/api/pos/thermal-spec' && req.method === 'GET') {
    const thermalPrinter = require('./thermalPrinter.cjs');
    return sendJson(res, 200, {
      success: true,
      widthMm: thermalPrinter.THERMAL_WIDTH_MM,
      heightMm: thermalPrinter.THERMAL_HEIGHT_MM,
      widthMicrons: thermalPrinter.THERMAL_WIDTH_MICRONS,
      heightMicrons: thermalPrinter.THERMAL_HEIGHT_MICRONS,
      widthPoints: thermalPrinter.THERMAL_WIDTH_PT,
      heightPoints: thermalPrinter.THERMAL_HEIGHT_PT,
      defaultPrinter: thermalPrinter.DEFAULT_PRINTER_NAME
    });
  }

  if (post('/api/pos/generate-thermal-html', body => {
    const thermalPrinter = require('./thermalPrinter.cjs');
    return { success: true, html: thermalPrinter.generateThermalLabelsHtml(body.items || [], { storeName: body.storeName }) };
  })) return undefined;

  return sendJson(res, 404, { success: false, error: 'Endpoint not found' });
}

module.exports = apiMiddleware;
