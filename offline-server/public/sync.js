'use strict';
/* مزامنة مول المدينة مع السيرفر المحلي + إشعارات لحظية فاخرة بصوت لطيف.
   لو الواجهة مفتوحة من السيرفر نفسه تتصل فورًا، ولو من GitHub Pages
   تعمل محليًا فقط. العمليات أثناء الانقطاع تُحفظ وتُرسل عند الرجوع. */
(function () {
  var QUEUE = 'city-mall-op-queue-v1';
  var SOUND_KEY = 'city-mall-sound-v1';
  var statusEl = document.getElementById('netStatus');
  var pill = document.createElement('div');
  pill.style.cssText='position:fixed;bottom:14px;inset-inline-end:14px;z-index:9998;padding:9px 14px;border-radius:999px;font-weight:800;font-size:13px;color:#fff;background:#b45309;box-shadow:0 10px 26px rgba(0,0,0,.3)';
  pill.textContent='⏳ جاري الاتصال بالسيرفر…';
  document.body.appendChild(pill);
  function setStatus(t, ok) {
    if (statusEl) statusEl.textContent = t;
    pill.textContent = t;
    pill.style.background = ok === true ? '#177245' : ok === false ? '#b42318' : '#b45309';
    window.__syncConnected = ok === true;
  }
  if (typeof io === 'undefined') { setStatus('🔴 محلي فقط — افتح عنوان السيرفر المحلي (…:3000) للمزامنة', false); return; }

  var socket = io({ transports: ['polling', 'websocket'], reconnectionDelay: 500, reconnectionDelayMax: 3000 });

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

  function sendOp(op) {
    return new Promise(function (resolve) {
      var done = false;
      function finish(r) { if (!done) { done = true; resolve(r); } }
      if (socket.connected) {
        socket.timeout(2500).emit('op', op, function (err, r) {
          if (!err && r) return finish(r);
          httpOp(op).then(finish);
        });
      } else httpOp(op).then(finish);
    });
  }
  function xhrJson(method, url, body) {
    return new Promise(function (resolve, reject) {
      var x = new XMLHttpRequest();
      x.open(method, url, true);
      x.timeout = 4000;
      if (body) x.setRequestHeader('Content-Type', 'application/json');
      x.onload = function () { try { resolve(JSON.parse(x.responseText)); } catch (e) { reject(e); } };
      x.onerror = x.ontimeout = function () { reject(new Error('network')); };
      x.send(body ? JSON.stringify(body) : null);
    });
  }
  function httpOp(op) {
    return xhrJson('POST', '/api/op', op)
      .then(function (r) { if (r && r.state) applyState(r.state); return r; })
      .catch(function () { return { ok: false, queued: true, error: 'السيرفر غير قابل للوصول — تأكد من نفس نقطة الاتصال والعنوان الصحيح' }; });
  }
  var flushing = false;
  function flush() {
    if (flushing) return;
    var q = loadQueue();
    if (!q.length) return;
    flushing = true;
    var op = q[0];
    sendOp(op).then(function (r) {
      flushing = false;
      if (r && (r.ok || !r.queued)) {
        saveQueue(loadQueue().filter(function (x) { return x.opId !== op.opId; }));
        if (r && !r.ok && typeof toast === 'function') toast('⚠️ رفض السيرفر العملية: ' + (r.error || ''));
        flush();
      }
    });
  }

  window.__syncOp = function (type, payload) {
    var op = Object.assign({ opId: (typeof uuid === 'function' ? uuid() : String(Date.now()) + Math.random()), type: type }, payload || {});
    if (payload && payload.product) ownRecent[payload.product.id] = Date.now();
    if (payload && payload.productId) ownRecent[payload.productId] = Date.now();
    if (payload && payload.sale) ownRecent['sale:' + payload.sale.id] = Date.now();
    var q = loadQueue(); q.push(op); saveQueue(q);
    return sendOp(op).then(function (r) {
      if (r && (r.ok || !r.queued)) saveQueue(loadQueue().filter(function (x) { return x.opId !== op.opId; }));
      else setStatus('🟠 غير متصل بالسيرفر — العملية محفوظة وستُرسل عند الاتصال', false);
      return r;
    });
  };

  socket.on('connect', function () {
    setStatus('🟢 متصل بالسيرفر — المزامنة فورية ⚡', true);
    var sales = [];
    try { sales = JSON.parse(localStorage.getItem(SALES)) || []; } catch (e) {}
    socket.emit('hello', { products: (typeof products!=='undefined'?products:[]), sales: sales });
    flush();
  });
  socket.on('connect_error', function () {
    setStatus('🔴 ما قادر أصل السيرفر على ' + location.host + ' — اتصل بنقطة اتصال الهاتف الرئيسي وافتح عنوان بوابته (ينتهي غالبًا بـ .1:3000) لا عنوان بيانات الهاتف', false);
  });
  socket.on('disconnect', function () {
    setStatus('🟠 انقطع الاتصال بالسيرفر — سيُزامن عند الرجوع', false);
  });
  function applyState(s) {
    if (!s || !Array.isArray(s.products)) return;
    var hadNew = prevProducts && s.products.some(function (p) { return !prevProducts[p.id] && !(ownRecent[p.id] && Date.now() - ownRecent[p.id] < 4000); });
    diffNotify(s);
    window.products = s.products; try{products=s.products}catch(e){}
    try {
      localStorage.setItem(KEY, JSON.stringify(products));
      if (Array.isArray(s.sales)) localStorage.setItem(SALES, JSON.stringify(s.sales));
    } catch (e) {}
    if (hadNew && typeof resetFilters === 'function') resetFilters();
    else if (typeof render === 'function') render();
  }
  socket.on('state', applyState);

  /* ---------- بطاقة ربط الهاتف التاني (تظهر في جهاز السيرفر نفسه) ---------- */
  var isLocal = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  if (isLocal) {
    var card = document.createElement('div');
    card.style.cssText = 'position:fixed;inset-inline-start:14px;bottom:14px;z-index:9997;background:linear-gradient(135deg,#06281f,#0a3d2e);color:#fff;border:1px solid rgba(212,175,55,.55);border-radius:18px;padding:14px 16px;box-shadow:0 18px 44px rgba(0,0,0,.38);max-width:min(92vw,340px);font-size:14px;line-height:1.6';
    document.body.appendChild(card);
    function renderCard(info) {
      var html = '<div style="font-weight:800;color:#f3d27a">📱 ربط الهاتف التاني</div>';
      if (info && info.recommendedUrl) {
        html += '<div>اتصل بنقطة اتصال هذا الهاتف وافتح:</div>' +
          '<div dir="ltr" style="font-weight:800;font-size:16px;word-break:break-all">' + info.recommendedUrl + '</div>';
        card.innerHTML = html;
        if (typeof qrcode === 'function') {
          try {
            var qr = qrcode(0, 'M'); qr.addData(info.recommendedUrl); qr.make();
            var holder = document.createElement('div');
            holder.style.cssText = 'background:#fff;border-radius:12px;padding:8px;width:150px;margin-top:8px';
            holder.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 4, scalable: true });
            card.appendChild(holder);
            var hint = document.createElement('div'); hint.textContent = 'أو امسح QR بكاميرا الهاتف التاني';
            card.appendChild(hint);
          } catch (e) {}
        }
      } else {
        html += '<div>⚠️ نقطة الاتصال ما ظاهرة للسيرفر. شغّل نقطة اتصال هذا الهاتف، وحيظهر الرابط وQR هنا تلقائيًا. عناوين بيانات الهاتف (10.x) ما بتشتغل للهاتف التاني.</div>';
        card.innerHTML = html;
      }
      var close = document.createElement('button');
      close.textContent = '✕'; close.title = 'إخفاء';
      close.style.cssText = 'position:absolute;top:6px;inset-inline-end:10px;background:none;border:0;color:#f3d27a;font-size:16px;cursor:pointer';
      close.onclick = function () { card.remove(); };
      card.style.position = 'fixed'; card.appendChild(close);
    }
    function refreshCard() {
      xhrJson('GET', '/api/info').then(renderCard).catch(function () {});
    }
    refreshCard(); setInterval(refreshCard, 5000);
  }

  /* بديل HTTP: لو Socket محجوب في هاتف ما، الحالة تصل بالاستطلاع كل 3 ثوانٍ */
  setInterval(function () {
    if (socket.connected) return;
    xhrJson('GET', '/api/state').then(function (s) {
      setStatus('🟢 متصل بالسيرفر (HTTP) — المزامنة تعمل', true); applyState(s); flush();
    }).catch(function () {});
  }, 3000);
})();
