const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const { MongoClient } = require('mongodb');

const app = express();
const PORT = process.env.PORT || 3000;
const AUTH_SECRET = process.env.AUTH_SECRET || 'hotspot_commercial_secret_2026';
const FAS_KEY = process.env.FAS_KEY || 'amarhotspot2026';
const MONGO_URI = process.env.MONGO_URI || '';

const DATA_DIR = path.join(__dirname, 'data');
const TENANTS_DIR = path.join(DATA_DIR, 'tenants');
const INDEX_FILE = path.join(DATA_DIR, 'index.json');
fs.mkdirSync(TENANTS_DIR, { recursive: true });

app.use(express.json({ limit: '3mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

let storeCol = null, indexCache = null;
const tenantCache = {}, imgCache = {}, wrongMap = {};

const bdTime = () => new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Dhaka', hour: '2-digit', minute: '2-digit' });
const bdDate = () => new Date().toLocaleDateString('en-GB', { timeZone: 'Asia/Dhaka' });
const bdHour = () => Number(new Date().toLocaleString('en-US', { timeZone: 'Asia/Dhaka', hour: 'numeric', hour12: false })) % 24;
const fmtMb = mb => mb > 0 ? (mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : mb + ' MB') : 'Unlimited';
function normWa(num) { const c = String(num || '').replace(/[^0-9]/g, ''); if (!c) return ''; return c.startsWith('88') ? c : (c.startsWith('0') ? '88' + c : '880' + c); }
function b64Enc(s) { return Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, ''); }
function b64Dec(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Buffer.from(s, 'base64').toString('utf8'); }

function isNightActive(theme) { if (!theme || !theme.nightBonus) return false; const hr = bdHour(), s = Number(theme.nightStart ?? 0), e = Number(theme.nightEnd ?? 7); return s <= e ? (hr >= s && hr < e) : (hr >= s || hr < e); }
function hashPassword(pass) { const salt = crypto.randomBytes(16).toString('hex'); return `${salt}:${crypto.scryptSync(pass, salt, 64).toString('hex')}`; }
function verifyPassword(pass, stored) { const p = (stored || '').split(':'); if (p.length !== 2) return false; return crypto.timingSafeEqual(Buffer.from(p[1], 'hex'), Buffer.from(crypto.scryptSync(pass, p[0], 64).toString('hex'), 'hex')); }
function signToken(obj) { const payload = b64Enc(JSON.stringify({ ...obj, exp: Date.now() + 7 * 86400000 })); const sig = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, ''); return `${payload}.${sig}`; }
function verifyToken(token) { if (!token || !token.includes('.')) return null; const [payload, sig] = token.split('.'); const exp = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, ''); if (sig !== exp) return null; try { const d = JSON.parse(b64Dec(payload)); if (typeof d === 'string') return { uid: d }; return d.exp > Date.now() ? d : null; } catch { return null; } }

function postJson(urlStr, headers, bodyObj) {
  return new Promise(resolve => {
    try {
      const u = new URL(urlStr); const mod = u.protocol === 'https:' ? https : http; const body = JSON.stringify(bodyObj);
      const req = mod.request({ hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, method: 'POST', timeout: 10000, headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers } }, resp => {
        let raw = ''; resp.on('data', c => raw += c); resp.on('end', () => { try { resolve(JSON.parse(raw)); } catch { resolve({ status: false, message: 'Invalid JSON' }); } });
      });
      req.on('timeout', () => { req.destroy(); resolve({ status: false, message: 'Timeout' }); });
      req.on('error', e => resolve({ status: false, message: e.message })); req.write(body); req.end();
    } catch (e) { resolve({ status: false, message: e.message }); }
  });
}

function createRouterObj(rid, name, location = 'Bangladesh', heartbeatSec = 15, adminPass = 'N/A') {
  return {
    id: rid, name: name || `Router ${rid}`, location, heartbeatSec: Math.max(5, Math.min(120, Number(heartbeatSec) || 15)),
    enabled: true, maintenanceMode: false, adminPass, secret: crypto.randomBytes(12).toString('hex'),
    routerMac: '', macLock: true, online: false, lastSeen: 0, firstSeenAt: '', lastIp: '', lastPong: '', wanTestAt: '',
    uptime: '0h 0m', cpu: 0, ramMb: 0, ramTotalMb: 128, romMb: 0, romTotalMb: 16, health: 0, ndsOk: false, authCount: 0, sessionCount: 0,
    wanDownMbps: '0.00', wanPingMs: 0, safeDns: false, blockedDomains: [], walledGarden: [],
    ssid24: 'Hotspot_2.4G', ssid5: 'Hotspot_5G', antiTether: false, rebootSchedule: 'off',
    totalDownKb: 0, totalUpKb: 0, liveDownMbps: '0.00', liveUpMbps: '0.00',
    bwHistory: Array(12).fill({ down: 0, up: 0 }), recentHeartbeats: [], recentCommands: [], recentLogs: [],
    agentVersion: 'v10.2.0', devices: {}, deviceAliases: {}, pendingCommands: []
  };
}

function createDefaultTenant(uid, firstRid, brandName = 'AmarHotspot') {
  return {
    uid, earnings: 0, todayRev: 0, todayVouchers: 0, todayDate: bdDate(), dailyHistory: [], lastUserOnline: 0, welcomeSent: false, broadcastNotice: null, ownerMsgNotice: null,
    billing: { planName: 'Starter', monthlyFee: 200, paidUntil: '', notes: '', invoices: [] },
    wallet: { balance: 0, paystationEarning: 0, centralGross: 0, centralFeePaid: 0, totalDeposit: 0, totalWithdrawn: 0, pendingPayout: 0, transactions: [], payouts: [] },
    theme: {
      brandName, accent: 'teal', heroTitle: 'বিকাশ পেমেন্ট করলেই হবে অটো প্যাকেজ এক্টিভ',
      promoTitle: 'SUPERFAST WI-FI ZONE', voucherFooter: 'স্ক্যান বা কোড দিয়ে কানেক্ট করুন',
      noticeText: 'সুপারফাস্ট ওয়াই-ফাই জোনে স্বাগতম! যেকোনো প্যাকেজে পাচ্ছেন হাই-স্পিড ইন্টারনেট।',
      customLinks: [{ id: 1, title: 'স্পিড টেস্ট (Fast)', url: 'https://fast.com', icon: '🚀' }],
      highlights: [{ id: 1, text: '২৪/৭ নিরবচ্ছিন্ন সুপারফাস্ট ইন্টারনেট' }, { id: 2, text: 'গেমিং ও 4K ভিডিও স্ট্রিমিং সাপোর্ট' }],
      enableTrial: true, trialMinutes: 5, enableReferral: true, enableRoaming: false, nightBonus: false, nightStart: 0, nightEnd: 7,
      showVoucherBox: true, showPackages: true, showChat: true
    },
    payment: {
      manualEnabled: true, bkash: '01700-000000', nagad: '01800-000000', rocket: '01900-000000', whatsapp: '8801700000000', supportPhone: '01700-000000',
      smsEnabled: false, smsKey: crypto.randomBytes(8).toString('hex'),
      bkashEnabled: false, bkashSandbox: true, bkashAppKey: '', bkashAppSecret: '', bkashUsername: '', bkashPassword: '',
      paystationEnabled: false, paystationSandbox: true, paystationMerchantId: '', paystationPassword: '',
      autoEnabled: false, gatewayUrl: '', apiKey: '', useCentralPay: false, centralPayEnabled: false, centralCommissionPct: 3
    },
    telegram: { botToken: '', chatId: '', lastUpdateId: 0, notifyLogin: true, notifyRequest: true },
    settings: { gatewayName: brandName, waOfflineTemplate: 'প্রিয় {name}, আপনার {router} রাউটারটি বর্তমানে অফলাইন দেখাচ্ছে। দয়া করে ইন্টারনেট তার ও পাওয়ার চেক করুন।', waWebhookUrl: '' },
    packages: [
      { id: 1, name: '5 Minutes', labelBn: '৫ মিনিট আনলিমিটেড', speed: 'Unlimited', dataLimitMb: 0, price: 5, minutes: 5 },
      { id: 2, name: '1 Day Package', labelBn: '২৪ ঘণ্টা আনলিমিটেড', speed: '5', dataLimitMb: 2048, price: 15, minutes: 1440 },
      { id: 3, name: '7 Days Package', labelBn: '৭ দিন আনলিমিটেড', speed: '10', dataLimitMb: 10240, price: 50, minutes: 10080 },
      { id: 4, name: '30 Days Package', labelBn: '৩০ দিন আনলিমিটেড', speed: '15', dataLimitMb: 0, price: 150, minutes: 43200 }
    ],
    routers: { [firstRid]: createRouterObj(firstRid) },
    promos: [], smsInbox: [], sellers: [], vouchers: [], monthlyUsers: [], trialSessions: [], trialHistory: {}, whitelist: [], requests: [], chat: [], adminMessages: [], submissions: []
  };
}

function ensureToday(t) {
  const d = bdDate();
  if (t.todayDate && t.todayDate !== d) {
    t.dailyHistory = t.dailyHistory || [];
    if ((t.todayRev || 0) > 0 || (t.todayVouchers || 0) > 0) { t.dailyHistory.unshift({ date: t.todayDate, revenue: t.todayRev || 0, vouchers: t.todayVouchers || 0 }); t.dailyHistory = t.dailyHistory.slice(0, 30); }
    t.todayDate = d; t.todayRev = 0; t.todayVouchers = 0; return true;
  }
  if (!t.todayDate) { t.todayDate = d; t.todayRev = t.todayRev || 0; t.todayVouchers = t.todayVouchers || 0; }
  return false;
}

function addRevenue(t, amt, isCentral = false, ownerT = null) {
  const n = Number(amt) || 0; ensureToday(t);
  t.earnings = (t.earnings || 0) + n; t.todayRev = (t.todayRev || 0) + n; t.todayVouchers = (t.todayVouchers || 0) + 1;
  if (isCentral && ownerT && t.uid !== 'u_shohel') {
    const pct = Number(ownerT.payment.centralCommissionPct) || 0; const fee = Math.round((n * pct) / 100); const net = Math.max(0, n - fee);
    t.wallet.centralGross = (t.wallet.centralGross || 0) + n; t.wallet.centralFeePaid = (t.wallet.centralFeePaid || 0) + fee;
    t.wallet.balance = (t.wallet.balance || 0) + net; t.wallet.paystationEarning = (t.wallet.paystationEarning || 0) + net;
    ensureToday(ownerT); ownerT.wallet.balance = (ownerT.wallet.balance || 0) + fee; ownerT.earnings = (ownerT.earnings || 0) + fee; ownerT.todayRev = (ownerT.todayRev || 0) + fee;
    ownerT.wallet.transactions.unshift({ id: Date.now(), type: `Central (${t.theme.brandName})`, amount: n, fee, time: bdTime() });
    ownerT.wallet.transactions = ownerT.wallet.transactions.slice(0, 40); saveTenant('u_shohel', ownerT);
  } else { t.wallet.balance = (t.wallet.balance || 0) + n; }
}

function loadImages(uid) { if (imgCache[uid]) return imgCache[uid]; const file = path.join(DATA_DIR, `imgs_${uid}.json`); if (!storeCol && fs.existsSync(file)) { imgCache[uid] = JSON.parse(fs.readFileSync(file, 'utf8')); return imgCache[uid]; } imgCache[uid] = {}; return imgCache[uid]; }
function saveImages(uid, imgs) { imgCache[uid] = imgs; if (storeCol) storeCol.replaceOne({ _id: 'imgs_' + uid }, { _id: 'imgs_' + uid, ...imgs }, { upsert: true }).catch(() => {}); else fs.writeFileSync(path.join(DATA_DIR, `imgs_${uid}.json`), JSON.stringify(imgs)); }

async function initStorage() {
  if (MONGO_URI) {
    try {
      const client = new MongoClient(MONGO_URI); await client.connect(); storeCol = client.db('hotspotlink').collection('store');
      const docs = await storeCol.find({}).toArray();
      docs.forEach(doc => { const id = doc._id; const clean = { ...doc }; delete clean._id; if (id === 'index') indexCache = clean; else if (id.startsWith('imgs_')) imgCache[id.slice(5)] = clean; else tenantCache[id] = clean; });
      console.log('Connected to MongoDB Atlas!');
    } catch (e) { console.error('MongoDB error:', e.message); }
  }
  const idx = loadIndex();
  if (tenantCache['u_shohel']) {
    const sh = tenantCache['u_shohel']; sh.uid = 'u_shohel'; let fixed = false;
    Object.keys(sh.routers || {}).forEach(rk => { if (idx.routerMap[rk] && idx.routerMap[rk] !== 'u_shohel') { delete sh.routers[rk]; fixed = true; } });
    if (!sh.routers['shohel']) { sh.routers['shohel'] = createRouterObj('shohel', 'AmarHotspot'); idx.routerMap['shohel'] = 'u_shohel'; saveIndex(idx); fixed = true; }
    if (sh.portalImages && Object.keys(sh.portalImages).length) { saveImages('u_shohel', { ...loadImages('u_shohel'), ...sh.portalImages }); delete sh.portalImages; fixed = true; }
    if (fixed) saveTenant('u_shohel', sh);
  }
}

function saveTenant(uid, data) { if (!uid || !data) return; if (data.uid && data.uid !== uid) return; data.uid = uid; tenantCache[uid] = data; if (storeCol) storeCol.replaceOne({ _id: uid }, { _id: uid, ...data }, { upsert: true }).catch(() => {}); else fs.writeFileSync(path.join(TENANTS_DIR, `${uid}.json`), JSON.stringify(data, null, 2)); }
function loadTenant(uid) {
  let d = tenantCache[uid]; if (!d) { const file = path.join(TENANTS_DIR, `${uid}.json`); if (!fs.existsSync(file)) return null; d = JSON.parse(fs.readFileSync(file, 'utf8')); tenantCache[uid] = d; }
  d.uid = uid; d.dailyHistory = d.dailyHistory || []; d.trialSessions = d.trialSessions || []; d.trialHistory = d.trialHistory || {}; d.monthlyUsers = d.monthlyUsers || [];
  d.promos = d.promos || []; d.smsInbox = d.smsInbox || []; d.adminMessages = d.adminMessages || []; d.sellers = d.sellers || [];
  d.wallet = d.wallet || { balance: 0, paystationEarning: 0, centralGross: 0, centralFeePaid: 0, totalDeposit: 0, totalWithdrawn: 0, pendingPayout: 0, transactions: [], payouts: [] };
  d.wallet.payouts = d.wallet.payouts || []; d.payment = d.payment || {}; if (d.payment.manualEnabled === undefined) d.payment.manualEnabled = true;
  if (!d.payment.smsKey) d.payment.smsKey = crypto.randomBytes(8).toString('hex');
  d.billing = d.billing || { planName: 'Starter', monthlyFee: 200, paidUntil: '', notes: '', invoices: [] };
  d.settings = d.settings || {}; if (!d.settings.waOfflineTemplate) d.settings.waOfflineTemplate = 'প্রিয় {name}, আপনার {router} রাউটারটি বর্তমানে অফলাইন দেখাচ্ছে। দয়া করে ইন্টারনেট তার ও পাওয়ার চেক করুন।';
  d.theme.customLinks = d.theme.customLinks || []; d.theme.highlights = d.theme.highlights || [];
  if (d.portalImages && Object.keys(d.portalImages).length) { saveImages(uid, { ...loadImages(uid), ...d.portalImages }); delete d.portalImages; }
  return d;
}
function loadIndex() {
  if (indexCache) { indexCache.sellerMap = indexCache.sellerMap || {}; indexCache.trashUsers = indexCache.trashUsers || {}; indexCache.installTokens = indexCache.installTokens || {}; return indexCache; }
  if (!storeCol && fs.existsSync(INDEX_FILE)) { indexCache = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8')); indexCache.sellerMap = indexCache.sellerMap || {}; indexCache.trashUsers = indexCache.trashUsers || {}; indexCache.installTokens = indexCache.installTokens || {}; return indexCache; }
  const uid = 'u_shohel';
  indexCache = { users: { shohel: { uid, username: 'shohel', name: 'Shohel (Owner)', email: 'admin@hotspot.local', passHash: hashPassword('123456'), isAdmin: true, active: true, createdAt: bdDate() } }, routerMap: { shohel: uid }, sellerMap: {}, trashUsers: {}, installTokens: {} };
  saveIndex(indexCache); saveTenant(uid, createDefaultTenant(uid, 'shohel', 'AmarHotspot')); return indexCache;
}
function saveIndex(idx) { indexCache = idx; if (storeCol) storeCol.replaceOne({ _id: 'index' }, { _id: 'index', ...idx }, { upsert: true }).catch(() => {}); else fs.writeFileSync(INDEX_FILE, JSON.stringify(idx, null, 2)); }

function tgCall(token, method, payload) {
  return new Promise(resolve => {
    const body = JSON.stringify(payload);
    const req = https.request({ hostname: 'api.telegram.org', path: `/bot${String(token).trim()}/${method}`, method: 'POST', timeout: 6000, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, resp => {
      let raw = ''; resp.on('data', c => raw += c); resp.on('end', () => { try { resolve(JSON.parse(raw)); } catch { resolve({ ok: false }); } });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, description: 'Timeout' }); });
    req.on('error', e => resolve({ ok: false, description: e.message })); req.write(body); req.end();
  });
}
async function sendTelegram(tg, text, replyMarkup = null) {
  if (!tg || !tg.botToken || !tg.chatId) return { ok: false, error: 'Bot Token বা Chat ID ফাঁকা!' };
  const body = { chat_id: String(tg.chatId).trim(), text }; if (replyMarkup) body.reply_markup = replyMarkup;
  const r = await tgCall(tg.botToken, 'sendMessage', body);
  return { ok: !!r.ok, error: r.description || '' };
}

