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
  'medicines','pharmacyTxns','labOrders','radiologyOrders','invoices','payments','rooms','beds','admissions','emergencies'];

/* صلاحيات القراءة حسب الدور: أقل امتياز — المحاسب لا يرى التشخيصات،
   والاستقبال لا يرى الفواتير ولا النتائج السريرية، والصيدلي لا يرى الكشف */
const READ = {
  admin: COLLECTIONS,
  doctor: ['patients','appointments','doctors','departments','visits','prescriptions','medicines','labOrders','radiologyOrders','rooms','beds','admissions','emergencies'],
  nurse: ['patients','appointments','doctors','departments','visits','prescriptions','medicines','labOrders','radiologyOrders','rooms','beds','admissions','emergencies'],
  pharmacist: ['patients','doctors','departments','prescriptions','medicines','pharmacyTxns','invoices','payments'],
  lab: ['patients','doctors','departments','labOrders'],
  radiology: ['patients','doctors','departments','radiologyOrders'],
  reception: ['patients','appointments','doctors','departments','rooms','beds','admissions','emergencies'],
  accountant: ['patients','appointments','doctors','departments','medicines','pharmacyTxns','invoices','payments','admissions'],
};
const canRead = (role, col) => Array.isArray(READ[role]) && READ[role].includes(col);
/* صلاحيات الكتابة لكل دور */
const WRITE = {
  admin: COLLECTIONS,
  doctor: ['visits','prescriptions','labOrders','radiologyOrders','admissions','emergencies','appointments'],
  nurse: ['visits','admissions','emergencies','beds','appointments'],
  pharmacist: ['medicines','prescriptions','pharmacyTxns'],
  lab: ['labOrders'],
  radiology: ['radiologyOrders'],
  reception: ['patients','appointments','emergencies','admissions'],
  accountant: ['invoices','payments'],
};
const validRole = r => typeof r === 'string' && Object.hasOwn(ROLES, r);
const canWrite = (role, col) => Array.isArray(WRITE[role]) && WRITE[role].includes(col);

/* كلمة الأدمن الأولى: من متغير بيئة إن ضُبط، وإلا عشوائية تُطبع مرة واحدة
   في كونسول السيرفر عند أول تشغيل — لا كلمة معروفة منشورة في الكود */
