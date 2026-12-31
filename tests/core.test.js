'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { HostCore, OfflineQueue, makeOp } = require('../src/core');

function seeded() {
  const h = new HostCore();
  h.apply(makeOp('stock.add', 'manager', 'host', { medicineId: 'med1', name: 'باراسيتامول', qty: 1, price: 500 }));
  h.apply(makeOp('stock.add', 'manager', 'host', { medicineId: 'med2', name: 'أموكسيسيلين', qty: 10, price: 1500 }));
  return h;
}

test('last-box conflict: two phones sell the final unit, only one wins', () => {
  const h = seeded();
  const a = h.apply(makeOp('sale.create', 'cashier', 'phone-2', { items: [{ medicineId: 'med1', qty: 1 }] }));
  const b = h.apply(makeOp('sale.create', 'cashier', 'phone-3', { items: [{ medicineId: 'med1', qty: 1 }] }));
  assert.equal(a.status, 'applied');
  assert.equal(b.status, 'rejected');
  assert.equal(h.state.medicines.med1.qty, 0);
});

test('duplicate operation (resent after reconnect) is applied once only', () => {
  const h = seeded();
  const op = makeOp('sale.create', 'cashier', 'phone-2', { items: [{ medicineId: 'med2', qty: 2 }] });
  assert.equal(h.apply(op).status, 'applied');
  assert.equal(h.apply(op).status, 'duplicate');
  assert.equal(h.state.medicines.med2.qty, 8);
});

test('prescription flow: doctor creates, pharmacist dispenses, stock deducted once', () => {
  const h = seeded();
  const rx = makeOp('prescription.create', 'doctor', 'phone-1',
    { prescriptionId: 'rx1', patient: 'محمد', items: [{ medicineId: 'med2', qty: 3 }] });
  assert.equal(h.apply(rx).status, 'applied');
  assert.equal(h.state.prescriptions.rx1.status, 'pending');
  assert.equal(h.apply(makeOp('prescription.dispense', 'pharmacist', 'phone-2', { prescriptionId: 'rx1' })).status, 'applied');
  assert.equal(h.state.medicines.med2.qty, 7);
  assert.equal(h.apply(makeOp('prescription.dispense', 'pharmacist', 'phone-3', { prescriptionId: 'rx1' })).status, 'rejected');
  assert.equal(h.state.medicines.med2.qty, 7);
});

test('role permissions are enforced centrally', () => {
  const h = seeded();
  assert.equal(h.apply(makeOp('prescription.create', 'cashier', 'p', { patient: 'x', items: [{ medicineId: 'med2', qty: 1 }] })).status, 'rejected');
  assert.equal(h.apply(makeOp('stock.adjust', 'pharmacist', 'p', { medicineId: 'med2', qty: 99 })).status, 'rejected');
});

test('offline queue keeps ops until ack, dedupes enqueue', () => {
  const q = new OfflineQueue();
  const op = makeOp('sale.create', 'cashier', 'phone-3', { items: [{ medicineId: 'med2', qty: 1 }] });
  q.enqueue(op); q.enqueue(op);
  assert.equal(q.list().length, 1);
  q.ack(op.id);
  assert.equal(q.list().length, 0);
});

test('offline phone reconnects: queued ops sync in order, conflict surfaces', () => {
  const h = seeded();
  const q = new OfflineQueue();
  q.enqueue(makeOp('sale.create', 'cashier', 'phone-3', { items: [{ medicineId: 'med1', qty: 1 }] }));
  // Meanwhile phone-2 (online) sells the last box first.
  h.apply(makeOp('sale.create', 'cashier', 'phone-2', { items: [{ medicineId: 'med1', qty: 1 }] }));
  const results = q.list().map((op) => h.apply(op).status);
  assert.deepEqual(results, ['rejected']);
  assert.equal(h.state.medicines.med1.qty, 0);
});

test('low-stock alerts', () => {
  const h = seeded();
  assert.ok(h.alerts().some((a) => a.medicineId === 'med1'));
});
