import React, { useEffect, useRef, useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, ScrollView, StyleSheet, I18nManager, Alert, Share } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import * as Network from 'expo-network';
import { HostCore, OfflineQueue, makeOp, emptyState, uuid, ROLES, METHODS } from './src/core';
import { startHost, connectClient, PORT } from './src/network';
import { kvGet, kvSet } from './src/storage';

I18nManager.allowRTL(true);
const money = (n) => `${Number(n).toLocaleString('ar-EG')} ج.س`;
const today = () => new Date().toISOString().slice(0, 10);

export default function App() {
  const [ready, setReady] = useState(false);
  const [setup, setSetup] = useState(null); // {userId,name,role,mode,hostIp}
  const [form, setForm] = useState({ name: '', role: 'manager', mode: 'host', hostIp: '' });
  const [state, setState] = useState(emptyState());
  const [status, setStatus] = useState('offline');
  const [online, setOnline] = useState([]);
  const [myIp, setMyIp] = useState('');
  const [tab, setTab] = useState('students');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [receipt, setReceipt] = useState(null);
  const coreRef = useRef(null); const hostRef = useRef(null); const clientRef = useRef(null);
  const queueRef = useRef(new OfflineQueue()); const setupRef = useRef(null);

  useEffect(() => { (async () => {
    const savedSetup = await kvGet('setup', null);
    const savedState = await kvGet('state', emptyState());
    const savedQueue = await kvGet('queue', []);
    queueRef.current = new OfflineQueue(savedQueue);
    setPendingCount(queueRef.current.list().length);
    setState(savedState);
    try { setMyIp(await Network.getIpAddressAsync()); } catch (e) {}
    if (savedSetup) { setSetup(savedSetup); setupRef.current = savedSetup; start(savedSetup, savedState); }
    setReady(true);
  })(); }, []);

  const persist = (st) => { kvSet('state', st); };
  const persistQueue = () => { kvSet('queue', queueRef.current.list()); setPendingCount(queueRef.current.list().length); };

  function start(cfg, savedState) {
    if (cfg.mode === 'host') {
      coreRef.current = new HostCore(savedState);
      hostRef.current = startHost(coreRef.current, {
        onState: (st) => { setState(st); persist(st); },
        onPresence: (ids) => setOnline(ids),
      });
      setStatus('host');
      setState(coreRef.current.snapshot());
    } else {
      clientRef.current = connectClient(cfg.hostIp, {
        userId: cfg.userId, name: cfg.name,
        onState: (st, ids) => { setState(st); persist(st); setOnline(ids); },
        onAck: (msg) => {
          queueRef.current.ack(msg.opId); persistQueue();
          if (msg.status === 'rejected') Alert.alert('رُفضت العملية', msg.reason || '');
        },
        onStatus: (s) => {
          setStatus(s);
          if (s === 'online') queueRef.current.list().forEach((op) => clientRef.current.sendOp(op));
        },
      });
    }
  }

  async function doSetup() {
    if (!form.name.trim()) return Alert.alert('اكتب اسمك أولًا');
    if (form.mode === 'client' && !form.hostIp.trim()) return Alert.alert('اكتب عنوان الهاتف الرئيسي');
    const cfg = { userId: uuid(), name: form.name.trim(), role: form.role, mode: form.mode, hostIp: form.hostIp.trim() };
    await kvSet('setup', cfg); setSetup(cfg); setupRef.current = cfg;
    start(cfg, state);
  }

  function dispatch(op) {
    const cfg = setupRef.current;
    if (cfg.mode === 'host') {
      const res = coreRef.current.apply(op);
      if (res.status === 'rejected') Alert.alert('رُفضت العملية', res.reason || '');
      const st = coreRef.current.snapshot(); setState(st); persist(st);
      if (hostRef.current) hostRef.current.broadcast();
      return res;
    }
    queueRef.current.enqueue(op); persistQueue();
    if (clientRef.current) clientRef.current.sendOp(op);
    return { status: 'queued' };
  }
  const op = (type, payload) => makeOp(type, setup.role, setup.userId, payload);

  if (!ready) return <View style={s.center}><Text>جارٍ التحميل…</Text></View>;

  if (!setup) return (
    <ScrollView contentContainerStyle={s.page}>
      <StatusBar style="dark" />
      <Text style={s.title}>مدفوعات الطالب</Text>
      <Text style={s.sub}>نظام رسوم ودفعات يعمل بين الهواتف على نفس شبكة Wi-Fi دون إنترنت ودون لابتوب.</Text>
      <Text style={s.label}>اسمك</Text>
      <TextInput style={s.input} value={form.name} onChangeText={(v) => setForm({ ...form, name: v })} placeholder="مثال: أستاذ محمد" />
      <Text style={s.label}>الدور</Text>
      <View style={s.row}>{Object.entries(ROLES).map(([k, v]) => (
        <TouchableOpacity key={k} style={[s.chip, form.role === k && s.chipOn]} onPress={() => setForm({ ...form, role: k })}>
          <Text style={form.role === k ? s.chipTextOn : s.chipText}>{v}</Text></TouchableOpacity>))}
      </View>
      <Text style={s.label}>هذا الهاتف</Text>
      <View style={s.row}>
        <TouchableOpacity style={[s.chip, form.mode === 'host' && s.chipOn]} onPress={() => setForm({ ...form, mode: 'host' })}>
          <Text style={form.mode === 'host' ? s.chipTextOn : s.chipText}>الرئيسي (السيرفر)</Text></TouchableOpacity>
        <TouchableOpacity style={[s.chip, form.mode === 'client' && s.chipOn]} onPress={() => setForm({ ...form, mode: 'client' })}>
          <Text style={form.mode === 'client' ? s.chipTextOn : s.chipText}>متصل بالرئيسي</Text></TouchableOpacity>
      </View>
      {form.mode === 'client' && (<>
        <Text style={s.label}>عنوان الهاتف الرئيسي</Text>
        <TextInput style={s.input} value={form.hostIp} onChangeText={(v) => setForm({ ...form, hostIp: v })} placeholder="192.168.1.10" keyboardType="numeric" />
      </>)}
      {form.mode === 'host' && <Text style={s.note}>عنوان هذا الهاتف: {myIp || '—'} — اكتبه في الهواتف الأخرى. المنفذ {PORT}.</Text>}
      <TouchableOpacity style={s.primary} onPress={doSetup}><Text style={s.primaryText}>بدء الاستخدام</Text></TouchableOpacity>
    </ScrollView>
  );

  const core = new HostCore(state);
  const dayReport = core.report(today());
  const monthReport = core.report(today().slice(0, 7));
  const outstanding = core.outstanding();
  const outstandingTotal = outstanding.reduce((a, r) => a + r.balance, 0);
  const students = core.searchStudents(query);
  const student = selected ? state.students[selected] : null;
  const totals = student ? core.studentTotals(student.id) : null;
  const studentCharges = student ? Object.values(state.charges).filter((c) => c.studentId === student.id).sort((a, b) => b.seq - a.seq) : [];
  const studentPayments = student ? Object.values(state.payments).filter((p) => p.studentId === student.id).sort((a, b) => b.seq - a.seq) : [];

  return (
    <View style={s.flex}>
      <StatusBar style="dark" />
      <View style={s.header}>
        <Text style={s.headerTitle}>مدفوعات الطالب</Text>
        <Text style={s.headerSub}>{setup.name} · {ROLES[setup.role]} · {setup.mode === 'host' ? `رئيسي ${myIp}` : status === 'online' ? 'متصل' : 'غير متصل — العمليات في الطابور'}
          {pendingCount ? ` · ${pendingCount} بانتظار المزامنة` : ''}</Text>
      </View>

      <ScrollView contentContainerStyle={s.page}>
        {tab === 'students' && !student && (<>
          <View style={s.cards}>
            <View style={s.card}><Text style={s.cardNum}>{money(dayReport.total)}</Text><Text style={s.cardLabel}>تحصيل اليوم ({dayReport.count})</Text></View>
            <View style={s.card}><Text style={[s.cardNum, { color: '#B3261E' }]}>{money(outstandingTotal)}</Text><Text style={s.cardLabel}>متبقٍ على {outstanding.length} طالب</Text></View>
            <View style={s.card}><Text style={s.cardNum}>{Object.keys(state.students).length}</Text><Text style={s.cardLabel}>طالب مسجل</Text></View>
          </View>
          <TextInput style={s.input} value={query} onChangeText={setQuery} placeholder="ابحث بالاسم أو الهاتف أو الصف…" />
          <AddStudent onAdd={(f) => dispatch(op('student.create', f))} />
          {students.map((st) => { const t = core.studentTotals(st.id); return (
            <TouchableOpacity key={st.id} style={s.item} onPress={() => setSelected(st.id)}>
              <View style={s.flex}><Text style={s.itemTitle}>{st.name}</Text>
                <Text style={s.itemSub}>{st.className || '—'}{st.phone ? ` · ${st.phone}` : ''}</Text></View>
              <Text style={[s.balance, t.balance > 0 && { color: '#B3261E' }, t.balance < 0 && { color: '#137333' }]}>
                {t.balance > 0 ? `متبقٍ ${money(t.balance)}` : t.balance < 0 ? `رصيد له ${money(-t.balance)}` : 'مسدد ✓'}</Text>
            </TouchableOpacity>); })}
          {!students.length && <Text style={s.note}>لا طلاب بعد. أضف أول طالب من الأعلى.</Text>}
        </>)}

        {tab === 'students' && student && (<>
          <TouchableOpacity onPress={() => setSelected(null)}><Text style={s.link}>‹ رجوع للطلاب</Text></TouchableOpacity>
          <Text style={s.title2}>{student.name}</Text>
          <Text style={s.sub}>{student.className || ''}{student.guardian ? ` · ولي الأمر: ${student.guardian}` : ''}{student.phone ? ` · ${student.phone}` : ''}</Text>
          <View style={s.cards}>
            <View style={s.card}><Text style={s.cardNum}>{money(totals.charged)}</Text><Text style={s.cardLabel}>إجمالي الرسوم</Text></View>
            <View style={s.card}><Text style={[s.cardNum, { color: '#137333' }]}>{money(totals.paid)}</Text><Text style={s.cardLabel}>المدفوع</Text></View>
            <View style={s.card}><Text style={[s.cardNum, totals.balance > 0 && { color: '#B3261E' }]}>{money(totals.balance)}</Text><Text style={s.cardLabel}>المتبقي</Text></View>
          </View>
          <AddPayment onAdd={(amount, method, note) => {
            const o = op('payment.create', { studentId: student.id, amount, method, note });
            const res = dispatch(o);
            setReceipt({ student: student.name, amount, method: METHODS[method], receiptNo: res.receiptNo || 'يُصدر عند المزامنة', date: today() });
          }} />
          {setup.role === 'manager' && <AddCharge onAdd={(title, amount, dueDate) => dispatch(op('charge.create', { studentId: student.id, title, amount, dueDate }))} />}
          <Text style={s.section}>الدفعات والإيصالات</Text>
          {studentPayments.map((p) => (
            <View key={p.id} style={[s.item, p.voided && { opacity: 0.5 }]}>
              <View style={s.flex}><Text style={s.itemTitle}>{money(p.amount)} · {METHODS[p.method]}</Text>
                <Text style={s.itemSub}>إيصال {p.receiptNo} · {String(p.createdAt).slice(0, 10)}{p.voided ? ' · ملغاة' : ''}{p.note ? ` · ${p.note}` : ''}</Text></View>
              {!p.voided && setup.role === 'manager' && (
                <TouchableOpacity onPress={() => Alert.alert('إلغاء الدفعة؟', `إيصال ${p.receiptNo}`, [
                  { text: 'تراجع' }, { text: 'إلغاء الدفعة', style: 'destructive', onPress: () => dispatch(op('payment.void', { paymentId: p.id, reason: 'إلغاء من المدير' })) }])}>
                  <Text style={s.danger}>إلغاء</Text></TouchableOpacity>)}
            </View>))}
          {!studentPayments.length && <Text style={s.note}>لا دفعات بعد.</Text>}
          <Text style={s.section}>الرسوم والمستحقات</Text>
          {studentCharges.map((c) => (
            <View key={c.id} style={s.item}><View style={s.flex}>
              <Text style={s.itemTitle}>{c.title}</Text>
              <Text style={s.itemSub}>{c.dueDate ? `استحقاق ${c.dueDate}` : ''}</Text></View>
              <Text style={s.balance}>{money(c.amount)}</Text></View>))}
          {!studentCharges.length && <Text style={s.note}>لا رسوم مسجلة بعد{setup.role !== 'manager' ? ' — يضيفها المدير' : ''}.</Text>}
        </>)}

        {tab === 'reports' && (<>
          <Text style={s.title2}>التقارير</Text>
          <ReportBox title={`اليوم ${today()}`} report={dayReport} />
          <ReportBox title={`الشهر ${today().slice(0, 7)}`} report={monthReport} />
          <Text style={s.section}>أعلى الأرصدة المتبقية</Text>
          {outstanding.slice(0, 20).map((r) => (
            <TouchableOpacity key={r.student.id} style={s.item} onPress={() => { setTab('students'); setSelected(r.student.id); }}>
              <View style={s.flex}><Text style={s.itemTitle}>{r.student.name}</Text>
                <Text style={s.itemSub}>{r.student.className || ''}</Text></View>
              <Text style={[s.balance, { color: '#B3261E' }]}>{money(r.balance)}</Text>
            </TouchableOpacity>))}
          {!outstanding.length && <Text style={s.note}>لا أرصدة متبقية. كل الرسوم مسددة.</Text>}
        </>)}
      </ScrollView>

      {receipt && (
        <View style={s.receiptBox}>
          <Text style={s.receiptTitle}>إيصال استلام {receipt.receiptNo}</Text>
          <Text style={s.receiptLine}>الطالب: {receipt.student}</Text>
          <Text style={s.receiptLine}>المبلغ: {money(receipt.amount)} · {receipt.method} · {receipt.date}</Text>
          <View style={s.row}>
            <TouchableOpacity style={[s.chip, s.chipOn]} onPress={() => Share.share({ message: `إيصال استلام ${receipt.receiptNo}\nالطالب: ${receipt.student}\nالمبلغ: ${money(receipt.amount)} (${receipt.method})\nالتاريخ: ${receipt.date}` })}>
              <Text style={s.chipTextOn}>مشاركة الإيصال</Text></TouchableOpacity>
            <TouchableOpacity style={s.chip} onPress={() => setReceipt(null)}><Text style={s.chipText}>إغلاق</Text></TouchableOpacity>
          </View>
        </View>
      )}

      <View style={s.tabs}>
        {[['students', 'الطلاب'], ['reports', 'التقارير']].map(([k, v]) => (
          <TouchableOpacity key={k} style={s.tabBtn} onPress={() => { setTab(k); setSelected(null); }}>
            <Text style={[s.tabText, tab === k && s.tabTextOn]}>{v}</Text></TouchableOpacity>))}
      </View>
    </View>
  );
}

