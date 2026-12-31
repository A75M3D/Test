'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { HostCore, OfflineQueue, makeOp } = require('../src/core');

function seeded() {
  const h = new HostCore();
  h.apply(makeOp('student.create', 'manager', 'host', { studentId: 'st1', name: 'محمد أحمد', phone: '0912345678', className: 'الصف الثالث', guardian: 'أحمد' }));
  h.apply(makeOp('student.create', 'accountant', 'phone2', { studentId: 'st2', name: 'سارة علي', className: 'الصف الثاني' }));
  h.apply(makeOp('charge.create', 'manager', 'host', { chargeId: 'ch1', studentId: 'st1', title: 'رسوم الفصل الأول', amount: 100000 }));
  return h;
}
const pay = (amt, extra = {}) => makeOp('payment.create', 'accountant', 'phone2',
  { studentId: 'st1', amount: amt, method: 'cash', ...extra });

test('partial then full payment clears balance, receipts sequential', () => {
  const h = seeded();
  const a = h.apply(pay(40000)); const b = h.apply(pay(60000));
  assert.equal(a.receiptNo, 'R-0001'); assert.equal(b.receiptNo, 'R-0002');
  assert.deepEqual(h.studentTotals('st1'), { charged: 100000, paid: 100000, balance: 0 });
});

test('duplicate payment resend never double-charges', () => {
  const h = seeded(); const op = pay(40000);
  assert.equal(h.apply(op).status, 'applied');
  assert.equal(h.apply(op).status, 'duplicate');
  assert.equal(h.studentTotals('st1').paid, 40000);
  assert.equal(Object.keys(h.state.payments).length, 1);
});

test('offline queue syncs in order after reconnect', () => {
  const h = seeded(); const q = new OfflineQueue();
  q.enqueue(pay(10000)); q.enqueue(pay(15000));
  assert.equal(h.studentTotals('st1').paid, 0);
  for (const op of q.list()) { assert.equal(h.apply(op).status, 'applied'); q.ack(op.id); }
  assert.equal(h.studentTotals('st1').balance, 75000);
});

test('permissions: accountant cannot add charges or void', () => {
  const h = seeded();
  assert.equal(h.apply(makeOp('charge.create', 'accountant', 'p', { studentId: 'st1', title: 'x', amount: 1 })).status, 'rejected');
  const op = pay(5000); h.apply(op);
  assert.equal(h.apply(makeOp('payment.void', 'accountant', 'p', { paymentId: op.id })).status, 'rejected');
  assert.equal(h.apply(makeOp('payment.void', 'manager', 'host', { paymentId: op.id, reason: 'خطأ' })).status, 'applied');
  assert.equal(h.studentTotals('st1').paid, 0);
  assert.equal(h.apply(makeOp('payment.void', 'manager', 'host', { paymentId: op.id })).status, 'rejected');
});

test('overpayment shows credit (negative balance), invalid amounts rejected', () => {
  const h = seeded(); h.apply(pay(120000));
  assert.equal(h.studentTotals('st1').balance, -20000);
  assert.equal(h.apply(pay(0)).status, 'rejected');
  assert.equal(h.apply(pay(10.5)).status, 'rejected');
  assert.equal(h.apply(pay(-5)).status, 'rejected');
  assert.equal(h.apply(makeOp('payment.create', 'accountant', 'p', { studentId: 'ghost', amount: 5, method: 'cash' })).status, 'rejected');
});

test('daily and monthly reports exclude voided', () => {
  const h = seeded();
  const today = new Date().toISOString().slice(0, 10);
  const a = pay(30000); h.apply(a);
  h.apply(makeOp('payment.create', 'manager', 'host', { studentId: 'st1', amount: 20000, method: 'transfer' }));
  const v = pay(9999); h.apply(v);
  h.apply(makeOp('payment.void', 'manager', 'host', { paymentId: v.id }));
  const day = h.report(today); const month = h.report(today.slice(0, 7));
  assert.equal(day.total, 50000); assert.equal(day.count, 2);
  assert.equal(day.byMethod.cash, 30000); assert.equal(day.byMethod.transfer, 20000);
  assert.equal(month.total, 50000);
});

test('search and outstanding list', () => {
  const h = seeded(); h.apply(pay(25000));
  assert.equal(h.searchStudents('محمد').length, 1);
  assert.equal(h.searchStudents('الثاني').length, 1);
  const out = h.outstanding();
  assert.equal(out.length, 1); assert.equal(out[0].balance, 75000);
});
