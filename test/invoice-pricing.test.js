'use strict';

var test = require('node:test');
var assert = require('node:assert/strict');
var pricing = require('../lib/pricing');
var invoice = require('../lib/invoice');
var reports = require('../lib/reports');
var orders = require('../lib/orders');
var config = require('../config');

function riceItem(price, qty) {
  return {
    id: 1,
    sku: 'GRN-001',
    name: 'Rice',
    hsn: '1006',
    price: price,
    qty: qty
  };
}

function orderFor(items, coupon) {
  var totals = pricing.computeTotals(items, coupon || '');
  return {
    id: 42,
    date: '01/01/2022',
    status: 'completed',
    customer: 'In-memory customer',
    paymentMode: 'cash',
    items: items,
    coupon: coupon || '',
    subtotal: totals.subtotal,
    discount: totals.discount,
    tax: totals.tax,
    total: totals.total,
    pricingSnapshot: totals
  };
}

test('pricing calculates HSN GST after the capped coupon discount', function () {
  var totals = pricing.computeTotals([riceItem(3000, 1)], 'SAVE10');

  assert.equal(totals.subtotal, 3000);
  assert.equal(totals.discount, 150);
  assert.equal(totals.taxable, 2850);
  assert.equal(totals.tax, 142.5);
  assert.equal(totals.cgst, 71.25);
  assert.equal(totals.sgst, 71.25);
  assert.equal(totals.total, 2992.5);
  assert.deepEqual(totals.lines[0], {
    id: 1,
    name: 'Rice',
    hsn: '1006',
    gstPercent: 5,
    gross: 3000,
    discount: 150,
    taxable: 2850,
    tax: 142.5,
    net: 2992.5
  });
});

test('invoice uses the HSN GST rate recorded on order lines', function () {
  var order = orderFor([riceItem(640, 1)]);
  var figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.tax, 32);
  assert.equal(order.total, 672);
  assert.equal(figures.rows[0].hsn, '1006');
  assert.equal(figures.rows[0].gstPercent, 5);
  assert.equal(figures.rows[0].lineTax, 32);
  assert.equal(figures.tax, 32);
  assert.equal(figures.cgst, 16);
  assert.equal(figures.sgst, 16);
  assert.equal(figures.total, 672);
});

test('invoice uses the billed coupon discount and post-discount taxable amount', function () {
  var order = orderFor([riceItem(3000, 1)], 'SAVE10');
  var figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.discount, 150);
  assert.equal(order.tax, 142.5);
  assert.equal(order.total, 2992.5);
  assert.equal(figures.rows[0].gstPercent, 5);
  assert.equal(figures.rows[0].lineTax, 142.5);
  assert.equal(figures.tax, 142.5);
  assert.equal(figures.discount, 150);
  assert.equal(figures.total, 2992.5);
});

test('orders retain the pricing breakdown calculated when they are created', function () {
  var items = [riceItem(3000, 1)];
  var totals = pricing.computeTotals(items, 'SAVE10');
  var db = { nextOrderId: 9001, orders: [] };
  var order = orders.add(db, {
    date: '01/01/2022',
    items: items,
    coupon: 'SAVE10',
    subtotal: totals.subtotal,
    discount: totals.discount,
    tax: totals.tax,
    total: totals.total,
    pricingSnapshot: totals
  });

  assert.deepEqual(order.pricingSnapshot, totals);
});

test('invoice keeps its original pricing snapshot when current tax and coupon settings change', function () {
  var order = orderFor([riceItem(3000, 1)], 'SAVE10');
  var oldRate = config.tax.hsnSlabs['1006'];
  var oldCouponActive = config.coupons.SAVE10.active;

  try {
    config.tax.hsnSlabs['1006'] = 18;
    config.coupons.SAVE10.active = false;

    var figures = invoice.computeInvoiceFigures(order);
    assert.equal(figures.rows[0].gstPercent, 5);
    assert.equal(figures.tax, 142.5);
    assert.equal(figures.discount, 150);
    assert.equal(figures.total, 2992.5);
  } finally {
    config.tax.hsnSlabs['1006'] = oldRate;
    config.coupons.SAVE10.active = oldCouponActive;
  }
});

test('GST reconciliation still detects disagreement between a pricing snapshot and ledger totals', function () {
  var order = orderFor([riceItem(3000, 1)], 'SAVE10');
  order.total = 3000;
  var result = reports.getGstReconciliation({ orders: [order] });

  assert.equal(result.mismatchCount, 1);
  assert.equal(result.totalDelta, 7.5);
  assert.equal(result.rows[0].invoiceTotal, 2992.5);
  assert.equal(result.rows[0].matched, false);
});

test('legacy orders use their recorded order-level totals', function () {
  var order = orderFor([riceItem(3000, 1)], 'SAVE10');
  delete order.pricingSnapshot;
  var oldCouponActive = config.coupons.SAVE10.active;

  try {
    config.coupons.SAVE10.active = false;

    var figures = invoice.computeInvoiceFigures(order);
    assert.equal(figures.tax, order.tax);
    assert.equal(figures.discount, order.discount);
    assert.equal(figures.total, order.total);
    assert.equal(figures.rows[0].gstPercent, null);
    assert.equal(figures.rows[0].lineTax, null);
    assert.match(invoice.render(order), /<td class="r">N\/A<\/td><td class="r">N\/A<\/td>/);
  } finally {
    config.coupons.SAVE10.active = oldCouponActive;
  }
});

test('GST reconciliation matches the billed totals and tax', function () {
  var order = orderFor([riceItem(3000, 1)], 'SAVE10');
  var result = reports.getGstReconciliation({ orders: [order] });

  assert.equal(result.totalChecked, 1);
  assert.equal(result.mismatchCount, 0);
  assert.equal(result.totalDelta, 0);
  assert.equal(result.rows[0].ledgerTax, 142.5);
  assert.equal(result.rows[0].invoiceTax, 142.5);
  assert.equal(result.rows[0].ledgerTotal, 2992.5);
  assert.equal(result.rows[0].invoiceTotal, 2992.5);
  assert.equal(result.rows[0].matched, true);
});

test('invoice render shows the billed total without a mismatch warning', function () {
  var order = orderFor([riceItem(640, 1)]);
  var html = invoice.render(order);

  assert.match(html, /5%/);
  assert.match(html, /₹32\.00/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹672\.00/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('CURRENT BEHAVIOUR: GST reconciliation excludes cancelled orders', function () {
  var order = orderFor([riceItem(640, 1)]);
  var cancelled = Object.assign({}, order, { id: 43, status: 'cancelled' });
  var result = reports.getGstReconciliation({ orders: [order, cancelled] });

  assert.equal(result.totalChecked, 1);
  assert.deepEqual(result.rows.map(function (row) { return row.orderId; }), [42]);
});
