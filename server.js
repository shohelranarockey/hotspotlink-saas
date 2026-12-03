const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { MongoClient } = require('mongodb');

const app = express();
const PORT = process.env.PORT || 3000;
const AUTH_SECRET = process.env.AUTH_SECRET || 'hotspot_commercial_secret_2026';
const FAS_KEY = process.env.FAS_KEY || 'my_secret_fas_key_123';
const MONGO_URI = process.env.MONGO_URI || '';

const DATA_DIR = path.join(__dirname, 'data');
const TENANTS_DIR = path.join(DATA_DIR, 'tenants');
const INDEX_FILE = path.join(DATA_DIR, 'index.json');

fs.mkdirSync(TENANTS_DIR, { recursive: true });
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

let storeCol = null;
let indexCache = null;
const tenantCache = {};

const bdTime = () => new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Dhaka', hour: '2-digit', minute: '2-digit' });
const bdDate = () => new Date().toLocaleDateString('en-GB', { timeZone: 'Asia/Dhaka' });

function b64Enc(s) { return Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, ''); }
function b64Dec(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Buffer.from(s, 'base64').toString('utf8'); }

function hashPassword(pass) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(pass, salt, 64).toString('hex')}`;
}
function verifyPassword(pass, stored) {
  const p = (stored || '').split(':');
  if (p.length !== 2) return false;
  return crypto.timingSafeEqual(Buffer.from(p[1], 'hex'), Buffer.from(crypto.scryptSync(pass, p[0], 64).toString('hex'), 'hex'));
}
function signToken(uid) {
  const payload = b64Enc(JSON.stringify({ uid, exp: Date.now() + 7 * 86400000 }));
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  return `${payload}.${sig}`;
}
function verifyToken(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const exp = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  if (sig !== exp) return null;
  try { const d = JSON.parse(b64Dec(payload)); return d.exp > Date.now() ? d.uid : null; } catch { return null; }
}

function createRouterObj(rid, adminPass = 'N/A') {
  return {
    id: rid, name: `Router ${rid}`, adminPass, secret: crypto.randomBytes(12).toString('hex'),
    online: false, lastSeen: 0, uptime: '0h 0m', cpu: 0, ramMb: 0, health: 0,
    ssid24: 'Hotspot_2.4G', ssid5: 'Hotspot_5G', antiTether: false, rebootSchedule: 'off',
    totalDownKb: 0, totalUpKb: 0, agentVersion: 'v3.2.0', devices: {}, pendingCommands: []
  };
}

function createDefaultTenant(uid, firstRid, brandName = 'AmarHotspot') {
  return {
    uid, earnings: 0,
    wallet: { balance: 0, paystationEarning: 0, totalDeposit: 0, totalWithdrawn: 0, pendingPayout: 0, transactions: [] },
    theme: { brandName, heroTitle: 'বিকাশ পেমেন্ট করলেই হবে অটো প্যাকেজ এক্টিভ', promoTitle: 'SUPERFAST WI-FI ZONE', enableTrial: true, trialMinutes: 5, showVoucherBox: true, showPackages: true, showChat: true },
    payment: { bkash: '01700-000000', nagad: '01800-000000', rocket: '01900-000000', whatsapp: '8801700000000', supportPhone: '01700-000000' },
    telegram: { botToken: '', chatId: '', notifyLogin: true, notifyRequest: true },
    settings: { gatewayName: brandName, currency: '৳' },
    packages: [
      { id: 1, name: '5 Minutes', labelBn: '৫ মিনিট আনলিমিটেড', speed: 'Unlimited', price: 5, minutes: 5 },
      { id: 2, name: '1 Day Package', labelBn: '২৪ ঘণ্টা আনলিমিটেড', speed: '5', price: 15, minutes: 1440 },
      { id: 3, name: '7 Days Package', labelBn: '৭ দিন আনলিমিটেড', speed: '10', price: 50, minutes: 10080 },
      { id: 4, name: '30 Days Package', labelBn: '৩০ দিন আনলিমিটেড', speed: '15', price: 150, minutes: 43200 }
    ],
    routers: { [firstRid]: createRouterObj(firstRid) },
    vouchers: [], trialSessions: [], whitelist: [], requests: [], chat: [], adminMessages: [], submissions: []
  };
}

async function initStorage() {
  if (MONGO_URI) {
    try {
      const client = new MongoClient(MONGO_URI);
      await client.connect();
      storeCol = client.db('hotspotlink').collection('store');
      const docs = await storeCol.find({}).toArray();
      docs.forEach(doc => {
        const id = doc._id; const clean = { ...doc }; delete clean._id;
        if (id === 'index') indexCache = clean; else tenantCache[id] = clean;
      });
      console.log('Connected to MongoDB Atlas!');
    } catch (e) { console.error('MongoDB error:', e.message); }
  }
  loadIndex();
}

function saveTenant(uid, data) {
  tenantCache[uid] = data;
  if (storeCol) storeCol.replaceOne({ _id: uid }, { _id: uid, ...data }, { upsert: true }).catch(() => {});
  else fs.writeFileSync(path.join(TENANTS_DIR, `${uid}.json`), JSON.stringify(data, null, 2));
}
function loadTenant(uid) {
  if (tenantCache[uid]) {
    if (!tenantCache[uid].trialSessions) tenantCache[uid].trialSessions = [];
    if (!tenantCache[uid].adminMessages) tenantCache[uid].adminMessages = [];
    return tenantCache[uid];
  }
  const file = path.join(TENANTS_DIR, `${uid}.json`);
  if (!fs.existsSync(file)) return null;
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!d.trialSessions) d.trialSessions = [];
  if (!d.adminMessages) d.adminMessages = [];
  tenantCache[uid] = d; return d;
}
function loadIndex() {
  if (indexCache) return indexCache;
  if (!storeCol && fs.existsSync(INDEX_FILE)) { indexCache = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8')); return indexCache; }
  const uid = 'u_shohel';
  indexCache = { users: { shohel: { uid, username: 'shohel', name: 'Shohel (Owner)', email: 'admin@hotspotlink.com', passHash: hashPassword('123456'), isAdmin: true, active: true, createdAt: bdDate() } }, routerMap: { shohel: uid } };
  saveIndex(indexCache); saveTenant(uid, createDefaultTenant(uid, 'shohel', 'AmarHotspot'));
  return indexCache;
}
function saveIndex(idx) {
  indexCache = idx;
  if (storeCol) storeCol.replaceOne({ _id: 'index' }, { _id: 'index', ...idx }, { upsert: true }).catch(() => {});
  else fs.writeFileSync(INDEX_FILE, JSON.stringify(idx, null, 2));
}

function sendTelegram(tg, text) {
  if (!tg || !tg.botToken || !tg.chatId) return;
  const body = JSON.stringify({ chat_id: tg.chatId, text });
  const req = https.request({ hostname: 'api.telegram.org', path: `/bot${tg.botToken}/sendMessage`, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } });
  req.on('error', () => {}); req.write(body); req.end();
}

function authRequired(req, res, next) {
  const hdr = req.headers.authorization || '';
  const token = hdr.startsWith('Bearer ') ? hdr.slice(7) : req.query.token;
  const uid = verifyToken(token);
  if (!uid) return res.status(401).json({ error: 'Unauthorized' });
  const idx = loadIndex();
  const userObj = Object.values(idx.users).find(u => u.uid === uid);
  if (!userObj || userObj.active === false) return res.status(403).json({ error: 'Account suspended' });
  const tenant = loadTenant(uid);
  if (!tenant) return res.status(401).json({ error: 'Tenant missing' });
  req.uid = uid; req.user = userObj; req.tenant = tenant; next();
}

app.get('/api/health', (req, res) => res.json({ ok: true, db: storeCol ? 'MongoDB' : 'Local', time: bdTime() }));

app.post('/api/auth/register', (req, res) => {
  const username = (req.body.username || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const password = req.body.password || '';
  const name = (req.body.name || username).trim();
  const rid = (req.body.rid || username).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (username.length < 3 || password.length < 4 || !rid) return res.status(400).json({ error: 'সঠিক ইউজারনেম (৩+ অক্ষর), পাসওয়ার্ড (৪+ অক্ষর) ও Router ID দিন' });
  const idx = loadIndex();
  if (idx.users[username]) return res.status(400).json({ error: 'এই ইউজারনেমটি ইতিমধ্যে নেওয়া হয়েছে' });
  if (idx.routerMap[rid]) return res.status(400).json({ error: `Router ID "${rid}" ইতিমধ্যে ব্যবহৃত হয়েছে` });
  const uid = 'u_' + crypto.randomBytes(6).toString('hex');
  idx.users[username] = { uid, username, name, email: '', passHash: hashPassword(password), isAdmin: false, active: true, createdAt: bdDate() };
  idx.routerMap[rid] = uid; saveIndex(idx);
  saveTenant(uid, createDefaultTenant(uid, rid, name));
  res.json({ ok: true, token: signToken(uid), rid });
});

app.post('/api/auth/login', (req, res) => {
  const username = (req.body.username || '').trim().toLowerCase();
  const password = req.body.password || '';
  const idx = loadIndex(); const user = idx.users[username];
  if (!user || !verifyPassword(password, user.passHash)) return res.status(401).json({ error: 'ভুল ইউজারনেম বা পাসওয়ার্ড!' });
  if (user.active === false) return res.status(403).json({ error: 'অ্যাকাউন্ট স্থগিত করা হয়েছে' });
  const tenant = loadTenant(user.uid);
  res.json({ ok: true, token: signToken(user.uid), rid: Object.keys(tenant.routers)[0] });
});

// Super Admin Routes
app.get('/api/admin/users', authRequired, (req, res) => {
  if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' });
  const idx = loadIndex();
  res.json({
    users: Object.values(idx.users).map(u => {
      const t = loadTenant(u.uid);
      return { uid: u.uid, username: u.username, name: u.name, isAdmin: !!u.isAdmin, active: u.active !== false, routers: t ? Object.keys(t.routers) : [], earnings: t ? t.earnings : 0, unreadFromBuyer: !!(t && t.unreadBuyerMsg) };
    })
  });
});
app.post('/api/admin/users/:uid/toggle', authRequired, (req, res) => {
  if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' });
  const idx = loadIndex(); const u = Object.values(idx.users).find(x => x.uid === req.params.uid);
  if (!u || u.isAdmin) return res.status(400).json({ error: 'Cannot modify admin' });
  u.active = !(u.active !== false); saveIndex(idx); res.json({ ok: true, active: u.active });
});
app.delete('/api/admin/users/:uid', authRequired, async (req, res) => {
  if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' });
  const idx = loadIndex(); const entry = Object.entries(idx.users).find(([, u]) => u.uid === req.params.uid);
  if (!entry) return res.status(404).json({ error: 'User not found' });
  const [uname, u] = entry; if (u.isAdmin) return res.status(400).json({ error: 'Cannot delete owner' });
  Object.keys(idx.routerMap).forEach(rid => { if (idx.routerMap[rid] === u.uid) delete idx.routerMap[rid]; });
  delete idx.users[uname]; saveIndex(idx); delete tenantCache[u.uid];
  if (storeCol) { try { await storeCol.deleteOne({ _id: u.uid }); } catch {} }
  const tFile = path.join(TENANTS_DIR, `${u.uid}.json`); if (fs.existsSync(tFile)) { try { fs.unlinkSync(tFile); } catch {} }
  res.json({ ok: true });
});
app.get('/api/admin/users/:uid/messages', authRequired, (req, res) => {
  if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' });
  const t = loadTenant(req.params.uid); if (!t) return res.status(404).json({ error: 'Not found' });
  t.unreadBuyerMsg = false; saveTenant(req.params.uid, t); res.json({ messages: t.adminMessages || [] });
});
app.post('/api/admin/users/:uid/messages', authRequired, (req, res) => {
  if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' });
  const t = loadTenant(req.params.uid); const text = (req.body.text || '').trim();
  if (!t || !text) return res.status(400).json({ error: 'Invalid' });
  t.adminMessages.push({ id: Date.now(), sender: 'Owner', text, time: bdTime() });
  t.adminMessages = t.adminMessages.slice(-40); t.unreadOwnerMsg = true; saveTenant(req.params.uid, t);
  res.json({ ok: true, messages: t.adminMessages });
});
app.post('/api/owner-chat', authRequired, (req, res) => {
  if (req.body.markRead) { req.tenant.unreadOwnerMsg = false; saveTenant(req.uid, req.tenant); return res.json({ ok: true }); }
  const text = (req.body.text || '').trim(); if (!text) return res.status(400).json({ error: 'Empty' });
  req.tenant.adminMessages.push({ id: Date.now(), sender: 'Buyer', text, time: bdTime() });
  req.tenant.adminMessages = req.tenant.adminMessages.slice(-40); req.tenant.unreadBuyerMsg = true; req.tenant.unreadOwnerMsg = false;
  saveTenant(req.uid, req.tenant);
  const ownerT = loadTenant('u_shohel'); if (ownerT && ownerT.telegram) sendTelegram(ownerT.telegram, `📩 Buyer Message (@${req.user.username}):\n${text}`);
  res.json({ ok: true, messages: req.tenant.adminMessages });
});

// Dashboard
app.get('/api/dashboard', authRequired, (req, res) => {
  const t = req.tenant; const rids = Object.keys(t.routers);
  const rid = (req.query.rid && t.routers[req.query.rid]) ? req.query.rid : rids[0];
  const r = t.routers[rid]; const isOnline = Date.now() - r.lastSeen < 35000;
  const devices = Object.values(r.devices || {});
  res.json({
    user: { username: req.user.username, name: req.user.name, email: req.user.email, isAdmin: !!req.user.isAdmin },
    routerIds: rids, earnings: t.earnings || 0, wallet: t.wallet, theme: t.theme, payment: t.payment,
    telegram: { botToken: t.telegram.botToken ? '••••••' : '', chatId: t.telegram.chatId },
    settings: t.settings, packages: t.packages, whitelist: t.whitelist, requests: t.requests, chat: t.chat,
    adminMessages: t.adminMessages || [], unreadOwnerMsg: !!t.unreadOwnerMsg, submissions: t.submissions.slice(0, 15),
    router: {
      id: r.id, name: r.name, adminPass: r.adminPass, online: isOnline, uptime: r.uptime,
      cpu: r.cpu, ramMb: r.ramMb, health: isOnline ? (r.health || 95) : 0,
      ssid24: r.ssid24 || 'Hotspot_2.4G', ssid5: r.ssid5 || 'Hotspot_5G',
      antiTether: !!r.antiTether, rebootSchedule: r.rebootSchedule || 'off',
      totalDownGb: ((r.totalDownKb || 0) / (1024 * 1024)).toFixed(2),
      totalUpGb: ((r.totalUpKb || 0) / (1024 * 1024)).toFixed(2), agentVersion: r.agentVersion
    },
    stats: {
      totalVouchers: t.vouchers.length,
      activeUsed: t.vouchers.filter(v => v.status === 'active' || v.status === 'used').length,
      unused: t.vouchers.filter(v => v.status === 'unused').length,
      onlineNow: devices.filter(d => d.online).length
    },
    devices, vouchers: t.vouchers.slice().reverse()
  });
});

// Router Config & Hardware Settings (SSID, Anti-Tethering TTL=1, Auto Reboot, Backup/Restore)
app.post('/api/settings/wifi', authRequired, (req, res) => {
  const { rid, ssid24, ssid5 } = req.body;
  const r = req.tenant.routers[rid]; if (!r) return res.status(404).json({ error: 'Router not found' });
  if (ssid24 && ssid24.trim()) { r.ssid24 = ssid24.trim(); r.pendingCommands.push(`SET_SSID_24 ${r.ssid24}`); }
  if (ssid5 && ssid5.trim()) { r.ssid5 = ssid5.trim(); r.pendingCommands.push(`SET_SSID_5G ${r.ssid5}`); }
  saveTenant(req.uid, req.tenant); res.json({ ok: true });
});
app.post('/api/settings/tether', authRequired, (req, res) => {
  const { rid, antiTether } = req.body;
  const r = req.tenant.routers[rid]; if (!r) return res.status(404).json({ error: 'Router not found' });
  r.antiTether = !!antiTether;
  r.pendingCommands.push(`ANTI_TETHER ${r.antiTether ? 'ON' : 'OFF'}`);
  saveTenant(req.uid, req.tenant); res.json({ ok: true });
});
app.post('/api/settings/reboot-schedule', authRequired, (req, res) => {
  const { rid, schedule } = req.body;
  const r = req.tenant.routers[rid]; if (!r) return res.status(404).json({ error: 'Router not found' });
  r.rebootSchedule = schedule || 'off';
  r.pendingCommands.push(`REBOOT_CRON ${r.rebootSchedule}`);
  saveTenant(req.uid, req.tenant); res.json({ ok: true });
});
app.get('/api/backup', authRequired, (req, res) => {
  const backup = { exportedAt: new Date().toISOString(), earnings: req.tenant.earnings, wallet: req.tenant.wallet, theme: req.tenant.theme, payment: req.tenant.payment, packages: req.tenant.packages, vouchers: req.tenant.vouchers, whitelist: req.tenant.whitelist };
  res.setHeader('Content-Disposition', `attachment; filename="hotspot-backup-${req.user.username}.json"`);
  res.type('application/json').send(JSON.stringify(backup, null, 2));
});
app.post('/api/restore', authRequired, (req, res) => {
  const d = req.body;
  if (!d || !Array.isArray(d.vouchers)) return res.status(400).json({ error: 'Invalid backup file' });
  if (d.earnings !== undefined) req.tenant.earnings = Number(d.earnings) || 0;
  if (d.wallet) req.tenant.wallet = d.wallet;
  if (d.theme) req.tenant.theme = d.theme;
  if (d.payment) req.tenant.payment = d.payment;
  if (Array.isArray(d.packages)) req.tenant.packages = d.packages;
  req.tenant.vouchers = d.vouchers;
  if (Array.isArray(d.whitelist)) req.tenant.whitelist = d.whitelist;
  saveTenant(req.uid, req.tenant); res.json({ ok: true });
});

app.post('/api/routers', authRequired, (req, res) => {
  const rid = (req.body.rid || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const adminPass = (req.body.adminPass || 'N/A').trim() || 'N/A';
  if (rid.length < 2) return res.status(400).json({ error: 'সঠিক Router ID দিন' });
  const idx = loadIndex();
  if (idx.routerMap[rid]) return res.status(400).json({ error: 'এই Router ID ইতিমধ্যে নেওয়া হয়েছে!' });
  idx.routerMap[rid] = req.uid; req.tenant.routers[rid] = createRouterObj(rid, adminPass);
  saveIndex(idx); saveTenant(req.uid, req.tenant); res.json({ ok: true, rid });
});
app.get('/api/credentials/:rid', authRequired, (req, res) => {
  const r = req.tenant.routers[req.params.rid]; if (!r) return res.status(404).send('Not found');
  const proto = (req.headers['x-forwarded-proto'] || req.protocol).split(',')[0];
  const txt = `=========================================\nRouter Installation Credentials\n=========================================\nRouter ID      : ${r.id}\nAdmin Password : ${r.adminPass || 'N/A'}\n\nInstallation Script:\nwget -qO- "${proto}://${req.get('host')}/api/v1/install?rid=${r.id}" | sh\n=========================================\n`;
  res.setHeader('Content-Disposition', `attachment; filename="credentials-${r.id}.txt"`);
  res.type('text/plain').send(txt);
});

app.post('/api/vouchers', authRequired, (req, res) => {
  const { customCode = '', count = 1, days = 1, hrs = 0, mins = 0, speedLimit = 'Unlimited', price = 15 } = req.body;
  const totalMinutes = Math.max(1, (Number(days) || 0) * 1440 + (Number(hrs) || 0) * 60 + (Number(mins) || 0));
  const qty = customCode.trim() ? 1 : Math.min(Math.max(1, parseInt(count) || 1), 100);
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; const created = [];
  for (let i = 0; i < qty; i++) {
    let code = customCode.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (!code) for (let j = 0; j < 6; j++) code += chars[Math.floor(Math.random() * chars.length)];
    if (req.tenant.vouchers.some(v => v.code === code)) { if (customCode.trim()) return res.status(400).json({ error: 'এই কোডটি ইতিমধ্যে আছে!' }); i--; continue; }
    const validityLabel = (`${Number(days)>0?days+' Day ':''}${Number(hrs)>0?hrs+' Hr ':''}${Number(mins)>0?mins+' Min ':''}`.trim() || '1 Day') + ' Validity';
    const v = { code, price: Number(price) || 0, minutes: totalMinutes, speedLimit: speedLimit || 'Unlimited', validityLabel, status: 'unused', createdAt: new Date().toISOString(), usedByMac: null, expiresAt: null };
    req.tenant.vouchers.push(v); created.push(v);
  }
  saveTenant(req.uid, req.tenant); res.json({ ok: true, created });
});
app.delete('/api/vouchers/:code', authRequired, (req, res) => { req.tenant.vouchers = req.tenant.vouchers.filter(v => v.code !== req.params.code); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/reset-mac', authRequired, (req, res) => {
  const v = req.tenant.vouchers.find(x => x.code.toUpperCase() === (req.body.code || '').trim().toUpperCase());
  if (!v) return res.status(404).json({ error: 'ভাউচার পাওয়া যায়নি' });
  if (v.usedByMac && req.tenant.routers[req.body.rid]) req.tenant.routers[req.body.rid].pendingCommands.push(`KICK ${v.usedByMac}`);
  v.usedByMac = null; v.status = 'unused'; v.expiresAt = null; saveTenant(req.uid, req.tenant); res.json({ ok: true });
});

app.post('/api/packages', authRequired, (req, res) => {
  if (!req.body.name) return res.status(400).json({ error: 'প্যাকেজের নাম দিন' });
  req.tenant.packages.push({ id: Date.now(), name: req.body.name, labelBn: req.body.labelBn || req.body.name, speed: req.body.speed || 'Unlimited', price: Number(req.body.price) || 10, minutes: Number(req.body.minutes) || 1440 });
  saveTenant(req.uid, req.tenant); res.json({ ok: true });
});
app.put('/api/packages/:id', authRequired, (req, res) => { const p = req.tenant.packages.find(x => String(x.id) === req.params.id); if (!p) return res.status(404).json({ error: 'Not found' }); if (req.body.price !== undefined) p.price = Number(req.body.price); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/packages/:id', authRequired, (req, res) => { req.tenant.packages = req.tenant.packages.filter(p => String(p.id) !== req.params.id); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });

app.post('/api/devices/action', authRequired, (req, res) => {
  const r = req.tenant.routers[req.body.rid]; const { mac, action } = req.body;
  if (!r || !['kick', 'trust'].includes(action)) return res.status(400).json({ error: 'Invalid' });
  r.pendingCommands.push(action === 'kick' ? `KICK ${mac}` : `TRUST ${mac}`);
  if (action === 'trust' && !req.tenant.whitelist.some(w => w.mac === mac)) req.tenant.whitelist.push({ mac, note: (r.devices[mac] && r.devices[mac].name) || 'Whitelisted', addedAt: bdDate() });
  saveTenant(req.uid, req.tenant); res.json({ ok: true });
});
app.post('/api/whitelist', authRequired, (req, res) => {
  const mac = (req.body.mac || '').trim().toLowerCase();
  if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac)) return res.status(400).json({ error: 'সঠিক MAC দিন' });
  if (!req.tenant.whitelist.some(w => w.mac === mac)) req.tenant.whitelist.push({ mac, note: req.body.note || 'VIP', addedAt: bdDate() });
  if (req.tenant.routers[req.body.rid]) req.tenant.routers[req.body.rid].pendingCommands.push(`TRUST ${mac}`);
  saveTenant(req.uid, req.tenant); res.json({ ok: true });
});
app.delete('/api/whitelist/:mac', authRequired, (req, res) => {
  const mac = req.params.mac.toLowerCase(); req.tenant.whitelist = req.tenant.whitelist.filter(w => w.mac !== mac);
  Object.values(req.tenant.routers).forEach(r => r.pendingCommands.push(`UNTRUST ${mac}`));
  saveTenant(req.uid, req.tenant); res.json({ ok: true });
});
app.post('/api/remote/command', authRequired, (req, res) => {
  const r = req.tenant.routers[req.body.rid];
  if (!r || !['RESTART_NDS', 'REBOOT', 'UPDATE_AGENT', 'FACTORY_RESET'].includes(req.body.command)) return res.status(400).json({ error: 'Invalid' });
  r.pendingCommands.push(req.body.command); saveTenant(req.uid, req.tenant); res.json({ ok: true });
});

app.post('/api/requests/:id/action', authRequired, (req, res) => {
  const rItem = req.tenant.requests.find(x => String(x.id) === req.params.id);
  if (!rItem) return res.status(404).json({ error: 'Not found' });
  if (req.body.action === 'approve' && rItem.status === 'Pending') {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let code = '';
    for (let j = 0; j < 6; j++) code += chars[Math.floor(Math.random() * chars.length)];
    req.tenant.vouchers.push({ code, price: rItem.price, minutes: rItem.minutes || 1440, speedLimit: rItem.speed || 'Unlimited', validityLabel: rItem.pkgName, status: 'unused', createdAt: new Date().toISOString(), usedByMac: null, expiresAt: null });
    rItem.status = 'Approved'; rItem.voucherCode = code; req.tenant.earnings += Number(rItem.price) || 0;
    req.tenant.wallet.paystationEarning += Number(rItem.price) || 0; req.tenant.wallet.balance += Number(rItem.price) || 0;
  } else if (req.body.action === 'reject') rItem.status = 'Rejected';
  saveTenant(req.uid, req.tenant); res.json({ ok: true });
});

app.post('/api/chat/reply', authRequired, (req, res) => { if (!req.body.text) return res.status(400).json({ error: 'Empty' }); req.tenant.chat.push({ id: Date.now(), sender: 'Admin', text: req.body.text, time: bdTime() }); req.tenant.chat = req.tenant.chat.slice(-40); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/chat', authRequired, (req, res) => { req.tenant.chat = []; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/wallet/action', authRequired, (req, res) => {
  const amt = Number(req.body.amount) || 0; if (amt <= 0) return res.status(400).json({ error: 'সঠিক পরিমাণ দিন' });
  if (req.body.type === 'deposit') { req.tenant.wallet.balance += amt; req.tenant.wallet.totalDeposit += amt; }
  else { if (amt > req.tenant.wallet.balance) return res.status(400).json({ error: 'ব্যালেন্স কম' }); req.tenant.wallet.balance -= amt; req.tenant.wallet.totalWithdrawn += amt; }
  req.tenant.wallet.transactions.unshift({ id: Date.now(), type: req.body.type, amount: amt, time: bdTime() });
  saveTenant(req.uid, req.tenant); res.json({ ok: true });
});
app.post('/api/theme', authRequired, (req, res) => { req.tenant.theme = { ...req.tenant.theme, ...req.body }; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/payment', authRequired, (req, res) => { req.tenant.payment = { ...req.tenant.payment, ...req.body }; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/settings', authRequired, (req, res) => { req.tenant.settings = { ...req.tenant.settings, ...req.body }; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/telegram', authRequired, (req, res) => {
  if (req.body.botToken && !req.body.botToken.includes('•')) req.tenant.telegram.botToken = req.body.botToken.trim();
  req.tenant.telegram.chatId = (req.body.chatId || '').trim(); saveTenant(req.uid, req.tenant);
  if (req.body.test) sendTelegram(req.tenant.telegram, `Test Alert from ${req.tenant.theme.brandName}`);
  res.json({ ok: true });
});
app.post('/api/account', authRequired, (req, res) => {
  const idx = loadIndex(); const u = Object.values(idx.users).find(x => x.uid === req.uid);
  if (u) { if (req.body.name) u.name = req.body.name; if (req.body.email !== undefined) u.email = req.body.email; if (req.body.newPassword && req.body.newPassword.length >= 4) u.passHash = hashPassword(req.body.newPassword); saveIndex(idx); }
  res.json({ ok: true });
});

// Portal Routes (with Per-Voucher Speed Limit Kbps!)
app.get(['/portal', '/p/:rid'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'portal.html')));
app.get('/api/portal/config', (req, res) => {
  const rid = req.query.rid || 'shohel'; const idx = loadIndex(); const t = idx.routerMap[rid] ? loadTenant(idx.routerMap[rid]) : null;
  if (!t) return res.status(404).json({ error: 'Not found' });
  res.json({ rid, theme: t.theme, packages: t.packages, payment: t.payment, chat: t.chat.slice(-20) });
});
app.post('/api/portal/login', (req, res) => {
  const { rid = 'shohel', code = '', fas = '', trial = false } = req.body;
  const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null;
  if (!t) return res.status(404).json({ error: 'Router not found' });
  let params = {};
  if (fas) { try { Buffer.from(fas, 'base64').toString('utf8').split(', ').forEach(p => { const i = p.indexOf('='); if (i > -1) params[p.slice(0, i).trim()] = p.slice(i + 1).trim(); }); } catch { return res.status(400).json({ error: 'Invalid FAS' }); } }
  const mac = (params.clientmac || 'Demo-Device').toLowerCase(); const timeStr = bdTime(); let minutes = 1440; let kbps = 0;
  if (trial) {
    if (!t.theme.enableTrial) return res.status(403).json({ error: 'ফ্রি ট্রায়াল বন্ধ আছে' });
    minutes = t.theme.trialMinutes || 5; t.submissions.unshift({ time: timeStr, mac, code: 'TRIAL', status: 'Active' });
    if (mac !== 'demo-device') t.trialSessions.push({ mac, expiresAt: Date.now() + minutes * 60000 });
    saveTenant(uid, t);
  } else {
    const v = t.vouchers.find(x => x.code.toUpperCase() === code.trim().toUpperCase());
    if (!v || v.status !== 'unused') { t.submissions.unshift({ time: timeStr, mac, code: code.toUpperCase() || '-', status: 'Failed' }); saveTenant(uid, t); return res.status(400).json({ error: !v ? 'ভুল ভাউচার কোড!' : 'ভাউচারটি ইতিমধ্যে ব্যবহৃত!' }); }
    minutes = v.minutes || 1440;
    const sp = parseFloat(v.speedLimit); kbps = (!isNaN(sp) && sp > 0) ? Math.round(sp * 1000) : 0;
    v.status = 'active'; v.usedByMac = mac; v.expiresAt = Date.now() + minutes * 60000;
    t.earnings += Number(v.price) || 0; t.wallet.balance += Number(v.price) || 0;
    t.submissions.unshift({ time: timeStr, mac, code: v.code, status: 'Active' });
    if (t.telegram.notifyLogin) sendTelegram(t.telegram, `Voucher Used [${rid}]: ${v.code} (৳${v.price}) | Speed: ${v.speedLimit}`);
    saveTenant(uid, t);
  }
  if (!params.hid || !params.gatewayaddress) return res.json({ ok: true, demo: true, message: 'সফল! ইন্টারনেট চালু হয়েছে (ডেমো মোড)।' });
  const tok = crypto.createHash('sha256').update(params.hid + FAS_KEY).digest('hex');
  res.json({
    ok: true, clientip: params.clientip || '', minutes, kbps,
    originurl: params.originurl || 'https://www.google.com',
    redirectUrl: `http://${params.gatewayaddress}/${params.authdir || 'opennds_auth'}/?tok=${tok}&redir=${encodeURIComponent(params.originurl || 'https://www.google.com')}`
  });
});
app.post('/api/portal/request', (req, res) => {
  const { rid = 'shohel', phone, trxId, packageId } = req.body; const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null;
  if (!t) return res.status(404).json({ error: 'Not found' });
  const pkg = t.packages.find(p => String(p.id) === String(packageId)) || t.packages[0];
  if (!phone || !trxId || !pkg) return res.status(400).json({ error: 'নম্বর ও TrxID দিন' });
  const reqItem = { id: Date.now(), phone, trxId: trxId.toUpperCase(), pkgName: pkg.name, price: pkg.price, minutes: pkg.minutes, speed: pkg.speed, status: 'Pending', voucherCode: null, time: bdTime() };
  t.requests.unshift(reqItem); if (t.telegram.notifyRequest) sendTelegram(t.telegram, `New Request [${rid}]: ${pkg.name} (৳${pkg.price}) | Ph: ${phone} | Trx: ${trxId}`);
  saveTenant(uid, t); res.json({ ok: true, requestId: reqItem.id });
});
app.get('/api/portal/request-status', (req, res) => {
  const idx = loadIndex(); const t = idx.routerMap[req.query.rid || 'shohel'] ? loadTenant(idx.routerMap[req.query.rid || 'shohel']) : null;
  const rItem = t ? t.requests.find(x => String(x.id) === String(req.query.id)) : null;
  if (!rItem) return res.status(404).json({ error: 'Not found' });
  res.json({ status: rItem.status, voucherCode: rItem.voucherCode });
});
app.post('/api/portal/chat', (req, res) => {
  const { rid = 'shohel', text } = req.body; const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null;
  if (!t || !text) return res.status(400).json({ error: 'Invalid' });
  t.chat.push({ id: Date.now(), sender: 'Customer', text, time: bdTime() }); t.chat = t.chat.slice(-40);
  saveTenant(uid, t); res.json({ ok: true, chat: t.chat.slice(-20) });
});

