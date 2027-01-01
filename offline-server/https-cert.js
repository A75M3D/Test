'use strict';
/* شهادة HTTPS محلية موقعة ذاتيًا تُولَّد على جهاز السيرفر نفسه دون إنترنت
   ودون openssl: المتصفحات تمنع الميكروفون (ريكورد ومكالمات) على روابط
   الشبكة العادية http، وتسمح به على https بعد قبول المستخدم تحذير
   الشهادة المحلية مرة واحدة. المفتاح يُحفظ بجانب قاعدة البيانات فقط. */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

/* ترميز DER بسيط لبناء شهادة X.509 */
function len(n) {
  if (n < 128) return Buffer.from([n]);
  const b = [];
  while (n > 0) { b.unshift(n & 255); n >>= 8; }
  return Buffer.from([128 | b.length, ...b]);
}
const tlv = (tag, content) => Buffer.concat([Buffer.from([tag]), len(content.length), content]);
const seq = (...parts) => tlv(0x30, Buffer.concat(parts));
const set = (...parts) => tlv(0x31, Buffer.concat(parts));
const oid = bytes => tlv(0x06, Buffer.from(bytes));
const utf8 = s => tlv(0x0c, Buffer.from(s, 'utf8'));
const ia5 = s => tlv(0x16, Buffer.from(s, 'ascii'));
const integer = buf => tlv(0x02, buf[0] & 128 ? Buffer.concat([Buffer.from([0]), buf]) : buf);
const bitString = buf => tlv(0x03, Buffer.concat([Buffer.from([0]), buf]));
const octetString = buf => tlv(0x04, buf);
const explicit = (n, content) => tlv(0xa0 + n, content);
const implicit = (n, content) => tlv(0x80 + n, content);
function genTime(d) {
  const p = (v, w = 2) => String(v).padStart(w, '0');
  const s = `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}` +
    `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return tlv(0x18, Buffer.from(s, 'ascii'));
}
const OID_SHA256_RSA = [42, 134, 72, 134, 247, 13, 1, 1, 11];
const OID_CN = [85, 4, 3];
const OID_SAN = [85, 29, 17];
const OID_BASIC = [85, 29, 19];
const OID_KEY_USAGE = [85, 29, 15];
const OID_EXT_KEY_USAGE = [85, 29, 37];
const OID_SERVER_AUTH = [43, 6, 1, 5, 5, 7, 3, 1];

function localIps() {
  const ips = new Set(['127.0.0.1']);
  for (const ifaces of Object.values(os.networkInterfaces()))
    for (const i of ifaces || []) if (i.family === 'IPv4') ips.add(i.address);
  return [...ips];
}

function makeCert() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const algId = seq(oid(OID_SHA256_RSA), tlv(0x05, Buffer.alloc(0)));
  const name = seq(set(seq(oid(OID_CN), utf8('alzahraa.local'))));
  const now = new Date(Date.now() - 86400000);
  const later = new Date(Date.now() + 10 * 365 * 86400000);
  const sanEntries = [implicit(2, Buffer.from('alzahraa.local', 'ascii')),
    implicit(2, Buffer.from('localhost', 'ascii')),
    ...localIps().map(ip => implicit(7, Buffer.from(ip.split('.').map(Number))))];
  const extensions = explicit(3, seq(
    seq(oid(OID_BASIC), octetString(seq(tlv(0x01, Buffer.from([255]))))),
    seq(oid(OID_KEY_USAGE), octetString(bitString(Buffer.from([0xa0])))),
    seq(oid(OID_EXT_KEY_USAGE), octetString(seq(oid(OID_SERVER_AUTH)))),
    seq(oid(OID_SAN), octetString(seq(...sanEntries)))));
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))),
    integer(crypto.randomBytes(8)),
    algId, name,
    seq(genTime(now), genTime(later)),
    name, spki, extensions);
  const signature = crypto.sign('sha256', tbs, privateKey);
  const certDer = seq(tbs, algId, bitString(signature));
  const pem = (label, der) => `-----BEGIN ${label}-----\n` +
    der.toString('base64').replace(/(.{64})/g, '$1\n') + `\n-----END ${label}-----\n`;
  return {
    cert: pem('CERTIFICATE', certDer),
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

/* يُعيد {cert,key} محفوظة بجانب قاعدة البيانات، أو يولّدها أول مرة */
function loadOrCreateCert(dbPath) {
  const dir = path.dirname(path.resolve(dbPath));
  const certPath = path.join(dir, 'hospital-https-cert.pem');
  const keyPath = path.join(dir, 'hospital-https-key.pem');
  try {
    const cert = fs.readFileSync(certPath, 'utf8');
    const key = fs.readFileSync(keyPath, 'utf8');
    if (cert.includes('BEGIN CERTIFICATE') && key.includes('PRIVATE KEY')) return { cert, key };
  } catch (e) { /* أول تشغيل */ }
  const made = makeCert();
  try {
    fs.writeFileSync(certPath, made.cert);
    fs.writeFileSync(keyPath, made.key, { mode: 0o600 });
  } catch (e) { /* يعمل من الذاكرة إن تعذّرت الكتابة */ }
  return made;
}

module.exports = { loadOrCreateCert, makeCert, localIps };