function AddStudent({ onAdd }) {
  const [open, setOpen] = useState(false); const [f, setF] = useState({ name: '', phone: '', className: '', guardian: '' });
  if (!open) return <TouchableOpacity style={s.primary} onPress={() => setOpen(true)}><Text style={s.primaryText}>+ تسجيل طالب</Text></TouchableOpacity>;
  return (<View style={s.formBox}>
    <TextInput style={s.input} placeholder="اسم الطالب *" value={f.name} onChangeText={(v) => setF({ ...f, name: v })} />
    <TextInput style={s.input} placeholder="الصف" value={f.className} onChangeText={(v) => setF({ ...f, className: v })} />
    <TextInput style={s.input} placeholder="ولي الأمر" value={f.guardian} onChangeText={(v) => setF({ ...f, guardian: v })} />
    <TextInput style={s.input} placeholder="رقم الهاتف" keyboardType="phone-pad" value={f.phone} onChangeText={(v) => setF({ ...f, phone: v })} />
    <View style={s.row}>
      <TouchableOpacity style={[s.chip, s.chipOn]} onPress={() => { if (!f.name.trim()) return Alert.alert('اسم الطالب مطلوب'); onAdd(f); setF({ name: '', phone: '', className: '', guardian: '' }); setOpen(false); }}>
        <Text style={s.chipTextOn}>حفظ الطالب</Text></TouchableOpacity>
      <TouchableOpacity style={s.chip} onPress={() => setOpen(false)}><Text style={s.chipText}>إلغاء</Text></TouchableOpacity>
    </View></View>);
}
function AddPayment({ onAdd }) {
  const [open, setOpen] = useState(false); const [amount, setAmount] = useState(''); const [method, setMethod] = useState('cash'); const [note, setNote] = useState('');
  if (!open) return <TouchableOpacity style={s.primary} onPress={() => setOpen(true)}><Text style={s.primaryText}>+ تسجيل دفعة وإصدار إيصال</Text></TouchableOpacity>;
  return (<View style={s.formBox}>
    <TextInput style={s.input} placeholder="المبلغ *" keyboardType="numeric" value={amount} onChangeText={setAmount} />
    <View style={s.row}>{Object.entries(METHODS).map(([k, v]) => (
      <TouchableOpacity key={k} style={[s.chip, method === k && s.chipOn]} onPress={() => setMethod(k)}>
        <Text style={method === k ? s.chipTextOn : s.chipText}>{v}</Text></TouchableOpacity>))}</View>
    <TextInput style={s.input} placeholder="ملاحظة (اختياري)" value={note} onChangeText={setNote} />
    <View style={s.row}>
      <TouchableOpacity style={[s.chip, s.chipOn]} onPress={() => { const a = parseInt(amount, 10); if (!a || a <= 0) return Alert.alert('مبلغ غير صالح'); onAdd(a, method, note); setAmount(''); setNote(''); setOpen(false); }}>
        <Text style={s.chipTextOn}>تأكيد الدفعة</Text></TouchableOpacity>
      <TouchableOpacity style={s.chip} onPress={() => setOpen(false)}><Text style={s.chipText}>إلغاء</Text></TouchableOpacity>
    </View></View>);
}
function AddCharge({ onAdd }) {
  const [open, setOpen] = useState(false); const [title, setTitle] = useState(''); const [amount, setAmount] = useState(''); const [dueDate, setDueDate] = useState('');
  if (!open) return <TouchableOpacity style={s.secondary} onPress={() => setOpen(true)}><Text style={s.secondaryText}>+ إضافة رسوم / مستحق</Text></TouchableOpacity>;
  return (<View style={s.formBox}>
    <TextInput style={s.input} placeholder="عنوان الرسوم * مثال: رسوم الفصل الأول" value={title} onChangeText={setTitle} />
    <TextInput style={s.input} placeholder="المبلغ *" keyboardType="numeric" value={amount} onChangeText={setAmount} />
    <TextInput style={s.input} placeholder="تاريخ الاستحقاق YYYY-MM-DD" value={dueDate} onChangeText={setDueDate} />
    <View style={s.row}>
      <TouchableOpacity style={[s.chip, s.chipOn]} onPress={() => { const a = parseInt(amount, 10); if (!title.trim() || !a || a <= 0) return Alert.alert('أكمل العنوان والمبلغ'); onAdd(title.trim(), a, dueDate.trim()); setTitle(''); setAmount(''); setDueDate(''); setOpen(false); }}>
        <Text style={s.chipTextOn}>حفظ الرسوم</Text></TouchableOpacity>
      <TouchableOpacity style={s.chip} onPress={() => setOpen(false)}><Text style={s.chipText}>إلغاء</Text></TouchableOpacity>
    </View></View>);
}
function ReportBox({ title, report }) {
  return (<View style={s.formBox}>
    <Text style={s.itemTitle}>{title}</Text>
    <Text style={s.receiptLine}>الإجمالي: {money(report.total)} · {report.count} دفعة</Text>
    {Object.entries(report.byMethod).map(([k, v]) => <Text key={k} style={s.itemSub}>{METHODS[k]}: {money(v)}</Text>)}
  </View>);
}

