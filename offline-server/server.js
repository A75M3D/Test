'use strict';
/* مول المدينة — سيرفر أوفلاين للهاتف الرئيسي (Termux) أو اللابتوب.
   Express + Socket.IO + SQLite مركزية. يعمل على الشبكة المحلية دون إنترنت. */
const path = require('path');
const os = require('os');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { DatabaseSync } = require('node:sqlite'); // SQLite مدمجة في Node 24 — دون بناء أصلي ودون Python

const PORT = Number(process.env.PORT || 3000);
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'city-mall.db');

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
function transaction(fn){ return (...args)=>{ db.exec('BEGIN'); try{ const r=fn(...args); db.exec('COMMIT'); return r; }catch(e){ db.exec('ROLLBACK'); throw e; } }; }
db.exec(`
CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, qty REAL NOT NULL DEFAULT 0, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sales (id TEXT PRIMARY KEY, data TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ops (op_id TEXT PRIMARY KEY, type TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tombstones (id TEXT PRIMARY KEY);
`);

const q = {
  allProducts: db.prepare('SELECT data FROM products ORDER BY rowid'),
  allSales: db.prepare('SELECT data FROM sales ORDER BY at DESC LIMIT 500'),
  getProduct: db.prepare('SELECT qty, data FROM products WHERE id = ?'),
  upsertProduct: db.prepare(`INSERT INTO products (id, qty, data) VALUES (@id, @qty, @data)
    ON CONFLICT(id) DO UPDATE SET qty = excluded.qty, data = excluded.data`),
  deleteProduct: db.prepare('DELETE FROM products WHERE id = ?'),
  insertSale: db.prepare('INSERT OR IGNORE INTO sales (id, data, at) VALUES (?, ?, ?)'),
  decQty: db.prepare('UPDATE products SET qty = qty - ? WHERE id = ? AND qty >= ?'),
  setQtyData: db.prepare('UPDATE products SET data = ? WHERE id = ?'),
  seenOp: db.prepare('SELECT op_id FROM ops WHERE op_id = ?'),
  recordOp: db.prepare('INSERT INTO ops (op_id, type, at) VALUES (?, ?, ?)'),
  countProducts: db.prepare('SELECT COUNT(*) AS n FROM products'),
  addTombstone: db.prepare('INSERT OR IGNORE INTO tombstones (id) VALUES (?)'),
  clearTombstone: db.prepare('DELETE FROM tombstones WHERE id = ?'),
  isTombstone: db.prepare('SELECT id FROM tombstones WHERE id = ?'),
};

function state() {
  return {
    products: q.allProducts.all().map(r => JSON.parse(r.data)),
    sales: q.allSales.all().map(r => JSON.parse(r.data)),
  };
}

function cleanProduct(p) {
  if (!p || typeof p.id !== 'string' || !p.id || typeof p.name !== 'string' || !p.name.trim()) return null;
  const qty = Number(p.qty), price = Number(p.price);
  if (!Number.isFinite(qty) || qty < 0 || !Number.isFinite(price) || price < 0) return null;
  return { ...p, qty: +qty.toFixed(3), price };
}

/* تطبيق عملية واحدة بمعاملة ذرية. الحكم المركزي للكمية هنا:
   البيع لا ينجح إلا إذا الكمية المركزية تكفي، وكل عملية برقم UUID
   فإعادة إرسالها بعد انقطاع لا تُحتسب مرتين. */
