'use strict';
/* مزامنة مول المدينة مع السيرفر المحلي + إشعارات لحظية فاخرة بصوت لطيف.
   لو الواجهة مفتوحة من السيرفر نفسه تتصل فورًا، ولو من GitHub Pages
   تعمل محليًا فقط. العمليات أثناء الانقطاع تُحفظ وتُرسل عند الرجوع. */
(function () {
  var QUEUE = 'city-mall-op-queue-v1';
  var SOUND_KEY = 'city-mall-sound-v1';
  var statusEl = document.getElementById('netStatus');
  function setStatus(t) { if (statusEl) statusEl.textContent = t; }
  if (typeof io === 'undefined') { setStatus('وضع محلي فقط — افتح عنوان السيرفر المحلي للمزامنة'); return; }

  var socket = io({ transports: ['websocket', 'polling'], reconnectionDelay: 500, reconnectionDelayMax: 3000 });

  function loadQueue() { try { return JSON.parse(localStorage.getItem(QUEUE)) || []; } catch (e) { return []; } }
  function saveQueue(q) { try { localStorage.setItem(QUEUE, JSON.stringify(q)); } catch (e) {} }

  /* ---------- صوت تنبيه لطيف (يُفعَّل بعد أول لمسة احترامًا لسياسة المتصفح) ---------- */
  var audioCtx = null, soundOn = localStorage.getItem(SOUND_KEY) !== 'off';
  function unlockAudio() {
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
    } catch (e) {}
  }
  addEventListener('pointerdown', unlockAudio, { passive: true });
  addEventListener('keydown', unlockAudio);
  function chime() {
    if (!soundOn || !audioCtx || audioCtx.state !== 'running') return;
    try {
      var t = audioCtx.currentTime;
      [[880, 0], [1318.5, 0.12]].forEach(function (n) {
        var o = audioCtx.createOscillator(), g = audioCtx.createGain();
        o.type = 'sine'; o.frequency.value = n[0];
        g.gain.setValueAtTime(0.0001, t + n[1]);
        g.gain.exponentialRampToValueAtTime(0.12, t + n[1] + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + n[1] + 0.45);
        o.connect(g).connect(audioCtx.destination);
        o.start(t + n[1]); o.stop(t + n[1] + 0.5);
      });
    } catch (e) {}
  }

  /* ---------- إشعار بصري فاخر ---------- */
  var style = document.createElement('style');
  style.textContent =
    '#mallNotify{position:fixed;inset-inline-start:14px;top:14px;z-index:9999;display:flex;flex-direction:column;gap:10px;max-width:min(92vw,360px)}' +
    '.mall-note{display:flex;gap:12px;align-items:center;background:linear-gradient(135deg,#06281f,#0a3d2e);color:#fff;border:1px solid rgba(212,175,55,.55);border-radius:18px;padding:13px 15px;box-shadow:0 18px 44px rgba(0,0,0,.38);animation:mallIn .38s cubic-bezier(.2,1.4,.4,1);font-family:inherit}' +
    '.mall-note.out{opacity:0;transform:translateY(-8px);transition:.35s}' +
    '.mall-note .ic{font-size:30px;width:52px;height:52px;flex:0 0 52px;display:grid;place-items:center;background:rgba(212,175,55,.16);border:1px solid rgba(212,175,55,.45);border-radius:15px}' +
    '.mall-note .tt{font-weight:800;font-size:15px;color:#f3d27a}' +
    '.mall-note .bd{font-size:14px;opacity:.94;margin-top:2px;line-height:1.5}' +
    '.mall-note button{background:none;border:0;color:#f3d27a;font-size:17px;cursor:pointer;padding:2px}' +
    '@keyframes mallIn{from{opacity:0;transform:translateY(-16px) scale(.96)}to{opacity:1;transform:none}}';
  document.head.appendChild(style);
  var box = document.createElement('div'); box.id = 'mallNotify'; box.setAttribute('aria-live', 'polite');
  document.body.appendChild(box);

  function notify(icon, title, body) {
    var el = document.createElement('div'); el.className = 'mall-note';
    var ic = document.createElement('div'); ic.className = 'ic'; ic.textContent = icon || '🛒';
    var mid = document.createElement('div');
    var tt = document.createElement('div'); tt.className = 'tt'; tt.textContent = title;
    var bd = document.createElement('div'); bd.className = 'bd'; bd.textContent = body;
    mid.append(tt, bd);
    var bell = document.createElement('button');
    bell.title = soundOn ? 'كتم صوت التنبيه' : 'تشغيل صوت التنبيه';
    bell.textContent = soundOn ? '🔔' : '🔕';
    bell.onclick = function () {
      soundOn = !soundOn; localStorage.setItem(SOUND_KEY, soundOn ? 'on' : 'off');
      bell.textContent = soundOn ? '🔔' : '🔕'; unlockAudio(); if (soundOn) chime();
    };
    el.append(ic, mid, bell); box.appendChild(el);
    chime();
    setTimeout(function () { el.classList.add('out'); setTimeout(function () { el.remove(); }, 380); }, 5200);
    while (box.children.length > 3) box.firstChild.remove();
  }

  /* ---------- كشف التغييرات من الأجهزة الأخرى ---------- */
  var prevProducts = null, prevSales = null, ownRecent = {};
  function diffNotify(s) {
    var now = Date.now();
    var cur = {}; (s.products || []).forEach(function (p) { cur[p.id] = p; });
    if (prevProducts) {
      Object.keys(cur).forEach(function (id) {
        var p = cur[id], old = prevProducts[id];
        if (ownRecent[id] && now - ownRecent[id] < 4000) return;
        if (!old) notify(p.icon, 'منتج جديد على الرف ✨', p.name + ' — ' + p.qty + ' ' + (p.unit || '') + ' · ' + Number(p.price).toLocaleString('ar-SD') + ' جنيه');
        else if (old.qty !== p.qty || old.price !== p.price || old.name !== p.name)
          notify(p.icon, 'تحديث منتج', p.name + ' — الكمية الآن ' + p.qty + ' ' + (p.unit || ''));
      });
      Object.keys(prevProducts).forEach(function (id) {
        if (!cur[id] && !(ownRecent[id] && now - ownRecent[id] < 4000))
          notify('🗑️', 'حُذف منتج', prevProducts[id].name);
      });
    }
    if (prevSales && Array.isArray(s.sales)) {
      var known = {}; prevSales.forEach(function (x) { known[x.id] = 1; });
      s.sales.forEach(function (sale) {
        if (!known[sale.id] && !(ownRecent['sale:' + sale.id] && now - ownRecent['sale:' + sale.id] < 4000))
          notify('🧾', 'عملية بيع جديدة', sale.product + ' × ' + sale.qty + ' — ' + Number(sale.total).toLocaleString('ar-SD') + ' جنيه');
      });
    }
    prevProducts = cur;
    if (Array.isArray(s.sales)) prevSales = s.sales;
  }

  function flush() {
    if (!socket.connected) return;
    var q = loadQueue();
    if (!q.length) return;
    var op = q[0];
    socket.emit('op', op, function (r) {
      saveQueue(loadQueue().filter(function (x) { return x.opId !== op.opId; }));
      if (r && !r.ok && typeof toast === 'function') toast('رفض السيرفر العملية: ' + (r.error || ''));
      flush();
    });
  }

  window.__syncOp = function (type, payload) {
    var op = Object.assign({ opId: (typeof uuid === 'function' ? uuid() : String(Date.now()) + Math.random()), type: type }, payload || {});
    if (payload && payload.product) ownRecent[payload.product.id] = Date.now();
    if (payload && payload.productId) ownRecent[payload.productId] = Date.now();
    if (payload && payload.sale) ownRecent['sale:' + payload.sale.id] = Date.now();
    var q = loadQueue(); q.push(op); saveQueue(q);
    flush();
  };

  socket.on('connect', function () {
    setStatus('متصل بالسيرفر المحلي — المزامنة فورية بين الأجهزة ⚡');
    var sales = [];
    try { sales = JSON.parse(localStorage.getItem(SALES)) || []; } catch (e) {}
    socket.emit('hello', { products: products, sales: sales });
    flush();
  });
  socket.on('connect_error', function () { setStatus('ما قادر أصل السيرفر المحلي — تأكد من نفس الواي فاي/نقطة الاتصال'); });
  socket.on('disconnect', function () {
    setStatus('انقطع الاتصال بالسيرفر — العمل مستمر محليًا وسيُزامن عند الرجوع');
  });
  socket.on('state', function (s) {
    if (!s || !Array.isArray(s.products)) return;
    diffNotify(s);
    products = s.products;
    try {
      localStorage.setItem(KEY, JSON.stringify(products));
      if (Array.isArray(s.sales)) localStorage.setItem(SALES, JSON.stringify(s.sales));
    } catch (e) {}
    if (typeof render === 'function') render();
  });
})();
