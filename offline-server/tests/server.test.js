'use strict';
/* اختبار فعلي: يشغّل السيرفر على منفذ مؤقت وقاعدة مؤقتة،
   ويتحقق من الواجهة والمزامنة ومنع التكرار وحكم الكمية المركزي. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');

process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mall-')), 'test.db');
process.env.HOSPITAL_ADMIN_PASSWORD = 'TestAdmin@2027'; // للاختبار فقط
const { server, db, classifyInterface } = require('../server.js');

async function main() {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (op) => {
    const res = await fetch(base + '/api/op', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(op),
    });
    return { status: res.status, body: await res.json() };
  };

  // الواجهة تُخدم من السيرفر
  const home = await (await fetch(base + '/')).text();
  assert(home.includes('مول المدينة'), 'الواجهة لا تُخدم');
  assert(home.includes('sync.js'), 'سكريبت المزامنة غير مربوط');

  // Socket.IO يستجيب
  const hs = await (await fetch(base + '/socket.io/?EIO=4&transport=polling')).text();
  assert(hs.includes('"sid"'), 'Socket.IO لا يستجيب');

  // إضافة منتج بكمية 1
  const product = { id: 't1', name: 'منتج اختبار', category: 'اختبار', shelf: 'رف 1', price: 100, qty: 1, unit: 'قطعة', low: 0, barcode: '1', expiry: '', icon: '🛒', image: '' };
  let r = await post({ opId: randomUUID(), type: 'product.upsert', product });
  assert.strictEqual(r.body.ok, true);

  // جهازان يبيعان آخر قطعة: الأول ينجح والثاني يُرفض مركزيًا
  const sale = () => ({ id: randomUUID(), product: product.name, qty: 1, total: 100, at: new Date().toISOString() });
  const opA = { opId: randomUUID(), type: 'sale.create', sale: sale(), productId: 't1', qty: 1 };
  r = await post(opA);
  assert.strictEqual(r.body.ok, true, 'البيع الأول يجب أن ينجح');
  r = await post({ opId: randomUUID(), type: 'sale.create', sale: sale(), productId: 't1', qty: 1 });
  assert.strictEqual(r.body.ok, false, 'بيع آخر قطعة مرتين يجب أن يُرفض');
  assert.strictEqual(r.status, 409);

  // إعادة إرسال نفس العملية (بعد انقطاع) لا تُحتسب مرتين
  r = await post(opA);
  assert.strictEqual(r.body.ok, true);
  assert.strictEqual(r.body.duplicate, true);

  // الحالة المركزية: الكمية صفر وبيع واحد فقط
  const st = await (await fetch(base + '/api/state')).json();
  assert.strictEqual(st.products.find(p => p.id === 't1').qty, 0);
  assert.strictEqual(st.sales.length, 1);

  // حذف منتج
  r = await post({ opId: randomUUID(), type: 'product.delete', productId: 't1' });
  assert.strictEqual(r.body.ok, true);
  const st2 = await (await fetch(base + '/api/state')).json();
  assert.strictEqual(st2.products.length, 0);

  // تصنيف الواجهات: بيانات الهاتف لا تُفتح من هاتف آخر، نقطة الاتصال هي الصحيحة
  assert.strictEqual(classifyInterface('rmnet_data0', '10.77.253.199').kind, 'cellular');
  assert.strictEqual(classifyInterface('ccmni0', '10.196.220.232').kind, 'cellular');
  assert.strictEqual(classifyInterface('ap0', '192.168.43.1').kind, 'hotspot');
  assert.strictEqual(classifyInterface('swlan0', '192.168.10.1').kind, 'hotspot');
  const unauthInfo = await fetch(base + '/api/info');
  assert.strictEqual(unauthInfo.status, 401, '/api/info مكشوف دون دخول');
  const loginRes = await (await fetch(base + '/api/hospital/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@alzahraa.local', password: 'TestAdmin@2027' }),
  })).json();
  await fetch(base + '/api/hospital/change-password', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + loginRes.token },
    body: JSON.stringify({ current: 'TestAdmin@2027', next: 'TestAdmin@2028' }) });
  const info = await (await fetch(base + '/api/info', {
    headers: { Authorization: 'Bearer ' + loginRes.token },
  })).json();
  assert.strictEqual(info.listening, '0.0.0.0');
  assert(Array.isArray(info.addresses), '/api/info لا يعرض الواجهات');

  console.log('✅ كل الاختبارات نجحت: واجهة، Socket.IO، بيع، رفض تعارض آخر قطعة، منع تكرار، حذف');
  server.close(); db.close();
}
main().catch(e => { console.error('❌', e.message); process.exit(1); });
