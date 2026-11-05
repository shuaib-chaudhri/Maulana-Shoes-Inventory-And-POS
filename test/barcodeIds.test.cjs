// Label geometry for compact Barcode IDs (203 DPI, 2 x 1 inch). How IDs are issued and stored is
// covered in test/sqliteStore.test.cjs.
//
//   node test/barcodeIds.test.cjs

const assert = require('assert');
const path = require('path');

const printer = require(path.join(__dirname, '..', 'server', 'thermalPrinter.cjs'));
let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok    ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL  ${name}\n        ${err.message}`);
  }
}

const dots = svg => Number((svg.match(/data-dots-per-module="(\d+)"/) || [])[1] || 0);
const bars = svg => [...svg.matchAll(/<rect x="(\d+)" y="0" width="(\d+)"/g)].map(m => [Number(m[1]), Number(m[2])]);
const LABEL_DOTS = 406;

console.log('\nLabel geometry');

test('a six-digit ID prints at 3 dots per module (0.375mm)', () => {
  assert.strictEqual(dots(printer.generateBarcodeSvg('100001')), 3);
});

test('every bar is a whole number of modules on the dot grid, with full quiet zones', () => {
  const list = bars(printer.generateBarcodeSvg('100001'));
  assert.ok(list.length > 0);
  list.forEach(([, w]) => assert.strictEqual(w % 3, 0));
  const start = list[0][0];
  const end = list[list.length - 1][0] + list[list.length - 1][1];
  list.forEach(([x]) => assert.strictEqual((x - start) % 3, 0));
  assert.ok(start >= 30, `left quiet zone ${start} dots`);
  assert.ok(LABEL_DOTS - end >= 30, `right quiet zone ${LABEL_DOTS - end} dots`);
});

test('compact bars are 12-15mm tall, in whole printer dots', () => {
  const svg = printer.generateBarcodeSvg('100001');
  const heightDots = Number(svg.match(/viewBox="0 0 406 (\d+)"/)[1]);
  assert.ok(Number.isInteger(heightDots));
  const mm = heightDots / 203 * 25.4;
  assert.ok(mm >= 12 && mm <= 15, `${mm}mm`);
});

test('longer IDs stay at 3 dots while they fit, then drop to the 2-dot minimum, never below', () => {
  assert.strictEqual(dots(printer.generateBarcodeSvg('1000001')), 3);
  assert.strictEqual(dots(printer.generateBarcodeSvg('100000000001')), 3);
  assert.strictEqual(dots(printer.generateBarcodeSvg('10000000000001')), 3);
  assert.strictEqual(dots(printer.generateBarcodeSvg('1000000000000001')), 2);
});

test('a code too long for the minimum bar width is refused, not shrunk', () => {
  assert.strictEqual(dots(printer.generateBarcodeSvg('1'.repeat(40))), 0);
  assert.strictEqual(dots(printer.generateBarcodeSvg('NIKE-SHO-BLK-08-001')), 0);
});

test('a long SKU does not affect the label of its product: the ID is what gets encoded', () => {
  const html = printer.generateThermalLabelsHtml([{
    productName: 'Long SKU', size: '8', priceFormatted: 'Rs 1', barcode: 'NIKE-SHO-BLK-08-001', barcodeId: '100001'
  }]);
  assert.ok(html.includes('data-dots-per-module="3"'));
  assert.ok(html.includes('compact-id'));
  assert.ok(!html.includes('NIKE-SHO-BLK-08-001'));
});

test('a short legacy code still prints when no ID exists, in its original layout', () => {
  const html = printer.generateThermalLabelsHtml([{ productName: 'Old', size: '8', priceFormatted: 'Rs 1', barcode: 'NIASBLK9-001' }]);
  assert.ok(/data-dots-per-module="2"/.test(html));
  assert.ok(!html.includes('thermal-label-page compact-id'));
  assert.ok(html.includes('<div class="barcode-number">NIASBLK9-001</div>'));
});

test('the colour code prints on the label, and is left out when the variant has no colour', () => {
  const item = { productName: 'Runner', size: '8', priceFormatted: 'Rs 1', barcodeId: '100001' };
  const withColour = printer.generateThermalLabelsHtml([{ ...item, colourCode: 'BLK' }]);
  assert.ok(withColour.includes('<span class="colour-code">BLK</span>'));
  assert.ok(withColour.includes('data-dots-per-module="3"'));
  assert.ok(!printer.generateThermalLabelsHtml([item]).includes('<span class="colour-code">'));
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