// Router Heartbeat + Installer (with SSID read, Speed Limit, TTL=1, Reboot Cron, Factory Reset)
app.post('/api/router/heartbeat', (req, res) => {
  const { rid, cpu = 0, ramMb = 0, uptime = '0m', ssid24 = '', ssid5 = '', leases = '', nds = {} } = req.body;
  const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null; const r = t ? t.routers[rid] : null;
  if (!r || r.secret !== req.headers['x-router-secret']) return res.status(403).send('');
  const now = Date.now(); const dtSec = r.lastSeen ? Math.max((now - r.lastSeen) / 1000, 1) : 10;
  r.lastSeen = now; r.online = true; r.cpu = Number(cpu) || 0; r.ramMb = Number(ramMb) || 0; r.uptime = uptime;
  if (ssid24) r.ssid24 = ssid24; if (ssid5) r.ssid5 = ssid5;
  r.health = Math.max(10, 100 - Math.round(r.cpu * 0.6));

  let changed = false;
  t.vouchers.forEach(v => { if (v.status === 'active' && v.expiresAt && now > v.expiresAt) { v.status = 'used'; changed = true; if (v.usedByMac && v.usedByMac !== 'demo-device') r.pendingCommands.push(`KICK ${v.usedByMac}`); } });
  t.trialSessions = (t.trialSessions || []).filter(ts => { if (now > ts.expiresAt) { changed = true; if (ts.mac && ts.mac !== 'demo-device') r.pendingCommands.push(`KICK ${ts.mac}`); return false; } return true; });
  const hostMap = {}; if (typeof leases === 'string') leases.split(';').forEach(row => { const [m, ip, h] = row.split('|'); if (m) hostMap[m.toLowerCase()] = { ip, host: h && h !== '*' ? h : 'Device' }; });
  Object.keys(r.devices).forEach(m => { r.devices[m].online = false; r.devices[m].downKbps = 0; r.devices[m].upKbps = 0; });
  const clients = Array.isArray(nds.clients) ? nds.clients : Object.values(nds.clients || {}); let downSum = 0, upSum = 0;
  clients.forEach(c => {
    if (!c || !c.mac) return; const mac = c.mac.toLowerCase(); const prev = r.devices[mac] || { downloadedKb: 0, uploadedKb: 0 };
    const dk = Number(c.downloaded) || 0, uk = Number(c.uploaded) || 0;
    const dDelta = dk >= prev.downloadedKb ? dk - prev.downloadedKb : dk; const uDelta = uk >= prev.uploadedKb ? uk - prev.uploadedKb : uk;
    downSum += dDelta; upSum += uDelta;
    r.devices[mac] = { mac, ip: c.ip || (hostMap[mac] && hostMap[mac].ip) || '-', name: (r.devices[mac] && r.devices[mac].name) || (hostMap[mac] && hostMap[mac].host) || `User-${mac.slice(-5)}`, online: c.state === 'Authenticated', downloadedKb: dk, uploadedKb: uk, downKbps: Math.round((dDelta * 8) / dtSec), upKbps: Math.round((uDelta * 8) / dtSec) };
  });
  r.totalDownKb += downSum; r.totalUpKb += upSum; const cmds = r.pendingCommands.splice(0);
  if (changed || downSum > 0 || upSum > 0 || cmds.length > 0 || (now - (r._lastDbSync || 0) > 60000)) { r._lastDbSync = now; saveTenant(uid, t); }
  res.type('text/plain').send(cmds.join('\n'));
});