const NAVY = '#082F55', ORANGE = '#FF7A00';
const s = StyleSheet.create({
  flex: { flex: 1 }, center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  page: { padding: 18, paddingBottom: 40, gap: 10 },
  header: { backgroundColor: NAVY, paddingTop: 48, paddingHorizontal: 18, paddingBottom: 14 },
  headerTitle: { color: '#fff', fontSize: 22, fontWeight: '800' },
  headerSub: { color: '#CFE0F1', fontSize: 13, marginTop: 2 },
  title: { fontSize: 30, fontWeight: '800', color: NAVY, marginTop: 40 },
  title2: { fontSize: 24, fontWeight: '800', color: NAVY },
  sub: { color: '#555', fontSize: 15, lineHeight: 23 },
  label: { fontWeight: '700', color: NAVY, marginTop: 8 },
  input: { backgroundColor: '#fff', borderWidth: 1, borderColor: '#D8DEE6', borderRadius: 12, padding: 13, fontSize: 16, textAlign: 'right' },
  row: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  chip: { borderWidth: 1, borderColor: '#C9D4E2', borderRadius: 999, paddingVertical: 9, paddingHorizontal: 16, backgroundColor: '#fff' },
  chipOn: { backgroundColor: NAVY, borderColor: NAVY },
  chipText: { color: NAVY, fontWeight: '600' }, chipTextOn: { color: '#fff', fontWeight: '700' },
  primary: { backgroundColor: ORANGE, borderRadius: 14, padding: 15, alignItems: 'center', marginVertical: 6 },
  primaryText: { color: '#fff', fontSize: 17, fontWeight: '800' },
  secondary: { borderWidth: 1.5, borderColor: NAVY, borderRadius: 14, padding: 13, alignItems: 'center', marginVertical: 6 },
  secondaryText: { color: NAVY, fontSize: 16, fontWeight: '700' },
  note: { color: '#666', fontSize: 14, lineHeight: 21 },
  cards: { flexDirection: 'row', gap: 8 },
  card: { flex: 1, backgroundColor: '#fff', borderRadius: 14, padding: 12, borderWidth: 1, borderColor: '#E3E9F0' },
  cardNum: { fontSize: 16, fontWeight: '800', color: NAVY },
  cardLabel: { fontSize: 12, color: '#666', marginTop: 3 },
  item: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: '#fff', borderRadius: 14, padding: 14, borderWidth: 1, borderColor: '#E3E9F0' },
  itemTitle: { fontSize: 16, fontWeight: '700', color: '#1A1A1A' },
  itemSub: { fontSize: 13, color: '#666', marginTop: 2 },
  balance: { fontSize: 14, fontWeight: '800', color: NAVY },
  section: { fontSize: 17, fontWeight: '800', color: NAVY, marginTop: 14 },
  link: { color: NAVY, fontWeight: '700', fontSize: 15 },
  danger: { color: '#B3261E', fontWeight: '700' },
  formBox: { backgroundColor: '#F4F7FB', borderRadius: 14, padding: 12, gap: 9 },
  receiptBox: { position: 'absolute', left: 16, right: 16, bottom: 76, backgroundColor: '#fff', borderRadius: 16, padding: 16, gap: 6, elevation: 8, borderWidth: 1, borderColor: '#E3E9F0' },
  receiptTitle: { fontSize: 18, fontWeight: '800', color: NAVY },
  receiptLine: { fontSize: 15, color: '#333' },
  tabs: { flexDirection: 'row', borderTopWidth: 1, borderColor: '#E3E9F0', backgroundColor: '#fff', paddingBottom: 18 },
  tabBtn: { flex: 1, alignItems: 'center', paddingVertical: 12 },
  tabText: { fontSize: 16, color: '#666', fontWeight: '600' },
  tabTextOn: { color: ORANGE, fontWeight: '800' },
});
