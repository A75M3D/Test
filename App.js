import React, { useEffect, useRef, useState } from 'react';
import { I18nManager, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View, Alert } from 'react-native';
import * as Network from 'expo-network';
import { HostCore, OfflineQueue, makeOp, ROLES, emptyState } from './src/core';
import { startHost, connectClient, PORT } from './src/network';
import { kvGet, kvSet } from './src/storage';

I18nManager.allowRTL(true); I18nManager.forceRTL(true);

const C = { navy: '#082F55', orange: '#FF7A00', bg: '#F4F7FB', card: '#FFFFFF', text: '#12263A', muted: '#5B7186', green: '#1B8A4B', red: '#C0392B' };

export default function App() {
  const [setup, setSetup] = useState(null); // {mode:'host'|'client', role, hostIp, deviceId}
  const [state, setState] = useState(emptyState());
  const [status, setStatus] = useState('offline');
  const [clients, setClients] = useState(0);
  const [tab, setTab] = useState('home');
  const [pending, setPending] = useState(0);
  const [myIp, setMyIp] = useState('');
  const coreRef = useRef(null); const netRef = useRef(null); const queueRef = useRef(new OfflineQueue());

  useEffect(() => { (async () => {
    setMyIp(await Network.getIpAddressAsync().catch(() => ''));
    const saved = await kvGet('setup', null);
    queueRef.current = new OfflineQueue(await kvGet('queue', []));
    setPending(queueRef.current.list().length);
    if (saved) start(saved);
  })(); }, []);

  const persistQueue = async () => { await kvSet('queue', queueRef.current.list()); setPending(queueRef.current.list().length); };

  async function start(cfg) {
    setSetup(cfg); await kvSet('setup', cfg);
    if (cfg.mode === 'host') {
      coreRef.current = new HostCore(await kvGet('hostState', null) || undefined);
      setState(coreRef.current.snapshot()); setStatus('online');
      netRef.current = startHost(coreRef.current, {
        onState: async (s) => { setState(s); await kvSet('hostState', s); },
        onClients: setClients,
      });
      flushQueue();
    } else {
      setState(await kvGet('lastState', emptyState()));
      netRef.current = connectClient(cfg.hostIp, {
        deviceId: cfg.deviceId, role: cfg.role,
        onState: async (s) => { setState(s); await kvSet('lastState', s); },
        onAck: async (ack) => {
          queueRef.current.ack(ack.opId); await persistQueue();
          if (ack.status === 'rejected') Alert.alert('عملية مرفوضة', ack.reason || 'رفضها الهاتف الرئيسي');
        },
        onStatus: (st) => { setStatus(st); if (st === 'online') flushQueue(); },
      });
    }
  }

  function flushQueue() {
    for (const op of queueRef.current.list()) dispatch(op, true);
  }

  /** Send an operation: host applies locally at once; client queues + sends (works offline). */
  async function dispatch(op, isRetry) {
    if (!isRetry) { queueRef.current.enqueue(op); await persistQueue(); }
    if (setup?.mode === 'host' || coreRef.current) {
      const res = coreRef.current.apply(op);
      queueRef.current.ack(op.id); await persistQueue();
      const s = coreRef.current.snapshot(); setState(s); await kvSet('hostState', s);
      netRef.current?.broadcast();
      if (res.status === 'rejected') Alert.alert('عملية مرفوضة', res.reason || '');
    } else if (netRef.current) {
      netRef.current.sendOp(op);
    }
  }
  const act = (type, payload) => dispatch(makeOp(type, setup.role, setup.deviceId, payload));

  if (!setup) return <Setup myIp={myIp} onDone={start} />;

  const medicines = Object.values(state.medicines);
  const prescriptions = Object.values(state.prescriptions).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  const sales = Object.values(state.sales);
  const alerts = medicines.filter((m) => m.qty <= m.lowAt);
  const todayTotal = sales.reduce((t, s) => t + s.total, 0);

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.title}>عيادة وصيدلية — أوفلاين</Text>
        <Text style={styles.sub}>
          {ROLES[setup.role]} • {setup.mode === 'host' ? `الهاتف الرئيسي (${myIp}:${PORT}) • متصل: ${clients}` : `متصل بالرئيسي ${setup.hostIp}`}
          {' • '}{status === 'online' ? '🟢 متزامن' : '🔴 غير متصل — الحفظ محلي'}
          {pending ? ` • بانتظار المزامنة: ${pending}` : ''}
        </Text>
      </View>

      <ScrollView style={styles.body}>
        {tab === 'home' && (<>
          <View style={styles.row}>
            <Stat label="روشتات منتظرة" value={prescriptions.filter((r) => r.status === 'pending').length} />
            <Stat label="أصناف المخزون" value={medicines.length} />
            <Stat label="مبيعات مسجلة" value={sales.length} />
            <Stat label="إجمالي المبيعات" value={todayTotal} />
          </View>
          {alerts.length > 0 && <View style={[styles.card, { borderColor: C.red }]}>
            <Text style={styles.cardTitle}>⚠️ تنبيه مخزون منخفض</Text>
            {alerts.map((m) => <Text key={m.id} style={styles.line}>{m.name}: متبقي {m.qty}</Text>)}
          </View>}
          <Text style={styles.hint}>كل الهواتف على نفس شبكة Wi-Fi. الروشتات والمبيعات والمخزون تتزامن فورًا دون إنترنت، ولو انقطع هاتف يحفظ عملياته ويرسلها تلقائيًا عند الرجوع.</Text>
        </>)}

        {tab === 'rx' && <Prescriptions list={prescriptions} medicines={medicines} role={setup.role} act={act} />}
        {tab === 'stock' && <Stock list={medicines} role={setup.role} act={act} />}
        {tab === 'sales' && <Sales list={sales} medicines={medicines} role={setup.role} act={act} />}
      </ScrollView>

      <View style={styles.tabs}>
        {[['home', 'الرئيسية'], ['rx', 'الروشتات'], ['stock', 'المخزون'], ['sales', 'المبيعات']].map(([k, label]) => (
          <TouchableOpacity key={k} style={[styles.tab, tab === k && styles.tabOn]} onPress={() => setTab(k)}>
            <Text style={[styles.tabText, tab === k && { color: '#fff' }]}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>
    </View>
  );
}

function Setup({ myIp, onDone }) {
  const [mode, setMode] = useState('host');
  const [role, setRole] = useState('manager');
  const [hostIp, setHostIp] = useState('');
  return (
    <ScrollView style={styles.root} contentContainerStyle={{ padding: 20, paddingTop: 60 }}>
      <Text style={[styles.title, { color: C.navy, fontSize: 26 }]}>إعداد هذا الهاتف</Text>
      <Text style={styles.hint}>هاتف واحد رئيسي يكون السيرفر المحلي، وباقي الهواتف تتصل بيهو عبر نفس Wi-Fi دون إنترنت. عنوان هذا الهاتف: {myIp || '—'}</Text>
      <Text style={styles.label}>نوع الهاتف</Text>
      <View style={styles.row}>
        <Chip label="رئيسي (سيرفر)" on={mode === 'host'} onPress={() => setMode('host')} />
        <Chip label="متصل بالرئيسي" on={mode === 'client'} onPress={() => setMode('client')} />
      </View>
      {mode === 'client' && (<>
        <Text style={styles.label}>عنوان الهاتف الرئيسي (يظهر في شاشته)</Text>
        <TextInput style={styles.input} value={hostIp} onChangeText={setHostIp} placeholder="192.168.1.10" keyboardType="numeric" />
      </>)}
      <Text style={styles.label}>الدور</Text>
      <View style={styles.row}>
        {Object.entries(ROLES).map(([k, v]) => <Chip key={k} label={v} on={role === k} onPress={() => setRole(k)} />)}
      </View>
      <TouchableOpacity style={styles.btn} onPress={() => {
        if (mode === 'client' && !hostIp.trim()) return Alert.alert('أدخل عنوان الهاتف الرئيسي');
        onDone({ mode, role, hostIp: hostIp.trim(), deviceId: 'phone-' + Math.random().toString(36).slice(2, 8) });
      }}><Text style={styles.btnText}>بدء التشغيل</Text></TouchableOpacity>
    </ScrollView>
  );
}

function Prescriptions({ list, medicines, role, act }) {
  const [patient, setPatient] = useState(''); const [medId, setMedId] = useState(null); const [qty, setQty] = useState('1');
  return (<>
    {(role === 'doctor' || role === 'manager') && <View style={styles.card}>
      <Text style={styles.cardTitle}>روشتة جديدة</Text>
      <TextInput style={styles.input} value={patient} onChangeText={setPatient} placeholder="اسم المريض" />
      <View style={styles.row}>{medicines.map((m) => <Chip key={m.id} label={`${m.name} (${m.qty})`} on={medId === m.id} onPress={() => setMedId(m.id)} />)}</View>
      <TextInput style={styles.input} value={qty} onChangeText={setQty} placeholder="الكمية" keyboardType="numeric" />
      <TouchableOpacity style={styles.btn} onPress={() => {
        if (!patient.trim() || !medId) return Alert.alert('أكمل اسم المريض والدواء');
        act('prescription.create', { patient: patient.trim(), items: [{ medicineId: medId, qty: parseInt(qty) || 1 }] });
        setPatient('');
      }}><Text style={styles.btnText}>إرسال للصيدلية فورًا</Text></TouchableOpacity>
    </View>}
    {list.map((rx) => <View key={rx.id} style={styles.card}>
      <Text style={styles.cardTitle}>{rx.patient} — {rx.status === 'pending' ? '⏳ منتظرة الصرف' : '✅ تم الصرف'}</Text>
      {rx.items.map((it, i) => <Text key={i} style={styles.line}>{medicines.find((m) => m.id === it.medicineId)?.name || it.medicineId} × {it.qty}</Text>)}
      {rx.status === 'pending' && (role === 'pharmacist' || role === 'manager') &&
        <TouchableOpacity style={styles.btn} onPress={() => act('prescription.dispense', { prescriptionId: rx.id })}>
          <Text style={styles.btnText}>صرف العلاج</Text></TouchableOpacity>}
    </View>)}
    {!list.length && <Text style={styles.hint}>لا روشتات بعد.</Text>}
  </>);
}

function Stock({ list, role, act }) {
  const [name, setName] = useState(''); const [qty, setQty] = useState(''); const [price, setPrice] = useState('');
  return (<>
    {(role === 'pharmacist' || role === 'manager') && <View style={styles.card}>
      <Text style={styles.cardTitle}>إضافة دواء للمخزون</Text>
      <TextInput style={styles.input} value={name} onChangeText={setName} placeholder="اسم الدواء" />
      <TextInput style={styles.input} value={qty} onChangeText={setQty} placeholder="الكمية" keyboardType="numeric" />
      <TextInput style={styles.input} value={price} onChangeText={setPrice} placeholder="السعر" keyboardType="numeric" />
      <TouchableOpacity style={styles.btn} onPress={() => {
        if (!name.trim() || !(parseInt(qty) > 0)) return Alert.alert('أكمل الاسم والكمية');
        act('stock.add', { name: name.trim(), qty: parseInt(qty), price: parseFloat(price) || 0 });
        setName(''); setQty(''); setPrice('');
      }}><Text style={styles.btnText}>إضافة</Text></TouchableOpacity>
    </View>}
    {list.map((m) => <View key={m.id} style={styles.card}>
      <Text style={styles.cardTitle}>{m.name}</Text>
      <Text style={styles.line}>المتوفر: {m.qty} • السعر: {m.price}{m.qty <= m.lowAt ? ' • ⚠️ منخفض' : ''}</Text>
    </View>)}
    {!list.length && <Text style={styles.hint}>المخزون فارغ.</Text>}
  </>);
}

function Sales({ list, medicines, role, act }) {
  const [medId, setMedId] = useState(null); const [qty, setQty] = useState('1');
  return (<>
    {(role === 'cashier' || role === 'pharmacist' || role === 'manager') && <View style={styles.card}>
      <Text style={styles.cardTitle}>عملية بيع</Text>
      <View style={styles.row}>{medicines.map((m) => <Chip key={m.id} label={`${m.name} (${m.qty})`} on={medId === m.id} onPress={() => setMedId(m.id)} />)}</View>
      <TextInput style={styles.input} value={qty} onChangeText={setQty} placeholder="الكمية" keyboardType="numeric" />
      <TouchableOpacity style={styles.btn} onPress={() => {
        if (!medId) return Alert.alert('اختر الدواء');
        act('sale.create', { items: [{ medicineId: medId, qty: parseInt(qty) || 1 }] });
      }}><Text style={styles.btnText}>تأكيد البيع</Text></TouchableOpacity>
      <Text style={styles.hint}>الهاتف الرئيسي هو الحكم في الكمية: آخر علبة تُباع مرة واحدة فقط حتى لو باعها هاتفان في نفس اللحظة.</Text>
    </View>}
    {[...list].reverse().map((s) => <View key={s.id} style={styles.card}>
      <Text style={styles.cardTitle}>بيع — الإجمالي {s.total}</Text>
      {s.items.map((it, i) => <Text key={i} style={styles.line}>{medicines.find((m) => m.id === it.medicineId)?.name || it.medicineId} × {it.qty}</Text>)}
    </View>)}
  </>);
}

const Stat = ({ label, value }) => (
  <View style={styles.stat}><Text style={styles.statValue}>{value}</Text><Text style={styles.statLabel}>{label}</Text></View>
);
const Chip = ({ label, on, onPress }) => (
  <TouchableOpacity style={[styles.chip, on && styles.chipOn]} onPress={onPress}>
    <Text style={[styles.chipText, on && { color: '#fff' }]}>{label}</Text>
  </TouchableOpacity>
);

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },
  header: { backgroundColor: C.navy, padding: 18, paddingTop: 48 },
  title: { color: '#fff', fontSize: 21, fontWeight: '800', textAlign: 'right' },
  sub: { color: '#CFE0F0', marginTop: 6, textAlign: 'right', fontSize: 13 },
  body: { flex: 1, padding: 14 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 10 },
  stat: { backgroundColor: C.card, borderRadius: 14, padding: 14, minWidth: '47%', flex: 1, alignItems: 'center' },
  statValue: { fontSize: 24, fontWeight: '800', color: C.navy },
  statLabel: { color: C.muted, marginTop: 2 },
  card: { backgroundColor: C.card, borderRadius: 14, padding: 14, marginBottom: 10, borderWidth: 1, borderColor: '#E2EAF2' },
  cardTitle: { fontSize: 16, fontWeight: '700', color: C.text, textAlign: 'right', marginBottom: 6 },
  line: { color: C.text, textAlign: 'right', marginBottom: 3 },
  hint: { color: C.muted, textAlign: 'right', lineHeight: 21, marginVertical: 8 },
  label: { fontWeight: '700', color: C.text, textAlign: 'right', marginTop: 14, marginBottom: 8 },
  input: { backgroundColor: '#fff', borderWidth: 1, borderColor: '#D5E0EC', borderRadius: 10, padding: 11, textAlign: 'right', marginBottom: 10 },
  btn: { backgroundColor: C.orange, borderRadius: 12, padding: 13, alignItems: 'center', marginTop: 4 },
  btnText: { color: '#fff', fontWeight: '800', fontSize: 15 },
  chip: { backgroundColor: '#E8EFF7', borderRadius: 20, paddingVertical: 8, paddingHorizontal: 13 },
  chipOn: { backgroundColor: C.navy },
  chipText: { color: C.navy, fontWeight: '600' },
  tabs: { flexDirection: 'row', backgroundColor: '#fff', borderTopWidth: 1, borderTopColor: '#E2EAF2', padding: 8, gap: 6 },
  tab: { flex: 1, paddingVertical: 10, borderRadius: 10, alignItems: 'center' },
  tabOn: { backgroundColor: C.navy },
  tabText: { color: C.navy, fontWeight: '700' },
});
