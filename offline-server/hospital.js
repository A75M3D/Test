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
  try { db.exec("ALTER TABLE h_users ADD COLUMN avatar TEXT NOT NULL DEFAULT ''"); } catch {}
  for (const col of ['specialty','whatsapp','call_phone'])
    try { db.exec(`ALTER TABLE h_users ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`); } catch {}
  db.exec("CREATE TABLE IF NOT EXISTS h_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '')");
  db.exec(`CREATE TABLE IF NOT EXISTS h_messages (id TEXT PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '', file_name TEXT NOT NULL DEFAULT '', file_type TEXT NOT NULL DEFAULT '',
    file_size INTEGER NOT NULL DEFAULT 0, file_data TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL, read_at TEXT)`);
  const q = {
    userByName: db.prepare('SELECT * FROM h_users WHERE username = ?'),
    userById: db.prepare('SELECT * FROM h_users WHERE id = ?'),
    allUsers: db.prepare('SELECT id, username, name, role, active, avatar, specialty, whatsapp, call_phone, created_at FROM h_users ORDER BY created_at'),
    setAvatar: db.prepare('UPDATE h_users SET avatar=? WHERE id=?'),
    setProfile: db.prepare('UPDATE h_users SET name=?, specialty=?, whatsapp=?, call_phone=? WHERE id=?'),
    getSetting: db.prepare('SELECT value FROM h_settings WHERE key=?'),
    setSetting: db.prepare('INSERT INTO h_settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'),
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
    insertMessage: db.prepare('INSERT INTO h_messages (id, from_id, to_id, body, file_name, file_type, file_size, file_data, created_at) VALUES (?,?,?,?,?,?,?,?,?)'),
    thread: db.prepare(`SELECT * FROM h_messages WHERE (from_id=? AND to_id=?) OR (from_id=? AND to_id=?) ORDER BY created_at LIMIT 300`),
    markRead: db.prepare('UPDATE h_messages SET read_at=? WHERE to_id=? AND from_id=? AND read_at IS NULL'),
    unread: db.prepare('SELECT from_id, COUNT(*) AS n FROM h_messages WHERE to_id=? AND read_at IS NULL GROUP BY from_id'),
    messageUsers: db.prepare('SELECT id, username, name, role, avatar, specialty, whatsapp, call_phone FROM h_users WHERE active=1 ORDER BY name'),
  };

  if (q.countUsers.get().n === 0) {
    const { salt, hash } = hashPassword(DEFAULT_ADMIN.password);
    q.insertUser.run(crypto.randomUUID(), DEFAULT_ADMIN.username, DEFAULT_ADMIN.name, 'admin', salt, hash, 1, new Date().toISOString());
    console.log('🏥 مستشفى الزهراء: أُنشئ حساب الأدمن الأول (admin) — غيّر كلمة المرور بعد أول دخول.');
  }
  seedIfEmpty(db, q);

  const pub = u => u && ({ id: u.id, username: u.username, name: u.name, role: u.role, roleLabel: ROLES[u.role] || u.role, active: !!u.active, mustChange: !!u.must_change, avatar: u.avatar || '', specialty: u.specialty || '', whatsapp: u.whatsapp || '', callPhone: u.call_phone || '' });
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
  const broadcastTo = (userId, event, payload) => ns.to('user:' + userId).emit(event, payload);
  const kickUser = userId => { try { ns.in('user:' + userId).disconnectSockets(true); } catch {} };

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
        if (col === 'invoices' && Number(item.discount || 0) > Number(item.amount || 0)) { db.exec('ROLLBACK'); return { ok: false, error: 'الخصم لا يمكن أن يتجاوز مبلغ الفاتورة' }; }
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

  const validAvatar = a => a === '' || (typeof a === 'string' && a.length <= 600000 &&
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
    (typeof v === 'string' && v.length <= 2500000 && /^data:audio\/(mpeg|mp3|wav|x-wav|ogg|webm|mp4|aac);base64,[A-Za-z0-9+/=]+$/.test(v));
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
  app.put(base + '/me/profile', needAuth, (req, res) => {
    const p = profileOf(req.body || {}, req.hUser);
    if (!p.name) return res.status(400).json({ ok: false, error: 'الاسم مطلوب' });
    if (!validPhone(p.whatsapp) || !validPhone(p.callPhone))
      return res.status(400).json({ ok: false, error: 'رقم الهاتف غير صحيح — اكتبه بالأرقام مع مفتاح الدولة إن أمكن' });
    const avatar = (req.body || {}).avatar;
    if (avatar !== undefined && !validAvatar(avatar)) return res.status(400).json({ ok: false, error: 'صورة بروفايل غير صالحة أو كبيرة جدًا' });
    q.setProfile.run(p.name, p.specialty, p.whatsapp, p.callPhone, req.hUser.id);
    if (avatar !== undefined) q.setAvatar.run(avatar, req.hUser.id);
    const user = pub(q.userById.get(req.hUser.id));
    audit(req.hUser, 'profile.update', user.username);
    broadcast('h:profile', { userId: user.id, ...user });
    broadcast('h:users', { by: user.name });
    res.json({ ok: true, user });
  });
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
    const { username, name, role, password, avatar } = req.body || {};
    const prof = profileOf(req.body || {});
    const un = String(username || '').trim().toLowerCase();
    if (!/^[a-z0-9_.-]{3,32}$/.test(un)) return res.status(400).json({ ok: false, error: 'اسم المستخدم: حروف إنجليزية وأرقام، 3 أحرف على الأقل' });
    if (!name || !String(name).trim()) return res.status(400).json({ ok: false, error: 'الاسم الكامل مطلوب' });
    if (!ROLES[role]) return res.status(400).json({ ok: false, error: 'دور غير معروف' });
    if (!password || String(password).length < 6) return res.status(400).json({ ok: false, error: 'كلمة المرور 6 أحرف على الأقل' });
    if (avatar !== undefined && !validAvatar(avatar)) return res.status(400).json({ ok: false, error: 'صورة بروفايل غير صالحة أو كبيرة جدًا' });
    if (!validPhone(prof.whatsapp) || !validPhone(prof.callPhone)) return res.status(400).json({ ok: false, error: 'رقم الهاتف غير صحيح' });
    if (q.userByName.get(un)) return res.status(409).json({ ok: false, error: 'اسم المستخدم موجود من قبل' });
    const { salt, hash } = hashPassword(password);
    const id = crypto.randomUUID();
    q.insertUser.run(id, un, String(name).trim(), role, salt, hash, 1, new Date().toISOString());
    if (avatar) q.setAvatar.run(avatar, id);
    q.setProfile.run(prof.name, prof.specialty, prof.whatsapp, prof.callPhone, id);
    audit(req.hUser, 'users.create', `${un} (${ROLES[role]})`);
    broadcast('h:users', { by: req.hUser.name });
    broadcast('h:profile', { userId: id, ...pub(q.userById.get(id)) });
    res.json({ ok: true, user: pub(q.userById.get(id)) });
  });
  app.put(base + '/users/:id', needAuth, needAdmin, (req, res) => {
    const u = q.userById.get(req.params.id);
    if (!u) return res.status(404).json({ ok: false, error: 'المستخدم غير موجود' });
    const { name, role, active, password, avatar } = req.body || {};
    const prof = profileOf(req.body || {}, u);
    if (role && !ROLES[role]) return res.status(400).json({ ok: false, error: 'دور غير معروف' });
    if (u.id === req.hUser.id && (active === false || (role && role !== 'admin')))
      return res.status(400).json({ ok: false, error: 'لا تستطيع تعطيل حسابك أو إنزال صلاحيتك' });
    if (password && String(password).length < 6) return res.status(400).json({ ok: false, error: 'كلمة المرور 6 أحرف على الأقل' });
    if (avatar !== undefined && !validAvatar(avatar)) return res.status(400).json({ ok: false, error: 'صورة بروفايل غير صالحة أو كبيرة جدًا' });
    if (!prof.name) return res.status(400).json({ ok: false, error: 'الاسم مطلوب' });
    if (!validPhone(prof.whatsapp) || !validPhone(prof.callPhone)) return res.status(400).json({ ok: false, error: 'رقم الهاتف غير صحيح' });
    q.updateUser.run(name ? String(name).trim() : u.name, role || u.role,
      active === undefined ? u.active : (active ? 1 : 0), u.id);
    if (password) {
      const { salt, hash } = hashPassword(password);
      q.setPassword.run(salt, hash, u.id);
      q.deleteUserSessions.run(u.id);
    }
    if (active === false) q.deleteUserSessions.run(u.id);
    if (active === false || password || (role && role !== u.role)) kickUser(u.id);
    if (avatar !== undefined) q.setAvatar.run(avatar, u.id);
    q.setProfile.run(prof.name, prof.specialty, prof.whatsapp, prof.callPhone, u.id);
    audit(req.hUser, 'users.update', u.username);
    broadcast('h:users', { by: req.hUser.name });
    broadcast('h:profile', { userId: u.id, ...pub(q.userById.get(u.id)) });
    res.json({ ok: true, user: pub(q.userById.get(u.id)) });
  });
  app.delete(base + '/users/:id', needAuth, needAdmin, (req, res) => {
    const u = q.userById.get(req.params.id);
    if (!u) return res.status(404).json({ ok: false, error: 'المستخدم غير موجود' });
    if (u.id === req.hUser.id) return res.status(400).json({ ok: false, error: 'لا تستطيع حذف حسابك' });
    q.deleteUserSessions.run(u.id);
    kickUser(u.id);
    q.deleteUser.run(u.id);
    audit(req.hUser, 'users.delete', u.username);
    broadcast('h:users', { by: req.hUser.name });
    res.json({ ok: true });
  });

  /* ---------- المراسلة بين المسجلين: نص وكل أنواع الملفات ---------- */
  const MAX_FILE = 4 * 1024 * 1024; /* حد آمن: 4MB للملف الواحد */
  const pubMessage = m => ({ id: m.id, fromId: m.from_id, toId: m.to_id, body: m.body,
    fileName: m.file_name, fileType: m.file_type, fileSize: m.file_size,
    fileData: m.file_data, createdAt: m.created_at, readAt: m.read_at });
  app.get(base + '/messages/users', needAuth, (req, res) => {
    const unread = {};
    for (const r of q.unread.all(req.hUser.id)) unread[r.from_id] = r.n;
    res.json({ ok: true, maxFile: MAX_FILE, users: q.messageUsers.all()
      .filter(u => u.id !== req.hUser.id)
      .map(u => ({ id: u.id, username: u.username, name: u.name, role: u.role,
        roleLabel: ROLES[u.role] || u.role, avatar: u.avatar || '', specialty: u.specialty || '', whatsapp: u.whatsapp || '', callPhone: u.call_phone || '', unread: unread[u.id] || 0 })) });
  });
  app.get(base + '/messages', needAuth, (req, res) => {
    const withId = String(req.query.with || '');
    const other = q.userById.get(withId);
    if (!other) return res.status(404).json({ ok: false, error: 'المستخدم غير موجود' });
    q.markRead.run(new Date().toISOString(), req.hUser.id, withId);
    broadcastTo(withId, 'h:message-read', { by: req.hUser.id });
    res.json({ ok: true, messages: q.thread.all(req.hUser.id, withId, withId, req.hUser.id).map(pubMessage) });
  });
  app.post(base + '/messages', needAuth, (req, res) => {
    const { toId, body, file } = req.body || {};
    const to = typeof toId === 'string' ? q.userById.get(toId) : null;
    if (!to || !to.active) return res.status(404).json({ ok: false, error: 'المستلم غير موجود أو معطَّل' });
    if (to.id === req.hUser.id) return res.status(400).json({ ok: false, error: 'لا تستطيع مراسلة نفسك' });
    const text = String(body || '').slice(0, 4000);
    let fileName = '', fileType = '', fileSize = 0, fileData = '';
    if (file) {
      fileName = String(file.name || 'file').replace(/[\\/:*?"<>|]/g, '_').slice(0, 180);
      fileType = String(file.type || 'application/octet-stream').slice(0, 120);
      fileData = String(file.data || '');
      const m = fileData.match(/^data:[^;,]*;base64,([A-Za-z0-9+/=]+)$/);
      if (!m) return res.status(400).json({ ok: false, error: 'ملف غير صالح' });
      fileSize = Math.floor(m[1].length * 3 / 4);
      if (fileSize > MAX_FILE) return res.status(413).json({ ok: false, error: 'الملف أكبر من الحد الآمن 4MB' });
    }
    if (!text.trim() && !fileData) return res.status(400).json({ ok: false, error: 'اكتب رسالة أو أرفق ملفًا' });
    const msg = { id: crypto.randomUUID(), from_id: req.hUser.id, to_id: to.id, body: text,
      file_name: fileName, file_type: fileType, file_size: fileSize, file_data: fileData,
      created_at: new Date().toISOString(), read_at: null };
    q.insertMessage.run(msg.id, msg.from_id, msg.to_id, msg.body, msg.file_name,
      msg.file_type, msg.file_size, msg.file_data, msg.created_at);
    audit(req.hUser, 'message.send', to.username + (fileName ? ' + ' + fileName : ''));
    const payload = { ...pubMessage(msg), fromName: req.hUser.name };
    broadcastTo(to.id, 'h:message', payload);
    broadcastTo(req.hUser.id, 'h:message', payload);
    res.json({ ok: true, message: payload });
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
    socket.join('user:' + socket.hUser.id);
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