async function processIncomingSms(uid, t, msg) {
  const mAmt = String(msg || '').match(/(?:Tk|BDT|Amount|received)[:\s]*([0-9,]+\.?[0-9]*)/i);
  const mTrx = String(msg || '').match(/(?:TrxID|TxnId|Transaction\s*ID)[:\s]*([A-Z0-9]{7,16})/i);
  if (!mAmt || !mTrx) return null;
  const amount = parseFloat(mAmt[1].replace(/,/g, '')) || 0; const trxId = mTrx[1].toUpperCase();
  t.smsInbox.unshift({ trxId, amount, time: Date.now() }); t.smsInbox = t.smsInbox.slice(0, 30);
  const matchReq = t.requests.find(r => r.status === 'Pending' && r.trxId === trxId && amount >= Number(r.price));
  if (matchReq) { await mintPaidVoucher(uid, t, matchReq, trxId, 'SMS Auto', loadTenant('u_shohel')); }
  else if (uid === 'u_shohel') {
    for (const bu of Object.values(loadIndex().users)) {
      const bt = loadTenant(bu.uid); if (!bt) continue;
      const bm = bt.requests.find(r => r.status === 'Pending' && r.isCentral && r.trxId === trxId && amount >= Number(r.price));
      if (bm) { await mintPaidVoucher(bu.uid, bt, bm, trxId, 'Central SMS Auto', t); break; }
    }
  }
  saveTenant(uid, t); return { trxId, amount };
}

// Full Two-Way Telegram Control Bot (Payment Accept/Reject, Whitelist, Router Control, Live Users, Direct Msg/SMS)
let tgPolling = false;
async function pollTelegramBots() {
  if (tgPolling) return; tgPolling = true;
  try {
    const idx = loadIndex(); const seenToks = new Set();
    for (const u of Object.values(idx.users)) {
      const t = loadTenant(u.uid); if (!t || !t.telegram || !t.telegram.botToken || !t.telegram.chatId) continue;
      const tok = String(t.telegram.botToken).trim(); if (seenToks.has(tok)) continue; seenToks.add(tok);
      const upd = await tgCall(tok, 'getUpdates', { offset: (t.telegram.lastUpdateId || 0) + 1, timeout: 0, limit: 15 });
      if (!upd || !upd.ok || !Array.isArray(upd.result) || !upd.result.length) continue;
      for (const item of upd.result) {
        t.telegram.lastUpdateId = Math.max(t.telegram.lastUpdateId || 0, item.update_id);
        if (item.callback_query) {
          const cq = item.callback_query; const chatId = String(cq.message && cq.message.chat ? cq.message.chat.id : '');
          if (chatId !== String(t.telegram.chatId).trim()) continue;
          const d = cq.data || '';
          if (d.startsWith('APP_') || d.startsWith('REJ_')) {
            const ridId = d.slice(4); const rItem = t.requests.find(x => String(x.id) === ridId);
            if (!rItem || rItem.status !== 'Pending') { await tgCall(tok, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'Already processed!' }); continue; }
            if (d.startsWith('APP_')) { const code = await mintPaidVoucher(u.uid, t, rItem, rItem.trxId, 'Telegram Approve', loadTenant('u_shohel')); await tgCall(tok, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'Approved: ' + code }); }
            else { rItem.status = 'Rejected'; saveTenant(u.uid, t); await tgCall(tok, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'Rejected' }); await sendTelegram(t.telegram, `❌ Request Rejected (Trx: ${rItem.trxId})`); }
          } else if (d.startsWith('PNG_') || d.startsWith('WAN_') || d.startsWith('RST_') || d.startsWith('REB_')) {
            const rid = d.slice(4); const r = t.routers[rid];
            const cmd = d.startsWith('PNG_') ? 'PING_TEST' : d.startsWith('WAN_') ? 'TEST_WAN' : d.startsWith('RST_') ? 'RESTART_NDS' : 'REBOOT';
            if (r) { r.pendingCommands.push(cmd); saveTenant(u.uid, t); }
            await tgCall(tok, 'answerCallbackQuery', { callback_query_id: cq.id, text: `${cmd} Sent to ${rid}` });
            await sendTelegram(t.telegram, `⚡ ${cmd} কমান্ড রাউটারে (${rid}) পাঠানো হয়েছে!`);
          } else if (d.startsWith('KCK_') || d.startsWith('TRS_')) {
            const [rid, mac] = d.slice(4).split('|'); const r = t.routers[rid];
            if (r && mac) {
              if (d.startsWith('KCK_')) { r.pendingCommands.push(`KICK ${mac}`); }
              else { r.pendingCommands.push(`TRUST ${mac}`); if (!t.whitelist.some(w => w.mac === mac)) t.whitelist.push({ mac, note: 'TG Whitelist', addedAt: bdDate() }); }
              saveTenant(u.uid, t);
              await tgCall(tok, 'answerCallbackQuery', { callback_query_id: cq.id, text: d.startsWith('KCK_') ? 'Kicked!' : 'Whitelisted!' });
            }
          }
        } else if (item.message && item.message.text) {
          const msg = item.message; if (String(msg.chat.id) !== String(t.telegram.chatId).trim()) continue;
          const txt = msg.text.trim();
          const repTxt = msg.reply_to_message && msg.reply_to_message.text ? msg.reply_to_message.text : '';
          const mChat = repTxt.match(/\[#chat:([a-z0-9_-]+)\]/i); const mBuyer = repTxt.match(/\[#buyer:([a-z0-9_-]+)\]/i);
          if (mBuyer && u.isAdmin) {
            const bt = loadTenant(mBuyer[1]); if (bt) { const now = Date.now(); bt.adminMessages.push({ id: now, sender: 'Owner', text: txt, time: bdTime() }); bt.ownerMsgNotice = { id: now, text: txt, time: bdTime(), expiresAt: now + 5 * 60000 }; bt.unreadOwnerMsg = true; saveTenant(mBuyer[1], bt); await sendTelegram(t.telegram, `✅ Buyer-কে রিপ্লাই পাঠানো হয়েছে!`); }
          } else if (mChat) {
            t.chat.push({ id: Date.now(), sender: 'Admin', text: txt, time: bdTime() }); t.chat = t.chat.slice(-40); saveTenant(u.uid, t); await sendTelegram(t.telegram, `✅ পোর্টাল চ্যাটে পাঠানো হয়েছে (${mChat[1]})!`);
          } else if (/TrxID|TxnId/i.test(txt) && /Tk|BDT|received/i.test(txt)) {
            const smsRes = await processIncomingSms(u.uid, t, txt);
            if (smsRes) await sendTelegram(t.telegram, `📩 SMS Recorded: Trx ${smsRes.trxId} (৳${smsRes.amount})`);
          } else if (txt === '/status') {
            ensureToday(t); const rList = Object.values(t.routers); const onR = rList.filter(r => Date.now() - r.lastSeen < 45000);
            const liveU = onR.reduce((s, r) => s + Object.values(r.devices || {}).filter(d => d.online).length, 0);
            await sendTelegram(t.telegram, `📊 ${t.theme.brandName} Status\n🟢 Routers: ${onR.length}/${rList.length}\n👥 Live Users: ${liveU}\n💰 Today: ৳${t.todayRev || 0}\n💼 Balance: ৳${t.wallet.balance}`);
          } else if (txt === '/routers') {
            for (const r of Object.values(t.routers)) {
              const on = Date.now() - r.lastSeen < 45000;
              await sendTelegram(t.telegram, `${on ? '🟢' : '🔴'} ${r.name} (${r.id})\nCPU: ${on ? r.cpu : 0}% | RAM: ${on ? r.ramMb : 0}MB\nWAN: ${r.wanDownMbps} Mbps (${r.wanPingMs} ms)`, { inline_keyboard: [[{ text: '📡 Ping', callback_data: 'PNG_' + r.id }, { text: '⚡ WAN', callback_data: 'WAN_' + r.id }], [{ text: '↻ Restart Portal', callback_data: 'RST_' + r.id }, { text: '⚡ Reboot', callback_data: 'REB_' + r.id }]] });
            }
          } else if (txt === '/users') {
            let sent = 0;
            for (const r of Object.values(t.routers)) {
              for (const d of Object.values(r.devices || {}).filter(x => x.online).slice(0, 10)) {
                sent++;
                await sendTelegram(t.telegram, `📱 ${d.name} (${r.id})\nMAC: ${d.mac} | IP: ${d.ip}\nVoucher: ${d.voucherCode || '-'} | ↓${d.downKbps}K`, { inline_keyboard: [[{ text: '✕ Kick', callback_data: `KCK_${r.id}|${d.mac}` }, { text: '🛡️ Whitelist', callback_data: `TRS_${r.id}|${d.mac}` }]] });
              }
            }
            if (!sent) await sendTelegram(t.telegram, '👥 এখন কোনো কাস্টমার অনলাইনে নেই।');
          } else if (txt.startsWith('/whitelist ')) {
            const parts = txt.split(/\s+/); const mac = (parts[1] || '').toLowerCase(); const note = parts.slice(2).join(' ') || 'TG Whitelist';
            if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac)) await sendTelegram(t.telegram, '❌ সঠিক MAC দিন: /whitelist aa:bb:cc:11:22:33 নাম');
            else { if (!t.whitelist.some(w => w.mac === mac)) t.whitelist.push({ mac, note, addedAt: bdDate() }); Object.values(t.routers).forEach(r => r.pendingCommands.push(`TRUST ${mac}`)); saveTenant(u.uid, t); await sendTelegram(t.telegram, `🛡️ Whitelisted: ${mac} (${note})`); }
          } else if (txt.startsWith('/unwhitelist ')) {
            const mac = (txt.split(/\s+/)[1] || '').toLowerCase(); t.whitelist = t.whitelist.filter(w => w.mac !== mac); Object.values(t.routers).forEach(r => r.pendingCommands.push(`UNTRUST ${mac}`)); saveTenant(u.uid, t); await sendTelegram(t.telegram, `🗑 Removed from Whitelist: ${mac}`);
          } else if (txt.startsWith('/kick ')) {
            const mac = (txt.split(/\s+/)[1] || '').toLowerCase(); Object.values(t.routers).forEach(r => r.pendingCommands.push(`KICK ${mac}`)); saveTenant(u.uid, t); await sendTelegram(t.telegram, `✕ Kick sent for: ${mac}`);
          } else if (txt.startsWith('/voucher')) {
            const parts = txt.split(/\s+/); const days = Math.max(1, Number(parts[1]) || 1); const price = Math.max(1, Number(parts[2]) || 15);
            const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let code = ''; for (let j = 0; j < 6; j++) code += chars[Math.floor(Math.random() * chars.length)];
            t.vouchers.push({ code, price, minutes: days * 1440, speedLimit: 'Unlimited', dataLimitMb: 0, usedKb: 0, warned80: false, refCount: 0, validityLabel: `${days} Day Validity`, status: 'unused', createdBy: 'telegram', createdAt: new Date().toISOString(), usedByMac: null, expiresAt: null });
            saveTenant(u.uid, t); await sendTelegram(t.telegram, `🎟️ New Voucher:\nCode: ${code}\n৳${price} • ${days} Day Validity`);
          } else if (txt.startsWith('/msg ') && u.isAdmin) {
            const parts = txt.slice(5).trim().split(/\s+/); const targetUser = (parts[0] || '').toLowerCase(); const bodyTxt = parts.slice(1).join(' ');
            const bu = idx.users[targetUser]; const bt = bu ? loadTenant(bu.uid) : null;
            if (!bt || !bodyTxt) await sendTelegram(t.telegram, '❌ ব্যবহার: /msg username আপনার মেসেজ');
            else { const now = Date.now(); bt.adminMessages.push({ id: now, sender: 'Owner', text: bodyTxt, time: bdTime() }); bt.ownerMsgNotice = { id: now, text: bodyTxt, time: bdTime(), expiresAt: now + 5 * 60000 }; bt.unreadOwnerMsg = true; saveTenant(bu.uid, bt); await sendTelegram(t.telegram, `✅ @${targetUser}-কে মেসেজ পাঠানো হয়েছে!`); }
          } else if (txt.startsWith('/broadcast ') && u.isAdmin) {
            const bTxt = txt.slice(11).trim(); const now = Date.now();
            Object.values(idx.users).forEach(bu => { if (!bu.isAdmin) { const bt = loadTenant(bu.uid); if (bt) { bt.broadcastNotice = { id: now, text: bTxt, time: bdTime(), expiresAt: now + 5 * 60000 }; saveTenant(bu.uid, bt); } } });
            await sendTelegram(t.telegram, `📢 সব বায়ারকে নোটিশ পাঠানো হয়েছে!`);
          } else if (txt === '/help' || txt === '/start') {
            await sendTelegram(t.telegram, `🤖 ${t.theme.brandName} Bot Control:\n/status — লাইভ স্ট্যাটাস\n/routers — রাউটার কন্ট্রোল (Ping/WAN/Reboot)\n/users — অনলাইন ইউজার (Kick/Whitelist)\n/voucher 1 15 — ভাউচার তৈরি\n/whitelist aa:bb:cc:11:22:33 নাম\n/kick aa:bb:cc:11:22:33${u.isAdmin ? '\n/msg user মেসেজ\n/broadcast নোটিশ' : ''}\n\n💡 বিকাশ/নগদ SMS এখানে ফরওয়ার্ড করলে অটো এপ্রুভ হবে!`);
          }
        }
      }
      saveTenant(u.uid, t);
    }
  } catch {}
  tgPolling = false;
}

async function checkExpiredAll(uidFilter) {
  const idx = loadIndex(); const uids = uidFilter ? [uidFilter] : Object.values(idx.users).map(u => u.uid); const now = Date.now(); const alerts = [];
  for (const uid of uids) {
    const t = loadTenant(uid); if (!t) continue; let changed = ensureToday(t); const keep = [];
    for (const v of t.vouchers) {
      const expTime = v.expiresAt && now > v.expiresAt; const expData = v.dataLimitMb > 0 && (v.usedKb || 0) >= v.dataLimitMb * 1024;
      if (v.status === 'active' && (expTime || expData)) {
        changed = true; if (v.usedByMac && v.usedByMac !== 'demo-device') Object.values(t.routers).forEach(r => r.pendingCommands.push(`KICK ${v.usedByMac}`));
        t.submissions = (t.submissions || []).filter(s => s.code !== v.code);
        alerts.push({ tg: t.telegram, msg: `⌛ Voucher Expired & Deleted!\nCode: ${v.code} (${expData ? 'Data Limit' : 'Time Over'})\nUsed: ${((v.usedKb || 0) / 1024).toFixed(1)} MB / ${fmtMb(v.dataLimitMb)}\nMAC: ${v.usedByMac || 'Demo'}\nTime: ${bdTime()}` });
        continue;
      }
      keep.push(v);
    }
    if (changed) t.vouchers = keep;
    t.monthlyUsers.forEach(mu => { if (mu.active && mu.expiresAt && now > mu.expiresAt) { mu.active = false; changed = true; Object.values(t.routers).forEach(r => { r.pendingCommands.push(`UNTRUST ${mu.mac}`); r.pendingCommands.push(`KICK ${mu.mac}`); }); alerts.push({ tg: t.telegram, msg: `🏠 Monthly Plan Expired!\nCustomer: ${mu.name} (${mu.phone})\nMAC: ${mu.mac}` }); } });
    const prevTrials = t.trialSessions.length;
    t.trialSessions = t.trialSessions.filter(ts => { if (now > ts.expiresAt) { if (ts.mac && ts.mac !== 'demo-device') Object.values(t.routers).forEach(r => r.pendingCommands.push(`KICK ${ts.mac}`)); return false; } return true; });
    if (t.trialSessions.length !== prevTrials) { changed = true; t.submissions = (t.submissions || []).filter(s => s.code !== 'TRIAL'); alerts.push({ tg: t.telegram, msg: `⌛ Free Trial Expired (${bdTime()})` }); }
    if (changed) saveTenant(uid, t);
  }
  for (const a of alerts) await sendTelegram(a.tg, a.msg);
}

function authRequired(req, res, next) {
  const hdr = req.headers.authorization || ''; const tok = verifyToken(hdr.startsWith('Bearer ') ? hdr.slice(7) : req.query.token);
  if (!tok || !tok.uid) return res.status(401).json({ error: 'Unauthorized' });
  const idx = loadIndex(); const userObj = Object.values(idx.users).find(u => u.uid === tok.uid);
  if (!userObj || userObj.active === false) return res.status(403).json({ error: 'Account suspended' });
  let tenant = loadTenant(tok.uid);
  if (!tenant) { const rid = Object.keys(idx.routerMap).find(k => idx.routerMap[k] === tok.uid) || userObj.username; tenant = createDefaultTenant(tok.uid, rid, userObj.name); saveTenant(tok.uid, tenant); }
  req.uid = tok.uid; req.user = userObj; req.tenant = tenant; req.seller = tok.seller || null; next();
}
const ownerOnly = (req, res, next) => req.seller ? res.status(403).json({ error: 'Seller restricted' }) : next();