const applyOp = transaction((op) => {
  if (!op || typeof op.opId !== 'string' || !op.opId || typeof op.type !== 'string') {
    return { ok: false, error: 'عملية غير صالحة' };
  }
  if (q.seenOp.get(op.opId)) return { ok: true, duplicate: true };

  let result = { ok: true };
  if (op.type === 'product.upsert') {
    const p = cleanProduct(op.product);
    if (!p) return { ok: false, error: 'بيانات منتج غير صالحة' };
    q.upsertProduct.run({ id: p.id, qty: p.qty, data: JSON.stringify(p) });
    q.clearTombstone.run(p.id);
  } else if (op.type === 'product.delete') {
    if (typeof op.productId !== 'string') return { ok: false, error: 'منتج غير محدد' };
    q.deleteProduct.run(op.productId);
    q.addTombstone.run(op.productId);
  } else if (op.type === 'sale.create') {
    const qty = Number(op.qty);
    const sale = op.sale;
    if (!sale || typeof sale.id !== 'string' || typeof op.productId !== 'string' ||
        !Number.isFinite(qty) || qty <= 0) return { ok: false, error: 'بيانات بيع غير صالحة' };
    const row = q.getProduct.get(op.productId);
    if (!row) return { ok: false, error: 'المنتج غير موجود في السيرفر' };
    const dec = q.decQty.run(qty, op.productId, qty);
    if (dec.changes === 0) {
      return { ok: false, error: `الكمية المركزية لا تكفي — المتوفر ${row.qty}` };
    }
    const p = JSON.parse(row.data);
    p.qty = +(row.qty - qty).toFixed(3);
    q.setQtyData.run(JSON.stringify(p), op.productId);
    q.insertSale.run(sale.id, JSON.stringify(sale), sale.at || new Date().toISOString());
  } else {
    return { ok: false, error: 'نوع عملية غير معروف' };
  }
  q.recordOp.run(op.opId, op.type, new Date().toISOString());
  return result;
});

/* عند اتصال أي جهاز: منتجاته المحلية غير الموجودة في السيرفر تُدمج
   (مثل منتج أُضيف من نسخة GitHub Pages المحلية)، دون إحياء المحذوف،
   ودون الكتابة فوق بيانات السيرفر المركزية. */
const importInitial = transaction((payload) => {
  let changed = false;
  const products = Array.isArray(payload && payload.products) ? payload.products : [];
  for (const raw of products) {
    const p = cleanProduct(raw);
    if (p && !q.getProduct.get(p.id) && !q.isTombstone.get(p.id)) {
      q.upsertProduct.run({ id: p.id, qty: p.qty, data: JSON.stringify(p) });
      changed = true;
    }
  }
  const sales = Array.isArray(payload && payload.sales) ? payload.sales : [];
  for (const sale of sales) {
    if (sale && typeof sale.id === 'string') {
      const r = q.insertSale.run(sale.id, JSON.stringify(sale), sale.at || new Date().toISOString());
      if (r.changes) changed = true;
    }
  }
  return changed;
});

const app = express();
/* لا حد لحجم الصور/الملفات بأمر الباشمهندس أحمد؛ الملفات الكبيرة في المراسلة تُرسل متقطعة أصلًا */
app.use(express.json({ limit: Infinity }));
app.use((req,res,next)=>{res.set('Cache-Control','no-store');next();});
app.use(express.static(path.join(__dirname, 'public'),{etag:false,lastModified:false}));
app.get('/health', (req, res) => res.json({ ok: true, app: 'city-mall-offline-server', version: 5, products: q.countProducts.get().n }));
app.get('/api/state', (req, res) => res.json(state()));
app.get('/api/info', (req, res) => res.json(serverInfo()));
app.post('/api/op', (req, res) => {
  const r = applyOp(req.body);
  if (r.ok && !r.duplicate) io.emit('state', state());
  res.status(r.ok ? 200 : 409).json({ ...r, state: state() });
});

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: true }, maxHttpBufferSize: 1024 * 1024 * 1024 });

/* مستشفى الزهراء على نفس السيرفر والقاعدة: /hospital.html + /api/hospital */
const { initHospital } = require('./hospital.js');
const hospital = initHospital(app, io, db);
app.get('/hospital', (req, res) => res.redirect('/hospital.html'));

io.on('connection', (socket) => { console.log('جهاز متصل:', socket.handshake.address);
  socket.on('hello', (payload) => {
    if (importInitial(payload)) io.emit('state', state());
    else socket.emit('state', state());
  });
  socket.on('op', (op, ack) => {
    const r = applyOp(op);
    if (typeof ack === 'function') ack(r);
    if (r.ok && !r.duplicate) io.emit('state', state());
    else if (!r.ok) socket.emit('state', state()); // إرجاع الجهاز الرافض للحقيقة المركزية
  });
});

/* تصنيف واجهات الشبكة: عنوان نقطة الاتصال هو عنوان البوابة الذي تأخذه
   الهواتف المتصلة (غالبًا ينتهي بـ .1 على واجهة ap/swlan/wlan1)، أما
   عناوين بيانات الهاتف (rmnet/ccmni) فهي عناوين شبكة المشغّل ولا تصلها
   الهواتف الأخرى أبدًا — وهي سبب الشريط الأحمر عند فتحها. */
