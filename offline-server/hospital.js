'use strict';
/* مستشفى الزهراء — نظام إدارة مستشفى متكامل على نفس سيرفر مول المدينة.
   Express + Socket.IO + SQLite مدمجة. تسجيل دخول كامل، أدمن يضيف
   مستخدمين ويدير الأدوار والصلاحيات، مزامنة لحظية بين الأجهزة على
   الشبكة المحلية دون إنترنت. سير العمل مستفاد من Bahmni/OpenEMR/SEKMET
   دون نسخ كود أي منها. */
const crypto = require('crypto');

const ROLES = {
  admin: 'مدير النظام', doctor: 'طبيب', nurse: 'ممرض', pharmacist: 'صيدلي',
  lab: 'فني مختبر', radiology: 'فني أشعة', reception: 'استقبال', accountant: 'محاسب',
};
const COLLECTIONS = ['patients','appointments','doctors','departments','visits','prescriptions',
  'medicines','labOrders','radiologyOrders','invoices','payments','rooms','beds','admissions','emergencies'];

/* صلاحيات الكتابة لكل دور (القراءة للجميع داخل المستشفى، عدا المستخدمين للأدمن) */
const WRITE = {
  admin: COLLECTIONS,
  doctor: ['visits','prescriptions','labOrders','radiologyOrders','admissions','emergencies','appointments'],
  nurse: ['visits','admissions','emergencies','beds','appointments'],
  pharmacist: ['medicines','prescriptions'],
  lab: ['labOrders'],
  radiology: ['radiologyOrders'],
  reception: ['patients','appointments','emergencies','admissions'],
  accountant: ['invoices','payments'],
};
const canWrite = (role, col) => (WRITE[role] || []).includes(col);

const DEFAULT_ADMIN = { username: 'admin', password: process.env.HOSPITAL_ADMIN_PASSWORD || 'Zahraa@2027', name: 'مدير مستشفى الزهراء' };

function hashPassword(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}
function verifyPassword(password, salt, hash) {
  try {
    const h = crypto.scryptSync(String(password), salt, 64);
    return crypto.timingSafeEqual(h, Buffer.from(hash, 'hex'));
  } catch { return false; }
}