app.get('/manifest.json', (req, res) => res.json({ name: 'AmarHotspot Manager', short_name: 'AmarHotspot', start_url: '/', display: 'standalone', background_color: '#EEF2F7', theme_color: '#0F172A', icons: [{ src: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="22" fill="%230F766E"/><text x="50%" y="58%" dominant-baseline="middle" text-anchor="middle" font-size="55">📶</text></svg>', sizes: '192x192', type: 'image/svg+xml' }] }));
app.get('/sw.js', (req, res) => res.type('application/javascript').send('self.addEventListener("fetch",()=>{});'));
app.get('/api/health', (req, res) => res.json({ ok: true, db: storeCol ? 'MongoDB' : 'Local', time: bdTime() }));
app.get('/api/public/owner-contact', (req, res) => { const idx = loadIndex(); const adminUser = Object.values(idx.users).find(u => u.isAdmin) || idx.users['shohel']; const ownerT = adminUser ? loadTenant(adminUser.uid) : loadTenant('u_shohel'); const pay = (ownerT && ownerT.payment) || {}; const th = (ownerT && ownerT.theme) || {}; res.json({ brandName: th.brandName || 'AmarHotspot', whatsapp: normWa(pay.whatsapp || pay.supportPhone || (adminUser && adminUser.phone)) || '8801700000000' }); });

// Auth
app.post('/api/auth/register', async (req, res) => {
  const username = (req.body.username || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const password = req.body.password || ''; const name = (req.body.name || username).trim();
  const brandName = (req.body.brandName || name).trim(); const phone = (req.body.phone || '').trim(); const email = (req.body.email || '').trim();
  const rid = (req.body.rid || username).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (username.length < 3 || password.length < 4 || !rid) return res.status(400).json({ error: 'সঠিক ইউজারনেম (৩+ অক্ষর), পাসওয়ার্ড (৪+ অক্ষর) ও Router ID দিন' });
  const idx = loadIndex(); if (idx.users[username] || idx.sellerMap[username]) return res.status(400).json({ error: 'এই ইউজারনেমটি ইতিমধ্যে নেওয়া হয়েছে' });
  if (idx.routerMap[rid]) return res.status(400).json({ error: `Router ID "${rid}" ইতিমধ্যে ব্যবহৃত হয়েছে` });
  delete idx.trashUsers[username];
  const uid = 'u_' + crypto.randomBytes(6).toString('hex');
  idx.users[username] = { uid, username, name, phone, email, passHash: hashPassword(password), isAdmin: false, active: true, createdAt: bdDate() };
  idx.routerMap[rid] = uid; saveIndex(idx);
  const t = createDefaultTenant(uid, rid, brandName);
  if (phone) { const waNum = normWa(phone); t.payment.supportPhone = phone; t.payment.whatsapp = waNum; t.payment.bkash = phone; t.payment.nagad = phone; }
  const now = Date.now(); t.welcomeSent = true;
  t.ownerMsgNotice = { id: now, text: `স্বাগতম ${name}! আপনার ${brandName} অ্যাকাউন্ট ও ${rid} রাউটার প্রস্তুত। '📖 গাইড' দেখে সেটআপ করুন!`, time: bdTime(), expiresAt: now + 5 * 60000 };
  t.adminMessages.push({ id: now, sender: 'Owner', text: t.ownerMsgNotice.text, time: bdTime() });
  saveTenant(uid, t);
  const ownerT = loadTenant('u_shohel'); if (ownerT) await sendTelegram(ownerT.telegram, `🆕 New Buyer!\nName: ${name} (${brandName})\nPhone: ${phone || '-'}\nUser: @${username} | RID: ${rid}`);
  res.json({ ok: true, token: signToken({ uid }), rid });
});

app.post('/api/auth/login', (req, res) => {
  const username = (req.body.username || '').trim().toLowerCase(); const password = req.body.password || '';
  const idx = loadIndex(); let user = idx.users[username];
  if (!user && idx.trashUsers[username]) {
    const tu = idx.trashUsers[username];
    if (verifyPassword(password, tu.passHash)) {
      user = { uid: tu.uid, username: tu.username, name: tu.name, phone: tu.phone || '', email: tu.email || '', passHash: tu.passHash, isAdmin: false, active: true, createdAt: tu.createdAt || bdDate() };
      idx.users[username] = user; (tu.savedRouters || [username]).forEach(r => { if (!idx.routerMap[r]) idx.routerMap[r] = tu.uid; });
      delete idx.trashUsers[username]; saveIndex(idx);
    }
  }
  if (user) {
    if (!verifyPassword(password, user.passHash)) return res.status(401).json({ error: 'ভুল ইউজারনেম বা পাসওয়ার্ড!' });
    if (user.active === false) return res.status(403).json({ error: 'আপনার অ্যাকাউন্টটি সাসপেন্ড করা আছে!' });
    let t = loadTenant(user.uid); if (!t) { t = createDefaultTenant(user.uid, username, user.name); saveTenant(user.uid, t); }
    t.lastUserOnline = Date.now(); return res.json({ ok: true, token: signToken({ uid: user.uid }), rid: Object.keys(t.routers)[0] || username });
  }
  const sellerUid = idx.sellerMap[username];
  if (sellerUid) { const t = loadTenant(sellerUid); const s = t ? t.sellers.find(x => x.username === username) : null; if (s && verifyPassword(password, s.passHash)) return res.json({ ok: true, token: signToken({ uid: sellerUid, seller: username }), rid: Object.keys(t.routers)[0] }); }
  res.status(401).json({ error: 'ভুল ইউজারনেম বা পাসওয়ার্ড!' });
});

// Super Admin
app.get('/api/admin/users', authRequired, (req, res) => {
  if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' });
  const idx = loadIndex(); const now = Date.now(); const today = bdDate(); const ownerT = loadTenant('u_shohel');
  let totalOnlineRouters = 0, totalRev = 0, totalTodayRev = 0, totalVouchers = 0, totalLiveCustomers = 0, totalUserOnline = 0;
  const payouts = [];
  const users = Object.values(idx.users).map(u => {
    const t = loadTenant(u.uid); if (t && ensureToday(t)) saveTenant(u.uid, t);
    const rList = t ? Object.values(t.routers) : [];
    const onlineR = rList.filter(r => now - r.lastSeen < 45000).length;
    const userOnline = !!(t && t.lastUserOnline && (now - t.lastUserOnline < 30000));
    let liveCustomers = 0, lastRouterSeen = 0;
    rList.forEach(r => { if (now - r.lastSeen < 45000) liveCustomers += Object.values(r.devices || {}).filter(d => d.online).length; if (r.lastSeen > lastRouterSeen) lastRouterSeen = r.lastSeen; });
    if (userOnline) totalUserOnline++; totalOnlineRouters += onlineR; totalLiveCustomers += liveCustomers;
    const uToday = (t && t.todayDate === today) ? (t.todayRev || 0) : 0;
    if (t) { totalRev += t.earnings || 0; totalTodayRev += uToday; totalVouchers += t.vouchers.length; (t.wallet.payouts || []).forEach(p => { if (p.status === 'Pending') payouts.push({ ...p, uid: u.uid, buyerName: u.name, username: u.username }); }); }
    const minsAgo = lastRouterSeen ? Math.floor((now - lastRouterSeen) / 60000) : null;
    return { uid: u.uid, username: u.username, name: u.name, phone: u.phone || (t && t.payment ? t.payment.supportPhone : ''), whatsapp: normWa((t && t.payment && t.payment.whatsapp) || u.phone || (t && t.payment && t.payment.supportPhone)), isAdmin: !!u.isAdmin, active: u.active !== false, userOnline, onlineRouters: onlineR, routers: rList.map(r => r.id), liveCustomers, vouchersCount: t ? t.vouchers.length : 0, activeVouchers: t ? t.vouchers.filter(v => v.status === 'active').length : 0, earnings: t ? t.earnings : 0, todayRev: uToday, centralGross: (t && t.wallet.centralGross) || 0, centralFee: (t && t.wallet.centralFeePaid) || 0, walletBalance: (t && t.wallet.balance) || 0, billing: t ? t.billing : {}, lastActiveText: onlineR > 0 ? 'Now' : (minsAgo === null ? 'Never' : (minsAgo < 60 ? minsAgo + 'm ago' : Math.floor(minsAgo / 60) + 'h ago')), unreadFromBuyer: !!(t && t.unreadBuyerMsg) };
  });
  const trash = Object.values(idx.trashUsers || {}).map(tu => ({ uid: tu.uid, username: tu.username, name: tu.name, deletedAt: tu.deletedAt || '-' }));
  res.json({ summary: { totalBuyers: users.length, totalUserOnline, totalOnlineRouters, totalLiveCustomers, totalRev, totalTodayRev, totalVouchers }, waOfflineTemplate: ownerT ? ownerT.settings.waOfflineTemplate : '', waWebhookUrl: ownerT ? (ownerT.settings.waWebhookUrl || '') : '', users, trash, payouts });
});
app.post('/api/admin/fresh-reset', authRequired, (req, res) => {
  if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' });
  const idx = loadIndex();
  Object.values(idx.users).forEach(u => {
    const t = loadTenant(u.uid); if (!t) return;
    t.earnings = 0; t.todayRev = 0; t.todayVouchers = 0; t.dailyHistory = [];
    t.wallet = { balance: 0, paystationEarning: 0, centralGross: 0, centralFeePaid: 0, totalDeposit: 0, totalWithdrawn: 0, pendingPayout: 0, transactions: [], payouts: [] };
    t.vouchers = []; t.requests = []; t.submissions = [];
    Object.values(t.routers || {}).forEach(r => { r.totalDownKb = 0; r.totalUpKb = 0; r.devices = {}; });
    saveTenant(u.uid, t);
  });
  res.json({ ok: true });
});
app.get('/api/admin/users/:uid/devices', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const t = loadTenant(req.params.uid); if (!t) return res.status(404).json({ error: 'Not found' }); const list = []; Object.values(t.routers || {}).forEach(r => Object.values(r.devices || {}).forEach(d => list.push({ ...d, routerId: r.id }))); res.json({ devices: list.sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0)) }); });
app.post('/api/admin/settings', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); if (req.body.waOfflineTemplate !== undefined) req.tenant.settings.waOfflineTemplate = req.body.waOfflineTemplate; if (req.body.waWebhookUrl !== undefined) req.tenant.settings.waWebhookUrl = req.body.waWebhookUrl.trim(); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/admin/payouts/:uid/:pid/action', authRequired, async (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const t = loadTenant(req.params.uid); if (!t) return res.status(404).json({ error: 'Not found' }); const p = (t.wallet.payouts || []).find(x => String(x.id) === req.params.pid); if (!p || p.status !== 'Pending') return res.status(400).json({ error: 'Already processed' }); if (req.body.action === 'paid') { p.status = 'Paid'; t.wallet.pendingPayout = Math.max(0, (t.wallet.pendingPayout || 0) - p.amount); t.wallet.totalWithdrawn += p.amount; } else { p.status = 'Rejected'; t.wallet.pendingPayout = Math.max(0, (t.wallet.pendingPayout || 0) - p.amount); t.wallet.balance += p.amount; } saveTenant(req.params.uid, t); await sendTelegram(t.telegram, `💸 Withdraw ${p.status}!\nAmount: ৳${p.amount} (${p.method})`); res.json({ ok: true }); });
app.post('/api/admin/users', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const username = (req.body.username || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, ''); const password = req.body.password || '123456'; const name = (req.body.name || username).trim(); const rid = (req.body.rid || username).trim().toLowerCase().replace(/[^a-z0-9_-]/g, ''); const idx = loadIndex(); if (!username || idx.users[username] || idx.routerMap[rid]) return res.status(400).json({ error: 'Username বা Router ID ইতিমধ্যে আছে' }); const uid = 'u_' + crypto.randomBytes(6).toString('hex'); idx.users[username] = { uid, username, name, email: '', passHash: hashPassword(password), isAdmin: false, active: true, createdAt: bdDate() }; idx.routerMap[rid] = uid; saveIndex(idx); saveTenant(uid, createDefaultTenant(uid, rid, name)); res.json({ ok: true }); });
app.post('/api/admin/users/:uid/toggle', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const idx = loadIndex(); const u = Object.values(idx.users).find(x => x.uid === req.params.uid); if (!u || u.isAdmin) return res.status(400).json({ error: 'Cannot modify' }); u.active = !(u.active !== false); saveIndex(idx); res.json({ ok: true }); });
app.post('/api/admin/users/:uid/reset-pass', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const idx = loadIndex(); const u = Object.values(idx.users).find(x => x.uid === req.params.uid); if (!u || !req.body.password || req.body.password.length < 4) return res.status(400).json({ error: 'পাসওয়ার্ড ৪+ অক্ষর দিন' }); u.passHash = hashPassword(req.body.password); saveIndex(idx); res.json({ ok: true }); });
app.post('/api/admin/users/:uid/unlock-mac', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const t = loadTenant(req.params.uid); if (!t) return res.status(404).json({ error: 'Not found' }); Object.values(t.routers).forEach(r => { r.routerMac = ''; }); saveTenant(req.params.uid, t); res.json({ ok: true }); });
app.post('/api/admin/users/:uid/billing', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const t = loadTenant(req.params.uid); if (!t) return res.status(404).json({ error: 'Not found' }); const { planName, monthlyFee, paidUntil, amountPaid, note = '' } = req.body; if (planName) t.billing.planName = planName; if (monthlyFee !== undefined) t.billing.monthlyFee = Number(monthlyFee) || 0; if (paidUntil !== undefined) t.billing.paidUntil = paidUntil; if (note !== undefined) t.billing.notes = note; if (Number(amountPaid) > 0) { t.billing.invoices.unshift({ id: Date.now(), amount: Number(amountPaid), date: bdDate(), time: bdTime(), plan: t.billing.planName, note }); t.billing.invoices = t.billing.invoices.slice(0, 20); } saveTenant(req.params.uid, t); res.json({ ok: true, billing: t.billing }); });
app.post('/api/admin/broadcast', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const text = (req.body.text || '').trim(); if (!text) return res.status(400).json({ error: 'Empty' }); const idx = loadIndex(); const now = Date.now(); Object.values(idx.users).forEach(u => { if (u.isAdmin) return; const t = loadTenant(u.uid); if (t) { t.broadcastNotice = { id: now, text, time: bdTime(), expiresAt: now + 5 * 60000 }; saveTenant(u.uid, t); } }); res.json({ ok: true }); });
app.delete('/api/admin/users/:uid', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const idx = loadIndex(); const entry = Object.entries(idx.users).find(([, u]) => u.uid === req.params.uid); if (!entry) return res.status(404).json({ error: 'Not found' }); const [uname, u] = entry; if (u.isAdmin) return res.status(400).json({ error: 'Cannot delete owner' }); const savedRouters = Object.keys(idx.routerMap).filter(rid => idx.routerMap[rid] === u.uid); savedRouters.forEach(rid => delete idx.routerMap[rid]); Object.keys(idx.sellerMap).forEach(s => { if (idx.sellerMap[s] === u.uid) delete idx.sellerMap[s]; }); idx.trashUsers[uname] = { ...u, savedRouters, deletedAt: bdDate() }; delete idx.users[uname]; saveIndex(idx); res.json({ ok: true }); });
app.post('/api/admin/trash/:uid/restore', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const idx = loadIndex(); const entry = Object.entries(idx.trashUsers).find(([, u]) => u.uid === req.params.uid); if (!entry) return res.status(404).json({ error: 'Not found' }); const [uname, tu] = entry; idx.users[uname] = { uid: tu.uid, username: tu.username, name: tu.name, phone: tu.phone || '', email: tu.email || '', passHash: tu.passHash, isAdmin: false, active: true, createdAt: tu.createdAt || bdDate() }; (tu.savedRouters || [uname]).forEach(r => { if (!idx.routerMap[r]) idx.routerMap[r] = tu.uid; }); delete idx.trashUsers[uname]; saveIndex(idx); res.json({ ok: true }); });
app.delete('/api/admin/trash/:uid', authRequired, async (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const idx = loadIndex(); const entry = Object.entries(idx.trashUsers).find(([, u]) => u.uid === req.params.uid); if (!entry) return res.status(404).json({ error: 'Not found' }); const [uname] = entry; delete idx.trashUsers[uname]; saveIndex(idx); delete tenantCache[req.params.uid]; delete imgCache[req.params.uid]; if (storeCol) { try { await storeCol.deleteMany({ _id: { $in: [req.params.uid, 'imgs_' + req.params.uid] } }); } catch {} } const tFile = path.join(TENANTS_DIR, `${req.params.uid}.json`); if (fs.existsSync(tFile)) { try { fs.unlinkSync(tFile); } catch {} } res.json({ ok: true }); });
app.get('/api/admin/users/:uid/messages', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const t = loadTenant(req.params.uid); if (!t) return res.status(404).json({ error: 'Not found' }); t.unreadBuyerMsg = false; saveTenant(req.params.uid, t); res.json({ messages: t.adminMessages || [] }); });
app.post('/api/admin/users/:uid/messages', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const targetUid = req.params.uid; const t = loadTenant(targetUid); const text = (req.body.text || '').trim(); if (!t || !text) return res.status(400).json({ error: 'Invalid' }); const now = Date.now(); t.adminMessages.push({ id: now, sender: 'Owner', text, time: bdTime() }); t.adminMessages = t.adminMessages.slice(-40); t.ownerMsgNotice = { id: now, text, time: bdTime(), expiresAt: now + 5 * 60000 }; t.unreadOwnerMsg = true; saveTenant(targetUid, t); res.json({ ok: true, messages: t.adminMessages }); });
app.post('/api/owner-chat', authRequired, ownerOnly, async (req, res) => { if (req.body.markRead) { req.tenant.unreadOwnerMsg = false; saveTenant(req.uid, req.tenant); return res.json({ ok: true }); } const text = (req.body.text || '').trim(); if (!text) return res.status(400).json({ error: 'Empty' }); req.tenant.adminMessages.push({ id: Date.now(), sender: 'Buyer', text, time: bdTime() }); req.tenant.adminMessages = req.tenant.adminMessages.slice(-40); req.tenant.unreadBuyerMsg = true; req.tenant.unreadOwnerMsg = false; saveTenant(req.uid, req.tenant); const ownerT = loadTenant('u_shohel'); if (ownerT) await sendTelegram(ownerT.telegram, `📩 Buyer Message (@${req.user.username}):\n${text}\n\n[#buyer:${req.uid}]`); res.json({ ok: true, messages: req.tenant.adminMessages }); });