app.get('/api/v1/install', (req, res) => {
  const rid = (req.query.rid || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null; const r = t ? t.routers[rid] : null;
  if (!r) return res.status(404).send('echo "Error: Router ID not found."');
  const proto = (req.headers['x-forwarded-proto'] || req.protocol).split(',')[0]; const serverUrl = `${proto}://${req.get('host')}`;
  res.type('text/plain').send(`#!/bin/sh
echo "=== Installing HotspotPro Agent for Router: ${rid} ==="
opkg update && opkg install opennds curl uhttpd ca-bundle
mkdir -p /www_hotspot/cgi-bin
cat << 'CGI' > /www_hotspot/cgi-bin/portal
#!/bin/sh
SERVER="${serverUrl}"
RID="${rid}"
API=$(echo "$QUERY_STRING" | sed -n 's/.*api=\\([^&]*\\).*/\\1/p')
BODY=""
if [ "$REQUEST_METHOD" = "POST" ]; then BODY=$(dd bs=1 count="\${CONTENT_LENGTH:-0}" 2>/dev/null); fi
case "$API" in
  config) printf "Content-Type: application/json\\r\\n\\r\\n"; curl -sk "$SERVER/api/portal/config?rid=$RID" ;;
  login)
    RESP=$(curl -sk -X POST -H "Content-Type: application/json" -d "$BODY" "$SERVER/api/portal/login")
    if echo "$RESP" | grep -q '"ok":true'; then
      CIP=$(echo "$RESP" | sed -n 's/.*"clientip":"\\([^"]*\\)".*/\\1/p')
      MINS=$(echo "$RESP" | sed -n 's/.*"minutes":\\([0-9]*\\).*/\\1/p')
      KBPS=$(echo "$RESP" | sed -n 's/.*"kbps":\\([0-9]*\\).*/\\1/p')
      ORIG=$(echo "$RESP" | sed -n 's/.*"originurl":"\\([^"]*\\)".*/\\1/p')
      if [ -n "$CIP" ] && [ -n "$MINS" ]; then
        if ndsctl auth "$CIP" "$MINS" "\${KBPS:-0}" "\${KBPS:-0}" >/dev/null 2>&1; then
          RESP=$(echo "$RESP" | sed "s|\\"redirectUrl\\":\\"[^\\"]*\\"|\\"redirectUrl\\":\\"\${ORIG:-https://www.google.com}\\"|")
        fi
      fi
    fi
    printf "Content-Type: application/json\\r\\n\\r\\n%s" "$RESP"
    ;;
  request) printf "Content-Type: application/json\\r\\n\\r\\n"; curl -sk -X POST -H "Content-Type: application/json" -d "$BODY" "$SERVER/api/portal/request" ;;
  request-status) REQID=$(echo "$QUERY_STRING" | sed -n 's/.*id=\\([^&]*\\).*/\\1/p'); printf "Content-Type: application/json\\r\\n\\r\\n"; curl -sk "$SERVER/api/portal/request-status?rid=$RID&id=$REQID" ;;
  chat) printf "Content-Type: application/json\\r\\n\\r\\n"; curl -sk -X POST -H "Content-Type: application/json" -d "$BODY" "$SERVER/api/portal/chat" ;;
  *) printf "Content-Type: text/html; charset=utf-8\\r\\n\\r\\n"; curl -sk "$SERVER/p/$RID" ;;
esac
CGI
chmod +x /www_hotspot/cgi-bin/portal
uci set uhttpd.hotspot=uhttpd
uci delete uhttpd.hotspot.listen_http 2>/dev/null
uci add_list uhttpd.hotspot.listen_http='0.0.0.0:2080'
uci set uhttpd.hotspot.home='/www_hotspot'
uci set uhttpd.hotspot.cgi_prefix='/cgi-bin'
uci set uhttpd.hotspot.script_timeout='30'
uci commit uhttpd && /etc/init.d/uhttpd restart
uci set opennds.@opennds[0].enabled='1'
uci set opennds.@opennds[0].login_option_enabled='0'
uci set opennds.@opennds[0].gatewayname='${t.settings.gatewayName || 'AmarHotspot'}'
uci set opennds.@opennds[0].fasport='2080'
uci set opennds.@opennds[0].faspath='/cgi-bin/portal'
uci set opennds.@opennds[0].fas_secure_enabled='1'
uci set opennds.@opennds[0].faskey='${FAS_KEY}'
uci set opennds.@opennds[0].sessiontimeout='43200'
uci delete opennds.@opennds[0].fasremotefqdn 2>/dev/null
uci delete opennds.@opennds[0].fasremoteip 2>/dev/null
uci show opennds | grep -q "allow tcp port 2080" || uci add_list opennds.@opennds[0].users_to_router='allow tcp port 2080'
uci commit opennds && /etc/init.d/opennds restart
cat << 'EOF' > /usr/bin/hotspot-agent.sh
#!/bin/sh
SERVER="${serverUrl}"
RID="${rid}"
SECRET="${r.secret}"
while true; do
  CPU=$(awk '/^cpu / {u=$2+$4; t=$2+$4+$5; if(t>0) printf "%.0f", u*100/t; else print 0}' /proc/stat)
  RAM=$(awk '/MemTotal/{t=$2} /MemAvailable/{a=$2} /MemFree/{f=$2} END{avail=(a>0?a:f); printf "%.0f", (t-avail)/1024}' /proc/meminfo)
  UPTIME=$(awk '{h=int($1/3600); m=int(($1%3600)/60); printf "%dh %dm", h, m}' /proc/uptime)
  S24=$(uci get wireless.@wifi-iface[0].ssid 2>/dev/null | tr -cd 'a-zA-Z0-9 ._-')
  S5=$(uci get wireless.@wifi-iface[1].ssid 2>/dev/null | tr -cd 'a-zA-Z0-9 ._-')
  LEASES=$(awk '{printf "%s|%s|%s;", $2, $3, $4}' /tmp/dhcp.leases 2>/dev/null | tr -cd 'a-zA-Z0-9.:|;_-')
  NDS=$(ndsctl json 2>/dev/null | tr -d '\\n\\r')
  echo "$NDS" | grep -q '^{' || NDS='{}'
  PAYLOAD="{\\"rid\\":\\"$RID\\",\\"cpu\\":$CPU,\\"ramMb\\":$RAM,\\"uptime\\":\\"$UPTIME\\",\\"ssid24\\":\\"$S24\\",\\"ssid5\\":\\"$S5\\",\\"leases\\":\\"$LEASES\\",\\"nds\\":$NDS}"
  CMDS=$(curl -sk -m 8 -X POST -H "Content-Type: application/json" -H "x-router-secret: $SECRET" -d "$PAYLOAD" "$SERVER/api/router/heartbeat")
  if [ -n "$CMDS" ]; then
    echo "$CMDS" | while IFS= read -r line; do
      cmd=\${line%% *}
      arg=\${line#* }
      case "$cmd" in
        KICK) ndsctl deauth "$arg" >/dev/null 2>&1 ;;
        TRUST) ndsctl trust "$arg" >/dev/null 2>&1 ;;
        UNTRUST) ndsctl untrust "$arg" >/dev/null 2>&1 ;;
        RESTART_NDS) /etc/init.d/opennds restart >/dev/null 2>&1 ;;
        SET_SSID_24) uci set wireless.@wifi-iface[0].ssid="$arg" && uci commit wireless && wifi reload >/dev/null 2>&1 ;;
        SET_SSID_5G) uci set wireless.@wifi-iface[1].ssid="$arg" && uci commit wireless && wifi reload >/dev/null 2>&1 ;;
        ANTI_TETHER)
          mkdir -p /usr/share/nftables.d/chain-pre/mangle_postrouting
          if [ "$arg" = "ON" ]; then echo 'oifname "br-lan" ip ttl set 1' > /usr/share/nftables.d/chain-pre/mangle_postrouting/01-anti-tether.nft
          else rm -f /usr/share/nftables.d/chain-pre/mangle_postrouting/01-anti-tether.nft; fi
          fw4 reload >/dev/null 2>&1 ;;
        REBOOT_CRON)
          touch /etc/crontabs/root
          sed -i '/#HOTSPOT_REBOOT/d' /etc/crontabs/root
          [ "$arg" != "off" ] && echo "0 $arg * * * reboot #HOTSPOT_REBOOT" >> /etc/crontabs/root
          /etc/init.d/cron restart >/dev/null 2>&1 ;;
        REBOOT) reboot ;;
        FACTORY_RESET) firstboot -y && reboot ;;
        UPDATE_AGENT) wget -qO- "$SERVER/api/v1/install?rid=$RID" | sh & exit 0 ;;
      esac
    done
  fi
  sleep 10
done
EOF
chmod +x /usr/bin/hotspot-agent.sh
grep -q "hotspot-agent.sh" /etc/rc.local || sed -i '/exit 0/i /usr/bin/hotspot-agent.sh &' /etc/rc.local
killall hotspot-agent.sh 2>/dev/null
/usr/bin/hotspot-agent.sh >/dev/null 2>&1 &
echo "=== HotspotPro Ready! ==="
`);
});

initStorage().then(() => app.listen(PORT, () => console.log(`HotspotPro SaaS running on port ${PORT}`)));
