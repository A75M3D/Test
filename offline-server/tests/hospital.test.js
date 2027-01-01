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
process.env.HOSPITAL_ADMIN_PASSWORD = 'Zahraa@2027'; // للاختبار فقط — الإنتاج يولّد كلمة عشوائية تُطبع في الكونسول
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
  // الأرقام ثابتة بالإنجليزية 123 في جميع اللغات والطباعة
  assert(page.includes("toLocaleString('en-US')") && !page.includes("'ar-EG'") && page.includes('ar-EG-u-nu-latn') && page.includes('enDigits'), 'الأرقام ليست ثابتة بالإنجليزية');
  assert.strictEqual((1234567).toLocaleString('en-US'), '1,234,567');

  // كلمة مرور خاطئة تُرفض
  let r = await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'admin@alzahraa.local', password: 'wrong' }) });
  assert.strictEqual(r.status, 401);

  // دخول الأدمن الأول
  r = await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'admin@alzahraa.local', password: 'Zahraa@2027' }) });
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
  r = await call('/api/hospital/users', { method: 'POST', body: JSON.stringify({ email: 'doctor1@test.local', name: 'د. اختبار', role: 'doctor', password: 'doctor123' }) }, adminToken);
  assert.strictEqual(r.body.ok, true, 'إضافة طبيب فشلت: ' + JSON.stringify(r.body));
  r = await call('/api/hospital/users', { method: 'POST', body: JSON.stringify({ email: 'desk1@test.local', name: 'موظف استقبال', role: 'reception', password: 'desk1234' }) }, adminToken);
  assert.strictEqual(r.body.ok, true);

  // تكرار اسم المستخدم يُرفض
  r = await call('/api/hospital/users', { method: 'POST', body: JSON.stringify({ email: 'doctor1@test.local', name: 'مكرر', role: 'nurse', password: 'nurse123' }) }, adminToken);
  assert.strictEqual(r.status, 409);

  // دخول الطبيب والاستقبال
  const doc = (await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'doctor1@test.local', password: 'doctor123' }) })).body;
  const desk = (await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'desk1@test.local', password: 'desk1234' }) })).body;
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
  const doctorRow = users.find(u => u.email === 'doctor1@test.local');
  const profEv = new Promise(res => sDoc.on('h:profile', res));
  r = await call('/api/hospital/users/' + doctorRow.id, { method: 'PUT', body: JSON.stringify({ avatar: png }) }, adminToken);
  assert.strictEqual(r.body.user.avatar, png, 'صورة بروفايل المستخدم لم تُحفظ');
  const pev = await profEv;
  assert.strictEqual(pev.userId, doctorRow.id);
  assert.strictEqual(pev.avatar, png, 'بث صورة البروفايل لم يصل');
  r = await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'doctor1@test.local', password: 'doctor456' }) });
  assert.strictEqual(r.body.user.avatar, png, 'صورة البروفايل لا تظهر عند الدخول');

  // واجهة: أنيميشن دخول، زر إغلاق الشريط، طباعة فواتير، صوت مميز
  assert(page.includes('ecg') && page.includes('sideClose') && page.includes('printDoc') && page.includes('chime') && page.includes('renderDevices') && page.includes('copyJoin') && page.includes('ربط الأجهزة'), 'تحسينات الواجهة غير موجودة');

  // المراسلة: نص + ملف، بث لحظي للمستلم، دون حد حجم، غير المسجل مرفوض
  const docRow = users.find(u => u.email === 'doctor1@test.local');
  const deskRow = users.find(u => u.email === 'desk1@test.local');
  const msgEv = new Promise(res => sDoc.on('h:message', m => { if (m.body === 'سلام يا دكتور') res(m); }));
  r = await call('/api/hospital/messages', { method: 'POST', body: JSON.stringify({
    toId: docRow.id, body: 'سلام يا دكتور',
    file: { name: 'تقرير.pdf', type: 'application/pdf', data: 'data:application/pdf;base64,JVBERi0xLjQ=' } }) }, desk.token);
  assert.strictEqual(r.body.ok, true, 'إرسال الرسالة فشل: ' + JSON.stringify(r.body));
  const gotMsg = await msgEv;
  assert.strictEqual(gotMsg.fileName, 'تقرير.pdf', 'الملف لم يصل مع الرسالة');
  r = await call('/api/hospital/messages?with=' + deskRow.id, {}, doc.token);
  assert(r.body.messages.some(m => m.body === 'سلام يا دكتور'), 'المحادثة لا تظهر للمستلم');
  // دون أي حد للحجم: مستخدم غير أدمن (الاستقبال) يرسل صورة وفيديو وملفًا أكبر من 4MB متقطعًا
  const sendChunked = async (token, toId, name, type, buf, body) => {
    const CHUNK = 384 * 1024, total = Math.max(1, Math.ceil(buf.length / CHUNK));
    let rr = await call('/api/hospital/messages/upload/start', { method: 'POST', body: JSON.stringify(
      { toId, body: body || '', fileName: name, fileType: type, fileSize: buf.length, totalChunks: total }) }, token);
    assert.strictEqual(rr.body.ok, true, 'بدء الإرسال المتقطع فشل: ' + JSON.stringify(rr.body));
    const uploadId = rr.body.uploadId;
    for (let i = 0; i < total; i++) {
      rr = await call('/api/hospital/messages/upload/chunk', { method: 'POST', body: JSON.stringify(
        { uploadId, index: i, data: buf.subarray(i * CHUNK, (i + 1) * CHUNK).toString('base64') }) }, token);
      assert.strictEqual(rr.body.ok, true, 'قطعة ملف رُفضت: ' + JSON.stringify(rr.body));
    }
    rr = await call('/api/hospital/messages/upload/complete', { method: 'POST', body: JSON.stringify({ uploadId }) }, token);
    assert.strictEqual(rr.body.ok, true, 'إتمام الإرسال المتقطع فشل: ' + JSON.stringify(rr.body));
    return rr.body.message;
  };
  // مكالمة صوتية عبر الشبكة: إشارة WebRTC تمر بين عميلين، وغير المتصل يُرفض
  const offerEv = new Promise(res => sDoc.on('h:call-offer', res));
  let callAck = await new Promise(res => sDesk.emit('h:call-offer',
    { to: docRow.id, sdp: { type: 'offer', sdp: 'v=0 test-offer' } }, res));
  assert.strictEqual(callAck.ok, true, 'إشارة المكالمة رُفضت: ' + JSON.stringify(callAck));
  const offerGot = await offerEv;
  assert.strictEqual(offerGot.from, deskRow.id); assert.strictEqual(offerGot.sdp.sdp, 'v=0 test-offer');
  const answerEv = new Promise(res => sDesk.on('h:call-answer', res));
  callAck = await new Promise(res => sDoc.emit('h:call-answer',
    { to: deskRow.id, sdp: { type: 'answer', sdp: 'v=0 test-answer' } }, res));
  assert.strictEqual(callAck.ok, true);
  assert.strictEqual((await answerEv).sdp.sdp, 'v=0 test-answer');
  const iceEv = new Promise(res => sDoc.on('h:call-ice', res));
  await new Promise(res => sDesk.emit('h:call-ice', { to: docRow.id, candidate: { candidate: 'candidate:1 udp host' } }, res));
  assert.strictEqual((await iceEv).candidate.candidate, 'candidate:1 udp host');
  callAck = await new Promise(res => sDesk.emit('h:call-offer', { to: 'no-such-user', sdp: { type: 'offer', sdp: 'x' } }, res));
  assert.strictEqual(callAck.ok, false, 'مكالمة لمستخدم وهمي قُبلت');
  assert(page.includes('startCall') && page.includes('RTCPeerConnection') && page.includes('call-btn'),
    'زر/منطق المكالمة الصوتية غير موجود في الواجهة');
  console.log('✅ مكالمات صوتية: إشارة WebRTC بين عميلين عبر السيرفر المحلي (offer/answer/ICE)');

  const bigImg = Buffer.alloc(5 * 1024 * 1024 + 123, 7); // صورة أكبر من الحد القديم 4MB
  const imgEv = new Promise(res => sDoc.on('h:message', m => { if (m.fileName === 'صورة-كبيرة.jpg') res(m); }));
  const imgMsg = await sendChunked(desk.token, docRow.id, 'صورة-كبيرة.jpg', 'image/jpeg', bigImg, 'صورة من الاستقبال');
  assert.strictEqual(imgMsg.hasFile, true);
  assert.strictEqual(imgMsg.fileSize, bigImg.length);
  assert(!imgMsg.fileData, 'الملف الكبير لا يجب أن يُبث داخل الرسالة');
  const imgGot = await imgEv;
  assert.strictEqual(imgGot.fileName, 'صورة-كبيرة.jpg', 'إشعار الصورة لم يصل الطبيب لحظيًا');
  const dl = await fetch(base + '/api/hospital/messages/' + imgMsg.id + '/file',
    { headers: { Authorization: 'Bearer ' + doc.token } });
  assert.strictEqual(dl.status, 200, 'تنزيل الصورة للمستلم فشل');
  assert(Buffer.from(await dl.arrayBuffer()).equals(bigImg), 'الصورة المنزلة لا تطابق المرسلة');
  const vidBuf = Buffer.alloc(6 * 1024 * 1024 + 45, 9); // فيديو أكبر من الحد القديم
  const vidMsg = await sendChunked(desk.token, docRow.id, 'فيديو.mp4', 'video/mp4', vidBuf);
  const dlVid = await fetch(base + '/api/hospital/messages/' + vidMsg.id + '/file',
    { headers: { Authorization: 'Bearer ' + doc.token } });
  assert(Buffer.from(await dlVid.arrayBuffer()).equals(vidBuf), 'الفيديو المنزل لا يطابق المرسل');
  const fileMsg = await sendChunked(doc.token, deskRow.id, 'ملف-كبير.zip', 'application/zip',
    Buffer.alloc(5 * 1024 * 1024, 3));
  assert.strictEqual(fileMsg.hasFile, true, 'ملف الطبيب الكبير لم يُرسل');
  // طرف ثالث لا ينزّل ملف محادثة غيره، والمحادثة لا تحمل بيانات الملفات
  const dlThird = await fetch(base + '/api/hospital/messages/' + imgMsg.id + '/file',
    { headers: { Authorization: 'Bearer ' + adminToken } });
  assert.strictEqual(dlThird.status, 404, 'طرف ثالث نزّل ملف محادثة غيره');
  r = await call('/api/hospital/messages?with=' + deskRow.id, {}, doc.token);
  assert(r.body.messages.every(m => !m.fileData), 'المحادثة تحمل بيانات ملفات ضخمة');
  assert(r.body.messages.some(m => m.fileName === 'فيديو.mp4' && m.hasFile), 'الفيديو لا يظهر في المحادثة');
  console.log('✅ مراسلة دون حد حجم: صورة وفيديو وملف >4MB من غير أدمن، تنزيل مطابق');
  r = await call('/api/hospital/messages/users');
  assert.strictEqual(r.status, 401, 'مراسلة دون دخول قُبلت');
  assert(page.includes('renderMessages') && page.includes('printGeneric'), 'واجهة المراسلة/طباعة المستندات غير موجودة');
  assert(page.includes('micBtn') && page.includes('MediaRecorder') && page.includes('toggleVoice') && page.includes('upzone') && page.includes('user-card'),
    'الريكورد الصوتي/الرفع الحديث/بطاقات المستخدمين غير موجودة في الواجهة');
  r = await call('/api/hospital/messages/users', {}, doc.token);
  const deskLast = r.body.users.find(u => u.id === deskRow.id);
  assert(deskLast && deskLast.lastMsg && deskLast.lastMsg.createdAt, 'معاينة آخر رسالة غير موجودة في قائمة المحادثات');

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

  // إنشاء حساب ذاتي: معلّق، لا دخول قبل موافقة الأدمن، إشعار لحظي للأدمن، والأدمن يحدد الدور
  const sAdmin = ioClient(base + '/hospital', { auth: { token: adminToken }, transports: ['polling'] });
  await new Promise((res, rej) => { sAdmin.on('connect', res); sAdmin.on('connect_error', rej); });
  const regEv = new Promise(res => sAdmin.on('h:registration', ev => { if (ev.user.email === 'nurse1@test.local') res(ev); }));
  r = await call('/api/hospital/register', { method: 'POST', body: JSON.stringify({
    email: 'nurse1@test.local', name: 'ممرضة اختبار', role: 'nurse', password: 'nurse123',
    specialty: 'تمريض طوارئ', whatsapp: '+249912345678' }) });
  assert.strictEqual(r.body.ok, true, 'إنشاء الحساب الذاتي فشل: ' + JSON.stringify(r.body));
  assert.strictEqual(r.body.pending, true);
  const rev = await regEv;
  assert(rev.pendingCount >= 1 && rev.user.status === 'pending', 'إشعار طلب الانضمام لم يصل الأدمن');
  r = await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'nurse1@test.local', password: 'nurse123' }) });
  assert.strictEqual(r.status, 403, 'المعلّق دخل قبل الموافقة');
  assert.strictEqual(r.body.pending, true);
  r = await call('/api/hospital/register', { method: 'POST', body: JSON.stringify({
    email: 'nurse1@test.local', name: 'مكررة', role: 'nurse', password: 'nurse123' }) });
  assert.strictEqual(r.status, 409, 'طلب مكرر قُبل');
  const nurseRow = (await call('/api/hospital/users', {}, adminToken)).body.users.find(u => u.email === 'nurse1@test.local');
  assert.strictEqual(nurseRow.status, 'pending');
  r = await call('/api/hospital/users/' + nurseRow.id + '/approve', { method: 'POST', body: JSON.stringify({ role: 'lab' }) }, doc.token);
  assert.strictEqual(r.status, 403, 'غير الأدمن وافق على طلب');
  r = await call('/api/hospital/users/' + nurseRow.id + '/approve', { method: 'POST', body: JSON.stringify({ role: 'lab' }) }, adminToken);
  assert.strictEqual(r.body.ok, true, 'موافقة الأدمن فشلت');
  assert.strictEqual(r.body.user.role, 'lab', 'الأدمن لم يحدد الدور عند الموافقة');
  const nurse = (await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'nurse1@test.local', password: 'nurse123' }) })).body;
  assert(nurse.token && nurse.user.role === 'lab' && !nurse.user.mustChange, 'الدخول بعد الموافقة فشل');
  r = await call('/api/hospital/op', { method: 'POST', body: JSON.stringify({ opId: randomUUID(), collection: 'labOrders', action: 'upsert', item: { id: 'lab-reg', patientName: 'س', test: 'CBC' } }) }, nurse.token);
  assert.strictEqual(r.body.ok, true, 'صلاحية الدور المعتمد لا تعمل');
  r = await call('/api/hospital/op', { method: 'POST', body: JSON.stringify({ opId: randomUUID(), collection: 'invoices', action: 'upsert', item: { id: 'inv-reg', amount: 10 } }) }, nurse.token);
  assert.strictEqual(r.body.ok, false, 'كتب خارج صلاحيات دوره');

  // الرفض: لا دخول، ويقدر يعيد الطلب من جديد
  r = await call('/api/hospital/register', { method: 'POST', body: JSON.stringify({
    email: 'rej1@test.local', name: 'طلب مرفوض', role: 'reception', password: 'rej12345' }) });
  assert.strictEqual(r.body.ok, true);
  const rejRow = (await call('/api/hospital/users', {}, adminToken)).body.users.find(u => u.email === 'rej1@test.local');
  r = await call('/api/hospital/users/' + rejRow.id + '/reject', { method: 'POST', body: '{}' }, adminToken);
  assert.strictEqual(r.body.ok, true, 'رفض الطلب فشل');
  r = await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'rej1@test.local', password: 'rej12345' }) });
  assert.strictEqual(r.status, 403, 'المرفوض دخل');
  assert.strictEqual(r.body.rejected, true);
  r = await call('/api/hospital/register', { method: 'POST', body: JSON.stringify({
    email: 'rej1@test.local', name: 'طلب مرفوض', role: 'accountant', password: 'rej99999' }) });
  assert.strictEqual(r.body.ok, true, 'إعادة الطلب بعد الرفض فشلت');
  r = await call('/api/hospital/users/' + rejRow.id + '/approve', { method: 'POST', body: JSON.stringify({ role: 'accountant' }) }, adminToken);
  assert.strictEqual(r.body.ok, true);
  r = await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'rej1@test.local', password: 'rej99999' }) });
  assert.strictEqual(r.body.ok, true, 'الدخول بعد إعادة الطلب والموافقة فشل');
  assert(!page.includes('مول المدينة'), 'كلمة مول المدينة ما زالت في واجهة المستشفى');
  assert(page.includes('registerForm') && page.includes('إنشاء حساب جديد') && page.includes('approveUser') && page.includes('h:registration'),
    'واجهة إنشاء الحساب والموافقة غير موجودة');
  // دور مسموم من التسجيل الذاتي لا يُخزَّن ولا يُسقط السيرفر ولا يُرقّي لأدمن
  r = await call('/api/hospital/register', { method: 'POST', body: JSON.stringify({
    email: 'evil1@test.local', name: 'مهاجم', role: '__proto__', password: 'evil1234' }) });
  assert.strictEqual(r.body.ok, true);
  const evilRow = (await call('/api/hospital/users', {}, adminToken)).body.users.find(u => u.email === 'evil1@test.local');
  assert.strictEqual(evilRow.role, 'reception', 'الدور المسموم خُزّن كما هو');
  r = await call('/api/hospital/users/' + evilRow.id + '/approve', { method: 'POST', body: '{}' }, adminToken);
  assert.strictEqual(r.body.user.role, 'reception', 'الموافقة الافتراضية رقّت لأدمن أو دور مسموم');
  const evil = (await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'evil1@test.local', password: 'evil1234' }) })).body;
  r = await call('/api/hospital/op', { method: 'POST', body: JSON.stringify({ opId: randomUUID(), collection: 'patients', action: 'upsert', item: { id: 'pat-evil', name: 'س' } }) }, evil.token);
  assert.strictEqual(r.body.ok, true, 'كتابة الاستقبال بعد الموافقة فشلت أو أسقطت السيرفر');
  r = await call('/api/hospital/users', { method: 'POST', body: JSON.stringify({ email: 'evil2@test.local', name: 'س', role: 'constructor', password: 'evil1234' }) }, adminToken);
  assert.strictEqual(r.status, 400, 'دور مسموم قُبل في الإضافة اليدوية');

  // إشعار عام من الأدمن يصل كل مستخدم فورًا ويُحفظ في السجل، وغير الأدمن ممنوع
  const annEv = new Promise(res => sDoc.on('h:announcement', a => { if (a.title === 'اجتماع الكادر') res(a); }));
  r = await call('/api/hospital/announce', { method: 'POST', body: JSON.stringify({ title: 'اجتماع الكادر', body: 'اليوم الساعة 2 في القاعة الكبرى' }) }, doc.token);
  assert.strictEqual(r.status, 403, 'غير الأدمن أرسل إشعارًا عامًا');
  r = await call('/api/hospital/announce', { method: 'POST', body: JSON.stringify({ title: 'اجتماع الكادر', body: 'اليوم الساعة 2 في القاعة الكبرى' }) }, adminToken);
  assert.strictEqual(r.body.ok, true, 'إرسال الإشعار العام فشل');
  const ann = await annEv;
  assert.strictEqual(ann.body, 'اليوم الساعة 2 في القاعة الكبرى', 'الإشعار العام لم يصل المستخدم فورًا');
  r = await call('/api/hospital/announcements', {}, doc.token);
  assert(r.body.announcements.some(a => a.title === 'اجتماع الكادر'), 'الإشعار العام غير محفوظ في السجل');
  assert(page.includes('announceBtn') && page.includes('h:announcement') && page.includes('msgBtnTop'),
    'واجهة الإشعار العام وزر المراسلة البارز غير موجودة');
  /* ===== اختبارات الفحص الأمني الشامل 2027-01-01 ===== */
  // تغيير كلمة المرور إلى نفسها مرفوض
  r = await call('/api/hospital/change-password', { method: 'POST', body: JSON.stringify({ current: 'doctor456', next: 'doctor456' }) }, doc.token);
  assert.strictEqual(r.status, 400, 'تغيير كلمة المرور إلى نفسها قُبل');
  // حد محاولات الدخول
  let lastStatus = 0;
  for (let i = 0; i < 9; i++) {
    r = await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'ratelimit-user@test.local', password: 'wrong-' + i }) });
    lastStatus = r.status;
  }
  assert.strictEqual(lastStatus, 429, 'لا حد لمحاولات الدخول');
  // معلومات الشبكة للمصادقين فقط + ترويسات أمان
  let raw = await fetch(base + '/api/info');
  assert.strictEqual(raw.status, 401, '/api/info مكشوف دون دخول');
  raw = await fetch(base + '/api/info', { headers: { Authorization: 'Bearer ' + adminToken } });
  assert.strictEqual(raw.status, 200, '/api/info لا يعمل للأدمن');
  raw = await fetch(base + '/api/info', { headers: { Authorization: 'Bearer ' + doc.token } });
  assert.strictEqual(raw.status, 403, 'ربط الأجهزة ظاهر لغير الأدمن');
  r = await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'doctor1', password: 'doctor456' }) });
  assert.strictEqual(r.status, 401, 'الدخول باسم مستخدم ما زال يعمل');
  raw = await fetch(base + '/hospital.html');
  assert.strictEqual(raw.headers.get('x-frame-options'), 'DENY', 'ترويسة منع التأطير غائبة');
  assert(!raw.headers.get('x-powered-by'), 'X-Powered-By ما زال ظاهرًا');
  // CORS لا يعكس أصلًا غريبًا
  raw = await fetch(base + '/socket.io/?EIO=4&transport=polling', { headers: { Origin: 'https://evil.example' } });
  assert(raw.headers.get('access-control-allow-origin') !== 'https://evil.example', 'CORS يعكس أي أصل');
  // ملف صفر بايت: يُرسل ويُنزَّل
  const deskRow2 = (await call("/api/hospital/messages/users", {}, doc.token)).body.users.find(u => u.email === 'desk1@test.local');
  r = await call('/api/hospital/messages/upload/start', { method: 'POST', body: JSON.stringify({ toId: deskRow.id, fileName: 'فارغ.txt', fileType: 'text/plain', fileSize: 0, totalChunks: 1 }) }, doc.token);
  assert.strictEqual(r.body.ok, true, 'بدء إرسال ملف فارغ فشل');
  const emptyUp = r.body.uploadId;
  r = await call('/api/hospital/messages/upload/chunk', { method: 'POST', body: JSON.stringify({ uploadId: emptyUp, index: 0, data: '' }) }, doc.token);
  assert.strictEqual(r.body.ok, true, 'قطعة الملف الفارغ رُفضت');
  r = await call('/api/hospital/messages/upload/complete', { method: 'POST', body: JSON.stringify({ uploadId: emptyUp }) }, doc.token);
  assert.strictEqual(r.body.ok, true, 'إتمام الملف الفارغ فشل');
  raw = await fetch(base + '/api/hospital/messages/' + r.body.message.id + '/file', { headers: { Authorization: 'Bearer ' + doc.token } });
  assert.strictEqual(raw.status, 200, 'تنزيل الملف الفارغ فشل');
  assert.strictEqual((await raw.arrayBuffer()).byteLength, 0);
  // active:0 يعطّل ويقطع الجلسة فعلًا
  r = await call('/api/hospital/users', { method: 'POST', body: JSON.stringify({ email: 'temp1@test.local', name: 'مؤقت', role: 'nurse', password: 'temp1234' }) }, adminToken);
  const tempRow = r.body.user;
  const temp = (await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'temp1@test.local', password: 'temp1234' }) })).body;
  await call('/api/hospital/change-password', { method: 'POST', body: JSON.stringify({ current: 'temp1234', next: 'temp5678' }) }, temp.token);
  r = await call('/api/hospital/users/' + tempRow.id, { method: 'PUT', body: JSON.stringify({ active: 0 }) }, adminToken);
  assert.strictEqual(r.body.ok, true);
  r = await call('/api/hospital/me', {}, temp.token);
  assert.strictEqual(r.status, 401, 'جلسة المعطَّل بـactive:0 ما زالت حية');
  // إعادة تعيين الأدمن تفرض تغيير كلمة المرور
  r = await call('/api/hospital/users/' + tempRow.id, { method: 'PUT', body: JSON.stringify({ active: true, password: 'reset1234' }) }, adminToken);
  assert.strictEqual(r.body.ok, true);
  r = await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'temp1@test.local', password: 'reset1234' }) });
  assert.strictEqual(r.body.user.mustChange, true, 'إعادة تعيين الأدمن لا تفرض تغيير كلمة المرور');
  // تغيير كلمة المرور يلغي الجلسات الأخرى
  const docA = (await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'doctor1@test.local', password: 'doctor456' }) })).body;
  const docB = (await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'doctor1@test.local', password: 'doctor456' }) })).body;
  r = await call('/api/hospital/change-password', { method: 'POST', body: JSON.stringify({ current: 'doctor456', next: 'doctor789' }) }, docA.token);
  assert.strictEqual(r.body.ok, true);
  r = await call('/api/hospital/me', {}, docB.token);
  assert.strictEqual(r.status, 401, 'جلسة أخرى بقيت حية بعد تغيير كلمة المرور');
  r = await call('/api/hospital/me', {}, docA.token);
  assert.strictEqual(r.body.ok, true, 'جلسة صاحب التغيير انقطعت بالخطأ');
  console.log('✅ اختبارات أمنية: حد محاولات، جلسات، ترويسات، CORS، ملف فارغ، تعطيل، فرض تغيير');


  /* ===== 9.8: قراءة حسب الدور، حذف آمن، ترابط تشغيلي ===== */
  const hop = async (token, collection, action, item, itemId) =>
    call('/api/hospital/op', { method: 'POST', body: JSON.stringify({ opId: randomUUID(), collection, action, item, itemId }) }, token);
  // محاسب: يرى الفواتير ولا يرى الزيارات/التشخيصات، وحقول المريض الحساسة محجوبة
  const acc = (await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'rej1@test.local', password: 'rej99999' }) })).body;
  assert(acc.token && acc.user.role === 'accountant');
  assert(acc.read.includes('invoices') && !acc.read.includes('visits'), 'صلاحيات قراءة المحاسب خاطئة');
  r = await call('/api/hospital/state', {}, acc.token);
  assert.strictEqual(r.body.state.visits.length, 0, 'المحاسب قرأ الزيارات');
  assert(r.body.state.patients.every(pt => !('allergies' in pt) && !('chronic' in pt)), 'حقول مريض حساسة مكشوفة للمحاسب');
  r = await call('/api/hospital/state', {}, desk.token);
  assert.strictEqual(r.body.state.invoices.length, 0, 'الاستقبال قرأ الفواتير');
  // صرف الوصفة ينقص المخزون، للصيدلي فقط، والمنتهي لا يُصرف
  r = await call('/api/hospital/users', { method: 'POST', body: JSON.stringify({ email: 'pharm1@test.local', name: 'صيدلي اختبار', role: 'pharmacist', password: 'pharm123' }) }, adminToken);
  assert.strictEqual(r.body.ok, true);
  const pharm = (await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'pharm1@test.local', password: 'pharm123' }) })).body;
  await call('/api/hospital/change-password', { method: 'POST', body: JSON.stringify({ current: 'pharm123', next: 'pharm456' }) }, pharm.token);
  let med = (await call('/api/hospital/state', {}, adminToken)).body.state.medicines.find(m => m.id === 'med-1');
  const qtyBefore = Number(med.qty);
  r = await hop(docA.token, 'prescriptions', 'upsert', { id: 'rx-2', patientName: 'مريض المزامنة', doctor: 'د', medicine: med.name, qty: 3, status: 'جديدة' });
  assert.strictEqual(r.body.ok, true, 'إنشاء وصفة فشل: ' + JSON.stringify(r.body));
  r = await hop(docA.token, 'prescriptions', 'upsert', { id: 'rx-2', patientName: 'مريض المزامنة', medicine: med.name, qty: 3, status: 'تم الصرف' });
  assert.strictEqual(r.body.ok, false, 'الطبيب صرف الوصفة بنفسه');
  r = await hop(pharm.token, 'prescriptions', 'upsert', { id: 'rx-2', status: 'تم الصرف', qty: 3 });
  assert.strictEqual(r.body.ok, true, 'صرف الصيدلي فشل: ' + JSON.stringify(r.body));
  med = (await call('/api/hospital/state', {}, adminToken)).body.state.medicines.find(m => m.id === 'med-1');
  assert.strictEqual(Number(med.qty), qtyBefore - 3, 'المخزون لم ينقص عند الصرف');
  r = await hop(pharm.token, 'prescriptions', 'upsert', { id: 'rx-2', status: 'ملغاة', qty: 3 });
  assert.strictEqual(r.body.ok, true);
  med = (await call('/api/hospital/state', {}, adminToken)).body.state.medicines.find(m => m.id === 'med-1');
  assert.strictEqual(Number(med.qty), qtyBefore, 'المخزون لم يعد عند إلغاء الصرف');
  // تنويم يشغل السرير، سرير مشغول يُرفض، خروج يحرّر
  r = await hop(desk.token, 'admissions', 'upsert', { id: 'adm-1', patientName: 'منوم أ', bed: 'سرير 101-أ', status: 'منوم' });
  assert.strictEqual(r.body.ok, true, 'تنويم فشل: ' + JSON.stringify(r.body));
  let bed = (await call('/api/hospital/state', {}, adminToken)).body.state.beds.find(b => b.id === 'bed-1');
  assert.strictEqual(bed.status, 'مشغول'); assert.strictEqual(bed.patientName, 'منوم أ');
  r = await hop(desk.token, 'admissions', 'upsert', { id: 'adm-2', patientName: 'منوم ب', bed: 'سرير 101-أ', status: 'منوم' });
  assert.strictEqual(r.body.ok, false, 'سرير مشغول قُبل لمريض ثانٍ');
  r = await hop(desk.token, 'admissions', 'upsert', { id: 'adm-3', patientName: 'بلا سرير', status: 'منوم' });
  assert.strictEqual(r.body.ok, false, 'تنويم بلا سرير قُبل');
  r = await hop(desk.token, 'admissions', 'upsert', { id: 'adm-1', patientName: 'منوم أ', bed: 'سرير 101-أ', status: 'خرج' });
  assert.strictEqual(r.body.ok, false, 'الاستقبال أخرج منومًا — قرار سريري');
  r = await hop(adminToken, 'admissions', 'upsert', { id: 'adm-1', patientName: 'منوم أ', bed: 'سرير 101-أ', status: 'خرج' });
  assert.strictEqual(r.body.ok, true);
  bed = (await call('/api/hospital/state', {}, adminToken)).body.state.beds.find(b => b.id === 'bed-1');
  assert.strictEqual(bed.status, 'شاغر', 'السرير لم يتحرر عند الخروج');
  // دفع يحدّث الفاتورة، زائد يُرفض، ربط خاطئ يُرفض
  r = await hop(acc.token, 'invoices', 'upsert', { id: 'inv-1', patientName: 'مريض المزامنة', service: 'كشف', amount: 1000, discount: 100, status: 'غير مدفوعة' });
  assert.strictEqual(r.body.ok, true, 'فاتورة فشلت: ' + JSON.stringify(r.body));
  r = await hop(acc.token, 'payments', 'upsert', { id: 'pay-x', patientName: 'س', invoiceId: 'nope', amount: 10 });
  assert.strictEqual(r.body.ok, false, 'دفع مرتبط بفاتورة وهمية قُبل');
  r = await hop(acc.token, 'payments', 'upsert', { id: 'pay-1', patientName: 'مريض المزامنة', invoiceId: 'inv-1', amount: 400, method: 'نقدًا' });
  assert.strictEqual(r.body.ok, true, 'دفع فشل: ' + JSON.stringify(r.body));
  let inv = (await call('/api/hospital/state', {}, adminToken)).body.state.invoices.find(i => i.id === 'inv-1');
  assert.strictEqual(inv.status, 'مدفوعة جزئيًا'); assert.strictEqual(inv.paid, 400); assert.strictEqual(inv.remaining, 500);
  r = await hop(acc.token, 'payments', 'upsert', { id: 'pay-2', patientName: 'مريض المزامنة', invoiceId: 'inv-1', amount: 600 });
  assert.strictEqual(r.body.ok, false, 'دفع زائد قُبل');
  r = await hop(acc.token, 'payments', 'upsert', { id: 'pay-2', patientName: 'مريض المزامنة', invoiceId: 'inv-1', amount: 500 });
  assert.strictEqual(r.body.ok, true);
  inv = (await call('/api/hospital/state', {}, adminToken)).body.state.invoices.find(i => i.id === 'inv-1');
  assert.strictEqual(inv.status, 'مدفوعة'); assert.strictEqual(inv.remaining, 0);
  // حذف: غير الأدمن ممنوع، الأدمن حذف ناعم واسترجاع، وحذف دفعة يعيد حساب الفاتورة
  r = await hop(acc.token, 'payments', 'delete', undefined, 'pay-2');
  assert.strictEqual(r.body.ok, false, 'غير الأدمن حذف');
  r = await hop(adminToken, 'payments', 'delete', undefined, 'pay-2');
  assert.strictEqual(r.body.ok, true, 'حذف الأدمن فشل');
  inv = (await call('/api/hospital/state', {}, adminToken)).body.state.invoices.find(i => i.id === 'inv-1');
  assert.strictEqual(inv.status, 'مدفوعة جزئيًا', 'حذف الدفعة لم يعيد حساب الفاتورة');
  r = await call('/api/hospital/trash', {}, adminToken);
  assert(r.body.trash.some(t => t.collection === 'payments' && t.id === 'pay-2'), 'المحذوف غير موجود في السلة');
  r = await call('/api/hospital/trash', {}, acc.token);
  assert.strictEqual(r.status, 403, 'غير الأدمن فتح السلة');
  r = await hop(adminToken, 'payments', 'restore', undefined, 'pay-2');
  assert.strictEqual(r.body.ok, true, 'الاسترجاع فشل');
  inv = (await call('/api/hospital/state', {}, adminToken)).body.state.invoices.find(i => i.id === 'inv-1');
  assert.strictEqual(inv.status, 'مدفوعة', 'استرجاع الدفعة لم يحدّث الفاتورة');
  // طبيب لا يكتب نتيجة مختبر
  r = await hop(nurse.token, 'labOrders', 'upsert', { id: 'lab-9', patientName: 'س', test: 'CBC', result: 'طبيعي', status: 'اكتمل' });
  assert.strictEqual(r.body.ok, true);
  r = await hop(docA.token, 'labOrders', 'upsert', { id: 'lab-9', patientName: 'س', test: 'CBC', result: 'مزور', status: 'اكتمل' });
  assert.strictEqual(r.body.item.result, 'طبيعي', 'الطبيب عدّل نتيجة المختبر');
  // واجهة هاتف: تنقل سفلي وبطاقات
  assert(page.includes('bottomNav') && page.includes('data-label') && page.includes('renderTrash') && page.includes('canRead'),
    'واجهة الهاتف/القراءة/السلة غير موجودة');
  console.log('✅ 9.8: قراءة حسب الدور، حذف آمن وسلة، صرف/مخزون، تنويم/سرير، دفع/فاتورة');

  /* ===== الصيدلية: بيع ينقص العداد، شراء يزيده، فاتورة ودفعة مرتبطتان ===== */
  const stateOf = async token => (await call('/api/hospital/state', {}, token)).body.state;
  const medQty = async () => Number((await stateOf(adminToken)).medicines.find(m => m.id === 'med-1').qty);
  const q0 = await medQty();
  // بيع للمريض: العداد ينقص، فاتورة مرتبطة جزئية، دفعة مرتبطة
  r = await hop(pharm.token, 'pharmacyTxns', 'upsert', { id: 'sale-1', type: 'بيع للمريض', patientName: 'مريض المزامنة', medicine: med.name, qty: 2, unitPrice: 100, discount: 10, paid: 150, method: 'نقدًا', status: 'مكتملة', date: '2027-01-01' });
  assert.strictEqual(r.body.ok, true, 'بيع الصيدلية فشل: ' + JSON.stringify(r.body));
  assert.strictEqual(r.body.item.total, 200); assert.strictEqual(r.body.item.remaining, 40);
  assert.strictEqual(await medQty(), q0 - 2, 'عداد المخزون لم ينقص عند البيع');
  let st = await stateOf(adminToken);
  let pinv = st.invoices.find(i => i.id === 'inv-sale-1');
  assert(pinv && pinv.status === 'مدفوعة جزئيًا' && pinv.paid === 150 && pinv.remaining === 40, 'فاتورة البيع المرتبطة خاطئة: ' + JSON.stringify(pinv));
  assert(st.payments.some(x => x.id === 'pay-sale-1' && x.amount === 150 && x.invoiceId === 'inv-sale-1'), 'دفعة البيع المرتبطة غير موجودة');
  // بيع أكبر من المتاح يُرفض والعداد ثابت، وغير الصيدلي لا يبيع
  r = await hop(pharm.token, 'pharmacyTxns', 'upsert', { id: 'sale-big', type: 'بيع للمريض', patientName: 'س', medicine: med.name, qty: q0 + 100, unitPrice: 100, status: 'مكتملة' });
  assert.strictEqual(r.body.ok, false, 'بيع أكبر من المخزون قُبل');
  assert.strictEqual(await medQty(), q0 - 2, 'العداد تغيّر بعد بيع مرفوض');
  r = await hop(docA.token, 'pharmacyTxns', 'upsert', { id: 'sale-doc', type: 'بيع للمريض', patientName: 'س', medicine: med.name, qty: 1, unitPrice: 100, status: 'مكتملة' });
  assert.strictEqual(r.body.ok, false, 'الطبيب باع من الصيدلية');
  // شراء للمخزون يزيد العداد، وشراء دواء جديد ينشئه في المخزون
  r = await hop(pharm.token, 'pharmacyTxns', 'upsert', { id: 'buy-1', type: 'شراء للمخزون', supplier: 'شركة الأدوية', medicine: med.name, qty: 5, unitPrice: 60, paid: 300, status: 'مكتملة', date: '2027-01-01' });
  assert.strictEqual(r.body.ok, true, 'شراء المخزون فشل: ' + JSON.stringify(r.body));
  assert.strictEqual(await medQty(), q0 + 3, 'عداد المخزون لم يزد عند الشراء');
  r = await hop(pharm.token, 'pharmacyTxns', 'upsert', { id: 'buy-new', type: 'شراء للمخزون', supplier: 'شركة الأدوية', medicine: 'دواء جديد اختبار', qty: 4, unitPrice: 50, salePrice: 80, unit: 'علبة', paid: 200, status: 'مكتملة', date: '2027-01-01' });
  assert.strictEqual(r.body.ok, true, 'شراء دواء جديد فشل: ' + JSON.stringify(r.body));
  st = await stateOf(adminToken);
  assert.strictEqual(Number(st.medicines.find(m => m.name === 'دواء جديد اختبار').qty), 4, 'الدواء الجديد لم يدخل العداد');
  r = await hop(pharm.token, 'pharmacyTxns', 'upsert', { id: 'sale-new', type: 'بيع للمريض', patientName: 'س', medicine: 'دواء جديد اختبار', qty: 4, unitPrice: 80, paid: 320, status: 'مكتملة', date: '2027-01-01' });
  assert.strictEqual(r.body.ok, true, 'بيع آخر علبة فشل: ' + JSON.stringify(r.body));
  st = await stateOf(adminToken);
  assert.strictEqual(Number(st.medicines.find(m => m.name === 'دواء جديد اختبار').qty), 0, 'العداد لم يصل صفرًا بعد بيع آخر علبة');
  assert.strictEqual(st.invoices.find(i => i.id === 'inv-sale-new').status, 'مدفوعة', 'فاتورة البيع الكامل ليست مدفوعة');
  // إلغاء شراء بيع مخزونه يُرفض، وبيع منتهي الصلاحية يُرفض
  r = await hop(pharm.token, 'pharmacyTxns', 'upsert', { id: 'buy-new', type: 'شراء للمخزون', supplier: 'شركة الأدوية', medicine: 'دواء جديد اختبار', qty: 4, unitPrice: 50, paid: 200, status: 'ملغاة', date: '2027-01-01' });
  assert.strictEqual(r.body.ok, false, 'إلغاء شراء مباع المخزون قُبل');
  r = await hop(pharm.token, 'medicines', 'upsert', { id: 'med-exp', name: 'دواء منتهي اختبار', qty: 10, price: 10, unit: 'علبة', expiry: '2020-01-01', low: 1 });
  assert.strictEqual(r.body.ok, true);
  r = await hop(pharm.token, 'pharmacyTxns', 'upsert', { id: 'sale-exp', type: 'بيع للمريض', patientName: 'س', medicine: 'دواء منتهي اختبار', qty: 1, unitPrice: 10, paid: 10, status: 'مكتملة' });
  assert.strictEqual(r.body.ok, false, 'بيع منتهي الصلاحية قُبل');
  // إلغاء البيع يعيد العداد ويحذف الفاتورة والدفعة، وإعادته تعكسهما
  const sale1 = { id: 'sale-1', type: 'بيع للمريض', patientName: 'مريض المزامنة', medicine: med.name, qty: 2, unitPrice: 100, discount: 10, paid: 150, method: 'نقدًا', date: '2027-01-01' };
  r = await hop(pharm.token, 'pharmacyTxns', 'upsert', { ...sale1, status: 'ملغاة' });
  assert.strictEqual(r.body.ok, true, 'إلغاء البيع فشل: ' + JSON.stringify(r.body));
  assert.strictEqual(await medQty(), q0 + 5, 'العداد لم يعد عند إلغاء البيع');
  st = await stateOf(adminToken);
  assert(!st.invoices.some(i => i.id === 'inv-sale-1') && !st.payments.some(x => x.id === 'pay-sale-1'), 'فاتورة/دفعة البيع الملغي باقية');
  r = await hop(pharm.token, 'pharmacyTxns', 'upsert', { ...sale1, status: 'مكتملة' });
  assert.strictEqual(r.body.ok, true);
  assert.strictEqual(await medQty(), q0 + 3, 'العداد لم ينقص عند إعادة البيع');
  // حذف الأدمن يعكس البيع، والاسترجاع يعيده بفاتورته
  r = await hop(adminToken, 'pharmacyTxns', 'delete', undefined, 'sale-1');
  assert.strictEqual(r.body.ok, true, 'حذف البيع فشل: ' + JSON.stringify(r.body));
  assert.strictEqual(await medQty(), q0 + 5, 'العداد لم يعد عند حذف البيع');
  r = await hop(adminToken, 'pharmacyTxns', 'restore', undefined, 'sale-1');
  assert.strictEqual(r.body.ok, true, 'استرجاع البيع فشل: ' + JSON.stringify(r.body));
  assert.strictEqual(await medQty(), q0 + 3, 'العداد لم ينقص عند استرجاع البيع');
  st = await stateOf(acc.token);
  assert(st.pharmacyTxns.length >= 3 && st.invoices.some(i => i.id === 'inv-sale-1'), 'المحاسب لا يرى عمليات/فواتير الصيدلية');
  st = await stateOf(pharm.token);
  assert(st.invoices.some(i => i.id === 'inv-sale-1') && st.payments.some(x => x.id === 'pay-sale-1'), 'الصيدلي لا يرى فاتورته المرتبطة');
  assert(page.includes('openPharmacyTxn') && page.includes('stock-counter') && page.includes('btn-sale') && page.includes('dispensePrescription'),
    'أزرار بيع/شراء/صرف وعداد المخزون غير موجودة في الواجهة');
  console.log('✅ الصيدلية: بيع ينقص العداد، شراء يزيده، صرف، فاتورة ودفعة مرتبطتان، إلغاء/حذف/استرجاع يعكس الأثر');

  /* ===== قائمة الأطباء: كل طبيب مسجل يظهر تلقائيًا ===== */
  const doctorsOf = async () => (await call('/api/hospital/state', {}, adminToken)).body.state.doctors;
  let docs = await doctorsOf();
  const regDoc = docs.find(d => d.name === 'د. اختبار محدث');
  assert(regDoc && regDoc.registered && regDoc.name === 'د. اختبار محدث' && regDoc.specialty === 'باطنية', 'الطبيب المضاف يدويًا كحساب لا يظهر في قائمة الأطباء');
  assert.strictEqual(docs.filter(d => d.name === 'د. اختبار محدث').length, 1, 'الطبيب المسجل مكرر في القائمة');
  // تسجيل ذاتي كطبيب: معلّق لا يظهر، وبعد موافقة الأدمن يظهر فورًا
  r = await call('/api/hospital/register', { method: 'POST', body: JSON.stringify({
    email: 'docreg1@test.local', name: 'د. مسجل ذاتيًا', role: 'doctor', password: 'docreg123',
    specialty: 'عظام', callPhone: '+249955500011' }) });
  assert.strictEqual(r.body.ok, true, 'تسجيل الطبيب الذاتي فشل');
  docs = await doctorsOf();
  assert(!docs.some(d => d.name === 'د. مسجل ذاتيًا'), 'طبيب معلّق ظهر قبل موافقة الأدمن');
  const docRegRow = (await call('/api/hospital/users', {}, adminToken)).body.users.find(u => u.email === 'docreg1@test.local');
  r = await call('/api/hospital/users/' + docRegRow.id + '/approve', { method: 'POST', body: JSON.stringify({ role: 'doctor' }) }, adminToken);
  assert.strictEqual(r.body.ok, true, 'موافقة الطبيب فشلت');
  docs = await doctorsOf();
  const approvedDoc = docs.find(d => d.name === 'د. مسجل ذاتيًا');
  assert(approvedDoc && approvedDoc.specialty === 'عظام' && approvedDoc.phone === '+249955500011',
    'الطبيب المعتمد لا يظهر في قائمة الأطباء بتخصصه وهاتفه');
  // تعديل بروفايل الطبيب ينعكس في القائمة
  const docReg = (await call('/api/hospital/login', { method: 'POST', body: JSON.stringify({ email: 'docreg1@test.local', password: 'docreg123' }) })).body;
  r = await call('/api/hospital/me/profile', { method: 'PUT', body: JSON.stringify({ specialty: 'عظام ومفاصل' }) }, docReg.token);
  assert.strictEqual(r.body.ok, true, 'تعديل بروفايل الطبيب فشل');
  docs = await doctorsOf();
  assert.strictEqual(docs.find(d => d.name === 'د. مسجل ذاتيًا').specialty, 'عظام ومفاصل', 'تخصص البروفايل لم ينعكس في قائمة الأطباء');
  // حذف طبيب مسجل من القائمة مرفوض، وإضافة يدوية مكررة مرفوضة
  r = await hop(adminToken, 'doctors', 'delete', undefined, approvedDoc.id);
  assert.strictEqual(r.body.ok, false, 'حُذف طبيب مسجل من قائمة الأطباء');
  r = await hop(adminToken, 'doctors', 'upsert', { id: 'doc-manual-dup', name: 'د. مسجل ذاتيًا', specialty: 'عظام', status: 'متاح' });
  assert.strictEqual(r.body.ok, false, 'أُضيف طبيب مسجل يدويًا مرة ثانية');
  // تغيير الدور لغير طبيب يخفيه، وإعادته طبيبًا تظهره، وحذف الحساب يخفيه
  r = await call('/api/hospital/users/' + docRegRow.id, { method: 'PUT', body: JSON.stringify({ role: 'nurse' }) }, adminToken);
  assert.strictEqual(r.body.ok, true);
  docs = await doctorsOf();
  assert(!docs.some(d => d.name === 'د. مسجل ذاتيًا'), 'بقي في قائمة الأطباء بعد تغيير دوره لممرض');
  r = await call('/api/hospital/users/' + docRegRow.id, { method: 'PUT', body: JSON.stringify({ role: 'doctor' }) }, adminToken);
  assert.strictEqual(r.body.ok, true);
  docs = await doctorsOf();
  assert(docs.some(d => d.name === 'د. مسجل ذاتيًا'), 'لم يعد لقائمة الأطباء بعد إعادته طبيبًا');
  r = await call('/api/hospital/users/' + docRegRow.id, { method: 'DELETE' }, adminToken);
  assert.strictEqual(r.body.ok, true);
  docs = await doctorsOf();
  assert(!docs.some(d => d.name === 'د. مسجل ذاتيًا'), 'بقي في قائمة الأطباء بعد حذف حسابه');
  // أيقونة كلمة السر رسمية: عين وخط SVG فقط، لا قرد ولا إيموجي عين
  assert(!page.includes('🙈') && !page.includes('👁'), 'أيقونة القرد/العين الإيموجي ما زالت في الواجهة');
  assert(page.includes('eyeSVG') && page.includes('<line x1="4" y1="4" x2="20" y2="20"/>'),
    'أيقونة العين والخط الرسمية غير موجودة');
  // رسائل الهاتف أفقية: لا انهيار عرض فقاعة ولا حروف عمودية، وإذن مكالمة واضح
  assert(page.includes('.thread{display:flex!important;flex-direction:column') &&
    page.includes('writing-mode:horizontal-tb!important') &&
    page.includes('word-break:normal!important;overflow-wrap:break-word!important'),
    'إصلاح حروف الرسائل العمودية في الهاتف غير موجود');
  assert(page.includes('micEnableBtn') && page.includes('تفعيل الميكروفون والمكالمة') &&
    page.includes("navigator.permissions.query({name:'microphone'})"),
    'شاشة إذن الميكروفون الواضحة قبل المكالمة غير موجودة');
  console.log('✅ رسائل الهاتف أفقية وإذن ميكروفون المكالمة واضح قبل الاتصال');
  console.log('✅ قائمة الأطباء: المسجل يظهر تلقائيًا، المعلّق لا، الدور/الحذف ينعكسان، أيقونة عين وخط رسمية');

  sAdmin.disconnect();

  sDoc.disconnect(); sDesk.disconnect();
  console.log('✅ كل اختبارات مستشفى الزهراء نجحت: دخول، مستخدمون، صلاحيات، مزامنة، منع تكرار، صور بروفايل وبثها، بروفايل ذاتي، إنشاء حساب ذاتي وموافقة/رفض الأدمن وإشعاره');
  server.close();
  process.exit(0);
}
main().catch(e => { console.error('❌', e); process.exit(1); });