// Dashboard
app.get('/api/dashboard', authRequired, (req, res) => {
  const t = req.tenant; if (ensureToday(t)) saveTenant(req.uid, t);
  if (!req.seller) t.lastUserOnline = Date.now();
  let rids = Object.keys(t.routers || {}); if (rids.length === 0) { const fallbackRid = req.user.username; t.routers[fallbackRid] = createRouterObj(fallbackRid, t.theme.brandName); saveTenant(req.uid, t); rids = [fallbackRid]; }
  const rid = (req.query.rid && t.routers[req.query.rid]) ? req.query.rid : rids[0];
  const r = t.routers[rid]; const isOnline = Date.now() - r.lastSeen < ((r.heartbeatSec || 15) * 2500);
  const devices = Object.values(r.devices || {}); const myVouchers = req.seller ? t.vouchers.filter(v => v.createdBy === req.seller) : t.vouchers;
  const now = Date.now(); const ownerT = loadTenant('u_shohel');
  const vouchersEnriched = myVouchers.slice().reverse().map(v => ({ ...v, remainingMin: (v.status === 'active' && v.expiresAt) ? Math.max(0, Math.ceil((v.expiresAt - now) / 60000)) : null, usedMb: v.usedKb ? (v.usedKb / 1024).toFixed(1) : '0.0' }));
  const bcNotice = (t.broadcastNotice && now < t.broadcastNotice.expiresAt) ? t.broadcastNotice : null;
  const ownerNotice = (t.ownerMsgNotice && now < t.ownerMsgNotice.expiresAt) ? t.ownerMsgNotice : null;
  const checklist = { added: true, firstSeen: !!r.firstSeenAt, online: isOnline, ndsOk: !!r.ndsOk, authOk: (r.authCount || 0) > 0, sessionOk: (r.sessionCount || 0) > 0 };
  const safePay = { ...t.payment, apiKey: t.payment.apiKey ? '••••••' : '', bkashAppSecret: t.payment.bkashAppSecret ? '••••••' : '', bkashPassword: t.payment.bkashPassword ? '••••••' : '', paystationPassword: t.payment.paystationPassword ? '••••••' : '', centralAvailable: !!(ownerT && ownerT.payment && ownerT.payment.centralPayEnabled), centralFeePct: ownerT ? (ownerT.payment.centralCommissionPct || 3) : 3 };
  res.json({
    uid: req.uid, user: { username: req.user.username, name: req.user.name, email: req.user.email, isAdmin: !!req.user.isAdmin && !req.seller, isSeller: !!req.seller, sellerName: req.seller },
    dbMode: (req.user.isAdmin && !req.seller) ? (storeCol ? 'MongoDB' : 'Local') : undefined,
    routerIds: rids, earnings: t.earnings || 0, todayRev: t.todayRev || 0, todayVouchers: t.todayVouchers || 0, dailyHistory: t.dailyHistory || [],
    wallet: t.wallet, billing: t.billing, theme: t.theme, uploadedSlots: Object.keys(loadImages(req.uid)),
    payment: safePay, telegram: { botToken: t.telegram.botToken ? '••••••' : '', chatId: t.telegram.chatId },
    settings: t.settings, packages: t.packages, promos: t.promos, whitelist: t.whitelist, requests: t.requests, chat: t.chat,
    monthlyUsers: t.monthlyUsers.map(m => ({ ...m, daysLeft: m.active && m.expiresAt ? Math.max(0, Math.ceil((m.expiresAt - now) / 86400000)) : 0 })),
    sellers: t.sellers.map(s => ({ username: s.username, name: s.name, salesCount: s.salesCount || 0, salesAmount: s.salesAmount || 0 })),
    broadcastNotice: bcNotice, ownerMsgNotice: ownerNotice, adminMessages: t.adminMessages || [], unreadOwnerMsg: !!t.unreadOwnerMsg, submissions: t.submissions.slice(0, 15),
    router: {
      id: r.id, name: r.name, location: r.location || 'Bangladesh', heartbeatSec: r.heartbeatSec || 15, enabled: r.enabled !== false, maintenanceMode: !!r.maintenanceMode,
      adminPass: r.adminPass, routerMac: r.routerMac || '', macLock: r.macLock !== false,
      online: isOnline, lastIp: r.lastIp || '-', lastPong: r.lastPong || '', wanTestAt: r.wanTestAt || '', firstSeenAt: r.firstSeenAt || '', uptime: isOnline ? r.uptime : '0h 0m',
      cpu: isOnline ? r.cpu : 0, ramMb: isOnline ? r.ramMb : 0, ramTotalMb: r.ramTotalMb || 128, romMb: isOnline ? (r.romMb || 0) : 0, romTotalMb: r.romTotalMb || 16, health: isOnline ? (r.health || 95) : 0,
      wanDownMbps: isOnline ? (r.wanDownMbps || '0.00') : '0.00', wanPingMs: isOnline ? (r.wanPingMs || 0) : 0,
      safeDns: !!r.safeDns, blockedDomains: r.blockedDomains || [], walledGarden: r.walledGarden || [],
      ssid24: r.ssid24 || 'Hotspot_2.4G', ssid5: r.ssid5 || 'Hotspot_5G', antiTether: !!r.antiTether, rebootSchedule: r.rebootSchedule || 'off',
      liveDownMbps: isOnline ? (r.liveDownMbps || '0.00') : '0.00', liveUpMbps: isOnline ? (r.liveUpMbps || '0.00') : '0.00',
      bwHistory: r.bwHistory || Array(12).fill({ down: 0, up: 0 }), totalDownGb: ((r.totalDownKb || 0) / (1024 * 1024)).toFixed(2), totalUpGb: ((r.totalUpKb || 0) / (1024 * 1024)).toFixed(2),
      agentVersion: r.agentVersion, checklist, recentHeartbeats: r.recentHeartbeats || [], recentCommands: r.recentCommands || [], recentLogs: r.recentLogs || []
    },
    stats: { totalVouchers: myVouchers.length, activeUsed: myVouchers.filter(v => v.status === 'active').length, unused: myVouchers.filter(v => v.status === 'unused').length, onlineNow: devices.filter(d => d.online).length },
    devices, vouchers: vouchersEnriched
  });
});

