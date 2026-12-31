'use strict';
/**
 * Core sync engine — pure JS, runs identically on host phone, client phones,
 * and in Node tests. The HOST phone is the single arbiter for stock:
 * operations are applied serially there, deduplicated by UUID, and a sale
 * that would drive stock below zero is rejected (last-box conflict).
 */
function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

const ROLES = { doctor: 'طبيب', pharmacist: 'صيدلي', cashier: 'كاشير', manager: 'مدير' };
const PERMISSIONS = {
  'prescription.create': ['doctor', 'manager'],
  'prescription.dispense': ['pharmacist', 'manager'],
  'sale.create': ['cashier', 'pharmacist', 'manager'],
  'stock.add': ['pharmacist', 'manager'],
  'stock.adjust': ['manager'],
};

function emptyState() {
  return { medicines: {}, prescriptions: {}, sales: {}, appliedOps: {}, seq: 0 };
}

class HostCore {
  constructor(state) { this.state = state || emptyState(); }
  snapshot() { return JSON.parse(JSON.stringify(this.state)); }

  /** Apply one operation serially. Returns {status:'applied'|'duplicate'|'rejected', reason?, seq} */
  apply(op) {
    const s = this.state;
    if (!op || !op.id || !op.type) return { status: 'rejected', reason: 'عملية غير صالحة' };
    if (s.appliedOps[op.id]) return { status: 'duplicate', seq: s.appliedOps[op.id] };
    const allowed = PERMISSIONS[op.type];
    if (!allowed) return { status: 'rejected', reason: 'نوع عملية غير معروف' };
    if (!allowed.includes(op.role)) return { status: 'rejected', reason: 'الدور لا يملك صلاحية هذه العملية' };

    const p = op.payload || {};
    switch (op.type) {
      case 'stock.add': {
        if (!p.name || !(p.qty > 0)) return { status: 'rejected', reason: 'بيانات دواء غير صالحة' };
        const id = p.medicineId || uuid();
        const m = s.medicines[id] || { id, name: p.name, price: p.price || 0, qty: 0, lowAt: p.lowAt ?? 5 };
        m.qty += p.qty; if (p.price != null) m.price = p.price; if (p.name) m.name = p.name;
        s.medicines[id] = m; op.payload.medicineId = id; break;
      }
      case 'stock.adjust': {
        const m = s.medicines[p.medicineId];
        if (!m || !Number.isInteger(p.qty) || p.qty < 0) return { status: 'rejected', reason: 'تعديل مخزون غير صالح' };
        m.qty = p.qty; break;
      }
      case 'prescription.create': {
        if (!p.patient || !Array.isArray(p.items) || !p.items.length)
          return { status: 'rejected', reason: 'روشتة ناقصة' };
        const id = p.prescriptionId || uuid();
        s.prescriptions[id] = { id, patient: p.patient, items: p.items, note: p.note || '',
          status: 'pending', createdBy: op.deviceId, createdAt: op.createdAt };
        op.payload.prescriptionId = id; break;
      }
      case 'prescription.dispense': {
        const rx = s.prescriptions[p.prescriptionId];
        if (!rx) return { status: 'rejected', reason: 'الروشتة غير موجودة' };
        if (rx.status === 'dispensed') return { status: 'rejected', reason: 'الروشتة صُرفت مسبقًا' };
        // Atomic stock check for every item before deducting any.
        for (const it of rx.items) {
          const m = s.medicines[it.medicineId];
          if (!m || m.qty < it.qty)
            return { status: 'rejected', reason: `كمية غير كافية: ${m ? m.name : it.medicineId}` };
        }
        for (const it of rx.items) s.medicines[it.medicineId].qty -= it.qty;
        rx.status = 'dispensed'; rx.dispensedBy = op.deviceId; rx.dispensedAt = op.createdAt;
        break;
      }
      case 'sale.create': {
        if (!Array.isArray(p.items) || !p.items.length) return { status: 'rejected', reason: 'بيع فارغ' };
        for (const it of p.items) {
          const m = s.medicines[it.medicineId];
          if (!m || !(it.qty > 0) || m.qty < it.qty)
            return { status: 'rejected', reason: `الكمية غير متوفرة: ${m ? m.name : it.medicineId}` };
        }
        let total = 0;
        for (const it of p.items) { const m = s.medicines[it.medicineId]; m.qty -= it.qty; total += m.price * it.qty; }
        const id = p.saleId || uuid();
        s.sales[id] = { id, items: p.items, total, createdBy: op.deviceId, createdAt: op.createdAt };
        op.payload.saleId = id; break;
      }
    }
    s.seq += 1;
    s.appliedOps[op.id] = s.seq;
    return { status: 'applied', seq: s.seq };
  }

  alerts() {
    return Object.values(this.state.medicines).filter((m) => m.qty <= m.lowAt)
      .map((m) => ({ medicineId: m.id, name: m.name, qty: m.qty }));
  }
}

/** Client-side offline queue: ops are kept until the host acknowledges them. */
class OfflineQueue {
  constructor(saved) { this.pending = saved || []; }
  enqueue(op) { if (!this.pending.some((o) => o.id === op.id)) this.pending.push(op); return op; }
  ack(opId) { this.pending = this.pending.filter((o) => o.id !== opId); }
  list() { return [...this.pending]; }
}

function makeOp(type, role, deviceId, payload) {
  return { id: uuid(), type, role, deviceId, payload, createdAt: new Date().toISOString() };
}

module.exports = { HostCore, OfflineQueue, makeOp, emptyState, uuid, ROLES, PERMISSIONS };
