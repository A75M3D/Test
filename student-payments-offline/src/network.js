'use strict';
/**
 * LAN transport on the same Wi-Fi (no internet). Host phone: TCP server,
 * applies ops serially via HostCore, broadcasts state + presence.
 * Protocol: newline-delimited JSON.
 *   client -> host : {kind:'hello', userId, name} | {kind:'op', op}
 *   host -> client : {kind:'state', state, online:[userId]} | {kind:'ack', opId, status, reason}
 */
const TcpSocket = require('react-native-tcp-socket');
const PORT = 8792;

function lineReader(onLine) {
  let buf = '';
  return (data) => {
    buf += data.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (line.trim()) { try { onLine(JSON.parse(line)); } catch (e) { /* ignore */ } }
    }
  };
}
const send = (sock, obj) => { try { sock.write(JSON.stringify(obj) + '\n'); } catch (e) {} };

function startHost(core, { onState, onPresence } = {}) {
  const clients = new Map(); // socket -> userId
  const online = () => [...new Set(clients.values())];
  const broadcast = () => {
    const msg = { kind: 'state', state: core.snapshot(), online: online() };
    clients.forEach((_, c) => send(c, msg));
    onPresence && onPresence(online());
  };
  const server = TcpSocket.createServer((sock) => {
    clients.set(sock, null);
    send(sock, { kind: 'state', state: core.snapshot(), online: online() });
    sock.on('data', lineReader((msg) => {
      if (msg.kind === 'hello' && msg.userId) { clients.set(sock, msg.userId); broadcast(); }
      if (msg.kind === 'op') {
        const res = core.apply(msg.op);
        send(sock, { kind: 'ack', opId: msg.op.id, status: res.status, reason: res.reason });
        if (res.status === 'applied') { broadcast(); onState && onState(core.snapshot()); }
      }
    }));
    const drop = () => { clients.delete(sock); broadcast(); };
    sock.on('error', drop); sock.on('close', drop);
  });
  server.listen({ port: PORT, host: '0.0.0.0' });
  return { server, broadcast, online, stop: () => { clients.forEach((_, c) => c.destroy()); server.close(); } };
}

function connectClient(hostIp, { userId, name, onState, onAck, onStatus }) {
  let sock = null, closed = false, retry = null, downHandled = false;
  const connect = () => {
    downHandled = false;
    onStatus && onStatus('connecting');
    sock = TcpSocket.createConnection({ port: PORT, host: hostIp }, () => {
      onStatus && onStatus('online');
      send(sock, { kind: 'hello', userId, name });
    });
    sock.on('data', lineReader((msg) => {
      if (msg.kind === 'state') onState && onState(msg.state, msg.online || []);
      if (msg.kind === 'ack') onAck && onAck(msg);
    }));
    const down = () => {
      if (downHandled) return; downHandled = true;
      onStatus && onStatus('offline');
      if (!closed) retry = setTimeout(connect, 3000);
    };
    sock.on('error', down); sock.on('close', down);
  };
  connect();
  return {
    sendOp: (op) => { if (sock) send(sock, { kind: 'op', op }); },
    stop: () => { closed = true; clearTimeout(retry); if (sock) sock.destroy(); },
  };
}

module.exports = { startHost, connectClient, PORT };