function initHospital(app, io, db) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS h_users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
    role TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, must_change INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS h_sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS h_entities (collection TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
    updated_at TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (collection, id));
  CREATE TABLE IF NOT EXISTS h_ops (op_id TEXT PRIMARY KEY, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS h_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL,
    username TEXT, action TEXT NOT NULL, detail TEXT);
  `);

  try { db.exec('ALTER TABLE h_users ADD COLUMN must_change INTEGER NOT NULL DEFAULT 0'); } catch {}
  const q = {
    userByName: db.prepare('SELECT * FROM h_users WHERE username = ?'),
    userById: db.prepare('SELECT * FROM h_users WHERE id = ?'),
    allUsers: db.prepare('SELECT id, username, name, role, active, created_at FROM h_users ORDER BY created_at'),
    insertUser: db.prepare('INSERT INTO h_users (id, username, name, role, salt, hash, active, must_change, created_at) VALUES (?,?,?,?,?,?,1,?,?)'),
    updateUser: db.prepare('UPDATE h_users SET name=?, role=?, active=? WHERE id=?'),
    setPassword: db.prepare('UPDATE h_users SET salt=?, hash=?, must_change=0 WHERE id=?'),
    deleteUser: db.prepare('DELETE FROM h_users WHERE id=?'),
    countUsers: db.prepare('SELECT COUNT(*) AS n FROM h_users'),
    insertSession: db.prepare('INSERT INTO h_sessions (token, user_id, created_at) VALUES (?,?,?)'),
    session: db.prepare('SELECT user_id FROM h_sessions WHERE token = ?'),
    deleteSession: db.prepare('DELETE FROM h_sessions WHERE token = ?'),
    deleteUserSessions: db.prepare('DELETE FROM h_sessions WHERE user_id = ?'),
    allEntities: db.prepare('SELECT collection, data FROM h_entities WHERE deleted = 0 ORDER BY updated_at'),
    upsertEntity: db.prepare(`INSERT INTO h_entities (collection, id, data, updated_at, deleted) VALUES (?,?,?,?,0)
      ON CONFLICT(collection, id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at, deleted=0`),
    deleteEntity: db.prepare('UPDATE h_entities SET deleted=1, updated_at=? WHERE collection=? AND id=?'),
    seenOp: db.prepare('SELECT op_id FROM h_ops WHERE op_id = ?'),
    recordOp: db.prepare('INSERT INTO h_ops (op_id, at) VALUES (?,?)'),
    audit: db.prepare('INSERT INTO h_audit (at, username, action, detail) VALUES (?,?,?,?)'),
    recentAudit: db.prepare('SELECT at, username, action, detail FROM h_audit ORDER BY id DESC LIMIT 100'),
  };

  if (q.countUsers.get().n === 0) {
    const { salt, hash } = hashPassword(DEFAULT_ADMIN.password);
    q.insertUser.run(crypto.randomUUID(), DEFAULT_ADMIN.username, DEFAULT_ADMIN.name, 'admin', salt, hash, 1, new Date().toISOString());
    console.log('🏥 مستشفى الزهراء: أُنشئ حساب الأدمن الأول (admin) — غيّر كلمة المرور بعد أول دخول.');
  }
  seedIfEmpty(db, q);

  const pub = u => u && ({ id: u.id, username: u.username, name: u.name, role: u.role, roleLabel: ROLES[u.role] || u.role, active: !!u.active, mustChange: !!u.must_change });
  const audit = (user, action, detail) => { try { q.audit.run(new Date().toISOString(), user ? user.username : null, action, detail || ''); } catch {} };

  function authUser(token) {
    if (!token || typeof token !== 'string') return null;
    const s = q.session.get(token);
    if (!s) return null;
    const u = q.userById.get(s.user_id);
    return u && u.active ? u : null;
  }
  function state() {
    const out = {};
    for (const c of COLLECTIONS) out[c] = [];
    for (const r of q.allEntities.all()) { try { out[r.collection].push(JSON.parse(r.data)); } catch {} }
    return out;
  }

  const ns = io.of('/hospital');
  const broadcast = (event, payload) => ns.emit(event, payload);

  function applyOp(user, op) {
    user = q.userById.get(user.id); /* إعادة تحقق: المعطَّل أو المنزَّل دوره لا يكتب عبر سوكت قديم */
    if (!user || !user.active) return { ok: false, error: 'الحساب معطَّل — سجّل الدخول من جديد' };
    if (user.must_change) return { ok: false, error: 'غيّر كلمة المرور الأولى أولًا' };
    if (!op || typeof op.opId !== 'string' || !op.opId) return { ok: false, error: 'عملية غير صالحة' };
    if (q.seenOp.get(op.opId)) return { ok: true, duplicate: true };
    const col = op.collection;
    if (!COLLECTIONS.includes(col)) return { ok: false, error: 'قسم غير معروف' };
    if (!canWrite(user.role, col)) return { ok: false, error: `دورك (${ROLES[user.role]}) لا يملك صلاحية الكتابة في هذا القسم` };
    const now = new Date().toISOString();
    db.exec('BEGIN');
    try {
      let item = null;
      if (op.action === 'upsert') {
        item = op.item;
        if (!item || typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(item.id)) { db.exec('ROLLBACK'); return { ok: false, error: 'معرّف عنصر غير صالح' }; }
        for (const k of ['amount','qty','price','discount','age','low']) if (item[k] !== undefined && (!Number.isFinite(Number(item[k])) || Number(item[k]) < 0)) { db.exec('ROLLBACK'); return { ok: false, error: 'قيمة رقمية غير صالحة: ' + k }; }
        item = { ...item, updatedAt: now, updatedBy: user.username };
        q.upsertEntity.run(col, item.id, JSON.stringify(item), now);
      } else if (op.action === 'delete') {
        if (typeof op.itemId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(op.itemId)) { db.exec('ROLLBACK'); return { ok: false, error: 'عنصر غير محدد' }; }
        q.deleteEntity.run(now, col, op.itemId);
        item = { id: op.itemId };
      } else { db.exec('ROLLBACK'); return { ok: false, error: 'إجراء غير معروف' }; }
      q.recordOp.run(op.opId, now);
      db.exec('COMMIT');
      audit(user, `${col}.${op.action}`, item.name || item.title || item.patientName || item.id);
      broadcast('h:changed', { collection: col, action: op.action, item, by: user.name, at: now });
      return { ok: true, item };
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} return { ok: false, error: 'خطأ في السيرفر' }; }
  }

  /* ---------- REST ---------- */
  const base = '/api/hospital';
  const needAuth = (req, res, next) => {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const user = authUser(token);
    if (!user) return res.status(401).json({ ok: false, error: 'سجّل الدخول أولًا' });
    if (user.must_change && !/\/(me|logout|change-password)$/.test(req.path))
      return res.status(403).json({ ok: false, error: 'غيّر كلمة المرور الأولى أولًا', mustChange: true });
    req.hUser = user; next();
  };
  const needAdmin = (req, res, next) => req.hUser.must_change ? res.status(403).json({ ok: false, error: 'غيّر كلمة المرور الأولى أولًا' }) : req.hUser.role === 'admin' ? next()
    : res.status(403).json({ ok: false, error: 'هذا الإجراء لمدير النظام فقط' });

  app.post(base + '/login', (req, res) => {
    const { username, password } = req.body || {};
    const u = typeof username === 'string' ? q.userByName.get(username.trim().toLowerCase()) : null;
    if (!u || !u.active || !verifyPassword(password || '', u.salt, u.hash))
      return res.status(401).json({ ok: false, error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
    const token = crypto.randomBytes(32).toString('hex');
    q.insertSession.run(token, u.id, new Date().toISOString());
    audit(u, 'login', '');
    res.json({ ok: true, token, user: pub(u), roles: ROLES, write: WRITE[u.role] || [] });
  });
  app.post(base + '/logout', needAuth, (req, res) => {
    q.deleteSession.run((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    res.json({ ok: true });
  });
  app.get(base + '/me', needAuth, (req, res) =>
    res.json({ ok: true, user: pub(req.hUser), roles: ROLES, write: WRITE[req.hUser.role] || [] }));
  app.get(base + '/state', needAuth, (req, res) => res.json({ ok: true, state: state() }));
  app.post(base + '/op', needAuth, (req, res) => {
    const r = applyOp(req.hUser, req.body);
    res.status(r.ok ? 200 : 403).json(r);
  });
  app.get(base + '/audit', needAuth, needAdmin, (req, res) => res.json({ ok: true, audit: q.recentAudit.all() }));

  /* إدارة المستخدمين — الأدمن فقط */
  app.get(base + '/users', needAuth, needAdmin, (req, res) =>
    res.json({ ok: true, users: q.allUsers.all().map(pub), roles: ROLES }));
  app.post(base + '/users', needAuth, needAdmin, (req, res) => {
    const { username, name, role, password } = req.body || {};
    const un = String(username || '').trim().toLowerCase();
    if (!/^[a-z0-9_.-]{3,32}$/.test(un)) return res.status(400).json({ ok: false, error: 'اسم المستخدم: حروف إنجليزية وأرقام، 3 أحرف على الأقل' });
    if (!name || !String(name).trim()) return res.status(400).json({ ok: false, error: 'الاسم الكامل مطلوب' });
    if (!ROLES[role]) return res.status(400).json({ ok: false, error: 'دور غير معروف' });
    if (!password || String(password).length < 6) return res.status(400).json({ ok: false, error: 'كلمة المرور 6 أحرف على الأقل' });
    if (q.userByName.get(un)) return res.status(409).json({ ok: false, error: 'اسم المستخدم موجود من قبل' });
    const { salt, hash } = hashPassword(password);
    const id = crypto.randomUUID();
    q.insertUser.run(id, un, String(name).trim(), role, salt, hash, 1, new Date().toISOString());
    audit(req.hUser, 'users.create', `${un} (${ROLES[role]})`);
    broadcast('h:users', { by: req.hUser.name });
    res.json({ ok: true, user: pub(q.userById.get(id)) });
  });
  app.put(base + '/users/:id', needAuth, needAdmin, (req, res) => {
    const u = q.userById.get(req.params.id);
    if (!u) return res.status(404).json({ ok: false, error: 'المستخدم غير موجود' });
    const { name, role, active, password } = req.body || {};
    if (role && !ROLES[role]) return res.status(400).json({ ok: false, error: 'دور غير معروف' });
    if (u.id === req.hUser.id && (active === false || (role && role !== 'admin')))
      return res.status(400).json({ ok: false, error: 'لا تستطيع تعطيل حسابك أو إنزال صلاحيتك' });
    if (password && String(password).length < 6) return res.status(400).json({ ok: false, error: 'كلمة المرور 6 أحرف على الأقل' });
    q.updateUser.run(name ? String(name).trim() : u.name, role || u.role,
      active === undefined ? u.active : (active ? 1 : 0), u.id);
    if (password) {
      const { salt, hash } = hashPassword(password);
      q.setPassword.run(salt, hash, u.id);
      q.deleteUserSessions.run(u.id);
    }
    if (active === false) q.deleteUserSessions.run(u.id);
    audit(req.hUser, 'users.update', u.username);
    broadcast('h:users', { by: req.hUser.name });
    res.json({ ok: true, user: pub(q.userById.get(u.id)) });
  });
  app.delete(base + '/users/:id', needAuth, needAdmin, (req, res) => {
    const u = q.userById.get(req.params.id);
    if (!u) return res.status(404).json({ ok: false, error: 'المستخدم غير موجود' });
    if (u.id === req.hUser.id) return res.status(400).json({ ok: false, error: 'لا تستطيع حذف حسابك' });
    q.deleteUserSessions.run(u.id);
    q.deleteUser.run(u.id);
    audit(req.hUser, 'users.delete', u.username);
    broadcast('h:users', { by: req.hUser.name });
    res.json({ ok: true });
  });
  app.post(base + '/change-password', needAuth, (req, res) => {
    const { current, next } = req.body || {};
    if (!verifyPassword(current || '', req.hUser.salt, req.hUser.hash))
      return res.status(401).json({ ok: false, error: 'كلمة المرور الحالية غير صحيحة' });
    if (!next || String(next).length < 6) return res.status(400).json({ ok: false, error: 'كلمة المرور الجديدة 6 أحرف على الأقل' });
    const { salt, hash } = hashPassword(next);
    q.setPassword.run(salt, hash, req.hUser.id);
    audit(req.hUser, 'password.change', '');
    res.json({ ok: true });
  });

  /* ---------- Socket.IO namespace ---------- */
  ns.use((socket, next) => {
    const user = authUser(socket.handshake.auth && socket.handshake.auth.token);
    if (!user || user.must_change) return next(new Error('unauthorized'));
    socket.hUser = user; next();
  });
  ns.on('connection', (socket) => {
    socket.emit('h:state', state());
    socket.on('h:op', (op, ack) => {
      const r = applyOp(socket.hUser, op);
      if (typeof ack === 'function') ack(r);
      if (!r.ok) socket.emit('h:state', state());
    });
  });

  return { ROLES, COLLECTIONS, WRITE, canWrite, state, applyOp, authUser, DEFAULT_ADMIN };
}

/* بيانات بداية واقعية حتى يظهر النظام حيًا من أول فتح (تُحذف وتُعدّل من الواجهة) */
function seedIfEmpty(db, q) {
  const n = db.prepare('SELECT COUNT(*) AS n FROM h_entities').get().n;
  if (n > 0) return;
  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  const seed = {
    departments: [
      { id: 'dep-1', name: 'الطوارئ', head: '', phone: '' }, { id: 'dep-2', name: 'الباطنية', head: '', phone: '' },
      { id: 'dep-3', name: 'الجراحة العامة', head: '', phone: '' }, { id: 'dep-4', name: 'الأطفال', head: '', phone: '' },
      { id: 'dep-5', name: 'النساء والتوليد', head: '', phone: '' }, { id: 'dep-6', name: 'العظام', head: '', phone: '' },
    ],
    doctors: [
      { id: 'doc-1', name: 'د. سارة عبدالله', specialty: 'باطنية', department: 'الباطنية', phone: '', status: 'متاح' },
      { id: 'doc-2', name: 'د. محمد خالد', specialty: 'جراحة عامة', department: 'الجراحة العامة', phone: '', status: 'متاح' },
      { id: 'doc-3', name: 'د. نور الدين حسن', specialty: 'أطفال', department: 'الأطفال', phone: '', status: 'في عيادة' },
    ],
    rooms: [
      { id: 'room-1', name: 'غرفة 101', department: 'الباطنية', type: 'عادية' },
      { id: 'room-2', name: 'غرفة 102', department: 'الجراحة العامة', type: 'عادية' },
      { id: 'room-3', name: 'العناية المكثفة', department: 'الطوارئ', type: 'عناية مكثفة' },
    ],
    beds: [
      { id: 'bed-1', name: 'سرير 101-أ', room: 'غرفة 101', status: 'شاغر' },
      { id: 'bed-2', name: 'سرير 101-ب', room: 'غرفة 101', status: 'شاغر' },
      { id: 'bed-3', name: 'سرير 102-أ', room: 'غرفة 102', status: 'شاغر' },
      { id: 'bed-4', name: 'سرير عناية 1', room: 'العناية المكثفة', status: 'شاغر' },
    ],
    medicines: [
      { id: 'med-1', name: 'باراسيتامول 500mg', qty: 500, price: 50, unit: 'قرص', expiry: '', low: 50 },
      { id: 'med-2', name: 'أموكسيسيلين 250mg', qty: 300, price: 120, unit: 'كبسولة', expiry: '', low: 40 },
      { id: 'med-3', name: 'محلول ملحي 500ml', qty: 120, price: 300, unit: 'قارورة', expiry: '', low: 20 },
      { id: 'med-4', name: 'إنسولين', qty: 40, price: 2500, unit: 'قارورة', expiry: '', low: 10 },
    ],
    patients: [
      { id: 'pat-1', name: 'مريض تجريبي', age: 35, gender: 'ذكر', phone: '', blood: 'O+', allergies: '', chronic: '', registeredAt: today },
    ],
  };
  for (const [col, items] of Object.entries(seed))
    for (const item of items) q.upsertEntity.run(col, item.id, JSON.stringify(item), now);
}

module.exports = { initHospital, ROLES, COLLECTIONS, WRITE, canWrite, DEFAULT_ADMIN };
