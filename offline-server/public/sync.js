'use strict';
/* مزامنة مول المدينة مع السيرفر المحلي.
   لو الواجهة مفتوحة من السيرفر نفسه (عنوان محلي) تتصل فورًا،
   ولو مفتوحة من GitHub Pages تعمل محليًا كما هي دون مزامنة.
   العمليات أثناء انقطاع الشبكة تُحفظ في طابور وتُرسل عند الرجوع. */
(function () {
  var QUEUE = 'city-mall-op-queue-v1';
  var statusEl = document.getElementById('netStatus');
  function setStatus(t) { if (statusEl) statusEl.textContent = t; }
  if (typeof io === 'undefined') return; // لا سيرفر — وضع محلي فقط

  var socket = io({ reconnectionDelay: 1000, reconnectionDelayMax: 5000 });
  var applyingRemote = false;

  function loadQueue() { try { return JSON.parse(localStorage.getItem(QUEUE)) || []; } catch (e) { return []; } }
  function saveQueue(q) { try { localStorage.setItem(QUEUE, JSON.stringify(q)); } catch (e) {} }

  function flush() {
    if (!socket.connected) return;
    var q = loadQueue();
    if (!q.length) return;
    var op = q[0];
    socket.emit('op', op, function (r) {
      var rest = loadQueue().filter(function (x) { return x.opId !== op.opId; });
      saveQueue(rest);
      if (r && !r.ok && typeof toast === 'function') toast('رفض السيرفر العملية: ' + (r.error || ''));
      flush();
    });
  }

  window.__syncOp = function (type, payload) {
    var op = Object.assign({ opId: crypto.randomUUID(), type: type }, payload || {});
    var q = loadQueue(); q.push(op); saveQueue(q);
    flush();
  };

  socket.on('connect', function () {
    setStatus('متصل بالسيرفر المحلي — المزامنة فورية بين الأجهزة');
    var sales = [];
    try { sales = JSON.parse(localStorage.getItem(SALES)) || []; } catch (e) {}
    socket.emit('hello', { products: products, sales: sales });
    flush();
  });
  socket.on('disconnect', function () {
    setStatus('انقطع الاتصال بالسيرفر — العمل مستمر محليًا وسيُزامن عند الرجوع');
  });
  socket.on('state', function (s) {
    if (!s || !Array.isArray(s.products)) return;
    applyingRemote = true;
    products = s.products;
    try {
      localStorage.setItem(KEY, JSON.stringify(products));
      if (Array.isArray(s.sales)) localStorage.setItem(SALES, JSON.stringify(s.sales));
    } catch (e) {}
    if (typeof render === 'function') render();
    applyingRemote = false;
  });
})();