function classifyInterface(name, address) {
  const n = String(name || '').toLowerCase();
  const gatewayLike = /\.1$/.test(address);
  if (/^(ap\d*|swlan\d*|softap\d*|wlan1|wlan2)$/.test(n))
    return { kind: 'hotspot', label: 'نقطة اتصال (الهاتف التاني يفتح دا) ✅', score: 100 };
  if (/rmnet|ccmni|pdp|wwan|epdg|ims|cellular|v4-rmnet/.test(n))
    return { kind: 'cellular', label: 'بيانات الهاتف — لا تستخدمه ❌', score: 0 };
  if (/^tun\d*$|vpn/.test(n))
    return { kind: 'vpn', label: 'VPN — لا تستخدمه ❌', score: 1 };
  if (/^wlan0$/.test(n) && gatewayLike)
    return { kind: 'hotspot', label: 'نقطة اتصال غالبًا (بوابة .1) ✅', score: 90 };
  if (/^wlan\d*$/.test(n))
    return { kind: 'wifi', label: 'واي فاي (نفس الشبكة)', score: 70 };
  if (/rndis|usb/.test(n))
    return { kind: 'usb', label: 'مشاركة USB', score: 60 };
  if (/^eth\d*$|en\d/.test(n))
    return { kind: 'ethernet', label: 'شبكة سلكية', score: 65 };
  if (gatewayLike)
    return { kind: 'gateway', label: 'بوابة محتملة (.1)', score: 50 };
  return { kind: 'unknown', label: 'واجهة غير معروفة', score: 20 };
}

function lanAddresses() {
  const out = [];
  for (const [name, ifaces] of Object.entries(os.networkInterfaces())) {
    for (const i of ifaces || []) {
      if (i.family !== 'IPv4' || i.internal) continue;
      const c = classifyInterface(name, i.address);
      out.push({ name, address: i.address, netmask: i.netmask, cidr: i.cidr || null,
                 kind: c.kind, label: c.label, score: c.score,
                 url: `http://${i.address}:${PORT}` });
    }
  }
  return out.sort((a, b) => b.score - a.score);
}

function serverInfo() {
  const addresses = lanAddresses();
  const recommended = addresses.find(a => a.kind === 'hotspot' || a.kind === 'wifi' || a.kind === 'gateway') || null;
  return { ok: true, app: 'city-mall-offline-server', version: 5, port: PORT,
           listening: '0.0.0.0', addresses,
           recommendedUrl: recommended ? recommended.url : null,
           hotspotFound: addresses.some(a => a.kind === 'hotspot') };
}

function printAddresses() {
  const info = serverInfo();
  console.log(`على هذا الجهاز: http://localhost:${PORT}`);
  for (const a of info.addresses)
    console.log(`[${a.name}] ${a.label}: ${a.url}`);
  if (!info.hotspotFound)
    console.log('⚠️ ما لقيت واجهة نقطة اتصال! شغّل نقطة الاتصال في هذا الهاتف أولًا، وحأطبع عنوانها هنا أول ما تظهر. عناوين بيانات الهاتف ما بتشتغل للهاتف التاني.');
  else
    console.log(`👉 الهاتف التاني يتصل بنقطة اتصال هذا الهاتف ويفتح: ${info.recommendedUrl}`);
  return info;
}

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    console.log('مول المدينة — السيرفر الأوفلاين شغال ✅ (يستمع على كل الواجهات 0.0.0.0)');
    let seen = new Set(printAddresses().addresses.map(a => a.name + '=' + a.address));
    /* لو نقطة الاتصال اشتغلت بعد السيرفر، عنوانها يظهر هنا فورًا */
    setInterval(() => {
      const now = lanAddresses();
      const fresh = now.filter(a => !seen.has(a.name + '=' + a.address));
      if (fresh.length) { console.log('🔄 واجهة شبكة جديدة ظهرت:'); printAddresses(); }
      seen = new Set(now.map(a => a.name + '=' + a.address));
    }, 4000);
    console.log('خلي هذا الجهاز موصولًا بالشاحن ومستثنى من توفير البطارية.');
  });
}

module.exports = { app, server, io, applyOp, state, db, classifyInterface, lanAddresses, serverInfo, hospital };
