'use strict';
/**
 * LAN transport between phones on the same Wi-Fi (no internet needed).
 * Host phone: TCP server on PORT, applies ops serially via HostCore,
 * broadcasts full state after every applied op.
 * Client phones: connect to host IP, send queued ops, receive state.
 * Protocol: newline-delimited JSON.
 *   client -> host : {kind:'op', op} | {kind:'hello', deviceId, role}
 *   host -> client : {kind:'state', state} | {kind:'ack', opId, status, reason}
 */
const TcpSocket = require('react-native-tcp-socket');
const { HostCore } = require('./core');

const PORT = 8790;

function lineReader(onLine) {
  let buf = '';
  return (data) => {
    buf += data.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (line.trim()) { try { onLine(JSON.parse(line)); } catch (e) { /* ignore bad line */ } }
    }
  };
}
const send = (sock, obj) => { try { sock.write(JSON.stringify(obj) + '\n'); } catch (e) {} };

function startHost(core, { onState, onClients } = {}) {
  const clients = new Set();
  const broadcast = () => { const msg = { kind: 'state', state: core.snapshot() }; clients.forEach((c) => send(c, msg)); };
  const server = TcpSocket.createServer((sock) => {
    clients.add(sock); onClients && onClients(clients.size);
    send(sock, { kind: 'state', state: core.snapshot() });
    sock.on('data', lineReader((msg) => {
      if (msg.kind === 'op') {
        const res = core.apply(msg.op);
        send(sock, { kind: 'ack', opId: msg.op.id, status: res.status, reason: res.reason });
        if (res.status === 'applied') { broadcast(); onState && onState(core.snapshot()); }
      }
    }));
    const drop = () => { clients.delete(sock); onClients && onClients(clients.size); };
    sock.on('error', drop); sock.on('close', drop);
  });
  server.listen({ port: PORT, host: '0.0.0.0' });
  return { server, broadcast, stop: () => { clients.forEach((c) => c.destroy()); server.close(); } };
}

function connectClient(hostIp, { deviceId, role, onState, onAck, onStatus }) {
  let sock = null, closed = false, retry = null;
  const connect = () => {
    onStatus && onStatus('connecting');
    sock = TcpSocket.createConnection({ port: PORT, host: hostIp }, () => {
      onStatus && onStatus('online');
      send(sock, { kind: 'hello', deviceId, role });
    });
    sock.on('data', lineReader((msg) => {
      if (msg.kind === 'state') onState && onState(msg.state);
      if (msg.kind === 'ack') onAck && onAck(msg);
    }));
    const down = () => {
      onStatus && onStatus('offline');
      if (!closed) retry = setTimeout(connect, 3000); // auto-reconnect; queue flushes on 'online'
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
