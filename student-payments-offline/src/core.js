'use strict';
/**
 * Student payments core — pure JS, identical on host phone, client phones,
 * and Node tests. HOST phone is the single arbiter: ops applied serially,
 * deduplicated by UUID, receipt numbers issued centrally, balances derived
 * from charges minus active (non-voided) payments. Amounts are integers
 * in the local currency unit to avoid floating-point money errors.
 */
function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}
const ROLES = { manager: 'مدير', accountant: 'محاسب' };
const PERMISSIONS = {
  'student.create': ['manager', 'accountant'],
  'student.update': ['manager'],
  'charge.create': ['manager'],
  'payment.create': ['manager', 'accountant'],
  'payment.void': ['manager'],
};
const METHODS = { cash: 'نقدًا', transfer: 'تحويل', card: 'بطاقة' };

function emptyState() {
  return { students: {}, charges: {}, payments: {}, appliedOps: {}, seq: 0, receiptCounter: 0 };
}
const validAmount = (a) => Number.isInteger(a) && a > 0 && a <= 100000000;

class HostCore {
  constructor(state) { this.state = state || emptyState(); }
  snapshot() { return JSON.parse(JSON.stringify(this.state)); }

  apply(op) {
    const s = this.state;
    if (!op || !op.id || !op.type) return { status: 'rejected', reason: 'عملية غير صالحة' };
    if (s.appliedOps[op.id]) return { status: 'duplicate', seq: s.appliedOps[op.id] };
    const allowed = PERMISSIONS[op.type];
    if (!allowed) return { status: 'rejected', reason: 'نوع عملية غير معروف' };
    if (!allowed.includes(op.role)) return { status: 'rejected', reason: 'الدور لا يملك صلاحية هذه العملية' };
    const p = op.payload || {};

    switch (op.type) {
      case 'student.create': {
        const name = String(p.name || '').trim();
        if (!name || name.length > 80) return { status: 'rejected', reason: 'اسم طالب غير صالح' };
        const id = p.studentId || uuid();
        if (s.students[id]) return { status: 'duplicate', seq: s.students[id].seq };
        s.seq += 1;
        s.students[id] = { id, name, phone: String(p.phone || ''), className: String(p.className || ''),
          guardian: String(p.guardian || ''), seq: s.seq, createdAt: op.createdAt, createdBy: op.actorId };
        op.payload.studentId = id;
        s.appliedOps[op.id] = s.seq;
        return { status: 'applied', seq: s.seq };
      }
      case 'student.update': {
        const st = s.students[p.studentId];
        if (!st) return { status: 'rejected', reason: 'الطالب غير موجود' };
        for (const k of ['name', 'phone', 'className', 'guardian']) {
          if (p[k] != null) st[k] = String(p[k]).trim();
        }
        if (!st.name) return { status: 'rejected', reason: 'اسم طالب غير صالح' };
        break;
      }
      case 'charge.create': {
        if (!s.students[p.studentId]) return { status: 'rejected', reason: 'الطالب غير موجود' };
        if (!validAmount(p.amount)) return { status: 'rejected', reason: 'مبلغ رسوم غير صالح' };
        const title = String(p.title || '').trim();
        if (!title) return { status: 'rejected', reason: 'عنوان الرسوم مطلوب' };
        const id = p.chargeId || uuid();
        if (s.charges[id]) return { status: 'duplicate', seq: s.charges[id].seq };
        s.seq += 1;
        s.charges[id] = { id, studentId: p.studentId, title, amount: p.amount,
          dueDate: String(p.dueDate || ''), seq: s.seq, createdAt: op.createdAt, createdBy: op.actorId };
        op.payload.chargeId = id;
        s.appliedOps[op.id] = s.seq;
        return { status: 'applied', seq: s.seq };
      }
      case 'payment.create': {
        if (!s.students[p.studentId]) return { status: 'rejected', reason: 'الطالب غير موجود' };
        if (!validAmount(p.amount)) return { status: 'rejected', reason: 'مبلغ دفعة غير صالح' };
        if (!METHODS[p.method]) return { status: 'rejected', reason: 'طريقة دفع غير معروفة' };
        const id = p.paymentId || op.id;
        if (s.payments[id]) return { status: 'duplicate', seq: s.payments[id].seq };
        s.seq += 1; s.receiptCounter += 1;
        s.payments[id] = { id, studentId: p.studentId, amount: p.amount, method: p.method,
          note: String(p.note || ''), receiptNo: 'R-' + String(s.receiptCounter).padStart(4, '0'),
          seq: s.seq, createdAt: op.createdAt, createdBy: op.actorId, voided: false };
        op.payload.paymentId = id; op.payload.receiptNo = s.payments[id].receiptNo;
        s.appliedOps[op.id] = s.seq;
        return { status: 'applied', seq: s.seq, receiptNo: s.payments[id].receiptNo };
      }
      case 'payment.void': {
        const pay = s.payments[p.paymentId];
        if (!pay) return { status: 'rejected', reason: 'الدفعة غير موجودة' };
        if (pay.voided) return { status: 'rejected', reason: 'الدفعة ملغاة مسبقًا' };
        pay.voided = true; pay.voidReason = String(p.reason || ''); pay.voidedBy = op.actorId; pay.voidedAt = op.createdAt;
        break;
      }
    }
    s.seq += 1;
    s.appliedOps[op.id] = s.seq;
    return { status: 'applied', seq: s.seq };
  }

  studentTotals(studentId) {
    const charged = Object.values(this.state.charges).filter((c) => c.studentId === studentId)
      .reduce((a, c) => a + c.amount, 0);
    const paid = Object.values(this.state.payments).filter((p) => p.studentId === studentId && !p.voided)
      .reduce((a, p) => a + p.amount, 0);
    return { charged, paid, balance: charged - paid };
  }
  searchStudents(query) {
    const q = String(query || '').trim().toLowerCase();
    return Object.values(this.state.students)
      .filter((st) => !q || [st.name, st.phone, st.className, st.guardian].join(' ').toLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name, 'ar'));
  }
  /** period: 'YYYY-MM-DD' (day) or 'YYYY-MM' (month); matched on payment date. */
  report(period) {
    const pays = Object.values(this.state.payments)
      .filter((p) => !p.voided && String(p.createdAt).startsWith(period))
      .sort((a, b) => a.seq - b.seq);
    const byMethod = {};
    for (const p of pays) byMethod[p.method] = (byMethod[p.method] || 0) + p.amount;
    return { period, count: pays.length, total: pays.reduce((a, p) => a + p.amount, 0), byMethod, payments: pays };
  }
  outstanding() {
    return Object.values(this.state.students)
      .map((st) => ({ student: st, ...this.studentTotals(st.id) }))
      .filter((r) => r.balance > 0)
      .sort((a, b) => b.balance - a.balance);
  }
}

class OfflineQueue {
  constructor(saved) { this.pending = saved || []; }
  enqueue(op) { if (!this.pending.some((o) => o.id === op.id)) this.pending.push(op); return op; }
  ack(opId) { this.pending = this.pending.filter((o) => o.id !== opId); }
  list() { return [...this.pending]; }
}
function makeOp(type, role, actorId, payload) {
  return { id: uuid(), type, role, actorId, payload, createdAt: new Date().toISOString() };
}
module.exports = { HostCore, OfflineQueue, makeOp, emptyState, uuid, ROLES, PERMISSIONS, METHODS };
