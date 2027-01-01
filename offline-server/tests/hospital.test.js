'use strict';
/* اختبار مستشفى الزهراء: دخول الأدمن، إضافة مستخدم، صلاحيات،
   ومزامنة لحظية بين عميلين Socket.IO. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const { io: ioClient } = require('socket.io-client');

process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zahraa-')), 'test.db');
const { server } = require('../server.js');

async function main() {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, opts = {}, token) => {
    const res = await fetch(base + p, { ...opts, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) } });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  // الواجهة تُخدم
  const page = await (await fetch(base + '/hospital.html')).text();
  assert(page.includes('مستشفى الزهراء') && page.includes('تسجيل الدخول'), 'واجهة المستشفى لا تُخدم');

  // كلمة مرور خاطئة تُرفض
  let r = await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'wrong' }) });
  assert.strictEqual(r.status, 401);

  // دخول الأدمن الأول
  r = await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'Zahraa@2027' }) });
  assert.strictEqual(r.body.ok, true, 'دخول الأدمن فشل');
  const adminToken = r.body.token;
  assert.strictEqual(r.body.user.role, 'admin');

  assert.strictEqual(r.body.user.mustChange, true, 'إجبار تغيير كلمة المرور غير مفعّل');
  // قبل التغيير: إدارة المستخدمين محظورة خادميًا
  r = await call('/api/hospital/users', {}, adminToken);
  assert.strictEqual(r.status, 403);
  r = await call('/api/hospital/change-password', { method: 'POST', body: JSON.stringify({ current: 'Zahraa@2027', next: 'AdminNew@2027' }) }, adminToken);
  assert.strictEqual(r.body.ok, true, 'تغيير كلمة المرور فشل');

  // دون دخول لا وصول
  r = await call('/api/hospital/state');
  assert.strictEqual(r.status, 401);

  // الأدمن يضيف طبيبًا واستقبالًا
  r = await call('/api/hospital/users', { method: 'POST', body: JSON.stringify({ username: 'doctor1', name: 'د. اختبار', role: 'doctor', password: 'doctor123' }) }, adminToken);
  assert.strictEqual(r.body.ok, true, 'إضافة طبيب فشلت: ' + JSON.stringify(r.body));
  r = await call('/api/hospital/users', { method: 'POST', body: JSON.stringify({ username: 'desk1', name: 'موظف استقبال', role: 'reception', password: 'desk1234' }) }, adminToken);
  assert.strictEqual(r.body.ok, true);

  // تكرار اسم المستخدم يُرفض
  r = await call('/api/hospital/users', { method: 'POST', body: JSON.stringify({ username: 'doctor1', name: 'مكرر', role: 'nurse', password: 'nurse123' }) }, adminToken);
  assert.strictEqual(r.status, 409);

  // دخول الطبيب والاستقبال
  const doc = (await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ username: 'doctor1', password: 'doctor123' }) })).body;
  const desk = (await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ username: 'desk1', password: 'desk1234' }) })).body;
  assert(doc.token && desk.token);
  await call('/api/hospital/change-password', { method: 'POST', body: JSON.stringify({ current: 'doctor123', next: 'doctor456' }) }, doc.token);
  await call('/api/hospital/change-password', { method: 'POST', body: JSON.stringify({ current: 'desk1234', next: 'desk5678' }) }, desk.token);

  // غير الأدمن لا يدير المستخدمين
  r = await call('/api/hospital/users', {}, doc.token);
  assert.strictEqual(r.status, 403);

  // عميلان متصلان: الاستقبال يضيف مريضًا فيصل الطبيب لحظيًا
  const sDoc = ioClient(base + '/hospital', { auth: { token: doc.token }, transports: ['polling'] });
  const sDesk = ioClient(base + '/hospital', { auth: { token: desk.token }, transports: ['polling'] });
  await Promise.all([sDoc, sDesk].map(s => new Promise((res, rej) => { s.on('connect', res); s.on('connect_error', rej); })));
  const started = Date.now();
  const received = new Promise(res => sDoc.on('h:changed', ev => { if (ev.collection === 'patients') res(ev); }));
  const ack = await new Promise(res => sDesk.emit('h:op',
    { opId: randomUUID(), collection: 'patients', action: 'upsert', item: { id: 'pat-test', name: 'مريض المزامنة', age: 40 } }, res));
  assert.strictEqual(ack.ok, true, 'إضافة المريض رُفضت');
  const ev = await received;
  const ms = Date.now() - started;
  assert.strictEqual(ev.item.name, 'مريض المزامنة');
  console.log(`✅ مزامنة لحظية بين عميلين في ${ms}ms`);

  // صلاحيات: الاستقبال لا يكتب في الفواتير، الطبيب يكتب وصفة
  r = await call('/api/hospital/op', { method: 'POST', body: JSON.stringify({ opId: randomUUID(), collection: 'invoices', action: 'upsert', item: { id: 'inv-x', patientName: 'س', amount: 100 } }) }, desk.token);
  assert.strictEqual(r.body.ok, false, 'الاستقبال كتب في الفواتير رغم الصلاحيات');
  r = await call('/api/hospital/op', { method: 'POST', body: JSON.stringify({ opId: randomUUID(), collection: 'prescriptions', action: 'upsert', item: { id: 'rx-1', patientName: 'مريض المزامنة', medicine: 'باراسيتامول', status: 'جديدة' } }) }, doc.token);
  assert.strictEqual(r.body.ok, true, 'وصفة الطبيب رُفضت');

  // منع تكرار العملية
  const op = { opId: randomUUID(), collection: 'patients', action: 'upsert', item: { id: 'pat-dup', name: 'مكرر' } };
  await call('/api/hospital/op', { method: 'POST', body: JSON.stringify(op) }, adminToken);
  r = await call('/api/hospital/op', { method: 'POST', body: JSON.stringify(op) }, adminToken);
  assert.strictEqual(r.body.duplicate, true);

  // الحالة المركزية فيها كل شيء + بيانات البداية
  r = await call('/api/hospital/state', {}, adminToken);
  assert(r.body.state.patients.some(p => p.id === 'pat-test'));
  assert(r.body.state.departments.length >= 6 && r.body.state.medicines.length >= 4);

  sDoc.disconnect(); sDesk.disconnect();
  console.log('✅ كل اختبارات مستشفى الزهراء نجحت: دخول، مستخدمون، صلاحيات، مزامنة، منع تكرار');
  server.close();
  process.exit(0);
}
main().catch(e => { console.error('❌', e); process.exit(1); });
