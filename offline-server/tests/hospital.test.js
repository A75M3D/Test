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

  // صورة بروفايل المستشفى: قراءة عامة، تغيير للأدمن فقط، وبث لحظي
  r = await call('/api/hospital/branding');
  assert.strictEqual(r.body.ok, true);
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  r = await call('/api/hospital/branding', { method: 'PUT', body: JSON.stringify({ avatar: png }) }, doc.token);
  assert.strictEqual(r.status, 403, 'غير الأدمن غيّر صورة المستشفى');
  const brandEv = new Promise(res => sDoc.on('h:branding', res));
  r = await call('/api/hospital/branding', { method: 'PUT', body: JSON.stringify({ avatar: png }) }, adminToken);
  assert.strictEqual(r.body.ok, true, 'الأدمن لم يستطع تغيير صورة المستشفى');
  assert.strictEqual((await brandEv).avatar, png, 'بث صورة المستشفى لم يصل العميل الآخر');
  r = await call('/api/hospital/branding', { method: 'PUT', body: JSON.stringify({ avatar: 'not-an-image' }) }, adminToken);
  assert.strictEqual(r.status, 400, 'صورة غير صالحة قُبلت');

  // صورة بروفايل مستخدم: الأدمن يضيفها وتظهر في الدخول وتُبث لحظيًا
  const users = (await call('/api/hospital/users', {}, adminToken)).body.users;
  const doctorRow = users.find(u => u.username === 'doctor1');
  const profEv = new Promise(res => sDoc.on('h:profile', res));
  r = await call('/api/hospital/users/' + doctorRow.id, { method: 'PUT', body: JSON.stringify({ avatar: png }) }, adminToken);
  assert.strictEqual(r.body.user.avatar, png, 'صورة بروفايل المستخدم لم تُحفظ');
  const pev = await profEv;
  assert.strictEqual(pev.userId, doctorRow.id);
  assert.strictEqual(pev.avatar, png, 'بث صورة البروفايل لم يصل');
  r = await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ username: 'doctor1', password: 'doctor456' }) });
  assert.strictEqual(r.body.user.avatar, png, 'صورة البروفايل لا تظهر عند الدخول');

  // واجهة: أنيميشن دخول، زر إغلاق الشريط، طباعة فواتير، صوت مميز
  assert(page.includes('ecg') && page.includes('sideClose') && page.includes('printDoc') && page.includes('chime') && page.includes('renderDevices') && page.includes('copyJoin') && page.includes('ربط الأجهزة'), 'تحسينات الواجهة غير موجودة');

  // المراسلة: نص + ملف، بث لحظي للمستلم، حد الحجم، غير المسجل مرفوض
  const docRow = users.find(u => u.username === 'doctor1');
  const deskRow = users.find(u => u.username === 'desk1');
  const msgEv = new Promise(res => sDoc.on('h:message', m => { if (m.body === 'سلام يا دكتور') res(m); }));
  r = await call('/api/hospital/messages', { method: 'POST', body: JSON.stringify({
    toId: docRow.id, body: 'سلام يا دكتور',
    file: { name: 'تقرير.pdf', type: 'application/pdf', data: 'data:application/pdf;base64,JVBERi0xLjQ=' } }) }, desk.token);
  assert.strictEqual(r.body.ok, true, 'إرسال الرسالة فشل: ' + JSON.stringify(r.body));
  const gotMsg = await msgEv;
  assert.strictEqual(gotMsg.fileName, 'تقرير.pdf', 'الملف لم يصل مع الرسالة');
  r = await call('/api/hospital/messages?with=' + deskRow.id, {}, doc.token);
  assert(r.body.messages.some(m => m.body === 'سلام يا دكتور'), 'المحادثة لا تظهر للمستلم');
  r = await call('/api/hospital/messages', { method: 'POST', body: JSON.stringify({
    toId: docRow.id, file: { name: 'big.bin', type: 'application/octet-stream',
      data: 'data:application/octet-stream;base64,' + 'A'.repeat(6 * 1024 * 1024) } }) }, desk.token);
  assert.strictEqual(r.status, 413, 'ملف أكبر من الحد لم يُرفض');
  r = await call('/api/hospital/messages/users');
  assert.strictEqual(r.status, 401, 'مراسلة دون دخول قُبلت');
  assert(page.includes('renderMessages') && page.includes('printGeneric'), 'واجهة المراسلة/طباعة المستندات غير موجودة');

  // بروفايل أي مستخدم بنفسه: اسم وتخصص وواتساب ومكالمات وصورة، وبث لحظي وظهور في المراسلة
  const selfProfEv = new Promise(res => sDesk.on('h:profile', p => { if (p.userId === docRow.id && p.specialty === 'باطنية') res(p); }));
  r = await call('/api/hospital/me/profile', { method: 'PUT', body: JSON.stringify({
    name: 'د. اختبار محدث', specialty: 'باطنية', whatsapp: '+249 912 345 678', callPhone: '0912345678', avatar: png }) }, doc.token);
  assert.strictEqual(r.body.ok, true, 'تحديث بروفايل المستخدم بنفسه فشل: ' + JSON.stringify(r.body));
  assert.strictEqual(r.body.user.whatsapp, '+249912345678');
  assert.strictEqual(r.body.user.callPhone, '0912345678');
  const spev = await selfProfEv;
  assert.strictEqual(spev.name, 'د. اختبار محدث', 'بث البروفايل لم يصل العميل الآخر');
  r = await call('/api/hospital/messages/users', {}, desk.token);
  const docInChat = r.body.users.find(u => u.id === docRow.id);
  assert(docInChat && docInChat.specialty === 'باطنية' && docInChat.whatsapp === '+249912345678' && docInChat.callPhone === '0912345678' && docInChat.avatar === png,
    'بيانات البروفايل لا تظهر في المراسلة');
  r = await call('/api/hospital/me/profile', { method: 'PUT', body: JSON.stringify({ whatsapp: 'abc' }) }, doc.token);
  assert.strictEqual(r.status, 400, 'رقم واتساب غير صحيح قُبل');
  r = await call('/api/hospital/me/profile', { method: 'PUT', body: JSON.stringify({ name: 'x' }) });
  assert.strictEqual(r.status, 401, 'بروفايل دون دخول قُبل');
  assert(page.includes('renderProfile') && page.includes('contactBtns') && page.includes('wa.me') && page.includes('رقم واتساب') && page.includes('رقم المكالمات'),
    'واجهة البروفايل وأزرار التواصل غير موجودة');

  sDoc.disconnect(); sDesk.disconnect();
  console.log('✅ كل اختبارات مستشفى الزهراء نجحت: دخول، مستخدمون، صلاحيات، مزامنة، منع تكرار، صور بروفايل وبثها، بروفايل ذاتي وتخصص وأرقام تواصل');
  server.close();
  process.exit(0);
}
main().catch(e => { console.error('❌', e); process.exit(1); });