app.delete('/api/submissions', authRequired, ownerOnly, (req, res) => { req.tenant.submissions = []; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.get('/api/report/csv', authRequired, ownerOnly, (req, res) => { const rows = [['Code', 'Price_BDT', 'Validity', 'Speed_Mbps', 'DataLimit_MB', 'Used_MB', 'Status', 'MAC', 'CreatedBy', 'CreatedAt']]; req.tenant.vouchers.forEach(v => rows.push([v.code, v.price, v.validityLabel, v.speedLimit, v.dataLimitMb || 0, ((v.usedKb || 0) / 1024).toFixed(1), v.status, v.usedByMac || '', v.createdBy || 'owner', v.createdAt || ''])); res.setHeader('Content-Disposition', `attachment; filename="hotspot-report-${req.user.username}.csv"`); res.type('text/csv; charset=utf-8').send('\uFEFF' + rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n')); });
app.post('/api/promos', authRequired, ownerOnly, (req, res) => { const code = (req.body.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, ''); const pct = Math.min(90, Math.max(1, Number(req.body.discountPct) || 10)); if (code.length < 2) return res.status(400).json({ error: 'সঠিক প্রোমো কোড দিন' }); if (req.tenant.promos.some(p => p.code === code)) return res.status(400).json({ error: 'এই কোডটি ইতিমধ্যে আছে' }); req.tenant.promos.push({ id: Date.now(), code, discountPct: pct }); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/promos/:id', authRequired, ownerOnly, (req, res) => { req.tenant.promos = req.tenant.promos.filter(p => String(p.id) !== req.params.id); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });

app.post('/api/sms-webhook/:uid/:smsKey', async (req, res) => {
  const t = loadTenant(req.params.uid);
  if (!t || !t.payment.smsEnabled || t.payment.smsKey !== req.params.smsKey) return res.status(403).json({ error: 'SMS Webhook disabled' });
  const r = await processIncomingSms(req.params.uid, t, req.body.message || req.body.text || req.body.body || '');
  res.json(r ? { ok: true, ...r } : { ok: true, ignored: true });
});

app.post('/api/monthly', authRequired, ownerOnly, async (req, res) => { const { rid, name, phone = '', mac = '', price = 500, days = 30 } = req.body; const cleanMac = mac.trim().toLowerCase(); if (!name || !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(cleanMac)) return res.status(400).json({ error: 'সঠিক নাম ও MAC দিন' }); const mu = { id: Date.now(), name: name.trim(), phone: phone.trim(), mac: cleanMac, price: Number(price) || 0, days: Number(days) || 30, expiresAt: Date.now() + (Number(days) || 30) * 86400000, active: true }; req.tenant.monthlyUsers.unshift(mu); addRevenue(req.tenant, mu.price); if (req.tenant.routers[rid]) req.tenant.routers[rid].pendingCommands.push(`TRUST ${cleanMac}`); saveTenant(req.uid, req.tenant); await sendTelegram(req.tenant.telegram, `🏠 Monthly User Added!\nName: ${mu.name} (${mu.phone})\nMAC: ${cleanMac} | ৳${mu.price}`); res.json({ ok: true }); });
app.post('/api/monthly/:id/renew', authRequired, ownerOnly, async (req, res) => { const mu = req.tenant.monthlyUsers.find(x => String(x.id) === req.params.id); if (!mu) return res.status(404).json({ error: 'Not found' }); const days = Number(req.body.days) || mu.days || 30; mu.expiresAt = Math.max(Date.now(), mu.expiresAt || 0) + days * 86400000; mu.active = true; addRevenue(req.tenant, mu.price); if (req.tenant.routers[req.body.rid]) req.tenant.routers[req.body.rid].pendingCommands.push(`TRUST ${mu.mac}`); saveTenant(req.uid, req.tenant); await sendTelegram(req.tenant.telegram, `🏠 Monthly User Renewed!\nName: ${mu.name} | +${days}d | ৳${mu.price}`); res.json({ ok: true }); });
app.delete('/api/monthly/:id', authRequired, ownerOnly, (req, res) => { const mu = req.tenant.monthlyUsers.find(x => String(x.id) === req.params.id); if (mu) Object.values(req.tenant.routers).forEach(r => { r.pendingCommands.push(`UNTRUST ${mu.mac}`); r.pendingCommands.push(`KICK ${mu.mac}`); }); req.tenant.monthlyUsers = req.tenant.monthlyUsers.filter(x => String(x.id) !== req.params.id); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/settings/dns', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.body.rid]; if (!r) return res.status(404).json({ error: 'Not found' }); r.safeDns = !!req.body.safeDns; if (Array.isArray(req.body.blockedDomains)) r.blockedDomains = req.body.blockedDomains.map(x => x.trim().toLowerCase()).filter(Boolean); r.pendingCommands.push(`SAFE_DNS ${r.safeDns ? 'ON' : 'OFF'}|${(r.blockedDomains || []).join(',')}`); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/settings/walled-garden', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.body.rid]; if (!r) return res.status(404).json({ error: 'Not found' }); r.walledGarden = (req.body.domains || []).map(x => x.trim().toLowerCase()).filter(Boolean); r.pendingCommands.push(`WALLED_GARDEN ${r.walledGarden.join(',')}`); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/sellers', authRequired, ownerOnly, (req, res) => { const username = (req.body.username || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, ''); const password = req.body.password || ''; const name = (req.body.name || username).trim(); if (username.length < 3 || password.length < 4) return res.status(400).json({ error: 'ইউজারনেম (৩+) ও পাসওয়ার্ড (৪+) দিন' }); const idx = loadIndex(); if (idx.users[username] || idx.sellerMap[username]) return res.status(400).json({ error: 'এই ইউজারনেম ইতিমধ্যে নেওয়া হয়েছে' }); idx.sellerMap[username] = req.uid; saveIndex(idx); req.tenant.sellers.push({ username, name, passHash: hashPassword(password), salesCount: 0, salesAmount: 0, createdAt: bdDate() }); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/sellers/:username', authRequired, ownerOnly, (req, res) => { const idx = loadIndex(); delete idx.sellerMap[req.params.username]; saveIndex(idx); req.tenant.sellers = req.tenant.sellers.filter(s => s.username !== req.params.username); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/theme/image', authRequired, ownerOnly, (req, res) => { const { slot, dataUrl } = req.body; if (!['hero', 'slide1', 'slide2', 'service'].includes(slot) || !dataUrl || !dataUrl.startsWith('data:image/')) return res.status(400).json({ error: 'সঠিক ছবি দিন' }); if (dataUrl.length > 1400000) return res.status(400).json({ error: 'ছবি ১ MB-এর কম হতে হবে!' }); const imgs = loadImages(req.uid); imgs[slot] = dataUrl; saveImages(req.uid, imgs); res.json({ ok: true }); });
app.delete('/api/theme/image/:slot', authRequired, ownerOnly, (req, res) => { const imgs = loadImages(req.uid); delete imgs[req.params.slot]; saveImages(req.uid, imgs); res.json({ ok: true }); });
app.get('/api/portal/img', (req, res) => { const { rid = 'shohel', slot } = req.query; const idx = loadIndex(); const uid = idx.routerMap[rid]; const imgs = uid ? loadImages(uid) : {}; const dataUrl = imgs[slot]; if (!dataUrl) return res.status(404).end(); const m = dataUrl.match(/^data:(image\/[a-zA-Z+]+);base64,(.+)$/); if (!m) return res.status(404).end(); res.setHeader('Content-Type', m[1]); res.setHeader('Cache-Control', 'public, max-age=120'); res.send(Buffer.from(m[2], 'base64')); });
app.post('/api/theme/links', authRequired, ownerOnly, (req, res) => { const { title, url, icon = '🔗' } = req.body; if (!title || !url) return res.status(400).json({ error: 'শিরোনাম ও লিংক দিন' }); req.tenant.theme.customLinks.push({ id: Date.now(), title, url, icon }); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/theme/links/:id', authRequired, ownerOnly, (req, res) => { req.tenant.theme.customLinks = req.tenant.theme.customLinks.filter(x => String(x.id) !== req.params.id); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/theme/highlights', authRequired, ownerOnly, (req, res) => { if (!req.body.text) return res.status(400).json({ error: 'লেখা দিন' }); req.tenant.theme.highlights.push({ id: Date.now(), text: req.body.text }); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/theme/highlights/:id', authRequired, ownerOnly, (req, res) => { req.tenant.theme.highlights = req.tenant.theme.highlights.filter(x => String(x.id) !== req.params.id); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });

app.post('/api/routers', authRequired, ownerOnly, async (req, res) => {
  const rid = (req.body.rid || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, ''); if (rid.length < 2) return res.status(400).json({ error: 'সঠিক Router ID দিন' });
  const idx = loadIndex(); if (idx.routerMap[rid]) return res.status(400).json({ error: 'এই Router ID ইতিমধ্যে নেওয়া হয়েছে!' });
  idx.routerMap[rid] = req.uid; req.tenant.routers[rid] = createRouterObj(rid, req.body.name, req.body.location, req.body.heartbeatSec, req.body.adminPass);
  const now = Date.now(); const welcomeMsg = `🎉 অভিনন্দন! নতুন রাউটার "${req.body.name || rid}" (${rid}) যুক্ত হয়েছে। এবার Link Router থেকে ১ লাইনের ইনস্টল কমান্ড কপি করে রাউটারে চালিয়ে দিন!`;
  req.tenant.ownerMsgNotice = { id: now, text: welcomeMsg, time: bdTime(), expiresAt: now + 5 * 60000 };
  req.tenant.adminMessages.push({ id: now, sender: 'Owner', text: welcomeMsg, time: bdTime() });
  saveIndex(idx); saveTenant(req.uid, req.tenant);
  await sendTelegram(req.tenant.telegram, `🎉 নতুন রাউটার যুক্ত হয়েছে!\nনাম: ${req.body.name || rid} (${rid})\nএবার ইনস্টল কমান্ড চালিয়ে অনলাইন করুন।`);
  res.json({ ok: true, rid });
});

app.put('/api/routers/:rid', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.params.rid]; if (!r) return res.status(404).json({ error: 'Not found' }); if (req.body.name) r.name = req.body.name; if (req.body.location) r.location = req.body.location; if (req.body.heartbeatSec) r.heartbeatSec = Math.max(5, Math.min(120, Number(req.body.heartbeatSec) || 15)); if (req.body.enabled !== undefined) r.enabled = !!req.body.enabled; if (req.body.maintenanceMode !== undefined) r.maintenanceMode = !!req.body.maintenanceMode; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/routers/:rid', authRequired, ownerOnly, (req, res) => { const rids = Object.keys(req.tenant.routers); if (rids.length <= 1) return res.status(400).json({ error: 'কমপক্ষে ১টি রাউটার থাকতে হবে' }); const idx = loadIndex(); delete idx.routerMap[req.params.rid]; delete req.tenant.routers[req.params.rid]; saveIndex(idx); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/routers/:rid/rotate-key', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.params.rid]; if (!r) return res.status(404).json({ error: 'Not found' }); r.secret = crypto.randomBytes(12).toString('hex'); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/routers/:rid/install-token', authRequired, ownerOnly, (req, res) => { const rid = req.params.rid; if (!req.tenant.routers[rid]) return res.status(404).json({ error: 'Not found' }); const idx = loadIndex(); const now = Date.now(); Object.keys(idx.installTokens).forEach(k => { if (idx.installTokens[k].exp < now) delete idx.installTokens[k]; }); const tok = crypto.randomBytes(16).toString('hex'); idx.installTokens[tok] = { uid: req.uid, rid, exp: now + 15 * 60000 }; saveIndex(idx); const proto = (req.headers['x-forwarded-proto'] || req.protocol).split(',')[0]; const base = `${proto}://${req.get('host')}`; res.json({ ok: true, token: tok, wgetCmd: `wget -qO- "${base}/r/${tok}" | sh`, uclientCmd: `uclient-fetch -qO- "${base}/r/${tok}" | sh` }); });
app.post('/api/routers/:rid/mac-lock', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.params.rid]; if (!r) return res.status(404).json({ error: 'Not found' }); if (req.body.unlock) r.routerMac = ''; if (req.body.macLock !== undefined) r.macLock = !!req.body.macLock; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.get('/api/credentials/:rid', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.params.rid]; if (!r) return res.status(404).send('Not found'); const proto = (req.headers['x-forwarded-proto'] || req.protocol).split(',')[0]; res.setHeader('Content-Disposition', `attachment; filename="credentials-${r.id}.txt"`); res.type('text/plain').send(`Router ID: ${r.id}\nSecret: ${r.secret}\n\nwget -qO- "${proto}://${req.get('host')}/api/v1/install?rid=${r.id}" | sh\n`); });
app.post('/api/settings/wifi', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.body.rid]; if (!r) return res.status(404).json({ error: 'Not found' }); if (req.body.ssid24) { r.ssid24 = req.body.ssid24.trim(); r.pendingCommands.push(`SET_SSID_24 ${r.ssid24}`); } if (req.body.ssid5) { r.ssid5 = req.body.ssid5.trim(); r.pendingCommands.push(`SET_SSID_5G ${r.ssid5}`); } saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/settings/tether', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.body.rid]; if (!r) return res.status(404).json({ error: 'Not found' }); r.antiTether = !!req.body.antiTether; r.pendingCommands.push(`ANTI_TETHER ${r.antiTether ? 'ON' : 'OFF'}`); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/settings/reboot-schedule', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.body.rid]; if (!r) return res.status(404).json({ error: 'Not found' }); r.rebootSchedule = req.body.schedule || 'off'; r.pendingCommands.push(`REBOOT_CRON ${r.rebootSchedule}`); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/devices/rename', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.body.rid]; const mac = (req.body.mac || '').toLowerCase(); if (!r || !mac) return res.status(400).json({ error: 'Invalid' }); r.deviceAliases = r.deviceAliases || {}; r.deviceAliases[mac] = (req.body.alias || '').trim(); if (r.devices[mac]) r.devices[mac].name = r.deviceAliases[mac] || r.devices[mac].name; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.get('/api/backup', authRequired, ownerOnly, (req, res) => { const b = { exportedAt: new Date().toISOString(), earnings: req.tenant.earnings, wallet: req.tenant.wallet, theme: req.tenant.theme, payment: req.tenant.payment, packages: req.tenant.packages, promos: req.tenant.promos, vouchers: req.tenant.vouchers, monthlyUsers: req.tenant.monthlyUsers, whitelist: req.tenant.whitelist }; res.setHeader('Content-Disposition', `attachment; filename="hotspot-backup-${req.user.username}.json"`); res.type('application/json').send(JSON.stringify(b, null, 2)); });
app.post('/api/restore', authRequired, ownerOnly, (req, res) => { const d = req.body; if (!d || !Array.isArray(d.vouchers)) return res.status(400).json({ error: 'Invalid' }); if (d.earnings !== undefined) req.tenant.earnings = Number(d.earnings) || 0; if (d.wallet) req.tenant.wallet = d.wallet; if (d.theme) req.tenant.theme = d.theme; if (d.payment) req.tenant.payment = d.payment; if (Array.isArray(d.packages)) req.tenant.packages = d.packages; if (Array.isArray(d.promos)) req.tenant.promos = d.promos; req.tenant.vouchers = d.vouchers; if (Array.isArray(d.monthlyUsers)) req.tenant.monthlyUsers = d.monthlyUsers; if (Array.isArray(d.whitelist)) req.tenant.whitelist = d.whitelist; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });

app.post('/api/vouchers', authRequired, (req, res) => {
  const { customCode = '', count = 1, days = 1, hrs = 0, mins = 0, speedLimit = 'Unlimited', dataLimitMb = 0, price = 15 } = req.body;
  const totalMinutes = Math.max(1, (Number(days) || 0) * 1440 + (Number(hrs) || 0) * 60 + (Number(mins) || 0));
  const qty = customCode.trim() ? 1 : Math.min(Math.max(1, parseInt(count) || 1), 100);
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; const created = [];
  for (let i = 0; i < qty; i++) {
    let code = customCode.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (!code) for (let j = 0; j < 6; j++) code += chars[Math.floor(Math.random() * chars.length)];
    if (req.tenant.vouchers.some(v => v.code === code)) { if (customCode.trim()) return res.status(400).json({ error: 'এই কোডটি ইতিমধ্যে আছে!' }); i--; continue; }
    const validityLabel = (`${Number(days)>0?days+' Day ':''}${Number(hrs)>0?hrs+' Hr ':''}${Number(mins)>0?mins+' Min ':''}`.trim() || '1 Day') + ' Validity';
    const v = { code, price: Number(price) || 0, minutes: totalMinutes, speedLimit: speedLimit || 'Unlimited', dataLimitMb: Number(dataLimitMb) || 0, usedKb: 0, warned80: false, refCount: 0, validityLabel, status: 'unused', createdBy: req.seller || 'owner', createdAt: new Date().toISOString(), usedByMac: null, expiresAt: null };
    req.tenant.vouchers.push(v); created.push(v);
  }
  if (req.seller) { const s = req.tenant.sellers.find(x => x.username === req.seller); if (s) { s.salesCount = (s.salesCount || 0) + created.length; s.salesAmount = (s.salesAmount || 0) + (created.length * (Number(price) || 0)); } }
  saveTenant(req.uid, req.tenant); res.json({ ok: true, created });
});
app.delete('/api/vouchers/:code', authRequired, ownerOnly, (req, res) => { req.tenant.vouchers = req.tenant.vouchers.filter(v => v.code !== req.params.code); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/reset-mac', authRequired, ownerOnly, (req, res) => { const v = req.tenant.vouchers.find(x => x.code.toUpperCase() === (req.body.code || '').trim().toUpperCase()); if (!v) return res.status(404).json({ error: 'ভাউচার পাওয়া যায়নি' }); if (v.usedByMac && req.tenant.routers[req.body.rid]) req.tenant.routers[req.body.rid].pendingCommands.push(`KICK ${v.usedByMac}`); v.usedByMac = null; v.status = 'unused'; v.expiresAt = null; v.usedKb = 0; v.warned80 = false; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/packages', authRequired, ownerOnly, (req, res) => { if (!req.body.name) return res.status(400).json({ error: 'প্যাকেজের নাম দিন' }); req.tenant.packages.push({ id: Date.now(), name: req.body.name, labelBn: req.body.labelBn || req.body.name, speed: req.body.speed || 'Unlimited', dataLimitMb: Number(req.body.dataLimitMb) || 0, price: Number(req.body.price) || 10, minutes: Number(req.body.minutes) || 1440 }); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.put('/api/packages/:id', authRequired, ownerOnly, (req, res) => { const p = req.tenant.packages.find(x => String(x.id) === req.params.id); if (!p) return res.status(404).json({ error: 'Not found' }); if (req.body.price !== undefined) p.price = Number(req.body.price); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/packages/:id', authRequired, ownerOnly, (req, res) => { req.tenant.packages = req.tenant.packages.filter(p => String(p.id) !== req.params.id); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/devices/action', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.body.rid]; const { mac, action } = req.body; if (!r || !['kick', 'trust'].includes(action)) return res.status(400).json({ error: 'Invalid' }); r.pendingCommands.push(action === 'kick' ? `KICK ${mac}` : `TRUST ${mac}`); r.recentCommands.unshift({ cmd: `${action.toUpperCase()} ${mac}`, time: bdTime(), status: 'Queued' }); r.recentCommands = r.recentCommands.slice(0, 8); if (action === 'trust' && !req.tenant.whitelist.some(w => w.mac === mac)) req.tenant.whitelist.push({ mac, note: (r.devices[mac] && r.devices[mac].name) || 'Whitelisted', addedAt: bdDate() }); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/whitelist', authRequired, ownerOnly, (req, res) => { const mac = (req.body.mac || '').trim().toLowerCase(); if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac)) return res.status(400).json({ error: 'সঠিক MAC দিন' }); if (!req.tenant.whitelist.some(w => w.mac === mac)) req.tenant.whitelist.push({ mac, note: req.body.note || 'VIP', addedAt: bdDate() }); if (req.tenant.routers[req.body.rid]) req.tenant.routers[req.body.rid].pendingCommands.push(`TRUST ${mac}`); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/whitelist/:mac', authRequired, ownerOnly, (req, res) => { const mac = req.params.mac.toLowerCase(); req.tenant.whitelist = req.tenant.whitelist.filter(w => w.mac !== mac); Object.values(req.tenant.routers).forEach(r => r.pendingCommands.push(`UNTRUST ${mac}`)); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/remote/command', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.body.rid]; const { command, arg = '' } = req.body; const fullCmd = arg ? `${command} ${arg}` : command; if (!r || !['RESTART_NDS', 'REBOOT', 'UPDATE_AGENT', 'FACTORY_RESET', 'PING_TEST', 'TEST_WAN', 'KICK', 'TRUST'].includes(command)) return res.status(400).json({ error: 'Invalid' }); r.pendingCommands.push(fullCmd); r.recentCommands.unshift({ cmd: fullCmd, time: bdTime(), status: 'Queued' }); r.recentCommands = r.recentCommands.slice(0, 8); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/requests/:id/action', authRequired, ownerOnly, async (req, res) => { const rItem = req.tenant.requests.find(x => String(x.id) === req.params.id); if (!rItem) return res.status(404).json({ error: 'Not found' }); if (req.body.action === 'approve' && rItem.status === 'Pending') { await mintPaidVoucher(req.uid, req.tenant, rItem, rItem.trxId, 'Manual Approved', loadTenant('u_shohel')); } else if (req.body.action === 'reject') { rItem.status = 'Rejected'; saveTenant(req.uid, req.tenant); } res.json({ ok: true }); });
app.post('/api/chat/reply', authRequired, ownerOnly, (req, res) => { if (!req.body.text) return res.status(400).json({ error: 'Empty' }); req.tenant.chat.push({ id: Date.now(), sender: 'Admin', text: req.body.text, time: bdTime() }); req.tenant.chat = req.tenant.chat.slice(-40); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/chat', authRequired, ownerOnly, (req, res) => { req.tenant.chat = []; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });

app.post('/api/wallet/action', authRequired, ownerOnly, async (req, res) => {
  const amt = Number(req.body.amount) || 0; if (amt <= 0) return res.status(400).json({ error: 'সঠিক পরিমাণ দিন' });
  if (req.body.type === 'deposit') { if (!req.user.isAdmin) return res.status(403).json({ error: 'শুধু Admin ব্যালেন্স অ্যাড করতে পারবেন!' }); req.tenant.wallet.balance += amt; req.tenant.wallet.totalDeposit += amt; }
  else {
    if (amt > req.tenant.wallet.balance) return res.status(400).json({ error: 'ব্যালেন্স কম' }); req.tenant.wallet.balance -= amt;
    if (req.uid === 'u_shohel') req.tenant.wallet.totalWithdrawn += amt;
    else { req.tenant.wallet.pendingPayout = (req.tenant.wallet.pendingPayout || 0) + amt; req.tenant.wallet.payouts.unshift({ id: Date.now(), amount: amt, method: req.body.method || req.tenant.payment.bkash || req.tenant.payment.supportPhone, status: 'Pending', time: bdTime(), date: bdDate() }); const ownerT = loadTenant('u_shohel'); if (ownerT) await sendTelegram(ownerT.telegram, `💸 Payout Request from @${req.user.username}!\nAmount: ৳${amt} | To: ${req.body.method || '-'}`); }
  }
  req.tenant.wallet.transactions.unshift({ id: Date.now(), type: req.body.type, amount: amt, time: bdTime() }); saveTenant(req.uid, req.tenant); res.json({ ok: true });
});

app.post('/api/theme', authRequired, ownerOnly, (req, res) => { req.tenant.theme = { ...req.tenant.theme, ...req.body }; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/payment', authRequired, ownerOnly, (req, res) => { const p = { ...req.tenant.payment, ...req.body }; ['apiKey', 'bkashAppSecret', 'bkashPassword', 'paystationPassword'].forEach(k => { if (req.body[k] && String(req.body[k]).includes('•')) p[k] = req.tenant.payment[k]; }); if (p.whatsapp) p.whatsapp = normWa(p.whatsapp); if (req.uid !== 'u_shohel') { delete p.centralPayEnabled; delete p.centralCommissionPct; } req.tenant.payment = p; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/settings', authRequired, ownerOnly, (req, res) => { req.tenant.settings = { ...req.tenant.settings, ...req.body }; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/telegram', authRequired, ownerOnly, async (req, res) => { if (req.body.botToken && !req.body.botToken.includes('•')) req.tenant.telegram.botToken = req.body.botToken.trim(); req.tenant.telegram.chatId = (req.body.chatId || '').trim(); req.tenant.telegram.notifyLogin = true; req.tenant.telegram.notifyRequest = true; saveTenant(req.uid, req.tenant); if (req.body.test) { const tgRes = await sendTelegram(req.tenant.telegram, `✅ ${req.tenant.theme.brandName} Two-Way Bot Active!\nSend /help to see all commands!`); if (!tgRes.ok) return res.status(400).json({ error: 'Telegram Error: ' + tgRes.error }); } res.json({ ok: true }); });
app.post('/api/account', authRequired, ownerOnly, (req, res) => { const idx = loadIndex(); const u = Object.values(idx.users).find(x => x.uid === req.uid); if (u) { if (req.body.name) u.name = req.body.name; if (req.body.email !== undefined) u.email = req.body.email; if (req.body.newPassword && req.body.newPassword.length >= 4) u.passHash = hashPassword(req.body.newPassword); saveIndex(idx); } res.json({ ok: true }); });

// Public Portal
app.get(['/portal', '/p/:rid'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'portal.html')));
app.get('/api/portal/config', (req, res) => {
  const rid = req.query.rid || 'shohel'; const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null; const r = t ? t.routers[rid] : null;
  if (!t) return res.status(404).json({ error: 'Not found' });
  const ownerT = loadTenant('u_shohel'); const useC = !!(t.payment.useCentralPay && ownerT && ownerT.payment.centralPayEnabled); const gp = useC ? ownerT.payment : t.payment;
  const pubPay = { manualEnabled: useC ? (gp.manualEnabled !== false) : (t.payment.manualEnabled !== false), bkash: useC ? gp.bkash : t.payment.bkash, nagad: useC ? gp.nagad : t.payment.nagad, rocket: useC ? gp.rocket : t.payment.rocket, whatsapp: normWa(t.payment.whatsapp || t.payment.supportPhone), supportPhone: t.payment.supportPhone, bkashMerchantReady: !!(gp.bkashEnabled && gp.bkashAppKey && gp.bkashAppSecret && gp.bkashUsername && gp.bkashPassword), paystationReady: !!(gp.paystationEnabled && gp.paystationMerchantId && gp.paystationPassword), autoPayReady: !!(gp.autoEnabled && gp.gatewayUrl && gp.apiKey) };
  res.json({ rid, maintenanceMode: !!(r && r.maintenanceMode), theme: t.theme, happyHourActive: isNightActive(t.theme), uploadedSlots: Object.keys(loadImages(uid)), packages: t.packages, payment: pubPay, chat: t.chat.slice(-20) });
});
app.get('/api/portal/status', (req, res) => { const { rid = 'shohel', code = '' } = req.query; const idx = loadIndex(); const t = idx.routerMap[rid] ? loadTenant(idx.routerMap[rid]) : null; const v = t ? t.vouchers.find(x => x.code.toUpperCase() === code.trim().toUpperCase()) : null; if (!v) return res.status(404).json({ error: 'ভাউচার পাওয়া যায়নি বা মেয়াদ শেষ হয়েছে' }); const remainingMin = (v.status === 'active' && v.expiresAt) ? Math.max(0, Math.ceil((v.expiresAt - Date.now()) / 60000)) : (v.status === 'unused' ? v.minutes : 0); res.json({ status: v.status, remainingMin, usedMb: ((v.usedKb || 0) / 1024).toFixed(1), dataLimitMb: v.dataLimitMb || 0, speedLimit: v.speedLimit, refCount: v.refCount || 0 }); });
app.get('/api/portal/check-promo', (req, res) => { const { rid = 'shohel', code = '' } = req.query; const idx = loadIndex(); const t = idx.routerMap[rid] ? loadTenant(idx.routerMap[rid]) : null; const p = t ? (t.promos || []).find(x => x.code === code.trim().toUpperCase()) : null; if (!p) return res.status(404).json({ error: 'ভুল প্রোমো কোড!' }); res.json({ ok: true, code: p.code, discountPct: p.discountPct }); });

function resolvePayContext(rid, packageId, promoCode) {
  const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null; if (!t) return null;
  const pkg = t.packages.find(p => String(p.id) === String(packageId)) || t.packages[0]; if (!pkg) return null;
  let finalPrice = Number(pkg.price) || 10; const pr = promoCode ? (t.promos || []).find(x => x.code === promoCode.trim().toUpperCase()) : null;
  if (pr) finalPrice = Math.max(1, Math.round(finalPrice * (1 - pr.discountPct / 100)));
  const ownerT = loadTenant('u_shohel'); const isCentral = !!(t.payment.useCentralPay && ownerT && ownerT.payment.centralPayEnabled);
  return { uid, t, pkg, finalPrice, promoUsed: pr ? pr.code : '', isCentral, gp: isCentral ? ownerT.payment : t.payment, ownerT };
}
async function mintPaidVoucher(uid, t, rItem, trxId, methodLabel, ownerT) {
  if (rItem.status === 'Approved' && rItem.voucherCode) return rItem.voucherCode;
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let code = ''; for (let j = 0; j < 6; j++) code += chars[Math.floor(Math.random() * chars.length)];
  t.vouchers.push({ code, price: rItem.price, minutes: rItem.minutes || 1440, speedLimit: rItem.speed || 'Unlimited', dataLimitMb: rItem.dataLimitMb || 0, usedKb: 0, warned80: false, refCount: 0, validityLabel: rItem.pkgName, status: 'unused', createdBy: 'auto-pay', createdAt: new Date().toISOString(), usedByMac: null, expiresAt: null });
  rItem.status = 'Approved'; rItem.voucherCode = code; rItem.trxId = trxId || rItem.trxId;
  addRevenue(t, rItem.price, !!rItem.isCentral, ownerT); saveTenant(uid, t);
  await sendTelegram(t.telegram, `💳 ${methodLabel} Paid!\n৳${rItem.price} | Trx: ${rItem.trxId}\nAuto Voucher: ${code}`);
  return code;
}

app.post('/api/portal/pay-bkash', async (req, res) => { const ctx = resolvePayContext(req.body.rid || 'shohel', req.body.packageId, req.body.promoCode); if (!ctx || !ctx.gp.bkashEnabled || !ctx.gp.bkashAppKey) return res.status(400).json({ error: 'bKash Merchant API সেটআপ করা নেই' }); const { uid, t, pkg, finalPrice, isCentral, gp } = ctx; const reqId = Date.now(); const base = gp.bkashSandbox ? 'https://tokenized.sandbox.pay.bka.sh/v1.2.0-beta' : 'https://tokenized.pay.bka.sh/v1.2.0-beta'; const proto = (req.headers['x-forwarded-proto'] || req.protocol).split(',')[0]; const selfUrl = `${proto}://${req.get('host')}`; const tokRes = await postJson(`${base}/tokenized/checkout/token/grant`, { username: gp.bkashUsername, password: gp.bkashPassword }, { app_key: gp.bkashAppKey, app_secret: gp.bkashAppSecret }); if (!tokRes.id_token) return res.status(400).json({ error: tokRes.statusMessage || 'bKash Token Grant Failed' }); const crRes = await postJson(`${base}/tokenized/checkout/create`, { authorization: tokRes.id_token, 'x-app-key': gp.bkashAppKey }, { mode: '0011', payerReference: req.body.phone || '01700000000', callbackURL: `${selfUrl}/api/portal/bkash-cb?rid=${encodeURIComponent(req.body.rid||'shohel')}&reqId=${reqId}`, amount: String(finalPrice), currency: 'BDT', intent: 'sale', merchantInvoiceNumber: String(reqId) }); if (!crRes.bkashURL) return res.status(400).json({ error: crRes.statusMessage || 'bKash Create Failed' }); t.requests.unshift({ id: reqId, phone: req.body.phone || '-', trxId: crRes.paymentID, pkgName: pkg.name, price: finalPrice, minutes: pkg.minutes, speed: pkg.speed, dataLimitMb: pkg.dataLimitMb || 0, status: 'Pending', voucherCode: null, isCentral, time: bdTime() }); saveTenant(uid, t); res.json({ ok: true, payment_url: crRes.bkashURL }); });
app.get('/api/portal/bkash-cb', async (req, res) => { const { rid = 'shohel', reqId, paymentID, status } = req.query; const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null; const ownerT = loadTenant('u_shohel'); if (!t || status !== 'success' || !paymentID) return res.redirect(`/p/${encodeURIComponent(rid)}`); const rItem = t.requests.find(x => String(x.id) === String(reqId)); if (!rItem) return res.redirect(`/p/${encodeURIComponent(rid)}`); const gp = rItem.isCentral ? ownerT.payment : t.payment; const base = gp.bkashSandbox ? 'https://tokenized.sandbox.pay.bka.sh/v1.2.0-beta' : 'https://tokenized.pay.bka.sh/v1.2.0-beta'; const tokRes = await postJson(`${base}/tokenized/checkout/token/grant`, { username: gp.bkashUsername, password: gp.bkashPassword }, { app_key: gp.bkashAppKey, app_secret: gp.bkashAppSecret }); const exRes = tokRes.id_token ? await postJson(`${base}/tokenized/checkout/execute`, { authorization: tokRes.id_token, 'x-app-key': gp.bkashAppKey }, { paymentID }) : {}; if (exRes.transactionStatus === 'Completed') { const code = await mintPaidVoucher(uid, t, rItem, exRes.trxID || paymentID, 'bKash Merchant', ownerT); return res.redirect(`/p/${encodeURIComponent(rid)}?code=${encodeURIComponent(code)}&paid=1`); } res.redirect(`/p/${encodeURIComponent(rid)}`); });
app.post('/api/portal/pay-paystation', async (req, res) => { const ctx = resolvePayContext(req.body.rid || 'shohel', req.body.packageId, req.body.promoCode); if (!ctx || !ctx.gp.paystationEnabled || !ctx.gp.paystationMerchantId) return res.status(400).json({ error: 'PayStation API সেটআপ করা নেই' }); const { uid, t, pkg, finalPrice, isCentral, gp } = ctx; const reqId = Date.now(); const inv = `AH${reqId}`; const base = gp.paystationSandbox ? 'https://sandbox.paystation.com.bd' : 'https://api.paystation.com.bd'; const proto = (req.headers['x-forwarded-proto'] || req.protocol).split(',')[0]; const selfUrl = `${proto}://${req.get('host')}`; t.requests.unshift({ id: reqId, phone: req.body.phone || '-', trxId: inv, pkgName: pkg.name, price: finalPrice, minutes: pkg.minutes, speed: pkg.speed, dataLimitMb: pkg.dataLimitMb || 0, status: 'Pending', voucherCode: null, isCentral, time: bdTime() }); saveTenant(uid, t); const psRes = await postJson(`${base}/initiate-payment`, {}, { merchantId: gp.paystationMerchantId, password: gp.paystationPassword, invoice_number: inv, currency: 'BDT', payment_amount: finalPrice, pay_with_charge: 0, reference: req.body.rid || 'shohel', cust_name: req.body.phone || 'Customer', cust_phone: req.body.phone || '01700000000', cust_email: 'user@hotspot.local', callback_url: `${selfUrl}/api/portal/paystation-cb?rid=${encodeURIComponent(req.body.rid||'shohel')}&reqId=${reqId}` }); if (psRes && psRes.payment_url) return res.json({ ok: true, payment_url: psRes.payment_url }); res.status(400).json({ error: psRes.message || 'PayStation Error' }); });
app.get('/api/portal/paystation-cb', async (req, res) => { const { rid = 'shohel', reqId, status, invoice_number, trx_id } = req.query; const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null; const ownerT = loadTenant('u_shohel'); const rItem = t ? t.requests.find(x => String(x.id) === String(reqId)) : null; if (!t || !rItem || !invoice_number || status !== 'Successful') return res.redirect(`/p/${encodeURIComponent(rid)}`); const gp = rItem.isCentral ? ownerT.payment : t.payment; const base = gp.paystationSandbox ? 'https://sandbox.paystation.com.bd' : 'https://api.paystation.com.bd'; const vRes = await postJson(`${base}/transaction-status`, { merchantId: gp.paystationMerchantId }, { invoice_number }); if (vRes && vRes.data && vRes.data.trx_status === 'Successful') { const code = await mintPaidVoucher(uid, t, rItem, trx_id || vRes.data.trx_id || invoice_number, 'PayStation', ownerT); return res.redirect(`/p/${encodeURIComponent(rid)}?code=${encodeURIComponent(code)}&paid=1`); } res.redirect(`/p/${encodeURIComponent(rid)}`); });
app.post('/api/portal/pay-auto', async (req, res) => { const ctx = resolvePayContext(req.body.rid || 'shohel', req.body.packageId, req.body.promoCode); if (!ctx || !ctx.gp.autoEnabled || !ctx.gp.gatewayUrl || !ctx.gp.apiKey) return res.status(400).json({ error: 'UddoktaPay সেটআপ করা নেই' }); const { uid, t, pkg, finalPrice, isCentral, gp } = ctx; const reqId = Date.now(); const base = gp.gatewayUrl.replace(/\/+$/, ''); const proto = (req.headers['x-forwarded-proto'] || req.protocol).split(',')[0]; const selfUrl = `${proto}://${req.get('host')}`; t.requests.unshift({ id: reqId, phone: req.body.phone || '-', trxId: 'AUTO-' + reqId, pkgName: pkg.name, price: finalPrice, minutes: pkg.minutes, speed: pkg.speed, dataLimitMb: pkg.dataLimitMb || 0, status: 'Pending', voucherCode: null, isCentral, time: bdTime() }); saveTenant(uid, t); const resp = await postJson(`${base}/api/checkout-v2`, { 'RT-UDDOKTAPAY-API-KEY': gp.apiKey }, { full_name: req.body.phone || 'Customer', email: 'customer@hotspot.local', amount: String(finalPrice), metadata: { rid: req.body.rid || 'shohel', reqId: String(reqId), uid }, redirect_url: `${selfUrl}/api/portal/pay-verify?rid=${encodeURIComponent(req.body.rid||'shohel')}&reqId=${reqId}`, return_type: 'GET', cancel_url: `${selfUrl}/p/${encodeURIComponent(req.body.rid||'shohel')}`, webhook_url: `${selfUrl}/api/portal/pay-webhook?rid=${encodeURIComponent(req.body.rid||'shohel')}&reqId=${reqId}` }); if (resp && resp.status && resp.payment_url) return res.json({ ok: true, payment_url: resp.payment_url }); res.status(400).json({ error: resp.message || 'পেমেন্ট গেটওয়ে এরর!' }); });
async function completeAutoPayment(rid, reqId, invoiceId) { const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null; const ownerT = loadTenant('u_shohel'); const rItem = t ? t.requests.find(x => String(x.id) === String(reqId)) : null; if (!t || !rItem) return null; const gp = rItem.isCentral ? ownerT.payment : t.payment; if (!gp.gatewayUrl || !gp.apiKey) return null; const vRes = await postJson(`${gp.gatewayUrl.replace(/\/+$/, '')}/api/verify-payment`, { 'RT-UDDOKTAPAY-API-KEY': gp.apiKey }, { invoice_id: invoiceId }); if (vRes && vRes.status === 'COMPLETED') return mintPaidVoucher(uid, t, rItem, vRes.transaction_id || invoiceId, 'UddoktaPay', ownerT); return null; }
app.get('/api/portal/pay-verify', async (req, res) => { const { rid = 'shohel', reqId, invoice_id } = req.query; const code = invoice_id ? await completeAutoPayment(rid, reqId, invoice_id) : null; res.redirect(code ? `/p/${encodeURIComponent(rid)}?code=${encodeURIComponent(code)}&paid=1` : `/p/${encodeURIComponent(rid)}`); });
app.post('/api/portal/pay-webhook', async (req, res) => { const { rid = 'shohel', reqId } = req.query; if (req.body.invoice_id) await completeAutoPayment(rid, reqId, req.body.invoice_id); res.json({ ok: true }); });

app.post('/api/portal/login', async (req, res) => {
  const { rid = 'shohel', code = '', refCode = '', fas = '', trial = false } = req.body;
  const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null; const r = t ? t.routers[rid] : null;
  if (!t || !r) return res.status(404).json({ error: 'Router not found' }); if (r.enabled === false) return res.status(403).json({ error: 'এই রাউটারটি সাময়িকভাবে বন্ধ রাখা হয়েছে' });
  let params = {}; if (fas) { try { Buffer.from(fas, 'base64').toString('utf8').split(', ').forEach(p => { const i = p.indexOf('='); if (i > -1) params[p.slice(0, i).trim()] = p.slice(i + 1).trim(); }); } catch { return res.status(400).json({ error: 'Invalid FAS' }); } }
  const mac = (params.clientmac || 'Demo-Device').toLowerCase(); const timeStr = bdTime(); let minutes = 1440, kbps = 0, qkb = 0, bonusNote = '';

  if (trial) {
    if (!t.theme.enableTrial) return res.status(403).json({ error: 'ফ্রি ট্রায়াল বন্ধ আছে' });
    if (mac !== 'demo-device' && t.trialHistory[mac] && (Date.now() - t.trialHistory[mac] < 86400000)) return res.status(403).json({ error: 'আজকের ফ্রি ট্রায়াল শেষ! ২৪ ঘণ্টা পর আবার পাবেন।' });
    minutes = Number(t.theme.trialMinutes) || 5; t.submissions.unshift({ time: timeStr, mac, code: 'TRIAL', status: 'Active' });
    if (mac !== 'demo-device') { t.trialHistory[mac] = Date.now(); t.trialSessions.push({ mac, expiresAt: Date.now() + minutes * 60000 }); }
    r.authCount = (r.authCount || 0) + 1; r.sessionCount = (r.sessionCount || 0) + 1; saveTenant(uid, t);
    await sendTelegram(t.telegram, `🎁 Free Trial Activated [${rid}]\nDuration: ${minutes} min\nMAC: ${mac} | Time: ${timeStr}`);
  } else {
    const wm = wrongMap[mac]; if (wm && wm.until > Date.now()) return res.status(429).json({ error: 'পরপর ৫ বার ভুল কোড দিয়েছেন! ৫ মিনিট পর আবার চেষ্টা করুন।' });
    const v = t.vouchers.find(x => x.code.toUpperCase() === code.trim().toUpperCase());
    const allowRoaming = v && v.status === 'active' && t.theme.enableRoaming && v.usedByMac === mac && (!v.expiresAt || v.expiresAt > Date.now());
    if (!v || (v.status !== 'unused' && !allowRoaming)) {
      const entry = wrongMap[mac] || { cnt: 0, until: 0 }; entry.cnt++; if (entry.cnt >= 5) { entry.until = Date.now() + 300000; entry.cnt = 0; } wrongMap[mac] = entry;
      t.submissions.unshift({ time: timeStr, mac, code: code.toUpperCase() || '-', status: 'Failed' }); saveTenant(uid, t);
      return res.status(400).json({ error: !v ? 'ভুল ভাউচার কোড!' : 'ভাউচারটি ইতিমধ্যে অন্য ফোনে ব্যবহৃত!' });
    }
    delete wrongMap[mac];
    const sp = parseFloat(v.speedLimit); kbps = (!isNaN(sp) && sp > 0) ? Math.round(sp * 1000) : 0;
    if (allowRoaming) {
      minutes = Math.max(1, Math.ceil((v.expiresAt - Date.now()) / 60000)); qkb = v.dataLimitMb > 0 ? Math.max(100, Math.round(v.dataLimitMb * 1024 - (v.usedKb || 0))) : 0; bonusNote = ' (🌐 Roaming Connected!)';
    } else {
      minutes = v.minutes || 1440; qkb = v.dataLimitMb > 0 ? Math.round(v.dataLimitMb * 1024) : 0;
      if (isNightActive(t.theme)) { if (kbps > 0) { kbps = kbps * 2; bonusNote = ' (🌙 Night 2x Speed!)'; } else { minutes = Math.round(minutes * 1.25); bonusNote = ' (🌙 Night +25% Time!)'; } }
      const rc = (refCode || '').trim().toUpperCase();
      if (t.theme.enableReferral !== false && rc && rc !== v.code && v.price > 0) {
        const rv = t.vouchers.find(x => x.code === rc && x.status === 'active');
        if (rv && (rv.refCount || 0) < 5) { const bMin = Math.max(30, Math.round((rv.minutes || 1440) * 0.2)); if (rv.expiresAt) rv.expiresAt += bMin * 60000; if (rv.dataLimitMb > 0) rv.dataLimitMb += 250; rv.refCount = (rv.refCount || 0) + 1; await sendTelegram(t.telegram, `🎁 Referral Bonus [${rid}]!\nReferrer: ${rv.code} got +${bMin}m & +250MB!`); }
      }
      v.status = 'active'; v.usedByMac = mac; v.expiresAt = Date.now() + minutes * 60000; addRevenue(t, v.price);
      t.submissions.unshift({ time: timeStr, mac, code: v.code, status: 'Active' }); r.authCount = (r.authCount || 0) + 1; r.sessionCount = (r.sessionCount || 0) + 1; saveTenant(uid, t);
      await sendTelegram(t.telegram, `⚡ Voucher Activated [${rid}]\nCode: ${v.code} (৳${v.price})${bonusNote}\nValidity: ${v.validityLabel}\nSpeed: ${v.speedLimit} | Limit: ${fmtMb(v.dataLimitMb)}\nMAC: ${mac} | Time: ${timeStr}`);
    }
  }
  const hid = params.hid || params.client_hid;
  if (!hid || !params.gatewayaddress) return res.json({ ok: true, demo: true, message: 'সফল! ইন্টারনেট চালু হয়েছে' + bonusNote });
  const tok = crypto.createHash('sha256').update(hid + FAS_KEY).digest('hex');
  res.json({ ok: true, clientip: params.clientip || '', minutes, kbps, qkb, originurl: params.originurl || 'https://www.google.com', redirectUrl: `http://${params.gatewayaddress}/${params.authdir || 'opennds_auth'}/?tok=${tok}&redir=${encodeURIComponent(params.originurl || 'https://www.google.com')}` });
});

app.post('/api/portal/request', async (req, res) => {
  const { rid = 'shohel', phone, trxId, packageId, promoCode = '' } = req.body;
  const ctx = resolvePayContext(rid, packageId, promoCode); if (!ctx) return res.status(404).json({ error: 'Not found' });
  const { uid, t, pkg, finalPrice, isCentral, gp, ownerT } = ctx; const cleanTrx = (trxId || '').trim().toUpperCase();
  if (!phone || !cleanTrx) return res.status(400).json({ error: 'নম্বর ও TrxID দিন' });
  const reqItem = { id: Date.now(), phone, trxId: cleanTrx, pkgName: pkg.name, price: finalPrice, minutes: pkg.minutes, speed: pkg.speed, dataLimitMb: pkg.dataLimitMb || 0, status: 'Pending', voucherCode: null, isCentral, time: bdTime() };
  t.requests.unshift(reqItem);
  const smsSrc = isCentral ? ownerT : t;
  const smsHit = gp.smsEnabled ? (smsSrc.smsInbox || []).find(s => s.trxId === cleanTrx && s.amount >= finalPrice) : null;
  if (smsHit) { const code = await mintPaidVoucher(uid, t, reqItem, cleanTrx, isCentral ? 'Central SMS Auto' : 'Personal SMS Auto', ownerT); return res.json({ ok: true, autoApproved: true, voucherCode: code, requestId: reqItem.id }); }
  saveTenant(uid, t);
  if (isCentral && ownerT) await sendTelegram(ownerT.telegram, `🏦 Central Manual Req [@${uid}]\n${pkg.name} (৳${finalPrice}) | Ph: ${phone} | Trx: ${cleanTrx}`);
  await sendTelegram(t.telegram, `💳 New Payment Request [${rid}]\nPackage: ${pkg.name} (৳${finalPrice})\nPhone: ${phone}\nTrxID: ${cleanTrx}`, { inline_keyboard: [[{ text: '✅ Approve & Send Voucher', callback_data: 'APP_' + reqItem.id }, { text: '❌ Reject', callback_data: 'REJ_' + reqItem.id }]] });
  res.json({ ok: true, requestId: reqItem.id });
});
app.get('/api/portal/request-status', (req, res) => { const idx = loadIndex(); const t = idx.routerMap[req.query.rid || 'shohel'] ? loadTenant(idx.routerMap[req.query.rid || 'shohel']) : null; const rItem = t ? t.requests.find(x => String(x.id) === String(req.query.id)) : null; if (!rItem) return res.status(404).json({ error: 'Not found' }); res.json({ status: rItem.status, voucherCode: rItem.voucherCode }); });
app.post('/api/portal/chat', async (req, res) => { const { rid = 'shohel', text } = req.body; const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null; if (!t || !text) return res.status(400).json({ error: 'Invalid' }); t.chat.push({ id: Date.now(), sender: 'Customer', text, time: bdTime() }); t.chat = t.chat.slice(-40); saveTenant(uid, t); await sendTelegram(t.telegram, `💬 Portal Chat:\n"${text}"\n\n[#chat:${rid}]`); res.json({ ok: true, chat: t.chat.slice(-20) }); });

// Heartbeat (Fixed download_this_session & upload_this_session + Live Speed!)
app.post('/api/router/heartbeat', async (req, res) => {
  const { rid, rmac = '', pong = 0, ndsOk = 0, healed = '', wanDown = '', wanPing = 0, sigs = '', logs = '', cpu = 0, ramMb = 0, ramTotalMb = 128, romMb = 0, romTotalMb = 16, uptime = '0m', ssid24 = '', ssid5 = '', leases = '', nds = {} } = req.body;
  const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null; const r = t ? t.routers[rid] : null;
  if (!r || r.secret !== req.headers['x-router-secret']) return res.status(403).send('');
  if (rmac) { if (!r.routerMac) r.routerMac = rmac; else if (r.macLock !== false && r.routerMac !== rmac) return res.status(403).send('MAC_LOCKED'); }

  const now = Date.now(); const wasOffline = !r.lastSeen || (now - r.lastSeen > 60000);
  const dtSec = r.lastSeen ? Math.max((now - r.lastSeen) / 1000, 1) : 10;
  r.lastSeen = now; r.online = true; r.offlineAlertSent = false; if (!r.firstSeenAt) r.firstSeenAt = bdTime();
  r.lastIp = (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  r.ndsOk = !!ndsOk; r.cpu = Number(cpu) || 0; r.ramMb = Number(ramMb) || 0; if (Number(ramTotalMb) > 0) r.ramTotalMb = Number(ramTotalMb);
  r.romMb = Number(romMb) || 0; if (Number(romTotalMb) > 0) r.romTotalMb = Number(romTotalMb); r.uptime = uptime;
  if (wanDown) { r.wanDownMbps = wanDown; r.wanTestAt = bdTime(); }
  if (wanPing) r.wanPingMs = Number(wanPing) || 0;
  if (logs) r.recentLogs = logs.split('||').filter(Boolean).slice(-12);
  if (ssid24) r.ssid24 = ssid24; if (ssid5) r.ssid5 = ssid5;
  const ramPct = r.ramTotalMb > 0 ? Math.round((r.ramMb / r.ramTotalMb) * 100) : 0;
  r.health = Math.max(10, 100 - Math.round(r.cpu * 0.5 + ramPct * 0.2));
  if (pong) { r.lastPong = bdTime() + ' (Pong!)'; r.authCount = (r.authCount || 0) + 1; const pCmd = (r.recentCommands || []).find(x => x.cmd === 'PING_TEST' && x.status !== 'Pong!'); if (pCmd) pCmd.status = 'Pong!'; }

  let changed = false; const alerts = [];
  if (healed) alerts.push({ tg: t.telegram, msg: `🏥 Auto-Healed Router [${rid}]:\n${healed} (${bdTime()})` });
  const sigMap = {}; if (typeof sigs === 'string') sigs.split(';').forEach(row => { const [m, dbm] = row.split('|'); if (m && dbm) sigMap[m.toLowerCase()] = dbm; });
  const hostMap = {}; if (typeof leases === 'string') leases.split(';').forEach(row => { const [m, ip, h] = row.split('|'); if (m) hostMap[m.toLowerCase()] = { ip, host: h && h !== '*' ? h : 'Device' }; });
  Object.keys(r.devices).forEach(m => { r.devices[m].online = false; r.devices[m].downKbps = 0; r.devices[m].upKbps = 0; });

  const clients = Array.isArray(nds.clients) ? nds.clients : Object.values(nds.clients || {}); let downSum = 0, upSum = 0, liveDownKbps = 0, liveUpKbps = 0;
  for (const c of clients) {
    if (!c || !c.mac) continue; const mac = c.mac.toLowerCase(); const prev = r.devices[mac] || { downloadedKb: 0, uploadedKb: 0 };
    const dk = Number(c.download_this_session ?? c.downloaded ?? c.down_bytes ?? 0) || 0;
    const uk = Number(c.upload_this_session ?? c.uploaded ?? c.up_bytes ?? 0) || 0;
    const dDelta = dk >= prev.downloadedKb ? dk - prev.downloadedKb : dk;
    const uDelta = uk >= prev.uploadedKb ? uk - prev.uploadedKb : uk;
    downSum += dDelta; upSum += uDelta;
    const directDown = Number(c.down_kbps ?? c.download_session_avg ?? 0) || 0;
    const directUp = Number(c.up_kbps ?? c.upload_session_avg ?? 0) || 0;
    const dKbps = directDown > 0 ? Math.round(directDown) : Math.round((dDelta * 8) / dtSec);
    const uKbps = directUp > 0 ? Math.round(directUp) : Math.round((uDelta * 8) / dtSec);
    if (c.state === 'Authenticated') { liveDownKbps += dKbps; liveUpKbps += uKbps; }
    const activeV = t.vouchers.find(v => v.status === 'active' && v.usedByMac === mac);
    if (activeV) { activeV.usedKb = (activeV.usedKb || 0) + dDelta + uDelta; if (activeV.dataLimitMb > 0 && !activeV.warned80 && activeV.usedKb >= activeV.dataLimitMb * 1024 * 0.8) { activeV.warned80 = true; changed = true; alerts.push({ tg: t.telegram, msg: `⚠️ 80% Data Used [${rid}]\nCode: ${activeV.code}\nUsed: ${(activeV.usedKb/1024).toFixed(1)} MB / ${fmtMb(activeV.dataLimitMb)}` }); } }
    const alias = (r.deviceAliases && r.deviceAliases[mac]) || (r.devices[mac] && r.devices[mac].name) || (hostMap[mac] && hostMap[mac].host) || `User-${mac.slice(-5)}`;
    r.devices[mac] = { mac, ip: c.ip || (hostMap[mac] && hostMap[mac].ip) || '-', name: alias, signal: sigMap[mac] || null, voucherCode: activeV ? activeV.code : '', online: c.state === 'Authenticated', downloadedKb: dk, uploadedKb: uk, downKbps: dKbps, upKbps: uKbps };
  }
  r.totalDownKb += downSum; r.totalUpKb += upSum; r.liveDownMbps = (liveDownKbps / 1024).toFixed(2); r.liveUpMbps = (liveUpKbps / 1024).toFixed(2);
  r.bwHistory = r.bwHistory || []; r.bwHistory.push({ down: Number(r.liveDownMbps), up: Number(r.liveUpMbps) }); if (r.bwHistory.length > 12) r.bwHistory.shift();
  r.recentHeartbeats = r.recentHeartbeats || []; r.recentHeartbeats.unshift({ time: bdTime(), ip: r.lastIp, clients: clients.filter(c => c && c.state === 'Authenticated').length }); r.recentHeartbeats = r.recentHeartbeats.slice(0, 5);

  const cmds = r.pendingCommands.splice(0);
  if (cmds.length) (r.recentCommands || []).forEach(rc => { if (rc.status === 'Queued') rc.status = 'Sent'; });
  if (changed || wasOffline || pong || wanDown || downSum > 0 || upSum > 0 || cmds.length > 0 || (now - (r._lastDbSync || 0) > 60000)) { r._lastDbSync = now; saveTenant(uid, t); }
  res.type('text/plain').send(cmds.join('\n'));

  if (wasOffline) {
    sendTelegram(t.telegram, `🟢 Router ONLINE [${rid}]\nMAC: ${r.routerMac || 'N/A'} | Uptime: ${uptime}`);
    if (uid !== 'u_shohel') { const ownerT = loadTenant('u_shohel'); const buyer = Object.values(idx.users).find(u => u.uid === uid); if (ownerT) sendTelegram(ownerT.telegram, `📡 Buyer Router ONLINE!\nBuyer: ${buyer ? buyer.name + ' (@' + buyer.username + ')' : uid}\nRouter: ${rid}`); }
  }
  alerts.forEach(a => sendTelegram(a.tg, a.msg));
  checkExpiredAll(uid).catch(() => {});
});

async function checkOfflineRouters() {
  const idx = loadIndex(); const now = Date.now(); const ownerT = loadTenant('u_shohel');
  const waTpl = (ownerT && ownerT.settings && ownerT.settings.waOfflineTemplate) || 'প্রিয় {name}, আপনার {router} রাউটারটি অফলাইন দেখাচ্ছে।';
  const waHook = ownerT && ownerT.settings && ownerT.settings.waWebhookUrl;
  for (const u of Object.values(idx.users)) {
    const t = loadTenant(u.uid); if (!t) continue; let ch = ensureToday(t);
    for (const r of Object.values(t.routers || {})) {
      if (r.lastSeen && !r.offlineAlertSent && (now - r.lastSeen > 120000)) {
        r.offlineAlertSent = true; ch = true;
        await sendTelegram(t.telegram, `🔴 Router OFFLINE [${r.id}]!\n২ মিনিটের বেশি সময় ধরে রাউটার অফলাইন`);
        if (u.uid !== 'u_shohel' && ownerT) {
          await sendTelegram(ownerT.telegram, `🔴 Buyer Router OFFLINE!\nBuyer: ${u.name} (@${u.username})\nRouter: ${r.id}`);
          const buyerWa = normWa((t.payment && t.payment.whatsapp) || u.phone || (t.payment && t.payment.supportPhone));
          if (waHook && buyerWa) { const msg = waTpl.replace(/\{name\}/g, u.name).replace(/\{router\}/g, r.name || r.id); postJson(waHook, {}, { phone: buyerWa, message: msg }).catch(() => {}); }
        }
      }
    }
    if (ch) saveTenant(u.uid, t);
  }
}

function buildInstallScript(req, t, r) {
  const rid = r.id; const proto = (req.headers['x-forwarded-proto'] || req.protocol).split(',')[0]; const serverUrl = `${proto}://${req.get('host')}`;
  const brandHtml = (t.theme.brandName || 'AmarHotspot').replace(/[<>"'`&|\\]/g, '').trim() || 'AmarHotspot';
  const brandHost = brandHtml.replace(/[^a-zA-Z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || rid;
  const sleepSec = r.heartbeatSec || 15;
  return `#!/bin/sh
echo "=== Installing ${brandHost} Agent for: ${rid} ==="
if ! command -v opennds >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1 || ! command -v uhttpd >/dev/null 2>&1; then
  if command -v apk >/dev/null 2>&1; then apk update && apk add opennds curl uhttpd ca-bundle; else opkg update && opkg install opennds curl uhttpd ca-bundle; fi
fi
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
  status) CODE=$(echo "$QUERY_STRING" | sed -n 's/.*code=\\([^&]*\\).*/\\1/p'); printf "Content-Type: application/json\\r\\n\\r\\n"; curl -sk "$SERVER/api/portal/status?rid=$RID&code=$CODE" ;;
  check-promo) CODE=$(echo "$QUERY_STRING" | sed -n 's/.*code=\\([^&]*\\).*/\\1/p'); printf "Content-Type: application/json\\r\\n\\r\\n"; curl -sk "$SERVER/api/portal/check-promo?rid=$RID&code=$CODE" ;;
  img) SLOT=$(echo "$QUERY_STRING" | sed -n 's/.*slot=\\([^&]*\\).*/\\1/p'); printf "Content-Type: image/jpeg\\r\\n\\r\\n"; curl -sk "$SERVER/api/portal/img?rid=$RID&slot=$SLOT" ;;
  pay-auto) printf "Content-Type: application/json\\r\\n\\r\\n"; curl -sk -X POST -H "Content-Type: application/json" -d "$BODY" "$SERVER/api/portal/pay-auto" ;;
  pay-bkash) printf "Content-Type: application/json\\r\\n\\r\\n"; curl -sk -X POST -H "Content-Type: application/json" -d "$BODY" "$SERVER/api/portal/pay-bkash" ;;
  pay-paystation) printf "Content-Type: application/json\\r\\n\\r\\n"; curl -sk -X POST -H "Content-Type: application/json" -d "$BODY" "$SERVER/api/portal/pay-paystation" ;;
  login)
    RESP=$(curl -sk -X POST -H "Content-Type: application/json" -d "$BODY" "$SERVER/api/portal/login")
    if echo "$RESP" | grep -q '"ok":true'; then
      CIP=$(echo "$RESP" | sed -n 's/.*"clientip":"\\([^"]*\\)".*/\\1/p'); MINS=$(echo "$RESP" | sed -n 's/.*"minutes":\\([0-9]*\\).*/\\1/p'); KBPS=$(echo "$RESP" | sed -n 's/.*"kbps":\\([0-9]*\\).*/\\1/p'); QKB=$(echo "$RESP" | sed -n 's/.*"qkb":\\([0-9]*\\).*/\\1/p'); ORIG=$(echo "$RESP" | sed -n 's/.*"originurl":"\\([^"]*\\)".*/\\1/p')
      if [ -n "$CIP" ] && [ -n "$MINS" ]; then if ndsctl auth "$CIP" "$MINS" "\${KBPS:-0}" "\${KBPS:-0}" "0" "\${QKB:-0}" >/dev/null 2>&1; then RESP=$(echo "$RESP" | sed "s|\\"redirectUrl\\":\\"[^\\"]*\\"|\\"redirectUrl\\":\\"\${ORIG:-https://www.google.com}\\"|"); fi; fi
    fi
    printf "Content-Type: application/json\\r\\n\\r\\n%s" "$RESP" ;;
  request) printf "Content-Type: application/json\\r\\n\\r\\n"; curl -sk -X POST -H "Content-Type: application/json" -d "$BODY" "$SERVER/api/portal/request" ;;
  request-status) REQID=$(echo "$QUERY_STRING" | sed -n 's/.*id=\\([^&]*\\).*/\\1/p'); printf "Content-Type: application/json\\r\\n\\r\\n"; curl -sk "$SERVER/api/portal/request-status?rid=$RID&id=$REQID" ;;
  chat) printf "Content-Type: application/json\\r\\n\\r\\n"; curl -sk -X POST -H "Content-Type: application/json" -d "$BODY" "$SERVER/api/portal/chat" ;;
  *) printf "Content-Type: text/html; charset=utf-8\\r\\n\\r\\n"; curl -sk "$SERVER/p/$RID" ;;
esac
CGI
chmod +x /www_hotspot/cgi-bin/portal
uci set uhttpd.hotspot=uhttpd; uci delete uhttpd.hotspot.listen_http 2>/dev/null; uci add_list uhttpd.hotspot.listen_http='0.0.0.0:2080'; uci set uhttpd.hotspot.home='/www_hotspot'; uci set uhttpd.hotspot.cgi_prefix='/cgi-bin'; uci set uhttpd.hotspot.script_timeout='30'; uci set uhttpd.hotspot.rfc1918_filter='0'; uci commit uhttpd && /etc/init.d/uhttpd restart
uci set firewall.@defaults[0].flow_offloading='0' 2>/dev/null; uci set firewall.@defaults[0].flow_offloading_hw='0' 2>/dev/null; uci commit firewall 2>/dev/null && /etc/init.d/firewall reload >/dev/null 2>&1
uci set opennds.@opennds[0].enabled='1'; uci set opennds.@opennds[0].auto_run='1'; uci set opennds.@opennds[0].gatewayinterface='br-lan'; uci set opennds.@opennds[0].gatewayfqdn='disable'; uci set opennds.@opennds[0].login_option_enabled='0'; uci set opennds.@opennds[0].checkinterval='20'; uci set opennds.@opennds[0].gatewayname='${brandHost}'; uci set opennds.@opennds[0].fasport='2080'; uci set opennds.@opennds[0].faspath='/cgi-bin/portal'; uci set opennds.@opennds[0].fas_secure_enabled='1'; uci set opennds.@opennds[0].faskey='${FAS_KEY}'; uci set opennds.@opennds[0].sessiontimeout='43200'; uci delete opennds.@opennds[0].fasremotefqdn 2>/dev/null; uci delete opennds.@opennds[0].fasremoteip 2>/dev/null
uci show opennds | grep -q "allow tcp port 2080" || uci add_list opennds.@opennds[0].users_to_router='allow tcp port 2080'
uci commit opennds && /etc/init.d/opennds restart
uci set system.@system[0].hostname='${brandHost}'; uci set system.@system[0].zonename='Asia/Dhaka'; uci set system.@system[0].timezone='<+06>-6'; uci set system.ntp.enabled='1' 2>/dev/null; uci commit system && /etc/init.d/system reload >/dev/null 2>&1
TDIR="/usr/share/ucode/luci/template/themes/bootstrap"; [ ! -d "$TDIR" ] && TDIR="/usr/lib/lua/luci/view/themes/bootstrap"
[ -d /root/luci-backup/bootstrap ] && cp -rf /root/luci-backup/bootstrap/* "$TDIR"/ 2>/dev/null
CSS="/www/luci-static/bootstrap/cascade.css"
if [ -f "$CSS" ] && ! grep -q "AH_CUSTOM_THEME" "$CSS"; then
  cat << 'TCSS' >> "$CSS"
/* AH_CUSTOM_THEME */
header, .navbar { background: linear-gradient(135deg, #0F172A, #0F766E) !important; border: none !important; }
header .brand, header a, .navbar a { color: #fff !important; font-weight: 800 !important; }
.cbi-button-apply, .cbi-button-save, .cbi-button-positive, .btn.primary { background: linear-gradient(135deg, #0F766E, #0284C7) !important; color: #fff !important; border: none !important; }
TCSS
fi
rm -rf /tmp/luci-indexcache /tmp/luci-modulecache 2>/dev/null
sed -i '/hotspot-agent.sh/d' /etc/rc.local 2>/dev/null
killall hotspot-agent.sh 2>/dev/null
cat << 'EOF' > /usr/bin/hotspot-agent.sh
#!/bin/sh
SERVER="${serverUrl}"
RID="${rid}"
SECRET="${r.secret}"
PONG=0
while true; do
  HEALED=""
  if ! pgrep -x opennds >/dev/null 2>&1; then /etc/init.d/opennds restart >/dev/null 2>&1; HEALED="openNDS restarted"; fi
  MEMPCT=$(awk '/MemTotal/{t=$2} /MemAvailable/{a=$2} /MemFree/{f=$2} END{avail=(a>0?a:f); if(t>0) printf "%.0f", (t-avail)*100/t; else print 0}' /proc/meminfo)
  if [ "$MEMPCT" -ge 90 ]; then sync && echo 1 > /proc/sys/vm/drop_caches 2>/dev/null; HEALED="\${HEALED:+\$HEALED, }RAM cleared (\${MEMPCT}%)"; fi
  RMAC=$(cat /sys/class/net/br-lan/address 2>/dev/null | tr 'A-Z' 'a-z')
  L1=$(awk '/^cpu /{print $2+$4, $2+$4+$5; exit}' /proc/stat); sleep 1; L2=$(awk '/^cpu /{print $2+$4, $2+$4+$5; exit}' /proc/stat)
  CPU=$(awk -v a="\${L1% *}" -v b="\${L1#* }" -v c="\${L2% *}" -v d="\${L2#* }" 'BEGIN{if(d-b>0) printf "%.0f", (c-a)*100/(d-b); else print 0}')
  RAM=$(awk '/MemTotal/{t=$2} /MemAvailable/{a=$2} /MemFree/{f=$2} END{avail=(a>0?a:f); printf "%.0f", (t-avail)/1024}' /proc/meminfo)
  RAMT=$(awk '/MemTotal/{printf "%.0f", $2/1024}' /proc/meminfo)
  ROMU=$(df -m /overlay 2>/dev/null | awk 'NR==2{print $3}'); [ -z "$ROMU" ] && ROMU=$(df -m / 2>/dev/null | awk 'NR==2{print $3}'); [ -z "$ROMU" ] && ROMU=0
  ROMT=$(df -m /overlay 2>/dev/null | awk 'NR==2{print $2}'); [ -z "$ROMT" ] && ROMT=$(df -m / 2>/dev/null | awk 'NR==2{print $2}'); [ -z "$ROMT" ] && ROMT=16
  UPTIME=$(awk '{h=int($1/3600); m=int(($1%3600)/60); printf "%dh %dm", h, m}' /proc/uptime)
  ISPPING=$(ping -c1 -W2 1.1.1.1 2>/dev/null | sed -n 's/.*time=\\([0-9.]*\\).*/\\1/p' | awk '{printf "%d", $1}'); [ -z "$ISPPING" ] && ISPPING=0
  WANDN=""; [ -f /tmp/ah_wan ] && { WANDN=$(cat /tmp/ah_wan); rm -f /tmp/ah_wan; }
  SIGS=$(for i in $(iwinfo 2>/dev/null | awk '/ESSID/{print $1}'); do iwinfo "$i" assoclist 2>/dev/null | awk 'length($1)==17 && $1 ~ /:/ {printf "%s|%s;", tolower($1), $2}'; done)
  LOGS=$(logread -e opennds -e amarhotspot 2>/dev/null | tail -n 8 | tr -cd 'a-zA-Z0-9 .:_-\\n' | tr '\\n' '|' | sed 's/|/||/g')
  S24=$(uci get wireless.@wifi-iface[0].ssid 2>/dev/null | tr -cd 'a-zA-Z0-9 ._-')
  S5=$(uci get wireless.@wifi-iface[1].ssid 2>/dev/null | tr -cd 'a-zA-Z0-9 ._-')
  LEASES=$(awk '{printf "%s|%s|%s;", $2, $3, $4}' /tmp/dhcp.leases 2>/dev/null | tr -cd 'a-zA-Z0-9.:|;_-')
  NDS=$(ndsctl json 2>/dev/null | sed 's/^[[:space:]]*//' | tr -d '\\n\\r')
  NDSOK=0; case "$NDS" in \\{*) NDSOK=1 ;; *) NDS='{}'; pgrep -x opennds >/dev/null 2>&1 && ndsctl status >/dev/null 2>&1 && NDSOK=1 ;; esac
  PAYLOAD="{\\"rid\\":\\"$RID\\",\\"rmac\\":\\"$RMAC\\",\\"pong\\":$PONG,\\"ndsOk\\":$NDSOK,\\"healed\\":\\"$HEALED\\",\\"wanDown\\":\\"$WANDN\\",\\"wanPing\\":$ISPPING,\\"sigs\\":\\"$SIGS\\",\\"logs\\":\\"$LOGS\\",\\"cpu\\":$CPU,\\"ramMb\\":$RAM,\\"ramTotalMb\\":$RAMT,\\"romMb\\":$ROMU,\\"romTotalMb\\":$ROMT,\\"uptime\\":\\"$UPTIME\\",\\"ssid24\\":\\"$S24\\",\\"ssid5\\":\\"$S5\\",\\"leases\\":\\"$LEASES\\",\\"nds\\":$NDS}"
  PONG=0
  CMDS=$(curl -sk -m 8 -X POST -H "Content-Type: application/json" -H "x-router-secret: $SECRET" -d "$PAYLOAD" "$SERVER/api/router/heartbeat")
  if [ -n "$CMDS" ]; then
    logger -t amarhotspot "cmds: $CMDS"
    echo "$CMDS" | while IFS= read -r line; do
      cmd=\${line%% *}; arg=\${line#* }
      case "$cmd" in
        PING_TEST) touch /tmp/ah_pong ;;
        TEST_WAN) (SPD=$(curl -4 -sk -m 7 -o /dev/null -w '%{speed_download}' "https://speed.cloudflare.com/__down?bytes=500000" 2>/dev/null); [ -z "$SPD" ] || [ "$SPD" = "0.000" ] && SPD=$(curl -4 -sk -m 7 -o /dev/null -w '%{speed_download}' "https://proof.ovh.net/files/1Mb.dat" 2>/dev/null); awk -v s="$SPD" 'BEGIN{printf "%.2f", (s*8)/1000000}' > /tmp/ah_wan) & ;;
        KICK) ndsctl deauth "$arg" >/dev/null 2>&1 ;;
        TRUST) ndsctl trust "$arg" >/dev/null 2>&1 ;;
        UNTRUST) ndsctl untrust "$arg" >/dev/null 2>&1 ;;
        RESTART_NDS) /etc/init.d/opennds restart >/dev/null 2>&1 ;;
        SET_SSID_24) uci set wireless.@wifi-iface[0].ssid="$arg" && uci commit wireless && wifi reload >/dev/null 2>&1 ;;
        SET_SSID_5G) uci set wireless.@wifi-iface[1].ssid="$arg" && uci commit wireless && wifi reload >/dev/null 2>&1 ;;
        ANTI_TETHER)
          if command -v fw4 >/dev/null 2>&1; then
            mkdir -p /usr/share/nftables.d/chain-pre/mangle_postrouting
            if [ "$arg" = "ON" ]; then echo 'oifname "br-lan" ip ttl set 1' > /usr/share/nftables.d/chain-pre/mangle_postrouting/01-anti-tether.nft; else rm -f /usr/share/nftables.d/chain-pre/mangle_postrouting/01-anti-tether.nft; fi
            fw4 reload >/dev/null 2>&1
          elif command -v iptables >/dev/null 2>&1; then
            iptables -t mangle -D POSTROUTING -o br-lan -j TTL --ttl-set 1 2>/dev/null
            [ "$arg" = "ON" ] && iptables -t mangle -A POSTROUTING -o br-lan -j TTL --ttl-set 1 2>/dev/null
          fi ;;
        REBOOT_CRON) touch /etc/crontabs/root; sed -i '/#HOTSPOT_REBOOT/d' /etc/crontabs/root; [ "$arg" != "off" ] && echo "0 $arg * * * reboot #HOTSPOT_REBOOT" >> /etc/crontabs/root; /etc/init.d/cron restart >/dev/null 2>&1 ;;
        SAFE_DNS) MODE=\${arg%%|*}; DOMS=\${arg#*|} ; uci delete dhcp.@dnsmasq[0].server 2>/dev/null; uci delete dhcp.@dnsmasq[0].address 2>/dev/null; if [ "$MODE" = "ON" ]; then uci set dhcp.@dnsmasq[0].noresolv='1'; uci add_list dhcp.@dnsmasq[0].server='1.1.1.3'; uci add_list dhcp.@dnsmasq[0].server='1.0.0.3'; else uci set dhcp.@dnsmasq[0].noresolv='0'; fi; for d in $(echo "$DOMS" | tr ',' ' '); do [ -n "$d" ] && uci add_list dhcp.@dnsmasq[0].address="/$d/0.0.0.0"; done; uci commit dhcp && /etc/init.d/dnsmasq restart >/dev/null 2>&1 ;;
        WALLED_GARDEN) uci delete opennds.@opennds[0].walledgarden_fqdn_list 2>/dev/null; for d in $(echo "$arg" | tr ',' ' '); do [ -n "$d" ] && uci add_list opennds.@opennds[0].walledgarden_fqdn_list="$d"; done; uci commit opennds && /etc/init.d/opennds restart >/dev/null 2>&1 ;;
        REBOOT) reboot ;;
        FACTORY_RESET) firstboot -y && reboot ;;
        UPDATE_AGENT) wget -qO- "$SERVER/api/v1/install?rid=$RID" | sh & exit 0 ;;
      esac
    done
  fi
  [ -f /tmp/ah_pong ] && { PONG=1; rm -f /tmp/ah_pong; }
  sleep ${sleepSec}
done
EOF
chmod +x /usr/bin/hotspot-agent.sh
cat << 'INIT' > /etc/init.d/amarhotspot
#!/bin/sh /etc/rc.common
START=99
USE_PROCD=1
start_service() { procd_open_instance; procd_set_param command /bin/sh /usr/bin/hotspot-agent.sh; procd_set_param respawn 3600 5 0; procd_close_instance; }
INIT
chmod +x /etc/init.d/amarhotspot && /etc/init.d/amarhotspot enable && /etc/init.d/amarhotspot restart
echo "=== ${brandHost} Ready! ==="`;
}

app.get('/r/:tok', (req, res) => { const idx = loadIndex(); const tk = idx.installTokens[req.params.tok]; if (!tk || Date.now() > tk.exp) return res.status(404).send('echo "Error: 15-min Install Token expired or already used!"'); const t = loadTenant(tk.uid); const r = t ? t.routers[tk.rid] : null; if (!r) return res.status(404).send('echo "Error: Router not found."'); delete idx.installTokens[req.params.tok]; saveIndex(idx); res.type('text/plain').send(buildInstallScript(req, t, r)); });
app.get('/api/v1/install', (req, res) => { const rid = (req.query.rid || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, ''); const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null; const r = t ? t.routers[rid] : null; if (!r) return res.status(404).send('echo "Error: Router ID not found."'); res.type('text/plain').send(buildInstallScript(req, t, r)); });

initStorage().then(() => {
  setInterval(() => { checkExpiredAll().catch(() => {}); checkOfflineRouters().catch(() => {}); }, 30000);
  (async function tgLoop() { await pollTelegramBots(); setTimeout(tgLoop, 4000); })();
  app.listen(PORT, () => console.log(`AmarHotspot SaaS running on port ${PORT}`));
});