const DEFAULT_ADMIN = { email: (process.env.HOSPITAL_ADMIN_EMAIL || 'admin@alzahraa.local').trim().toLowerCase(), password: process.env.HOSPITAL_ADMIN_PASSWORD || null, name: 'مدير مستشفى الزهراء' };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const normEmail = v => String(v || '').trim().toLowerCase();
const validEmail = v => typeof v === 'string' && v.length <= 254 && EMAIL_RE.test(v);
const MIN_PASSWORD = 8;
const SESSION_DAYS = 7;
const tokenHash = t => crypto.createHash('sha256').update(String(t)).digest('hex');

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
  try { db.exec("ALTER TABLE h_users ADD COLUMN avatar TEXT NOT NULL DEFAULT ''"); } catch {}
  for (const col of ['specialty','whatsapp','call_phone'])
    try { db.exec(`ALTER TABLE h_users ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`); } catch {}
  try { db.exec("ALTER TABLE h_users ADD COLUMN status TEXT NOT NULL DEFAULT 'approved'"); } catch {}
  try { db.exec("ALTER TABLE h_users ADD COLUMN email TEXT NOT NULL DEFAULT ''"); } catch {}
  /* ترحيل آمن لاسم المستخدم -> الإيميل: الحسابات الحالية بلا إيميل تأخذ
     إيميلًا محليًا من اسمها القديم (admin -> admin@alzahraa.local) حتى لا
     يُقفل صاحبها، ويغيّره لاحقًا من بروفايله. كلمات المرور لا تتغير. */
  {
    const rows = db.prepare('SELECT id, username, email, role FROM h_users').all();
    /* إصلاح ترحيل سابق خاطئ: حساب باسم مستخدم قديم أخذ user@alzahraa.local */
    const broken = r => /^user(\+\d+)?@alzahraa\.local$/.test(normEmail(r.email))
      && String(r.username || '').trim() && String(r.username).trim().toLowerCase() !== 'user';
    const taken = new Set(rows.filter(r => !broken(r)).map(r => normEmail(r.email)).filter(e => e && validEmail(e)));
    const setEmail = db.prepare('UPDATE h_users SET email=? WHERE id=?');
    for (const r of rows) {
      let em = normEmail(r.email);
      if (em && validEmail(em) && !broken(r)) { if (em !== r.email) setEmail.run(em, r.id); continue; }
      const baseName = String(r.username || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '')
        || (r.role === 'admin' ? 'admin' : 'user');
      em = validEmail(String(r.username || '').trim().toLowerCase()) ? String(r.username).trim().toLowerCase() : baseName + '@alzahraa.local';
      let n = 2; const root = em;
      while (taken.has(em)) em = root.replace('@', '+' + (n++) + '@');
      taken.add(em); setEmail.run(em, r.id);
    }
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS h_users_email_unique ON h_users(email) WHERE email <> ''");
  }
  db.exec("CREATE TABLE IF NOT EXISTS h_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '')");
  db.exec(`CREATE TABLE IF NOT EXISTS h_announcements (id TEXT PRIMARY KEY, from_id TEXT NOT NULL,
    from_name TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS h_messages (id TEXT PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '', file_name TEXT NOT NULL DEFAULT '', file_type TEXT NOT NULL DEFAULT '',
    file_size INTEGER NOT NULL DEFAULT 0, file_data TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL, read_at TEXT)`);
  db.exec(`CREATE TABLE IF NOT EXISTS h_uploads (id TEXT PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '', file_name TEXT NOT NULL, file_type TEXT NOT NULL DEFAULT '',
    file_size INTEGER NOT NULL DEFAULT 0, total_chunks INTEGER NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS h_upload_chunks (upload_id TEXT NOT NULL, idx INTEGER NOT NULL,
    data TEXT NOT NULL, PRIMARY KEY (upload_id, idx))`);
  const q = {
    userByEmail: db.prepare('SELECT * FROM h_users WHERE email = ?'),
    userById: db.prepare('SELECT * FROM h_users WHERE id = ?'),
    allUsers: db.prepare('SELECT id, email, name, role, active, status, avatar, specialty, whatsapp, call_phone, created_at FROM h_users ORDER BY created_at'),
    setAvatar: db.prepare('UPDATE h_users SET avatar=? WHERE id=?'),
    setEmail: db.prepare('UPDATE h_users SET email=?, username=? WHERE id=?'),
    setProfile: db.prepare('UPDATE h_users SET name=?, specialty=?, whatsapp=?, call_phone=? WHERE id=?'),
    getSetting: db.prepare('SELECT value FROM h_settings WHERE key=?'),
    setSetting: db.prepare('INSERT INTO h_settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'),
    insertUser: db.prepare('INSERT INTO h_users (id, username, email, name, role, salt, hash, active, must_change, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)'),
    pendingCount: db.prepare("SELECT COUNT(*) AS n FROM h_users WHERE status='pending'"),
    adminIds: db.prepare("SELECT id FROM h_users WHERE role='admin' AND active=1 AND status='approved'"),
    setStatus: db.prepare('UPDATE h_users SET status=?, active=?, role=?, must_change=? WHERE id=?'),
    reapply: db.prepare("UPDATE h_users SET name=?, role=?, salt=?, hash=?, active=0, must_change=0, status='pending', created_at=? WHERE id=?"),
    updateUser: db.prepare('UPDATE h_users SET name=?, role=?, active=? WHERE id=?'),
    setPassword: db.prepare('UPDATE h_users SET salt=?, hash=?, must_change=0 WHERE id=?'),
    resetPassword: db.prepare('UPDATE h_users SET salt=?, hash=?, must_change=1 WHERE id=?'),
    deleteUser: db.prepare('DELETE FROM h_users WHERE id=?'),
    countUsers: db.prepare('SELECT COUNT(*) AS n FROM h_users'),
    insertSession: db.prepare('INSERT INTO h_sessions (token, user_id, created_at) VALUES (?,?,?)'),
    session: db.prepare('SELECT user_id, created_at FROM h_sessions WHERE token = ?'),
    deleteOtherSessions: db.prepare('DELETE FROM h_sessions WHERE user_id = ? AND token <> ?'),
    deleteExpiredSessions: db.prepare('DELETE FROM h_sessions WHERE created_at < ?'),
    deleteSession: db.prepare('DELETE FROM h_sessions WHERE token = ?'),
    deleteUserSessions: db.prepare('DELETE FROM h_sessions WHERE user_id = ?'),
    allEntities: db.prepare('SELECT collection, data FROM h_entities WHERE deleted = 0 ORDER BY updated_at'),
    entity: db.prepare('SELECT collection, id, data, deleted FROM h_entities WHERE collection=? AND id=?'),
    entityByName: db.prepare("SELECT collection, id, data, deleted FROM h_entities WHERE collection=? AND deleted=0"),
    deletedEntities: db.prepare('SELECT collection, id, data, updated_at FROM h_entities WHERE deleted=1 ORDER BY updated_at DESC LIMIT 200'),
    restoreEntity: db.prepare('UPDATE h_entities SET deleted=0, updated_at=? WHERE collection=? AND id=? AND deleted=1'),
    upsertEntity: db.prepare(`INSERT INTO h_entities (collection, id, data, updated_at, deleted) VALUES (?,?,?,?,0)
      ON CONFLICT(collection, id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at, deleted=0`),
    deleteEntity: db.prepare('UPDATE h_entities SET deleted=1, updated_at=? WHERE collection=? AND id=?'),
    seenOp: db.prepare('SELECT op_id FROM h_ops WHERE op_id = ?'),
    recordOp: db.prepare('INSERT INTO h_ops (op_id, at) VALUES (?,?)'),
    audit: db.prepare('INSERT INTO h_audit (at, username, action, detail) VALUES (?,?,?,?)'),
    recentAudit: db.prepare('SELECT at, username, action, detail FROM h_audit ORDER BY id DESC LIMIT 100'),
    insertMessage: db.prepare('INSERT INTO h_messages (id, from_id, to_id, body, file_name, file_type, file_size, file_data, created_at) VALUES (?,?,?,?,?,?,?,?,?)'),
    thread: db.prepare(`SELECT id, from_id, to_id, body, file_name, file_type, file_size, (file_data<>'') AS has_file, created_at, read_at FROM h_messages WHERE (from_id=? AND to_id=?) OR (from_id=? AND to_id=?) ORDER BY created_at DESC LIMIT 300`),
    markRead: db.prepare('UPDATE h_messages SET read_at=? WHERE to_id=? AND from_id=? AND read_at IS NULL'),
    unread: db.prepare('SELECT from_id, COUNT(*) AS n FROM h_messages WHERE to_id=? AND read_at IS NULL GROUP BY from_id'),
    lastMessages: db.prepare(`SELECT from_id, to_id, body, file_name, file_type, created_at FROM h_messages
      WHERE from_id=? OR to_id=? ORDER BY created_at DESC LIMIT 400`),
    insertAnnouncement: db.prepare('INSERT INTO h_announcements (id, from_id, from_name, title, body, created_at) VALUES (?,?,?,?,?,?)'),
    recentAnnouncements: db.prepare('SELECT * FROM h_announcements ORDER BY created_at DESC LIMIT 50'),
    countUploads: db.prepare('SELECT COUNT(*) AS n FROM h_uploads WHERE from_id=?'),
    insertUpload: db.prepare('INSERT INTO h_uploads (id, from_id, to_id, body, file_name, file_type, file_size, total_chunks, created_at) VALUES (?,?,?,?,?,?,?,?,?)'),
    uploadById: db.prepare('SELECT * FROM h_uploads WHERE id=?'),
    insertChunk: db.prepare('INSERT INTO h_upload_chunks (upload_id, idx, data) VALUES (?,?,?) ON CONFLICT(upload_id, idx) DO UPDATE SET data=excluded.data'),
    uploadChunks: db.prepare('SELECT idx, data FROM h_upload_chunks WHERE upload_id=? ORDER BY idx'),
    deleteUpload: db.prepare('DELETE FROM h_uploads WHERE id=?'),
    deleteUploadChunks: db.prepare('DELETE FROM h_upload_chunks WHERE upload_id=?'),
    messageById: db.prepare('SELECT * FROM h_messages WHERE id=?'),
    messageUsers: db.prepare("SELECT id, name, role, avatar, specialty, whatsapp, call_phone FROM h_users WHERE active=1 AND status='approved' ORDER BY name"),
  };

  if (q.countUsers.get().n === 0) {
    const firstPassword = DEFAULT_ADMIN.password || crypto.randomBytes(9).toString('base64url');
    const { salt, hash } = hashPassword(firstPassword);
    q.insertUser.run(crypto.randomUUID(), DEFAULT_ADMIN.email, DEFAULT_ADMIN.email, DEFAULT_ADMIN.name, 'admin', salt, hash, 1, 1, 'approved', new Date().toISOString());
    console.log('🏥 مستشفى الزهراء: أُنشئ حساب الأدمن الأول.');
    console.log('🔐 إيميل الأدمن: ' + DEFAULT_ADMIN.email);
    if (DEFAULT_ADMIN.password) console.log('🔐 كلمة المرور الأولى من متغير البيئة HOSPITAL_ADMIN_PASSWORD.');
    else console.log('🔐 كلمة المرور الأولى (تظهر مرة واحدة هنا فقط): ' + firstPassword);
    console.log('🔐 سجّل الدخول بها فورًا وغيّرها — النظام يجبرك على تغييرها عند أول دخول.');
  }
  seedIfEmpty(db, q);
  /* إيميل دخول الأدمن يظهر في كونسول السيرفر عند كل تشغيل حتى لا يضيع */
  try {
    for (const a of db.prepare("SELECT email FROM h_users WHERE role='admin' AND active=1 AND status='approved' ORDER BY created_at").all())
      console.log('🔐 إيميل دخول الأدمن: ' + a.email + ' (بنفس كلمة مروره الحالية)');
  } catch {}

  const pub = u => u && ({ id: u.id, email: u.email || '', name: u.name, role: u.role, roleLabel: ROLES[u.role] || u.role, active: !!u.active, status: u.status || 'approved', mustChange: !!u.must_change, avatar: u.avatar || '', specialty: u.specialty || '', whatsapp: u.whatsapp || '', callPhone: u.call_phone || '' });
  const pubProfile = u => { const p = pub(u); if (p) { delete p.status; delete p.mustChange; delete p.email; } return p; }; /* الإيميل لصاحبه والأدمن فقط */
  const audit = (user, action, detail) => { try { q.audit.run(new Date().toISOString(), user ? (user.email || user.username) : null, action, detail || ''); } catch {} };

  function authUser(token) {
    if (!token || typeof token !== 'string') return null;
    const s = q.session.get(tokenHash(token));
    if (!s) return null;
    if (Date.now() - Date.parse(s.created_at) > SESSION_DAYS * 864e5) { q.deleteSession.run(tokenHash(token)); return null; }
    const u = q.userById.get(s.user_id);
    return u && u.active && (u.status || 'approved') === 'approved' ? u : null;
  }
  const sanitize = (role, col, item) => {
    if (!item || role === 'admin' || role === 'doctor' || role === 'nurse') return item;
    const it = { ...item };
    if (col === 'appointments' && role === 'accountant') { delete it.notes; return it; }
    if (col !== 'patients') return item;
    if (role === 'accountant') { delete it.allergies; delete it.chronic; delete it.address; delete it.blood; }
    if (role === 'reception') { delete it.allergies; delete it.chronic; delete it.blood; }
    if (role === 'lab' || role === 'radiology') { delete it.address; delete it.phone; delete it.chronic; }
    if (role === 'pharmacist') { delete it.address; delete it.phone; } /* المزمن يبقى للصيدلي: تحقق صرف آمن */
    return it;
  };
  /* الصيدلي يرى فواتير/دفعات الصيدلية المرتبطة فقط، لا كل مالية المستشفى */
  const visibleTo = (role, col, item) => {
    if (role !== 'pharmacist' || !item) return true;
    if (col === 'invoices') return item.source === 'pharmacy' || String(item.service || '').startsWith('صيدلية:');
    if (col === 'payments') return item.source === 'pharmacy';
    return true;
  };
  function state(role) {
    const out = {};
    for (const c of COLLECTIONS) out[c] = [];
    for (const r of q.allEntities.all()) {
      if (role && !canRead(role, r.collection)) continue;
      try { const d = JSON.parse(r.data); if (visibleTo(role, r.collection, d)) out[r.collection].push(sanitize(role, r.collection, d)); } catch {}
    }
    return out;
  }
  const findByName = (col, name) => {
    const n = String(name || '').trim().toLowerCase();
    if (!n) return null;
    for (const r of q.entityByName.all(col)) {
      try { const d = JSON.parse(r.data); if (String(d.name || '').trim().toLowerCase() === n) return d; } catch {}
    }
    return null;
  };
  const prevOf = (col, id) => { const r = q.entity.get(col, id); if (!r || r.deleted) return null; try { return JSON.parse(r.data); } catch { return null; } };
  const saveEntity = (col, item, now, user) => {
    const it = { ...item, updatedAt: now, updatedBy: user.email || user.username };
    q.upsertEntity.run(col, it.id, JSON.stringify(it), now);
    return it;
  };

  const ns = io.of('/hospital');
  const broadcast = (event, payload) => ns.emit(event, payload);
  /* بث تغيير قسم لمن يملك قراءته فقط — لا تسريب سريري/مالي عبر السوكت */
  const broadcastChanged = (col, payload) => {
    for (const sk of ns.sockets.values()) if (sk.hUser && canRead(sk.hUser.role, col) && visibleTo(sk.hUser.role, col, payload.item)) sk.emit('h:changed', { ...payload, item: sanitize(sk.hUser.role, col, payload.item) });
  };
  const broadcastTo = (userId, event, payload) => ns.to('user:' + userId).emit(event, payload);
  const kickUser = userId => { try { ns.in('user:' + userId).disconnectSockets(true); } catch {} };
  const broadcastUsers = byName => {
    broadcast('h:users', { by: byName });
    for (const a of q.adminIds.all()) broadcastTo(a.id, 'h:users', { by: byName, pendingCount: q.pendingCount.get().n });
  };
  const kickTokenSockets = th => { for (const sk of ns.sockets.values()) if (sk.hTokenHash === th) sk.disconnect(true); };
  const kickUserOtherSockets = (userId, keepTh) => { for (const sk of ns.sockets.values()) if (sk.hUser && sk.hUser.id === userId && sk.hTokenHash !== keepTh) sk.disconnect(true); };

  /* قائمة الأطباء = كل طبيب مسجل معتمد ونشط تلقائيًا + الأطباء اليدويون.
     الخلل السابق: الأطباء قسم منفصل عن حسابات المستخدمين، فالطبيب المسجل
     لا يظهر إلا إذا أُضيف يدويًا مرة ثانية. المزامنة هنا تربط الحساب بسجل
     طبيب واحد (userId)، وتتبنى سجلًا يدويًا بنفس الاسم بدل تكراره، وتُبقي
     القسم/الحالة اللذين يحررهما الأدمن، بينما الاسم/التخصص/الهاتف/الصورة
     من بروفايل الطبيب نفسه. */
  const normName = v => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const doctorEntities = () => {
    const out = [];
    for (const r of q.entityByName.all('doctors')) { try { out.push(JSON.parse(r.data)); } catch {} }
    return out;
  };
  function syncDoctor(userId, actor) {
    const u = q.userById.get(userId);
    const now = new Date().toISOString();
    const entities = doctorEntities();
    let prev = entities.find(d => d.userId === userId) || null;
    const isDoctor = u && u.role === 'doctor' && u.active && (u.status || 'approved') === 'approved';
    if (isDoctor) {
      let adoptedManual = !!(prev && prev.adoptedManual);
      if (!prev) {
        prev = entities.find(d => !d.userId && normName(d.name) === normName(u.name)) || null;
        adoptedManual = !!prev;
      }
      const item = {
        ...(prev || {}),
        id: prev ? prev.id : 'user-' + u.id,
        userId: u.id, registered: true, adoptedManual,
        name: u.name,
        specialty: u.specialty || (prev && prev.specialty) || '',
        department: (prev && prev.department) || '',
        phone: u.call_phone || u.whatsapp || (prev && prev.phone) || '',
        whatsapp: u.whatsapp || '', callPhone: u.call_phone || '',
        avatar: u.avatar || '',
        status: (prev && prev.status) || 'متاح',
      };
      const saved = saveEntity('doctors', item, now, actor || u);
      broadcastChanged('doctors', { collection: 'doctors', action: 'upsert', item: saved, by: (actor && actor.name) || u.name, at: now });
      return saved;
    }
    if (prev) {
      if (prev.adoptedManual) {
        /* كان سجلًا يدويًا قبل ربطه بالحساب: يعود يدويًا ولا يختفي */
        const item = { ...prev };
        delete item.userId; delete item.username; delete item.email; delete item.registered; delete item.adoptedManual;
        const saved = saveEntity('doctors', item, now, actor || { email: 'system', name: 'النظام' });
        broadcastChanged('doctors', { collection: 'doctors', action: 'upsert', item: saved, by: (actor && actor.name) || 'النظام', at: now });
        return saved;
      }
      q.deleteEntity.run(now, 'doctors', prev.id);
      broadcastChanged('doctors', { collection: 'doctors', action: 'delete', item: { id: prev.id }, by: (actor && actor.name) || 'النظام', at: now });
    }
    return null;
  }
  /* ترحيل البيانات القديمة عند كل تشغيل: كل طبيب مسجل من قبل يظهر فورًا،
     وسجل مرتبط بحساب لم يعد طبيبًا نشطًا يُنظَّف */
  for (const u of q.allUsers.all()) syncDoctor(u.id, null);
  for (const d of doctorEntities()) if (d.userId) syncDoctor(d.userId, null);

  function applyOp(user, op) {
    user = q.userById.get(user.id); /* إعادة تحقق: المعطَّل أو المنزَّل دوره لا يكتب عبر سوكت قديم */
    if (!user || !user.active || (user.status || 'approved') !== 'approved') return { ok: false, error: 'الحساب معطَّل أو بانتظار الموافقة — سجّل الدخول من جديد' };
    if (user.must_change) return { ok: false, error: 'غيّر كلمة المرور الأولى أولًا' };
    if (!op || typeof op.opId !== 'string' || !op.opId) return { ok: false, error: 'عملية غير صالحة' };
    if (q.seenOp.get(op.opId)) return { ok: true, duplicate: true };
    const col = op.collection;
    if (!COLLECTIONS.includes(col)) return { ok: false, error: 'قسم غير معروف' };
    if ((op.action === 'delete' || op.action === 'restore') && user.role !== 'admin')
      return { ok: false, error: 'الحذف والاسترجاع لمدير النظام فقط — عدّل العنصر أو راجع الأدمن' };
    if (!canWrite(user.role, col)) return { ok: false, error: `دورك (${ROLES[user.role]}) لا يملك صلاحية الكتابة في هذا القسم` };
    const now = new Date().toISOString();
    db.exec('BEGIN');
    try {
      let item = null;
      const linked = []; /* تغييرات مترابطة تُبث مع العملية */
      if (op.action === 'upsert') {
        item = op.item;
        if (!item || typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(item.id)) { db.exec('ROLLBACK'); return { ok: false, error: 'معرّف عنصر غير صالح' }; }
        for (const k of ['amount','qty','price','discount','age','low','unitPrice','total','paid']) if (item[k] !== undefined && (!Number.isFinite(Number(item[k])) || Number(item[k]) < 0)) { db.exec('ROLLBACK'); return { ok: false, error: 'قيمة رقمية غير صالحة: ' + k }; }
        if (item.age !== undefined && Number(item.age) > 150) { db.exec('ROLLBACK'); return { ok: false, error: 'العمر غير منطقي' }; }
        if (JSON.stringify(item).length > 512 * 1024) { db.exec('ROLLBACK'); return { ok: false, error: 'بيانات العنصر كبيرة جدًا — الملفات تُرسل من قسم المراسلة' }; }
        if (col === 'invoices' && Number(item.discount || 0) > Number(item.amount || 0)) { db.exec('ROLLBACK'); return { ok: false, error: 'الخصم لا يمكن أن يتجاوز مبلغ الفاتورة' }; }
        const prev = prevOf(col, item.id);
        if (col === 'doctors') {
          if (prev && prev.userId) {
            /* طبيب مسجل: بياناته من بروفايله، والأدمن يحرر القسم والحالة فقط */
            item = { ...prev, department: item.department !== undefined ? item.department : (prev.department || ''),
              status: item.status !== undefined ? item.status : (prev.status || 'متاح') };
          } else {
            delete item.userId; delete item.username; delete item.email; delete item.registered; delete item.adoptedManual;
            const clash = q.allUsers.all().find(x => x.role === 'doctor' && x.active &&
              (x.status || 'approved') === 'approved' && normName(x.name) === normName(item.name));
            if (clash && doctorEntities().some(d => d.userId === clash.id && d.id !== item.id)) {
              db.exec('ROLLBACK');
              return { ok: false, error: 'هذا الطبيب مسجل في النظام ويظهر في قائمة الأطباء تلقائيًا — لا حاجة لإضافته يدويًا' };
            }
            if (clash) { item.userId = clash.id; delete item.email; item.registered = true; item.adoptedManual = true; }
          }
        }
        /* صلاحيات على مستوى الحقل والانتقال */
        if (user.role === 'doctor' && (col === 'labOrders' || col === 'radiologyOrders')) {
          const field = col === 'labOrders' ? 'result' : 'report';
          item[field] = prev ? (prev[field] || '') : '';
          if (!prev) item.status = 'جديد';
          else if (item.status === 'اكتمل' && prev.status !== 'اكتمل') item.status = prev.status;
        }
        if (user.role === 'pharmacist' && col === 'prescriptions') {
          if (!prev) { db.exec('ROLLBACK'); return { ok: false, error: 'الصيدلي يصرف وصفات الأطباء ولا ينشئ وصفة جديدة' }; }
          item = { ...prev, status: item.status, qty: item.qty !== undefined ? item.qty : prev.qty };
        }
        /* قيود حقول حسب الدور: لا قرار سريري لغير أهله، ولا تلاعب بإيصال/مخزون */
        if (user.role === 'nurse' && col === 'visits') {
          item.diagnosis = prev ? (prev.diagnosis || '') : '';
          item.plan = prev ? (prev.plan || '') : '';
          if (prev) item.doctor = prev.doctor;
        }
        if ((user.role === 'lab' && col === 'labOrders') || (user.role === 'radiology' && col === 'radiologyOrders')) {
          const field = col === 'labOrders' ? 'result' : 'report';
          if (prev) item = { ...prev, [field]: item[field] !== undefined ? item[field] : prev[field],
            status: item.status !== undefined ? item.status : prev.status };
        }
        if (user.role === 'reception' && col === 'admissions' && prev && prev.status === 'منوم' && item.status !== 'منوم') {
          db.exec('ROLLBACK'); return { ok: false, error: 'خروج/تحويل المنوم قرار طبيب أو ممرض أو أدمن، لا الاستقبال' };
        }
        if (user.role === 'reception' && col === 'emergencies' && prev) {
          item.triage = prev.triage;
          if (prev.status === 'في الطوارئ' && item.status === 'خرج') item.status = prev.status;
        }
        if (user.role === 'accountant' && col === 'payments' && prev) {
          item = { ...prev, method: item.method !== undefined ? item.method : prev.method,
            date: item.date !== undefined ? item.date : prev.date };
        }
        if (user.role === 'pharmacist' && col === 'medicines' && prev) {
          item.qty = prev.qty; /* العداد يتغير بالبيع/الشراء/الصرف فقط، لا بتعديل مباشر */
        }
        if (col === 'prescriptions' && item.status === 'تم الصرف' && (!prev || prev.status !== 'تم الصرف') && !['pharmacist','admin'].includes(user.role)) {
          db.exec('ROLLBACK'); return { ok: false, error: 'صرف الوصفة للصيدلي فقط' };
        }
        if (user.role === 'accountant' && col === 'invoices' && prev && Number(prev.paid || 0) > 0 &&
            (Number(item.amount || 0) !== Number(prev.amount || 0) || Number(item.discount || 0) !== Number(prev.discount || 0) || item.patientName !== prev.patientName)) {
          db.exec('ROLLBACK'); return { ok: false, error: 'فاتورة عليها دفعات: لا يُعدَّل مبلغها أو خصمها أو مريضها' };
        }
        if (col === 'appointments' && item.doctor && item.date && item.time) {
          for (const r of q.entityByName.all('appointments')) { try { const d = JSON.parse(r.data);
            if (d.id !== item.id && d.doctor === item.doctor && d.date === item.date && d.time === item.time && d.status !== 'ألغي') {
              db.exec('ROLLBACK'); return { ok: false, error: `تعارض موعد: ${item.doctor} عنده موعد ${item.date} ${item.time}` }; } } catch {} }
        }
        if (col === 'invoices' && Number(item.amount || 0) <= 0) { db.exec('ROLLBACK'); return { ok: false, error: 'مبلغ الفاتورة يجب أن يكون أكبر من صفر' }; }
        if (col === 'payments') {
          if (Number(item.amount || 0) <= 0) { db.exec('ROLLBACK'); return { ok: false, error: 'المبلغ المدفوع يجب أن يكون أكبر من صفر' }; }
          const invId0 = String(item.invoiceId || '').trim();
          if (invId0 && !prevOf('invoices', invId0)) { db.exec('ROLLBACK'); return { ok: false, error: 'رقم الفاتورة المرتبطة غير موجود — اختر فاتورة من القائمة' }; }
        }

        /* ترابط: صرف الوصفة ينقص المخزون، وإلغاء الصرف يعيده، وتعديل الكمية يعدّل الفرق */
        if (col === 'prescriptions') {
          const wasDispensed = prev && prev.status === 'تم الصرف';
          const isDispensed = item.status === 'تم الصرف';
          const qtyOf = x => Math.max(1, Math.floor(Number(x && x.qty) || 1));
          if (wasDispensed && (!isDispensed || prev.medicine !== item.medicine || qtyOf(prev) !== qtyOf(item))) {
            const oldMed = findByName('medicines', prev.medicine);
            if (oldMed) { oldMed.qty = Number(oldMed.qty || 0) + qtyOf(prev); linked.push(['medicines', saveEntity('medicines', oldMed, now, user)]); }
          }
          if (isDispensed && (!wasDispensed || prev.medicine !== item.medicine || qtyOf(prev) !== qtyOf(item))) {
            const med = findByName('medicines', item.medicine);
            if (!med) { db.exec('ROLLBACK'); return { ok: false, error: 'الدواء غير موجود في مخزون الصيدلية: ' + (item.medicine || '') }; }
            if (med.expiry && med.expiry < now.slice(0,10)) { db.exec('ROLLBACK'); return { ok: false, error: `الدواء ${med.name} منتهي الصلاحية (${med.expiry}) — لا يُصرف` }; }
            if (Number(med.qty || 0) < qtyOf(item)) { db.exec('ROLLBACK'); return { ok: false, error: `مخزون ${med.name} لا يكفي: المتاح ${Number(med.qty || 0)} والمطلوب ${qtyOf(item)}` }; }
            med.qty = Number(med.qty || 0) - qtyOf(item);
            linked.push(['medicines', saveEntity('medicines', med, now, user)]);
          }
        }

        /* صرف الوصفة ينشئ فاتورة صيدلية مرتبطة يراها المحاسب، وإلغاء الصرف يحذفها إن لم تُدفع */
        if (col === 'prescriptions') {
          const rxInvId = 'inv-rx-' + item.id.slice(0, 40);
          if (item.status === 'تم الصرف') {
            const med = findByName('medicines', item.medicine);
            const qty = Math.max(1, Math.floor(Number(item.qty) || 1));
            const amount = Number(med ? med.price || 0 : 0) * qty;
            const prevInv = prevOf('invoices', rxInvId);
            const paid = prevInv ? Number(prevInv.paid || 0) : 0;
            if (amount > 0) linked.push(['invoices', saveEntity('invoices', { id: rxInvId,
              patientName: item.patientName, service: `صيدلية: ${item.medicine} × ${qty} (وصفة)`,
              amount, discount: 0, paid, remaining: Math.max(0, amount - paid),
              status: paid >= amount ? 'مدفوعة' : paid > 0 ? 'مدفوعة جزئيًا' : 'غير مدفوعة',
              date: item.date || now.slice(0, 10), source: 'pharmacy', txnId: item.id }, now, user)]);
          } else {
            const prevInv = prevOf('invoices', rxInvId);
            if (prevInv && Number(prevInv.paid || 0) <= 0) {
              q.deleteEntity.run(now, 'invoices', rxInvId);
              linked.push(['invoices', { id: rxInvId }, 'delete']);
            }
          }
        }

        /* ترابط: التنويم يشغل السرير، والخروج/التحويل يحرّره، وسرير مشغول بمريض آخر يُرفض */
        if (col === 'admissions') {
          const wasActive = prev && prev.status === 'منوم';
          const isActive = item.status === 'منوم';
          if (wasActive && (!isActive || prev.bed !== item.bed)) {
            const oldBed = findByName('beds', prev.bed);
            if (oldBed && oldBed.patientName === prev.patientName) {
              oldBed.status = 'شاغر'; oldBed.patientName = '';
              linked.push(['beds', saveEntity('beds', oldBed, now, user)]);
            }
          }
          if (isActive && !item.bed) { db.exec('ROLLBACK'); return { ok: false, error: 'التنويم يحتاج سريرًا — اختر السرير' }; }
          if (isActive) {
            for (const r of q.entityByName.all('admissions')) { try { const d = JSON.parse(r.data);
              if (d.id !== item.id && d.status === 'منوم' && d.patientName === item.patientName) {
                db.exec('ROLLBACK'); return { ok: false, error: `المريض ${item.patientName} منوم أصلًا في ${d.bed || 'سرير آخر'}` }; } } catch {} }
          }
          if (prev && prev.status === 'منوم' && item.status !== 'منوم' && !item.dischargeDate) item.dischargeDate = now.slice(0,10);
          if (isActive && item.bed) {
            const bed = findByName('beds', item.bed);
            if (!bed) { db.exec('ROLLBACK'); return { ok: false, error: 'السرير غير موجود: ' + item.bed }; }
            if (bed.status === 'مشغول' && bed.patientName && bed.patientName !== item.patientName && !(prev && prev.bed === item.bed && bed.patientName === prev.patientName)) {
              db.exec('ROLLBACK'); return { ok: false, error: `السرير ${bed.name} مشغول بالمريض ${bed.patientName}` };
            }
            if (bed.status === 'صيانة') { db.exec('ROLLBACK'); return { ok: false, error: `السرير ${bed.name} في الصيانة` }; }
            bed.status = 'مشغول'; bed.patientName = item.patientName || '';
            linked.push(['beds', saveEntity('beds', bed, now, user)]);
          }
        }

        /* ترابط الصيدلية: بيع للمريض ينقص العداد، وشراء للمخزون يزيده،
           وتعديل/إلغاء العملية يعكس أثرها — كلها في معاملة واحدة لحظية */
        let pharmMeds = null;
        if (col === 'pharmacyTxns') {
          if (!['بيع للمريض','شراء للمخزون'].includes(item.type)) { db.exec('ROLLBACK'); return { ok: false, error: 'نوع عملية الصيدلية غير صالح: بيع للمريض أو شراء للمخزون' }; }
          item.status = item.status || 'مكتملة';
          if (!['مكتملة','ملغاة'].includes(item.status)) { db.exec('ROLLBACK'); return { ok: false, error: 'حالة عملية الصيدلية غير صالحة' }; }
          item.qty = Math.floor(Number(item.qty) || 0);
          if (item.qty <= 0) { db.exec('ROLLBACK'); return { ok: false, error: 'الكمية يجب أن تكون أكبر من صفر' }; }
          item.unitPrice = Number(item.unitPrice || 0);
          item.discount = Number(item.discount || 0);
          item.paid = Number(item.paid || 0);
          item.total = Math.round(item.qty * item.unitPrice * 100) / 100;
          if (item.discount > item.total) { db.exec('ROLLBACK'); return { ok: false, error: 'الخصم لا يمكن أن يتجاوز إجمالي العملية' }; }
          if (item.paid > item.total - item.discount) { db.exec('ROLLBACK'); return { ok: false, error: 'المدفوع يتجاوز المستحق بعد الخصم' }; }
          item.remaining = Math.max(0, item.total - item.discount - item.paid);
          item.date = item.date || now.slice(0,10);
          if (item.type === 'بيع للمريض' && !String(item.patientName || '').trim()) item.patientName = 'عميل صيدلية';
          if (item.type === 'شراء للمخزون' && !String(item.supplier || '').trim()) { db.exec('ROLLBACK'); return { ok: false, error: 'أدخل اسم المورد في عملية الشراء للمخزون' }; }
          if (!String(item.medicine || '').trim()) { db.exec('ROLLBACK'); return { ok: false, error: 'اختر الدواء أولًا' }; }
          pharmMeds = new Map();
          const getMed = name => {
            const key = String(name || '').trim().toLowerCase();
            if (!pharmMeds.has(key)) pharmMeds.set(key, findByName('medicines', name));
            return pharmMeds.get(key);
          };
          /* عكس أثر العملية السابقة عند التعديل/الإلغاء */
          if (prev && prev.status === 'مكتملة') {
            const pm = getMed(prev.medicine);
            if (pm) {
              pm.qty = Number(pm.qty || 0) + (prev.type === 'بيع للمريض' ? Number(prev.qty || 0) : -Number(prev.qty || 0));
              if (pm.qty < 0) { db.exec('ROLLBACK'); return { ok: false, error: 'لا يمكن تعديل/إلغاء شراء صُرف أو بيع من مخزونه — العداد سيصبح سالبًا' }; }
            }
          }
          if (item.status === 'مكتملة') {
            let med = getMed(item.medicine);
            if (!med && item.type === 'شراء للمخزون') {
              med = { id: 'med-' + item.id.slice(0, 40), name: String(item.medicine).trim(), qty: 0,
                price: Number(item.salePrice || item.unitPrice || 0), unit: item.unit || 'علبة',
                expiry: item.expiry || '', low: Number(item.low || 0) };
              pharmMeds.set(String(item.medicine).trim().toLowerCase(), med);
            }
            if (!med) { db.exec('ROLLBACK'); return { ok: false, error: 'الدواء غير موجود في مخزون الصيدلية: ' + item.medicine }; }
            if (item.type === 'بيع للمريض') {
              if (med.expiry && med.expiry < now.slice(0,10)) { db.exec('ROLLBACK'); return { ok: false, error: `الدواء ${med.name} منتهي الصلاحية (${med.expiry}) — لا يُباع` }; }
              if (Number(med.qty || 0) < item.qty) { db.exec('ROLLBACK'); return { ok: false, error: `مخزون ${med.name} لا يكفي: المتاح ${Number(med.qty || 0)} والمطلوب ${item.qty}` }; }
              med.qty = Number(med.qty || 0) - item.qty;
            } else {
              med.qty = Number(med.qty || 0) + item.qty;
              if (item.expiry) med.expiry = item.expiry;
              if (Number(item.salePrice || 0) > 0) med.price = Number(item.salePrice);
              if (item.unit) med.unit = item.unit;
            }
            item.stockAfter = Number(med.qty || 0);
          }
          if (item.type === 'بيع للمريض') item.invoiceId = (prev && prev.invoiceId) || item.invoiceId || ('inv-' + item.id.slice(0, 40));
        }

        item = saveEntity(col, item, now, user);
        if (pharmMeds) for (const med of pharmMeds.values()) if (med) linked.push(['medicines', saveEntity('medicines', med, now, user)]);

        /* فاتورة ودفعة مرتبطتان ببيع الصيدلية: تُنشآن وتُحدَّثان مع العملية نفسها */
        if (col === 'pharmacyTxns' && item.type === 'بيع للمريض') {
          const invId = item.invoiceId;
          const payId = 'pay-' + item.id.slice(0, 40);
          if (item.status === 'مكتملة') {
            const due = Math.max(0, item.total - item.discount);
            const inv = saveEntity('invoices', { id: invId, patientName: item.patientName,
              service: `صيدلية: ${item.medicine} × ${item.qty}`, amount: item.total, discount: item.discount,
              paid: item.paid, remaining: Math.max(0, due - item.paid),
              status: item.paid > 0 && item.paid >= due ? 'مدفوعة' : item.paid > 0 ? 'مدفوعة جزئيًا' : 'غير مدفوعة',
              date: item.date, source: 'pharmacy', txnId: item.id }, now, user);
            linked.push(['invoices', inv]);
            if (item.paid > 0) {
              const pay = saveEntity('payments', { id: payId, patientName: item.patientName, invoiceId: invId,
                amount: item.paid, method: item.method || 'نقدًا', receipt: 'PH-' + item.id.slice(0, 8),
                date: item.date, source: 'pharmacy', txnId: item.id }, now, user);
              linked.push(['payments', pay]);
            } else if (prevOf('payments', payId)) {
              q.deleteEntity.run(now, 'payments', payId);
              linked.push(['payments', { id: payId }, 'delete']);
            }
          } else {
            if (prevOf('payments', payId)) { q.deleteEntity.run(now, 'payments', payId); linked.push(['payments', { id: payId }, 'delete']); }
            if (prevOf('invoices', invId)) { q.deleteEntity.run(now, 'invoices', invId); linked.push(['invoices', { id: invId }, 'delete']); }
          }
        }

        /* ترابط: الدفع يحدّث حالة الفاتورة المرتبطة، وتعديله يعيد حساب القديمة والجديدة، والزائد يُرفض */
        if (col === 'payments' || col === 'invoices') {
          const ids = new Set();
          if (col === 'invoices') ids.add(item.id);
          else { if (item.invoiceId) ids.add(String(item.invoiceId).trim()); if (prev && prev.invoiceId) ids.add(String(prev.invoiceId).trim()); }
          for (const invId of ids) {
            if (!invId) continue;
            const inv = prevOf('invoices', invId);
            if (!inv) continue;
            let paid = 0;
            for (const r of q.entityByName.all('payments')) { try { const d = JSON.parse(r.data); if (String(d.invoiceId || '').trim() === invId) paid += Number(d.amount || 0); } catch {} }
            const due = Math.max(0, Number(inv.amount || 0) - Number(inv.discount || 0));
            if (paid > due) { db.exec('ROLLBACK'); return { ok: false, error: `الدفع يتجاوز المستحق: المستحق ${due} والمدفوع سيصبح ${paid}` }; }
            inv.status = paid > 0 && paid >= due ? 'مدفوعة' : paid > 0 ? 'مدفوعة جزئيًا' : 'غير مدفوعة';
            inv.paid = paid; inv.remaining = Math.max(0, due - paid);
            const saved = saveEntity('invoices', inv, now, user);
            if (col === 'invoices' && invId === item.id) item = saved; else linked.push(['invoices', saved]);
          }
        }
      } else if (op.action === 'delete') {
        if (user.role !== 'admin') { db.exec('ROLLBACK'); return { ok: false, error: 'الحذف لمدير النظام فقط — عدّل العنصر أو راجع الأدمن' }; }
        if (typeof op.itemId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(op.itemId)) { db.exec('ROLLBACK'); return { ok: false, error: 'عنصر غير محدد' }; }
        const victim = prevOf(col, op.itemId);
        if (!victim) { db.exec('ROLLBACK'); return { ok: false, error: 'العنصر غير موجود' }; }
        if (col === 'doctors' && victim.userId) { db.exec('ROLLBACK'); return { ok: false, error: 'طبيب مسجل في النظام — لا يُحذف من قائمة الأطباء؛ عطّل حسابه أو غيّر دوره من المستخدمين' }; }
        const referenced = (c2, pred) => { for (const r of q.entityByName.all(c2)) { try { if (pred(JSON.parse(r.data))) return true; } catch {} } return false; };
        if (col === 'invoices' && referenced('payments', d => String(d.invoiceId || '').trim() === op.itemId)) { db.exec('ROLLBACK'); return { ok: false, error: 'فاتورة عليها دفعات — احذف الدفعات أولًا' }; }
        if (col === 'medicines' && referenced('prescriptions', d => d.medicine === victim.name && d.status === 'تم الصرف')) { db.exec('ROLLBACK'); return { ok: false, error: 'دواء عليه وصفات مصروفة — لا يُحذف' }; }
        if (col === 'medicines' && referenced('pharmacyTxns', d => d.medicine === victim.name && d.status === 'مكتملة')) { db.exec('ROLLBACK'); return { ok: false, error: 'دواء عليه عمليات بيع/شراء مكتملة — لا يُحذف حفاظًا على سجل الصيدلية' }; }
        if (col === 'pharmacyTxns' && victim.status === 'مكتملة' && victim.type === 'شراء للمخزون') {
          const med0 = findByName('medicines', victim.medicine);
          if (med0 && Number(med0.qty || 0) < Number(victim.qty || 0)) { db.exec('ROLLBACK'); return { ok: false, error: 'لا يمكن حذف شراء صُرف أو بيع من مخزونه — العداد سيصبح سالبًا' }; }
        }
        if (col === 'beds' && victim.status === 'مشغول') { db.exec('ROLLBACK'); return { ok: false, error: 'سرير مشغول — أخرج المريض أولًا' }; }
        if (col === 'patients' && ['visits','admissions','prescriptions','appointments','emergencies'].some(c2 => referenced(c2, d => d.patientName === victim.name))) { db.exec('ROLLBACK'); return { ok: false, error: 'مريض له سجلات مرتبطة — لا يُحذف حفاظًا على ملفه' }; }
        q.deleteEntity.run(now, col, op.itemId);
        item = { id: op.itemId };
        /* عكس الآثار عند الحذف */
        if (col === 'prescriptions' && victim.status === 'تم الصرف') {
          const med = findByName('medicines', victim.medicine);
          if (med) { med.qty = Number(med.qty || 0) + Math.max(1, Math.floor(Number(victim.qty) || 1)); linked.push(['medicines', saveEntity('medicines', med, now, user)]); }
        }
        if (col === 'pharmacyTxns' && victim.status === 'مكتملة') {
          const med = findByName('medicines', victim.medicine);
          if (med) { med.qty = Number(med.qty || 0) + (victim.type === 'بيع للمريض' ? Number(victim.qty || 0) : -Number(victim.qty || 0));
            linked.push(['medicines', saveEntity('medicines', med, now, user)]); }
          if (victim.type === 'بيع للمريض') {
            const payId = 'pay-' + victim.id.slice(0, 40);
            if (prevOf('payments', payId)) { q.deleteEntity.run(now, 'payments', payId); linked.push(['payments', { id: payId }, 'delete']); }
            if (victim.invoiceId && prevOf('invoices', victim.invoiceId)) { q.deleteEntity.run(now, 'invoices', victim.invoiceId); linked.push(['invoices', { id: victim.invoiceId }, 'delete']); }
          }
        }
        if (col === 'admissions' && victim.status === 'منوم') {
          const bed = findByName('beds', victim.bed);
          if (bed && bed.patientName === victim.patientName) { bed.status = 'شاغر'; bed.patientName = ''; linked.push(['beds', saveEntity('beds', bed, now, user)]); }
        }
        if (col === 'payments' && victim.invoiceId) {
          const inv = prevOf('invoices', String(victim.invoiceId).trim());
          if (inv) { let paid = 0;
            for (const r of q.entityByName.all('payments')) { try { const d = JSON.parse(r.data); if (String(d.invoiceId || '').trim() === String(victim.invoiceId).trim()) paid += Number(d.amount || 0); } catch {} }
            const due = Math.max(0, Number(inv.amount || 0) - Number(inv.discount || 0));
            inv.status = paid > 0 && paid >= due ? 'مدفوعة' : paid > 0 ? 'مدفوعة جزئيًا' : 'غير مدفوعة';
            inv.paid = paid; inv.remaining = Math.max(0, due - paid);
            linked.push(['invoices', saveEntity('invoices', inv, now, user)]); }
        }
      } else if (op.action === 'restore') {
        if (user.role !== 'admin') { db.exec('ROLLBACK'); return { ok: false, error: 'الاسترجاع لمدير النظام فقط' }; }
        if (typeof op.itemId !== 'string') { db.exec('ROLLBACK'); return { ok: false, error: 'عنصر غير محدد' }; }
        if (col === 'doctors') { const gone = q.entity.get(col, op.itemId);
          let gd = null; try { gd = gone && JSON.parse(gone.data); } catch {}
          if (gd && gd.userId) { db.exec('ROLLBACK'); return { ok: false, error: 'طبيب مسجل يظهر تلقائيًا من حسابه — لا يُسترجع من السلة' }; } }
        const r = q.restoreEntity.run(now, col, op.itemId);
        if (!r.changes) { db.exec('ROLLBACK'); return { ok: false, error: 'العنصر غير موجود في سلة المحذوفات' }; }
        item = prevOf(col, op.itemId) || { id: op.itemId };
        if (col === 'prescriptions' && item.status === 'تم الصرف') {
          const med = findByName('medicines', item.medicine);
          const need = Math.max(1, Math.floor(Number(item.qty) || 1));
          if (!med || Number(med.qty || 0) < need) { db.exec('ROLLBACK'); return { ok: false, error: 'المخزون لا يكفي لاسترجاع وصفة مصروفة' }; }
          med.qty = Number(med.qty || 0) - need; linked.push(['medicines', saveEntity('medicines', med, now, user)]);
        }
        if (col === 'pharmacyTxns' && item.status === 'مكتملة') {
          const med = findByName('medicines', item.medicine);
          if (!med) { db.exec('ROLLBACK'); return { ok: false, error: 'الدواء لم يعد موجودًا في المخزون' }; }
          if (item.type === 'بيع للمريض' && Number(med.qty || 0) < Number(item.qty || 0)) { db.exec('ROLLBACK'); return { ok: false, error: 'المخزون لا يكفي لاسترجاع عملية البيع' }; }
          med.qty = Number(med.qty || 0) + (item.type === 'بيع للمريض' ? -Number(item.qty || 0) : Number(item.qty || 0));
          linked.push(['medicines', saveEntity('medicines', med, now, user)]);
          if (item.type === 'بيع للمريض' && item.invoiceId) {
            const due = Math.max(0, Number(item.total || 0) - Number(item.discount || 0));
            linked.push(['invoices', saveEntity('invoices', { id: item.invoiceId, patientName: item.patientName,
              service: `صيدلية: ${item.medicine} × ${item.qty}`, amount: Number(item.total || 0), discount: Number(item.discount || 0),
              paid: Number(item.paid || 0), remaining: Math.max(0, due - Number(item.paid || 0)),
              status: Number(item.paid || 0) > 0 && Number(item.paid || 0) >= due ? 'مدفوعة' : Number(item.paid || 0) > 0 ? 'مدفوعة جزئيًا' : 'غير مدفوعة',
              date: item.date, source: 'pharmacy', txnId: item.id }, now, user)]);
            if (Number(item.paid || 0) > 0) linked.push(['payments', saveEntity('payments',
              { id: 'pay-' + item.id.slice(0, 40), patientName: item.patientName, invoiceId: item.invoiceId,
                amount: Number(item.paid || 0), method: item.method || 'نقدًا', receipt: 'PH-' + item.id.slice(0, 8),
                date: item.date, source: 'pharmacy', txnId: item.id }, now, user)]);
          }
        }
        if (col === 'admissions' && item.status === 'منوم' && item.bed) {
          const bed = findByName('beds', item.bed);
          if (!bed || (bed.status === 'مشغول' && bed.patientName !== item.patientName)) { db.exec('ROLLBACK'); return { ok: false, error: 'السرير لم يعد شاغرًا لاسترجاع التنويم' }; }
          bed.status = 'مشغول'; bed.patientName = item.patientName || ''; linked.push(['beds', saveEntity('beds', bed, now, user)]);
        }
        if (col === 'payments' && item.invoiceId) {
          const inv = prevOf('invoices', String(item.invoiceId).trim());
          if (inv) { let paid = 0;
            for (const rr of q.entityByName.all('payments')) { try { const d = JSON.parse(rr.data); if (String(d.invoiceId || '').trim() === String(item.invoiceId).trim()) paid += Number(d.amount || 0); } catch {} }
            const due = Math.max(0, Number(inv.amount || 0) - Number(inv.discount || 0));
            if (paid > due) { db.exec('ROLLBACK'); return { ok: false, error: 'استرجاع الدفعة يتجاوز مستحق الفاتورة' }; }
            inv.status = paid > 0 && paid >= due ? 'مدفوعة' : paid > 0 ? 'مدفوعة جزئيًا' : 'غير مدفوعة';
            inv.paid = paid; inv.remaining = Math.max(0, due - paid);
            linked.push(['invoices', saveEntity('invoices', inv, now, user)]); }
        }
      } else { db.exec('ROLLBACK'); return { ok: false, error: 'إجراء غير معروف' }; }
      q.recordOp.run(op.opId, now);
      db.exec('COMMIT');
      audit(user, `${col}.${op.action}`, item.name || item.title || item.patientName || item.id);
      broadcastChanged(col, { collection: col, action: op.action === 'restore' ? 'upsert' : op.action, item, by: user.name, at: now });
      for (const [c2, it2, act2] of linked) broadcastChanged(c2, { collection: c2, action: act2 || 'upsert', item: it2, by: user.name, at: now });
      return { ok: true, item, linked: linked.map(([c2, it2, act2]) => ({ collection: c2, item: it2, action: act2 || 'upsert' })) };
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} return { ok: false, error: 'خطأ في السيرفر' }; }
  }

  /* حد محاولات الدخول/التسجيل/تغيير كلمة المرور لكل IP+اسم — ضد التخمين والإغراق */
  const attempts = new Map();
  const attemptKey = (req, name) => (req.ip || '') + '|' + String(name || '').trim().toLowerCase();
  const tooManyAttempts = (key, max) => {
    const now = Date.now();
    const list = (attempts.get(key) || []).filter(t => now - t < 5 * 60e3);
    attempts.set(key, list);
    return list.length >= max;
  };
  const noteAttempt = key => { const list = attempts.get(key) || []; list.push(Date.now()); attempts.set(key, list);
    if (attempts.size > 5000) { const cutoff = Date.now() - 5 * 60e3;
      for (const [k, v] of attempts) if (!v.some(t => t >= cutoff)) attempts.delete(k); } };
  const clearAttempts = key => attempts.delete(key);
  const DUMMY = hashPassword(crypto.randomBytes(16).toString('hex'));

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

  const validAvatar = a => a === '' || (typeof a === 'string' && a.length <= 2 * 1024 * 1024 &&
    /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/.test(a));
  const cleanPhone = v => String(v || '').replace(/[^+0-9]/g, '').replace(/(?!^)\+/g, '').slice(0, 20);
  const validPhone = v => v === '' || /^\+?[0-9]{7,15}$/.test(v);
  const profileOf = (body, cur = {}) => ({
    name: body.name !== undefined ? String(body.name).trim().slice(0, 80) : (cur.name || ''),
    specialty: body.specialty !== undefined ? String(body.specialty).trim().slice(0, 80) : (cur.specialty || ''),
    whatsapp: body.whatsapp !== undefined ? (String(body.whatsapp).trim() ? cleanPhone(body.whatsapp) || 'INVALID' : '') : (cur.whatsapp || ''),
    callPhone: body.callPhone !== undefined ? (String(body.callPhone).trim() ? cleanPhone(body.callPhone) || 'INVALID' : '') : (cur.call_phone || ''),
  });
  const SOUND_KINDS = ['notify', 'message', 'login', 'success', 'error'];
  const SOUND_PRESETS = ['default', 'bell', 'soft', 'digital', 'classic'];
  const validSound = v => v === '' || SOUND_PRESETS.includes(v) ||
    (typeof v === 'string' && v.length <= 2 * 1024 * 1024 && /^data:audio\/(mpeg|mp3|wav|x-wav|ogg|webm|mp4|aac);base64,[A-Za-z0-9+/=]+$/.test(v));
  const sounds = () => { try { const r = q.getSetting.get('hospital_sounds'); const o = r ? JSON.parse(r.value) : {}; const out = {}; SOUND_KINDS.forEach(k => out[k] = validSound(o[k] || '') ? (o[k] || '') : ''); return out; } catch { return {}; } };
  const branding = () => { const r = q.getSetting.get('hospital_avatar'); return { avatar: r ? r.value : '', sounds: sounds() }; };
  /* صورة بروفايل المستشفى: تُقرأ قبل الدخول، ويغيّرها الأدمن فقط */
  app.get(base + '/branding', (req, res) => res.json({ ok: true, ...branding() }));
  app.put(base + '/branding', needAuth, needAdmin, (req, res) => {
    const avatar = (req.body || {}).avatar;
    if (!validAvatar(avatar)) return res.status(400).json({ ok: false, error: 'صورة غير صالحة أو كبيرة جدًا' });
    q.setSetting.run('hospital_avatar', avatar);
    audit(req.hUser, 'branding.avatar', avatar ? 'set' : 'removed');
    broadcast('h:branding', { avatar, sounds: sounds(), by: req.hUser.name });
    res.json({ ok: true, avatar, sounds: sounds() });
  });
  /* أصوات الإشعارات والرسائل والدخول: الأدمن يختار أو يرفع، وتتزامن لكل الأجهزة */
  app.put(base + '/sounds', needAuth, needAdmin, (req, res) => {
    const input = (req.body || {}).sounds || {};
    const out = {};
    for (const k of SOUND_KINDS) { const v = input[k] === undefined ? '' : input[k]; if (!validSound(v)) return res.status(400).json({ ok: false, error: 'ملف صوت غير صالح أو كبير جدًا: ' + k }); out[k] = v; }
    q.setSetting.run('hospital_sounds', JSON.stringify(out));
    audit(req.hUser, 'branding.sounds', SOUND_KINDS.filter(k => out[k]).join(',') || 'default');
    broadcast('h:branding', { avatar: branding().avatar, sounds: out, by: req.hUser.name });
    res.json({ ok: true, sounds: out });
  });
  /* إنشاء حساب ذاتي: يبقى معلّقًا حتى يوافق الأدمن ويحدد الدور — لا دخول قبل الموافقة */
  app.post(base + '/register', (req, res) => {
    const regKey = attemptKey(req, 'register');
    if (tooManyAttempts(regKey, 20)) return res.status(429).json({ ok: false, error: 'طلبات كثيرة من هذا الجهاز — انتظر دقائق ثم حاول' });
    noteAttempt(regKey);
    const { email, name, password, role } = req.body || {};
    const prof = profileOf(req.body || {});
    const em = normEmail(email);
    if (!validEmail(em)) return res.status(400).json({ ok: false, error: 'اكتب إيميلًا صحيحًا — الدخول بالإيميل فقط' });
    if (!prof.name) return res.status(400).json({ ok: false, error: 'الاسم الكامل مطلوب' });
    if (!password || String(password).length < MIN_PASSWORD) return res.status(400).json({ ok: false, error: `كلمة المرور ${MIN_PASSWORD} أحرف على الأقل` });
    const reqRole = validRole(role) && role !== 'admin' ? role : 'reception';
    if (!validPhone(prof.whatsapp) || !validPhone(prof.callPhone)) return res.status(400).json({ ok: false, error: 'رقم الهاتف غير صحيح' });
    const existing = q.userByEmail.get(em);
    if (existing && existing.status !== 'rejected')
      return res.status(409).json({ ok: false, error: 'هذا الإيميل مسجل من قبل أو طلبك قيد مراجعة الأدمن' });
    if (q.pendingCount.get().n >= 200) return res.status(429).json({ ok: false, error: 'طلبات الانضمام المعلّقة كثيرة — راجع الأدمن' });
    const { salt, hash } = hashPassword(password);
    let id;
    if (existing) { id = existing.id; q.reapply.run(prof.name, reqRole, salt, hash, new Date().toISOString(), id); }
    else { id = crypto.randomUUID(); q.insertUser.run(id, em, em, prof.name, reqRole, salt, hash, 0, 0, 'pending', new Date().toISOString()); }
    q.setProfile.run(prof.name, prof.specialty, prof.whatsapp, prof.callPhone, id);
    const user = pub(q.userById.get(id));
    audit(user, 'users.register', `${em} (${ROLES[reqRole]})`);
    const payload = { user, pendingCount: q.pendingCount.get().n };
    for (const a of q.adminIds.all()) broadcastTo(a.id, 'h:registration', payload);
    res.json({ ok: true, pending: true, message: 'تم إرسال طلبك — حسابك بانتظار موافقة الأدمن، وستدخل بعد الموافقة بنفس الإيميل وكلمة المرور' });
  });
  app.post(base + '/login', (req, res) => {
    const { email, password } = req.body || {};
    const em = normEmail(email);
    const key = attemptKey(req, em);
    if (tooManyAttempts(key, 8)) return res.status(429).json({ ok: false, error: 'محاولات دخول كثيرة — انتظر 5 دقائق ثم حاول' });
    const u = validEmail(em) ? q.userByEmail.get(em) : null;
    const passOk = u ? verifyPassword(password || '', u.salt, u.hash)
                     : (verifyPassword(password || '', DUMMY.salt, DUMMY.hash), false);
    if (!u || !passOk) {
      noteAttempt(key);
      audit(u || { email: em.slice(0, 64) }, 'login.fail', req.ip || '');
      return res.status(401).json({ ok: false, error: 'الإيميل أو كلمة المرور غير صحيحة' });
    }
    clearAttempts(key);
    if ((u.status || 'approved') === 'pending')
      return res.status(403).json({ ok: false, pending: true, error: 'حسابك بانتظار موافقة الأدمن — لا دخول قبل الموافقة' });
    if ((u.status || 'approved') === 'rejected')
      return res.status(403).json({ ok: false, rejected: true, error: 'طلب انضمامك رفضه الأدمن — راجعه أو أنشئ حسابًا من جديد' });
    if (!u.active)
      return res.status(403).json({ ok: false, error: 'حسابك معطَّل — راجع الأدمن' });
    const token = crypto.randomBytes(32).toString('hex');
    q.deleteExpiredSessions.run(new Date(Date.now() - SESSION_DAYS * 864e5).toISOString());
    q.insertSession.run(tokenHash(token), u.id, new Date().toISOString());
    audit(u, 'login', '');
    res.json({ ok: true, token, user: pub(u), roles: ROLES, write: WRITE[u.role] || [], read: READ[u.role] || [], pendingCount: u.role === 'admin' ? q.pendingCount.get().n : 0 });
  });
  app.post(base + '/logout', needAuth, (req, res) => {
    const th = tokenHash((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    q.deleteSession.run(th);
    kickTokenSockets(th);
    audit(req.hUser, 'logout', '');
    res.json({ ok: true });
  });
  app.get(base + '/me', needAuth, (req, res) =>
    res.json({ ok: true, user: pub(req.hUser), roles: ROLES, write: WRITE[req.hUser.role] || [], read: READ[req.hUser.role] || [],
      pendingCount: req.hUser.role === 'admin' ? q.pendingCount.get().n : 0 }));
  app.put(base + '/me/profile', needAuth, (req, res) => {
    const p = profileOf(req.body || {}, req.hUser);
    if (!p.name) return res.status(400).json({ ok: false, error: 'الاسم مطلوب' });
    if (!validPhone(p.whatsapp) || !validPhone(p.callPhone))
      return res.status(400).json({ ok: false, error: 'رقم الهاتف غير صحيح — اكتبه بالأرقام مع مفتاح الدولة إن أمكن' });
    const avatar = (req.body || {}).avatar;
    if (avatar !== undefined && !validAvatar(avatar)) return res.status(400).json({ ok: false, error: 'صورة بروفايل غير صالحة أو كبيرة جدًا' });
    const newEmail = (req.body || {}).email === undefined ? null : normEmail((req.body || {}).email);
    if (newEmail !== null && newEmail !== normEmail(req.hUser.email)) {
      if (!validEmail(newEmail)) return res.status(400).json({ ok: false, error: 'اكتب إيميلًا صحيحًا' });
      const clash = q.userByEmail.get(newEmail);
      if (clash && clash.id !== req.hUser.id) return res.status(409).json({ ok: false, error: 'هذا الإيميل مستخدم في حساب آخر' });
      q.setEmail.run(newEmail, newEmail, req.hUser.id);
    }
    q.setProfile.run(p.name, p.specialty, p.whatsapp, p.callPhone, req.hUser.id);
    if (avatar !== undefined) q.setAvatar.run(avatar, req.hUser.id);
    const user = pub(q.userById.get(req.hUser.id));
    syncDoctor(req.hUser.id, req.hUser);
    audit(req.hUser, 'profile.update', user.email);
    broadcast('h:profile', { userId: user.id, ...pubProfile(q.userById.get(user.id)) });
    broadcastUsers(user.name);
    res.json({ ok: true, user });
  });
  app.get(base + '/state', needAuth, (req, res) => res.json({ ok: true, state: state(req.hUser.role) }));
  app.get(base + '/trash', needAuth, needAdmin, (req, res) => res.json({ ok: true,
    trash: q.deletedEntities.all().map(r => { let d = {}; try { d = JSON.parse(r.data); } catch {}
      return { collection: r.collection, id: r.id, label: d.name || d.patientName || d.title || r.id, deletedAt: r.updated_at }; }) }));
  app.post(base + '/op', needAuth, (req, res) => {
    const r = applyOp(req.hUser, req.body);
    res.status(r.ok ? 200 : 403).json(r);
  });
  app.get(base + '/audit', needAuth, needAdmin, (req, res) => res.json({ ok: true, audit: q.recentAudit.all() }));

  /* إدارة المستخدمين — الأدمن فقط */
  app.get(base + '/users', needAuth, needAdmin, (req, res) =>
    res.json({ ok: true, users: q.allUsers.all().map(pub), roles: ROLES, pendingCount: q.pendingCount.get().n }));
  app.post(base + '/users', needAuth, needAdmin, (req, res) => {
    const { email, name, role, password, avatar } = req.body || {};
    const prof = profileOf(req.body || {});
    const em = normEmail(email);
    if (!validEmail(em)) return res.status(400).json({ ok: false, error: 'اكتب إيميلًا صحيحًا — الدخول بالإيميل فقط' });
    if (!name || !String(name).trim()) return res.status(400).json({ ok: false, error: 'الاسم الكامل مطلوب' });
    if (!validRole(role)) return res.status(400).json({ ok: false, error: 'دور غير معروف' });
    if (!password || String(password).length < MIN_PASSWORD) return res.status(400).json({ ok: false, error: `كلمة المرور ${MIN_PASSWORD} أحرف على الأقل` });
    if (avatar !== undefined && !validAvatar(avatar)) return res.status(400).json({ ok: false, error: 'صورة بروفايل غير صالحة أو كبيرة جدًا' });
    if (!validPhone(prof.whatsapp) || !validPhone(prof.callPhone)) return res.status(400).json({ ok: false, error: 'رقم الهاتف غير صحيح' });
    if (q.userByEmail.get(em)) return res.status(409).json({ ok: false, error: 'هذا الإيميل مسجل من قبل' });
    const { salt, hash } = hashPassword(password);
    const id = crypto.randomUUID();
    q.insertUser.run(id, em, em, String(name).trim(), role, salt, hash, 1, 1, 'approved', new Date().toISOString());
    if (avatar) q.setAvatar.run(avatar, id);
    q.setProfile.run(prof.name, prof.specialty, prof.whatsapp, prof.callPhone, id);
    syncDoctor(id, req.hUser);
    audit(req.hUser, 'users.create', `${em} (${ROLES[role]})`);
    broadcastUsers(req.hUser.name);
    broadcast('h:profile', { userId: id, ...pubProfile(q.userById.get(id)) });
    res.json({ ok: true, user: pub(q.userById.get(id)) });
  });
  app.put(base + '/users/:id', needAuth, needAdmin, (req, res) => {
    const u = q.userById.get(req.params.id);
    if (!u) return res.status(404).json({ ok: false, error: 'المستخدم غير موجود' });
    const { name, role, password, avatar, email } = req.body || {};
    const active = (req.body || {}).active === undefined ? undefined : !!(req.body || {}).active;
    const prof = profileOf(req.body || {}, u);
    if (role && !validRole(role)) return res.status(400).json({ ok: false, error: 'دور غير معروف' });
    if (u.id === req.hUser.id && (active === false || (role && role !== 'admin')))
      return res.status(400).json({ ok: false, error: 'لا تستطيع تعطيل حسابك أو إنزال صلاحيتك' });
    if (active === true && (u.status || 'approved') !== 'approved')
      return res.status(400).json({ ok: false, error: 'هذا طلب انضمام — وافق عليه من قسم طلبات الانضمام أولًا' });
    if (password && String(password).length < MIN_PASSWORD) return res.status(400).json({ ok: false, error: `كلمة المرور ${MIN_PASSWORD} أحرف على الأقل` });
    if (avatar !== undefined && !validAvatar(avatar)) return res.status(400).json({ ok: false, error: 'صورة بروفايل غير صالحة أو كبيرة جدًا' });
    if (!prof.name) return res.status(400).json({ ok: false, error: 'الاسم مطلوب' });
    if (!validPhone(prof.whatsapp) || !validPhone(prof.callPhone)) return res.status(400).json({ ok: false, error: 'رقم الهاتف غير صحيح' });
    if (email !== undefined && normEmail(email) !== normEmail(u.email)) {
      const em = normEmail(email);
      if (!validEmail(em)) return res.status(400).json({ ok: false, error: 'اكتب إيميلًا صحيحًا' });
      const clash = q.userByEmail.get(em);
      if (clash && clash.id !== u.id) return res.status(409).json({ ok: false, error: 'هذا الإيميل مستخدم في حساب آخر' });
      q.setEmail.run(em, em, u.id);
    }
    q.updateUser.run(name ? String(name).trim() : u.name, role || u.role,
      active === undefined ? u.active : (active ? 1 : 0), u.id);
    if (password) {
      const { salt, hash } = hashPassword(password);
      q.resetPassword.run(salt, hash, u.id); /* كلمة يعرفها الأدمن: يُجبر المستخدم على تغييرها */
      q.deleteUserSessions.run(u.id);
    }
    if (active === false) q.deleteUserSessions.run(u.id);
    if (active === false || password || (role && role !== u.role)) kickUser(u.id);
    if (avatar !== undefined) q.setAvatar.run(avatar, u.id);
    q.setProfile.run(prof.name, prof.specialty, prof.whatsapp, prof.callPhone, u.id);
    syncDoctor(u.id, req.hUser);
    audit(req.hUser, 'users.update', u.email);
    broadcastUsers(req.hUser.name);
    broadcast('h:profile', { userId: u.id, ...pubProfile(q.userById.get(u.id)) });
    res.json({ ok: true, user: pub(q.userById.get(u.id)) });
  });
  /* موافقة/رفض طلبات الانضمام — الأدمن يحدد الدور والصلاحيات عند الموافقة */
  app.post(base + '/users/:id/approve', needAuth, needAdmin, (req, res) => {
    const u = q.userById.get(req.params.id);
    if (!u) return res.status(404).json({ ok: false, error: 'المستخدم غير موجود' });
    if ((u.status || 'approved') !== 'pending') return res.status(400).json({ ok: false, error: 'هذا الحساب ليس طلب انضمام معلّقًا' });
    const role = (req.body || {}).role || (validRole(u.role) && u.role !== 'admin' ? u.role : 'reception');
    if (!validRole(role)) return res.status(400).json({ ok: false, error: 'دور غير معروف' });
    q.setStatus.run('approved', 1, role, 0, u.id);
    syncDoctor(u.id, req.hUser);
    audit(req.hUser, 'users.approve', `${u.email} (${ROLES[role]})`);
    const user = pub(q.userById.get(u.id));
    broadcastUsers(req.hUser.name);
    broadcast('h:profile', { userId: u.id, ...pubProfile(q.userById.get(u.id)) });
    res.json({ ok: true, user, pendingCount: q.pendingCount.get().n });
  });
  app.post(base + '/users/:id/reject', needAuth, needAdmin, (req, res) => {
    const u = q.userById.get(req.params.id);
    if (!u) return res.status(404).json({ ok: false, error: 'المستخدم غير موجود' });
    if ((u.status || 'approved') !== 'pending') return res.status(400).json({ ok: false, error: 'هذا الحساب ليس طلب انضمام معلّقًا' });
    q.setStatus.run('rejected', 0, u.role, 0, u.id);
    syncDoctor(u.id, req.hUser);
    q.deleteUserSessions.run(u.id); kickUser(u.id);
    audit(req.hUser, 'users.reject', u.email);
    broadcastUsers(req.hUser.name);
    res.json({ ok: true, pendingCount: q.pendingCount.get().n });
  });
  app.delete(base + '/users/:id', needAuth, needAdmin, (req, res) => {
    const u = q.userById.get(req.params.id);
    if (!u) return res.status(404).json({ ok: false, error: 'المستخدم غير موجود' });
    if (u.id === req.hUser.id) return res.status(400).json({ ok: false, error: 'لا تستطيع حذف حسابك' });
    q.deleteUserSessions.run(u.id);
    kickUser(u.id);
    q.deleteUser.run(u.id);
    syncDoctor(u.id, req.hUser);
    audit(req.hUser, 'users.delete', u.email);
    broadcastUsers(req.hUser.name);
    res.json({ ok: true });
  });

  /* ---------- المراسلة بين المسجلين: نص وكل أنواع الملفات دون أي حد للحجم ----------
     الملفات تُرسل متقطعة (chunked) قطعة قطعة حتى لا يرفضها حد جسم الطلب
     ولا حد Socket.IO، وتُبث بياناتها الوصفية فقط؛ الملف نفسه يُنزَّل
     بطلب منفصل للمشاركين في المحادثة فقط. كل الأدوار ترسل وتستقبل. */
  const pubMessage = m => ({ id: m.id, fromId: m.from_id, toId: m.to_id, body: m.body,
    fileName: m.file_name, fileType: m.file_type, fileSize: m.file_size,
    hasFile: !!(m.has_file || m.file_data), createdAt: m.created_at, readAt: m.read_at });
  const cleanFileName = n => String(n || 'file').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').slice(0, 180) || 'file';
  const cleanFileType = t => String(t || 'application/octet-stream').replace(/[^\w!#$&^_.+\/-]/g, '').slice(0, 120) || 'application/octet-stream';
  const recipientOf = (req, toId) => {
    const to = typeof toId === 'string' ? q.userById.get(toId) : null;
    if (!to || !to.active || (to.status || 'approved') !== 'approved') return { error: [404, 'المستلم غير موجود أو معطَّل'] };
    if (to.id === req.hUser.id) return { error: [400, 'لا تستطيع مراسلة نفسك'] };
    return { to };
  };
  const deliverMessage = (req, to, text, fileName, fileType, fileSize, fileData, broadcastNow = true) => {
    const msg = { id: crypto.randomUUID(), from_id: req.hUser.id, to_id: to.id, body: text,
      file_name: fileName, file_type: fileType, file_size: fileSize, file_data: fileData,
      created_at: new Date().toISOString(), read_at: null };
    q.insertMessage.run(msg.id, msg.from_id, msg.to_id, msg.body, msg.file_name,
      msg.file_type, msg.file_size, msg.file_data, msg.created_at);
    audit(req.hUser, 'message.send', to.email + (fileName ? ' + ' + fileName : ''));
    const payload = { ...pubMessage(msg), fromName: req.hUser.name };
    if (broadcastNow) {
      broadcastTo(to.id, 'h:message', payload);
      broadcastTo(req.hUser.id, 'h:message', payload);
    }
    return payload;
  };
  app.get(base + '/messages/users', needAuth, (req, res) => {
    const unread = {};
    for (const r of q.unread.all(req.hUser.id)) unread[r.from_id] = r.n;
    const lastMsg = {};
    for (const r of q.lastMessages.all(req.hUser.id, req.hUser.id)) {
      const otherId = r.from_id === req.hUser.id ? r.to_id : r.from_id;
      if (!lastMsg[otherId]) lastMsg[otherId] = { body: r.body || '', fileName: r.file_name || '',
        fileType: r.file_type || '', createdAt: r.created_at, mine: r.from_id === req.hUser.id };
    }
    res.json({ ok: true, users: q.messageUsers.all()
      .filter(u => u.id !== req.hUser.id)
      .map(u => ({ id: u.id, name: u.name, role: u.role,
        roleLabel: ROLES[u.role] || u.role, avatar: u.avatar || '', specialty: u.specialty || '', whatsapp: u.whatsapp || '', callPhone: u.call_phone || '', unread: unread[u.id] || 0, lastMsg: lastMsg[u.id] || null })) });
  });
  app.get(base + '/messages', needAuth, (req, res) => {
    const withId = String(req.query.with || '');
    const other = q.userById.get(withId);
    if (!other) return res.status(404).json({ ok: false, error: 'المستخدم غير موجود' });
    q.markRead.run(new Date().toISOString(), req.hUser.id, withId);
    broadcastTo(withId, 'h:message-read', { by: req.hUser.id });
    res.json({ ok: true, messages: q.thread.all(req.hUser.id, withId, withId, req.hUser.id).reverse().map(pubMessage) });
  });
  /* تنزيل ملف رسالة: للمشاركين في المحادثة فقط */
  app.get(base + '/messages/:id/file', needAuth, (req, res) => {
    const m = q.messageById.get(req.params.id);
    if (!m || !m.file_data || (m.from_id !== req.hUser.id && m.to_id !== req.hUser.id))
      return res.status(404).json({ ok: false, error: 'الملف غير موجود' });
    const match = String(m.file_data).match(/^data:[^,]*;base64,([A-Za-z0-9+/=\s]*)$/);
    if (!match) return res.status(500).json({ ok: false, error: 'الملف تالف' });
    const b64 = match[1].replace(/\s/g, '');
    const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
    const size = Math.max(0, Math.floor(b64.length / 4) * 3 - pad);
    const declaredType = cleanFileType(m.file_type);
    const activeType = /^(text\/html|image\/svg\+xml|application\/xhtml|text\/javascript|application\/javascript)/i.test(declaredType);
    res.set('Content-Type', activeType ? 'application/octet-stream' : declaredType);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', 'sandbox');
    res.set('Content-Length', String(size));
    res.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(m.file_name || 'file'));
    audit(req.hUser, 'message.file.download', m.file_name || '');
    /* فكّ تدريجي حتى لا يُحمَّل ملف ضخم كاملًا في الذاكرة دفعة واحدة */
    const STEP = 4 * 262144;
    for (let i = 0; i < b64.length; i += STEP) res.write(Buffer.from(b64.slice(i, i + STEP), 'base64'));
    res.end();
  });
  app.post(base + '/messages', needAuth, (req, res) => {
    const { toId, body, file } = req.body || {};
    const { to, error } = recipientOf(req, toId);
    if (error) return res.status(error[0]).json({ ok: false, error: error[1] });
    const text = String(body || '').slice(0, 4000);
    let fileName = '', fileType = '', fileSize = 0, fileData = '';
    if (file) {
      fileName = cleanFileName(file.name);
      fileType = cleanFileType(file.type);
      fileData = String(file.data || '');
      const m = fileData.match(/^data:[^,]*;base64,([A-Za-z0-9+/=]+)$/);
      if (!m) return res.status(400).json({ ok: false, error: 'ملف غير صالح' });
      fileSize = Buffer.from(m[1], 'base64').length;
    }
    if (!text.trim() && !fileData) return res.status(400).json({ ok: false, error: 'اكتب رسالة أو أرفق ملفًا' });
    res.json({ ok: true, message: deliverMessage(req, to, text, fileName, fileType, fileSize, fileData) });
  });
  /* إرسال متقطع للملفات بأي حجم: بدء، قطع، إتمام */
  app.post(base + '/messages/upload/start', needAuth, (req, res) => {
    const { toId, body, fileName, fileType, fileSize, totalChunks } = req.body || {};
    const { to, error } = recipientOf(req, toId);
    if (error) return res.status(error[0]).json({ ok: false, error: error[1] });
    const chunks = Number(totalChunks);
    const declared = Math.max(0, Math.floor(Number(fileSize) || 0));
    const expected = Math.max(1, Math.ceil(declared / (384 * 1024)));
    if (!Number.isInteger(chunks) || chunks < 1 || chunks !== expected)
      return res.status(400).json({ ok: false, error: 'عدد قطع الملف غير صالح' });
    cleanupUploads();
    if (q.countUploads.get(req.hUser.id).n >= 5)
      return res.status(429).json({ ok: false, error: 'عندك 5 ملفات تُرسل الآن — انتظر اكتمال واحد منها (لا حد لحجم أي ملف)' });
    const id = crypto.randomUUID();
    q.insertUpload.run(id, req.hUser.id, to.id, String(body || '').slice(0, 4000),
      cleanFileName(fileName), cleanFileType(fileType),
      declared, chunks, new Date().toISOString());
    res.json({ ok: true, uploadId: id });
  });
  const cleanupUploads = () => {
    try {
      const cutoff = new Date(Date.now() - 864e5).toISOString();
      const stale = db.prepare('SELECT id FROM h_uploads WHERE created_at < ?').all(cutoff);
      for (const r of stale) { q.deleteUploadChunks.run(r.id); q.deleteUpload.run(r.id); }
      db.exec('PRAGMA incremental_vacuum(200)');
      db.prepare('DELETE FROM h_audit WHERE id <= (SELECT MAX(id) FROM h_audit) - 20000').run();
    } catch {}
  };
  const cleanupTimer = setInterval(cleanupUploads, 3600e3);
  if (cleanupTimer.unref) cleanupTimer.unref();
  const ownUpload = (req, res) => {
    const up = q.uploadById.get(String((req.body || {}).uploadId || ''));
    if (!up || up.from_id !== req.hUser.id) { res.status(404).json({ ok: false, error: 'عملية الإرسال غير موجودة' }); return null; }
    return up;
  };
  app.post(base + '/messages/upload/chunk', needAuth, (req, res) => {
    const up = ownUpload(req, res); if (!up) return;
    const idx = Number((req.body || {}).index);
    const data = String((req.body || {}).data || '');
    const remaining = up.file_size - idx * 384 * 1024;
    const maxChars = remaining <= 0 ? 0 : Math.ceil(Math.min(384 * 1024, remaining) / 3) * 4 + 4;
    if (!Number.isInteger(idx) || idx < 0 || idx >= up.total_chunks ||
        data.length > Math.min(524288, maxChars) || (remaining > 0 && !data) || !/^[A-Za-z0-9+/=]*$/.test(data))
      return res.status(400).json({ ok: false, error: 'قطعة ملف غير صالحة' });
    q.insertChunk.run(up.id, idx, data);
    res.json({ ok: true, received: idx + 1, totalChunks: up.total_chunks });
  });
  app.post(base + '/messages/upload/complete', needAuth, (req, res) => {
    const up = ownUpload(req, res); if (!up) return;
    const { to, error } = recipientOf(req, up.to_id);
    if (error) { q.deleteUploadChunks.run(up.id); q.deleteUpload.run(up.id); return res.status(error[0]).json({ ok: false, error: error[1] }); }
    const rows = q.uploadChunks.all(up.id);
    if (rows.length !== up.total_chunks || rows.some((r, i) => r.idx !== i))
      return res.status(409).json({ ok: false, error: 'الملف لم يكتمل بعد — أعد الإرسال', received: rows.length, totalChunks: up.total_chunks });
    const b64 = rows.map(r => r.data).join('');
    const fileData = 'data:' + up.file_type + ';base64,' + b64;
    const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
    const fileSize = Math.max(0, Math.floor(b64.length / 4) * 3 - pad);
    if (fileSize !== up.file_size) {
      q.deleteUploadChunks.run(up.id); q.deleteUpload.run(up.id);
      return res.status(409).json({ ok: false, error: 'حجم الملف المستلم لا يطابق المعلن — أعد الإرسال' });
    }
    db.exec('BEGIN');
    try {
      const payload = deliverMessage(req, to, up.body, up.file_name, up.file_type, fileSize, fileData, false);
      q.deleteUploadChunks.run(up.id);
      q.deleteUpload.run(up.id);
      db.exec('COMMIT');
      broadcastTo(to.id, 'h:message', payload);
      broadcastTo(req.hUser.id, 'h:message', payload);
      res.json({ ok: true, message: payload });
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} res.status(500).json({ ok: false, error: 'تعذّر حفظ الملف في السيرفر' }); }
  });
  app.post(base + '/messages/upload/abort', needAuth, (req, res) => {
    const up = ownUpload(req, res); if (!up) return;
    q.deleteUploadChunks.run(up.id);
    q.deleteUpload.run(up.id);
    res.json({ ok: true });
  });

  /* إشعارات/رسائل عامة من الأدمن لكل مستخدم: تصل فورًا مع صوت وتُحفظ في السجل */
  const pubAnnouncement = a => ({ id: a.id, fromId: a.from_id, fromName: a.from_name,
    title: a.title, body: a.body, createdAt: a.created_at });
  app.get(base + '/announcements', needAuth, (req, res) =>
    res.json({ ok: true, announcements: q.recentAnnouncements.all().map(pubAnnouncement) }));
  app.post(base + '/announce', needAuth, needAdmin, (req, res) => {
    const title = String((req.body || {}).title || '').trim().slice(0, 160);
    const body = String((req.body || {}).body || '').trim().slice(0, 4000);
    if (!title) return res.status(400).json({ ok: false, error: 'عنوان الإشعار مطلوب' });
    const a = { id: crypto.randomUUID(), from_id: req.hUser.id, from_name: req.hUser.name,
      title, body, created_at: new Date().toISOString() };
    q.insertAnnouncement.run(a.id, a.from_id, a.from_name, a.title, a.body, a.created_at);
    audit(req.hUser, 'announce', title);
    broadcast('h:announcement', pubAnnouncement(a)); /* كل المتصلين المعتمدين فورًا */
    res.json({ ok: true, announcement: pubAnnouncement(a) });
  });

  app.post(base + '/change-password', needAuth, (req, res) => {
    const { current, next } = req.body || {};
    const key = attemptKey(req, 'chpw:' + req.hUser.email);
    if (tooManyAttempts(key, 8)) return res.status(429).json({ ok: false, error: 'محاولات كثيرة — انتظر 5 دقائق ثم حاول' });
    if (!verifyPassword(current || '', req.hUser.salt, req.hUser.hash)) {
      noteAttempt(key);
      return res.status(401).json({ ok: false, error: 'كلمة المرور الحالية غير صحيحة' });
    }
    if (!next || String(next).length < MIN_PASSWORD) return res.status(400).json({ ok: false, error: `كلمة المرور الجديدة ${MIN_PASSWORD} أحرف على الأقل` });
    if (String(next) === String(current)) return res.status(400).json({ ok: false, error: 'كلمة المرور الجديدة يجب أن تختلف عن الحالية' });
    clearAttempts(key);
    const { salt, hash } = hashPassword(next);
    q.setPassword.run(salt, hash, req.hUser.id);
    const th = tokenHash((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    q.deleteOtherSessions.run(req.hUser.id, th);
    kickUserOtherSockets(req.hUser.id, th);
    audit(req.hUser, 'password.change', '');
    res.json({ ok: true });
  });

  /* ---------- Socket.IO namespace ---------- */
  ns.use((socket, next) => {
    const user = authUser(socket.handshake.auth && socket.handshake.auth.token);
    if (!user || user.must_change) return next(new Error('unauthorized'));
    socket.hUser = user;
    socket.hTokenHash = tokenHash(socket.handshake.auth.token);
    socket.hToken = socket.handshake.auth.token;
    next();
  });
  ns.on('connection', (socket) => {
    socket.join('user:' + socket.hUser.id);
    socket.emit('h:state', state(socket.hUser.role));
    /* مكالمات صوتية WebRTC عبر الشبكة المحلية: السيرفر يمرر الإشارة فقط، والصوت يمشي مباشرة بين الجهازين دون شريحة ودون إنترنت */
    const relayCall = (event) => (payload, ack) => {
      const done = (v) => { if (typeof ack === 'function') ack(v); };
      if (!authUser(socket.hToken)) return done({ ok: false, error: 'انتهت الجلسة' });
      const to = payload && String(payload.to || '');
      const target = to && q.userById.get(to);
      if (!target || target.id === socket.hUser.id || !target.active || target.status !== 'approved')
        return done({ ok: false, error: 'المستخدم غير متاح للمكالمة' });
      const room = ns.adapter.rooms.get('user:' + to);
      if (!room || room.size === 0) return done({ ok: false, offline: true, error: 'المستخدم غير متصل الآن' });
      const clean = { from: socket.hUser.id, fromName: socket.hUser.name };
      if (payload.sdp && typeof payload.sdp === 'object' && String(payload.sdp.sdp || '').length < 30000)
        clean.sdp = { type: String(payload.sdp.type || ''), sdp: String(payload.sdp.sdp || '') };
      if (payload.candidate && typeof payload.candidate === 'object' && JSON.stringify(payload.candidate).length < 4000)
        clean.candidate = payload.candidate;
      if (payload.reason) clean.reason = String(payload.reason).slice(0, 60);
      broadcastTo(to, event, clean);
      done({ ok: true });
    };
    socket.on('h:call-offer', relayCall('h:call-offer'));
    socket.on('h:call-answer', relayCall('h:call-answer'));
    socket.on('h:call-ice', relayCall('h:call-ice'));
    socket.on('h:call-end', relayCall('h:call-end'));
    socket.on('h:op', (op, ack) => {
      if (!authUser(socket.hToken)) { if (typeof ack === 'function') ack({ ok: false, error: 'انتهت الجلسة — سجّل الدخول من جديد' }); socket.disconnect(true); return; }
      const r = applyOp(socket.hUser, op);
      if (typeof ack === 'function') ack(r);
      if (!r.ok) socket.emit('h:state', state(socket.hUser.role));
    });
  });

  return { ROLES, COLLECTIONS, WRITE, READ, canWrite, canRead, state, applyOp, authUser, DEFAULT_ADMIN };
}

/* بيانات بداية واقعية حتى يظهر النظام حيًا من أول فتح (تُحذف وتُعدّل من الواجهة) */
function seedIfEmpty(db, q) {
  const seeded = q.getSetting.get('seeded_v1');
  const n = db.prepare('SELECT COUNT(*) AS n FROM h_entities').get().n;
  const audits = db.prepare('SELECT COUNT(*) AS n FROM h_audit').get().n;
  if (seeded || n > 0 || audits > 0) { if (!seeded) q.setSetting.run('seeded_v1', '1'); return; }
  q.setSetting.run('seeded_v1', '1');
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

module.exports = { initHospital, ROLES, COLLECTIONS, WRITE, READ, canWrite, canRead, DEFAULT_ADMIN };
