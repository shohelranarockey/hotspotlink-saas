const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const { MongoClient } = require('mongodb');

process.on('uncaughtException', err => console.error('UNCAUGHT:', err && err.message ? err.message : err));
process.on('unhandledRejection', err => console.error('UNHANDLED:', err && err.message ? err.message : err));

const app = express();
const PORT = process.env.PORT || 3000;
const AUTH_SECRET = process.env.AUTH_SECRET || 'hotspot_commercial_secret_2026';
const FAS_KEY = process.env.FAS_KEY || 'my_secret_fas_key_123';
const MONGO_URI = process.env.MONGO_URI || '';
const ENV_GEMINI_KEY = process.env.GEMINI_API_KEY || '';

const DATA_DIR = path.join(__dirname, 'data');
const TENANTS_DIR = path.join(DATA_DIR, 'tenants');
const INDEX_FILE = path.join(DATA_DIR, 'index.json');
fs.mkdirSync(TENANTS_DIR, { recursive: true });

app.use(express.json({ limit: '3mb' }));
app.use(express.urlencoded({ extended: true }));
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,x-router-secret');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

let storeCol = null, indexCache = null;
const tenantCache = {}, imgCache = {}, wrongMap = {}, tgPollState = {};

const bdTime = () => new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Dhaka', hour: '2-digit', minute: '2-digit' });
const bdDate = () => new Date().toLocaleDateString('en-GB', { timeZone: 'Asia/Dhaka' });
const bdMonth = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' }).slice(0, 7);
const bdHour = () => Number(new Date().toLocaleString('en-US', { timeZone: 'Asia/Dhaka', hour: 'numeric', hour12: false })) % 24;
const fmtMb = mb => mb > 0 ? (mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : mb + ' MB') : 'Unlimited';
function fmtAgo(ts, now) { if (!ts) return 'Never'; const m = Math.floor((now - ts) / 60000); if (m < 1) return 'Just now'; if (m < 60) return m + 'm ago'; const h = Math.floor(m / 60); if (h < 24) return h + 'h ago'; return Math.floor(h / 24) + 'd ago'; }
function b64Enc(s) { return Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, ''); }
function b64Dec(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Buffer.from(s, 'base64').toString('utf8'); }

function isNightActive(theme) {
  if (!theme || !theme.nightBonus) return false;
  const hr = bdHour(), s = Number(theme.nightStart ?? 0), e = Number(theme.nightEnd ?? 7);
  return s <= e ? (hr >= s && hr < e) : (hr >= s || hr < e);
}
function hashPassword(pass) { const salt = crypto.randomBytes(16).toString('hex'); return `${salt}:${crypto.scryptSync(String(pass), salt, 64).toString('hex')}`; }
function verifyPassword(pass, stored) { const p = (stored || '').split(':'); if (p.length !== 2) return false; return crypto.timingSafeEqual(Buffer.from(p[1], 'hex'), Buffer.from(crypto.scryptSync(String(pass), p[0], 64).toString('hex'), 'hex')); }
function signToken(obj) { const payload = b64Enc(JSON.stringify({ ...obj, exp: Date.now() + 7 * 86400000 })); const sig = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, ''); return `${payload}.${sig}`; }
function verifyToken(token) { if (!token || !token.includes('.')) return null; const [payload, sig] = token.split('.'); const exp = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, ''); if (sig !== exp) return null; try { const d = JSON.parse(b64Dec(payload)); if (typeof d === 'string') return { uid: d }; return d.exp > Date.now() ? d : null; } catch { return null; } }

function postJson(urlStr, headers, bodyObj, timeoutMs = 10000) {
  return new Promise(resolve => {
    try {
      const u = new URL(urlStr); const mod = u.protocol === 'https:' ? https : http; const body = JSON.stringify(bodyObj);
      const req = mod.request({ hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, method: 'POST', timeout: timeoutMs, headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers } }, resp => {
        let raw = ''; resp.on('data', c => raw += c); resp.on('end', () => { try { resolve(JSON.parse(raw)); } catch { resolve({ status: false, message: 'Invalid JSON' }); } });
      });
      req.on('timeout', () => { req.destroy(); resolve({ status: false, message: 'Timeout' }); });
      req.on('error', e => resolve({ status: false, message: e.message })); req.write(body); req.end();
    } catch (e) { resolve({ status: false, message: e.message }); }
  });
}

async function generateAiReply(apiKey, systemPrompt, historyMsgs, userText, fallbackFn) {
  const key = String(apiKey || '').trim();
  if (key) {
    const models = ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-flash'];
    const contents = (historyMsgs || []).slice(-6).map(m => ({ role: (m.sender === 'Owner' || m.sender === 'Admin') ? 'model' : 'user', parts: [{ text: String(m.text || '').replace(/^🤖\s*/, '') }] }));
    if (!contents.length || contents[contents.length - 1].role !== 'user') contents.push({ role: 'user', parts: [{ text: userText }] });
    for (const mdl of models) {
      const r = await postJson(`https://generativelanguage.googleapis.com/v1beta/models/${mdl}:generateContent`, { 'x-goog-api-key': key }, { systemInstruction: { parts: [{ text: systemPrompt }] }, contents, generationConfig: { temperature: 0.7, maxOutputTokens: 220 } }, 6500);
      const out = r && r.candidates && r.candidates[0] && r.candidates[0].content && r.candidates[0].content.parts && r.candidates[0].content.parts[0] && r.candidates[0].content.parts[0].text;
      if (out && out.trim()) return out.trim();
    }
  }
  return fallbackFn(userText);
}

function pickBuyerSmartReply(text, defaultMsg, ownerWa) {
  const q = String(text || '').toLowerCase();
  const waNote = ownerWa ? ` প্রয়োজনে WhatsApp (${ownerWa})-এও নক দিতে পারেন।` : '';
  if (/সালাম|assalam|hello|hi|হ্যালো|হাই|কেমন আছেন|kmn/i.test(q)) return `ওয়ালাইকুম আসসালাম! জি আলহামদুলিল্লাহ ভালো আছি। বলুন, রাউটার সেটআপ, ভাউচার বা পেমেন্ট নিয়ে কীভাবে সাহায্য করতে পারি?`;
  if (/পাসওয়ার্ড|পাসওয়ার্ড|password|pass|ভুলে|রিসেট|reset|লগইন|login/i.test(q)) return `পাসওয়ার্ড রিসেট করতে চাইলে আপনার সঠিক Username আর রেজিস্টার করা মোবাইল নম্বরটি এখানে লিখে দিন—খুব দ্রুত নতুন পাসওয়ার্ড সেট করে দেওয়া হবে।${waNote}`;
  if (/কোন রাউটার|router.*model|রাউটার কিনব|openwrt.*router|কোনটা ভালো/i.test(q)) return `OpenWrt সাপোর্টেড কমপক্ষে ১৬MB Flash ও ৬৪MB+ RAM যুক্ত রাউটার (যেমন TP-Link Archer C6/C20/WR841N v13+, Xiaomi 4A Gigabit, Mi Router 4C ইত্যাদি) সবচেয়ে ভালো চলে।`;
  if (/রাউটার|সেটআপ|কমান্ড|setup|guide|গাইড|কানেক্ট|install|link|টোকেন|token|ssh|termius/i.test(q)) return `রাউটার সেটআপ একদম সহজ! ড্যাশবোর্ডের উপরের "📖 গাইড" বাটনে ক্লিক করে ধাপগুলো দেখুন। তারপর "Link Router" থেকে 🔐 "ইনস্টল কমান্ড" তৈরি করে কপি করে রাউটারের SSH (Termius)-এ চালালেই ১৫ সেকেন্ডে অনলাইন হবে।`;
  if (/অফলাইন|offline|চলছে না|নেট নাই|red|লাল|বন্ধ হয়ে|disconnect/i.test(q)) return `রাউটার অফলাইন দেখালে চেক করুন: (১) রাউটারের নীল WAN পোর্টে ISP নেট ঠিক আছে কিনা, (২) Link Router-এ MAC Lock-এর পাশে "Reset" চেপে দেখুন, (৩) openNDS চালু আছে কিনা।`;
  if (/প্যাকেজ|ভাউচার|voucher|প্রিন্ট|print|qr|কিউআর|মেয়াদ|কার্ড/i.test(q)) return `নিচের ডানের "🎛️ Modules" -> "Vouchers & QR" থেকে ১ ক্লিকেই সিঙ্গেল বা ১০০টি পর্যন্ত ভাউচার বানাতে ও রঙিন QR কার্ড প্রিন্ট করতে পারবেন।`;
  if (/পোর্টাল|portal|ছবি|ব্যানার|লোগো|কালার|থিম|white.*label/i.test(q)) return `নিচের ডানের "🎛️ Modules" -> "White Label UI" থেকে নিজের ব্র্যান্ডের নাম, নোটিশ, ৪টি কাস্টম ব্যানার ছবি, Night 2x বোনাস ও ফ্রি ট্রায়াল সব বদলাতে পারবেন।`;
  if (/পেমেন্ট|বিকাশ|নগদ|bkash|nagad|paystation|uddoktapay|sms|অটো.*পে|কমিশন|৫০০|500|লাইফটাইম/i.test(q)) return `আপনি "🎛️ Modules" -> "Pay & SMS" থেকে আপনার নিজের পেমেন্ট গেটওয়ে/SMS বসাতে পারেন। আর প্ল্যাটফর্মের ৫০০ টাকা লাইফটাইম ফি বা কমিশন পেমেন্ট ড্যাশবোর্ডের পেমেন্ট কার্ড থেকেই দিতে পারবেন।${waNote}`;
  if (/withdraw|উইথড্র|টাকা তুল|payout|ওয়ালেট|wallet/i.test(q)) return `Central Auto Payment থেকে আপনার Wallet-এ টাকা জমা হলে "Wallet & Plan" থেকে bKash/Nagad নম্বর দিয়ে Withdraw রিকোয়েস্ট পাঠাতে পারবেন।`;
  if (/সেলার|দোকানদার|seller|reseller|রিসেলার/i.test(q)) return `"🎛️ Modules" -> "Sub-Sellers" থেকে দোকানদারদের জন্য আলাদা Username ও Password বানিয়ে দিতে পারবেন।`;
  if (/ধন্যবাদ|thanks|thank|ok|আচ্ছা|ঠিক আছে/i.test(q)) return `আপনাকেও অসংখ্য ধন্যবাদ! যেকোনো প্রয়োজনে নির্দ্বিধায় মেসেজ করবেন।`;
  return (defaultMsg || 'ধন্যবাদ! আপনার মেসেজটি পেয়েছি। বিষয়টি একটু বিস্তারিত লিখলে এখনই সাহায্য করতে পারব, আর অ্যাডমিনও শীঘ্রই উত্তর দেবেন।') + waNote;
}

function pickPortalSmartReply(text, t) {
  const q = String(text || '').toLowerCase();
  const brand = (t.theme && t.theme.brandName) || 'আমাদের Wi-Fi';
  const p = t.payment || {};
  const pkgsTxt = (t.packages || []).slice(0, 4).map(x => `${x.name} (৳${x.price})`).join(', ');
  const nums = [p.bkash ? `bKash: ${p.bkash}` : '', p.nagad ? `Nagad: ${p.nagad}` : '', p.rocket ? `Rocket: ${p.rocket}` : ''].filter(Boolean).join(', ');
  const sup = p.supportPhone ? ` জরুরি প্রয়োজনে কল করুন: ${p.supportPhone}` : '';
  if (/সালাম|hello|hi|হ্যালো|হাই|কেমন/i.test(q)) return `ওয়ালাইকুম আসসালাম! ${brand}-এ স্বাগতম। ভাউচার, প্যাকেজ বা পেমেন্ট বিষয়ে কিছু জানতে চাইলে লিখুন।`;
  if (/দাম|প্যাকেজ|price|package|কত টাকা|লিস্ট|অফার/i.test(q)) return `${brand}-এর প্যাকেজসমূহ: ${pkgsTxt || 'পোর্টালে তালিকা দেখুন'}। পছন্দের প্যাকেজের "🛒 কিনুন" বাটনে চাপলেই কিনতে পারবেন!`;
  if (/পেমেন্ট|বিকাশ|নগদ|রকেট|bkash|nagad|trx|টাকা পাঠ|কিনব/i.test(q)) return `প্যাকেজ কিনতে "🛒 কিনুন" বাটনে চাপুন। ${nums ? `ম্যানুয়াল নম্বর— ${nums}।` : ''} পেমেন্ট করে TrxID বসালেই দ্রুত ভাউচার চালু হবে!${sup}`;
  if (/কোড|ভাউচার|কাজ.*না|connect|কানেক্ট|ভুল|error|মেয়াদ|স্ট্যাটাস/i.test(q)) return `ভাউচার কোডের মেয়াদ ও ডেটা জানতে "📊 স্ট্যাটাস" বাটনে কোড দিয়ে চেক করুন। নতুন কোড হলে ঠিকভাবে বড় হাতের অক্ষরে লিখে "→ সংযোগ" চাপুন।${sup}`;
  if (/ফ্রি|ট্রায়াল|trial|free/i.test(q)) return `"🎁 ফ্রি ওয়াইফাই" কার্ডে ট্যাপ করলেই প্রতিদিন ১ বার ফ্রি ট্রায়াল চালাতে পারবেন!`;
  if (/স্পিড|স্লো|slow|speed|নেট নাই|বন্ধ/i.test(q)) return `নেট ধীরগতির মনে হলে Wi-Fi একবার অফ করে অন করুন বা অ্যাডমিনের সাথে যোগাযোগ করুন।${sup}`;
  if (/ধন্যবাদ|thanks|ok|আচ্ছা/i.test(q)) return `ধন্যবাদ! ${brand}-এর সাথে থাকার জন্য কৃতজ্ঞতা।`;
  return `ধন্যবাদ! আপনার মেসেজটি ${brand} অ্যাডমিনের কাছে পৌঁছেছে, কিছুক্ষণের মধ্যেই উত্তর পাবেন।${sup}`;
}

function createRouterObj(rid, name, location = 'Bangladesh', heartbeatSec = 15, adminPass = 'N/A') {
  return {
    id: rid, name: name || `Router ${rid}`, location, heartbeatSec: Math.max(5, Math.min(120, Number(heartbeatSec) || 15)),
    enabled: true, maintenanceMode: false, netPaused: false, adminPass, secret: crypto.randomBytes(12).toString('hex'),
    routerMac: '', macLock: true, online: false, lastSeen: 0, offlineAlertSent: false, firstSeenAt: '', lastIp: '', lastPong: '',
    uptime: '0h 0m', cpu: 0, ramMb: 0, ramTotalMb: 0, romFree: '', flashPct: 0, health: 0, ndsOk: false, authCount: 0, sessionCount: 0,
    model: 'OpenWrt Router', fwVersion: '-', arch: '-', kernel: '-',
    wanProto: 'dhcp', wanIp: '-', wanGw: '-', wanDns: '-', wanLink: 'UP', wanDownMbps: '0.00', wanPingMs: 0,
    lanIp: '192.168.1.1', lanMask: '255.255.255.0', portsInfo: '',
    dhcpEnabled: true, dhcpStart: 100, dhcpLimit: 150, dhcpLease: '12h', staticLeases: [], dhcpLeasesList: [],
    portForwards: [], wanPingAllow: true,
    safeDns: false, blockedDomains: [], walledGarden: [], blockedMacs: [], macFilterMode: 'deny',
    ssid24: 'Hotspot_2.4G', ssid5: 'Hotspot_5G', wifi24On: true, wifi5On: true, wifi24Ch: 'auto', w24Enc: 'none', w5Enc: 'none',
    guestOn: false, guestSsid: 'Guest_WiFi', guestPass: '12345678', routerMode: 'router', ledsOn: true,
    antiTether: false, rebootSchedule: 'off',
    totalDownKb: 0, totalUpKb: 0, wanTotalDownKb: 0, wanTotalUpKb: 0, liveDownMbps: '0.00', liveUpMbps: '0.00',
    bwHistory: Array(12).fill({ down: 0, up: 0, t: '' }), recentHeartbeats: [], recentCommands: [], recentLogs: [],
    shellOutput: '', wifiScanList: '', agentVersion: 'v15.0.0', devices: {}, deviceAliases: {}, pendingCommands: []
  };
}

function defaultSaasConfig() {
  return {
    activationEnabled: false,
    activationFee: 500,
    requireAfterRouterOnline: true,
    commissionEnabled: false,
    freeVouchersLimit: 100,
    commissionPct: 5,
    dueLimit: 100,
    minVoucherPriceAfterFree: 5
  };
}

function createDefaultTenant(uid, firstRid, brandName = 'Hotspot Link') {
  return {
    uid, earnings: 0, todayRev: 0, yesterdayRev: 0, todayDate: bdDate(), monthRev: 0, monthKey: bdMonth(),
    lastUserOnline: 0, lastAppOnlineAt: '', welcomeSent: false, broadcastNotice: null,
    buyerAutoReply: { enabled: true, geminiKey: '', text: 'ধন্যবাদ! আপনার মেসেজটি পেয়েছি, অনুগ্রহ করে একটু অপেক্ষা করুন—অ্যাডমিন শীঘ্রই উত্তর দেবেন।' },
    saasConfig: defaultSaasConfig(),
    saasBilling: { lifetimePaid: false, lifetimePaidAt: '', vouchersCreatedTotal: 0, commissionDue: 0, commissionPaidTotal: 0, customFreeLimit: null, customPct: null, exemptCommission: false, payments: [] },
    billing: { planName: 'Starter', monthlyFee: 200, paidUntil: '', notes: '', invoices: [] },
    wallet: { balance: 0, paystationEarning: 0, centralGross: 0, centralFeePaid: 0, totalDeposit: 0, totalWithdrawn: 0, pendingPayout: 0, transactions: [], payouts: [] },
    theme: {
      brandName, accent: 'teal', heroTitle: 'বিকাশ পেমেন্ট করলেই হবে অটো প্যাকেজ এক্টিভ',
      promoTitle: 'SUPERFAST WI-FI ZONE', voucherFooter: 'স্ক্যান বা কোড দিয়ে কানেক্ট করুন',
      noticeText: 'সুপারফাস্ট ওয়াই-ফাই জোনে স্বাগতম! যেকোনো প্যাকেজে পাচ্ছেন হাই-স্পিড ইন্টারনেট।',
      customLinks: [{ id: 1, title: 'স্পিড টেস্ট (Fast)', url: 'https://fast.com', icon: '🚀' }],
      highlights: [{ id: 1, text: '২৪/৭ নিরবচ্ছিন্ন সুপারফাস্ট ইন্টারনেট' }, { id: 2, text: 'গেমিং ও 4K ভিডিও স্ট্রিমিং সাপোর্ট' }],
      enableTrial: true, trialMinutes: 5, enableReferral: true, enableRoaming: false, nightBonus: false, nightStart: 0, nightEnd: 7,
      showVoucherBox: true, showPackages: true, showChat: true, portalAutoReply: true
    },
    payment: {
      manualEnabled: true, bkash: '01700-000000', nagad: '01800-000000', rocket: '01900-000000', whatsapp: '8801700000000', supportPhone: '01700-000000',
      smsEnabled: true, smsForwardTg: true, smsKey: crypto.randomBytes(8).toString('hex'),
      bkashEnabled: false, bkashSandbox: true, bkashAppKey: '', bkashAppSecret: '', bkashUsername: '', bkashPassword: '',
      paystationEnabled: false, paystationSandbox: true, paystationMerchantId: '', paystationPassword: '',
      autoEnabled: false, gatewayUrl: '', apiKey: '',
      useCentralPay: false, centralPayEnabled: false, centralCommissionPct: 3
    },
    telegram: { botToken: '', chatId: '', notifyLogin: true, notifyRequest: true },
    settings: { gatewayName: brandName },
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

function getBuyerBillingState(t, ownerT, isAdminUser) {
  const cfg = (ownerT && ownerT.saasConfig) || defaultSaasConfig();
  const sb = t.saasBilling || {};
  const hasRouterOnline = Object.values(t.routers || {}).some(r => r.online || r.firstSeenAt || (r.lastSeen && r.lastSeen > 0));
  const freeLimit = sb.customFreeLimit !== null && sb.customFreeLimit !== undefined ? Number(sb.customFreeLimit) : Number(cfg.freeVouchersLimit ?? 100);
  const pct = sb.exemptCommission ? 0 : (sb.customPct !== null && sb.customPct !== undefined ? Number(sb.customPct) : Number(cfg.commissionPct ?? 5));
  const createdTotal = Number(sb.vouchersCreatedTotal) || 0;
  const due = Math.round((Number(sb.commissionDue) || 0) * 100) / 100;
  const dueLimit = Number(cfg.dueLimit ?? 100);
  const actFee = Number(cfg.activationFee ?? 500);
  const needsActivation = !isAdminUser && !!cfg.activationEnabled && !sb.lifetimePaid && (!cfg.requireAfterRouterOnline || hasRouterOnline);
  const inCommissionZone = !isAdminUser && !!cfg.commissionEnabled && !sb.exemptCommission && pct > 0 && createdTotal >= freeLimit;
  const needsCommissionPay = inCommissionZone && (due >= dueLimit && due > 0);
  const ownerPay = (ownerT && ownerT.payment) || {};
  const pendingPay = (sb.payments || []).some(p => p.status === 'Pending');
  return {
    isAdmin: !!isAdminUser,
    lifetimePaid: !!sb.lifetimePaid,
    activationEnabled: !!cfg.activationEnabled,
    activationFee: actFee,
    requireAfterRouterOnline: !!cfg.requireAfterRouterOnline,
    hasRouterOnline,
    needsActivation,
    commissionEnabled: !!cfg.commissionEnabled && !sb.exemptCommission,
    freeVouchersLimit: freeLimit,
    vouchersCreatedTotal: createdTotal,
    freeRemaining: Math.max(0, freeLimit - createdTotal),
    commissionPct: pct,
    inCommissionZone,
    commissionDue: due,
    commissionPaidTotal: Number(sb.commissionPaidTotal) || 0,
    dueLimit,
    minVoucherPriceAfterFree: Number(cfg.minVoucherPriceAfterFree ?? 5),
    needsCommissionPay,
    pendingPay,
    payments: (sb.payments || []).slice(0, 12),
    payOptions: {
      bkash: ownerPay.bkash || '', nagad: ownerPay.nagad || '', rocket: ownerPay.rocket || '',
      whatsapp: ownerPay.whatsapp || '', supportPhone: ownerPay.supportPhone || '',
      bkashReady: !!(ownerPay.bkashEnabled && ownerPay.bkashAppKey && ownerPay.bkashAppSecret && ownerPay.bkashUsername && ownerPay.bkashPassword),
      paystationReady: !!(ownerPay.paystationEnabled && ownerPay.paystationMerchantId && ownerPay.paystationPassword),
      autoReady: !!(ownerPay.autoEnabled && ownerPay.gatewayUrl && ownerPay.apiKey)
    }
  };
}

function rotateStats(t, autoSave = false) {
  let changed = false; const d = bdDate(); const m = bdMonth();
  if (t.todayDate && t.todayDate !== d) { t.yesterdayRev = t.todayRev || 0; t.todayRev = 0; t.todayDate = d; changed = true; }
  else if (!t.todayDate) { t.todayDate = d; t.todayRev = t.todayRev || 0; changed = true; }
  if (t.monthKey && t.monthKey !== m) { t.monthRev = 0; t.monthKey = m; changed = true; }
  else if (!t.monthKey) { t.monthKey = m; t.monthRev = t.monthRev || 0; changed = true; }
  if (changed && autoSave && t.uid) saveTenant(t.uid, t);
  return changed;
}

function addRevenue(t, amt, isCentral = false, ownerT = null) {
  const n = Number(amt) || 0; rotateStats(t, false);
  t.earnings = (t.earnings || 0) + n; t.todayRev = (t.todayRev || 0) + n; t.monthRev = (t.monthRev || 0) + n;
  if (isCentral && ownerT) {
    if (t.uid === 'u_shohel') {
      t.wallet.balance = (t.wallet.balance || 0) + n; t.wallet.paystationEarning = (t.wallet.paystationEarning || 0) + n; t.wallet.centralGross = (t.wallet.centralGross || 0) + n;
    } else {
      const pct = Number(ownerT.payment.centralCommissionPct) || 0; const fee = Math.round((n * pct) / 100); const net = Math.max(0, n - fee);
      t.wallet.centralGross = (t.wallet.centralGross || 0) + n; t.wallet.centralFeePaid = (t.wallet.centralFeePaid || 0) + fee;
      t.wallet.balance = (t.wallet.balance || 0) + net; t.wallet.paystationEarning = (t.wallet.paystationEarning || 0) + net;
      t.wallet.transactions.unshift({ id: Date.now(), type: `Central (+৳${net})`, amount: net, time: bdTime() }); t.wallet.transactions = t.wallet.transactions.slice(0, 40);
      rotateStats(ownerT, false);
      ownerT.wallet.balance = (ownerT.wallet.balance || 0) + fee; ownerT.earnings = (ownerT.earnings || 0) + fee; ownerT.todayRev = (ownerT.todayRev || 0) + fee; ownerT.monthRev = (ownerT.monthRev || 0) + fee;
      ownerT.wallet.transactions.unshift({ id: Date.now(), type: `Fee (${t.theme.brandName})`, amount: fee, time: bdTime() }); ownerT.wallet.transactions = ownerT.wallet.transactions.slice(0, 40);
      saveTenant('u_shohel', ownerT);
    }
  }
}

function loadImages(uid) { if (imgCache[uid]) return imgCache[uid]; const file = path.join(DATA_DIR, `imgs_${uid}.json`); if (!storeCol && fs.existsSync(file)) { imgCache[uid] = JSON.parse(fs.readFileSync(file, 'utf8')); return imgCache[uid]; } imgCache[uid] = {}; return imgCache[uid]; }
function saveImages(uid, imgs) { imgCache[uid] = imgs; if (storeCol) storeCol.replaceOne({ _id: 'imgs_' + uid }, { _id: 'imgs_' + uid, ...imgs }, { upsert: true }).catch(e => console.error('saveImages err:', e.message)); else fs.writeFileSync(path.join(DATA_DIR, `imgs_${uid}.json`), JSON.stringify(imgs)); }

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
    if (!sh.routers['shohel']) { sh.routers['shohel'] = createRouterObj('shohel', 'Hotspot Link'); idx.routerMap['shohel'] = 'u_shohel'; saveIndex(idx); fixed = true; }
    if (sh.portalImages && Object.keys(sh.portalImages).length) { saveImages('u_shohel', { ...loadImages('u_shohel'), ...sh.portalImages }); delete sh.portalImages; fixed = true; }
    if (fixed) saveTenant('u_shohel', sh);
  }
}

function saveTenant(uid, data) { if (!uid || !data) return; if (data.uid && data.uid !== uid) { console.error('BLOCKED CROSS-TENANT WRITE:', uid, data.uid); return; } data.uid = uid; tenantCache[uid] = data; if (storeCol) storeCol.replaceOne({ _id: uid }, { _id: uid, ...data }, { upsert: true }).catch(e => console.error('saveTenant err:', e.message)); else fs.writeFileSync(path.join(TENANTS_DIR, `${uid}.json`), JSON.stringify(data, null, 2)); }
function loadTenant(uid) {
  let d = tenantCache[uid]; if (!d) { const file = path.join(TENANTS_DIR, `${uid}.json`); if (!fs.existsSync(file)) return null; d = JSON.parse(fs.readFileSync(file, 'utf8')); tenantCache[uid] = d; }
  d.uid = uid; d.trialSessions = d.trialSessions || []; d.trialHistory = d.trialHistory || {}; d.monthlyUsers = d.monthlyUsers || [];
  d.promos = d.promos || []; d.smsInbox = d.smsInbox || []; d.adminMessages = d.adminMessages || []; d.sellers = d.sellers || [];
  d.buyerAutoReply = d.buyerAutoReply || { enabled: true, geminiKey: '', text: 'ধন্যবাদ! আপনার মেসেজটি পেয়েছি, অনুগ্রহ করে একটু অপেক্ষা করুন—অ্যাডমিন শীঘ্রই উত্তর দেবেন।' };
  d.saasConfig = { ...defaultSaasConfig(), ...(d.saasConfig || {}) };
  if (!d.saasBilling) d.saasBilling = { lifetimePaid: false, lifetimePaidAt: '', vouchersCreatedTotal: (d.vouchers || []).length, commissionDue: 0, commissionPaidTotal: 0, customFreeLimit: null, customPct: null, exemptCommission: false, payments: [] };
  d.saasBilling.payments = d.saasBilling.payments || [];
  if (d.saasBilling.vouchersCreatedTotal === undefined) d.saasBilling.vouchersCreatedTotal = (d.vouchers || []).length;
  d.wallet = d.wallet || { balance: 0, paystationEarning: 0, centralGross: 0, centralFeePaid: 0, totalDeposit: 0, totalWithdrawn: 0, pendingPayout: 0, transactions: [], payouts: [] };
  d.wallet.payouts = d.wallet.payouts || []; d.payment = d.payment || {}; if (d.payment.manualEnabled === undefined) d.payment.manualEnabled = true;
  if (d.payment.smsForwardTg === undefined) d.payment.smsForwardTg = true;
  if (!d.payment.smsKey) d.payment.smsKey = crypto.randomBytes(8).toString('hex');
  d.billing = d.billing || { planName: 'Starter', monthlyFee: 200, paidUntil: '', notes: '', invoices: [] };
  d.theme.customLinks = d.theme.customLinks || []; d.theme.highlights = d.theme.highlights || [];
  if (d.theme.portalAutoReply === undefined) d.theme.portalAutoReply = true;
  if (d.portalImages && Object.keys(d.portalImages).length) { saveImages(uid, { ...loadImages(uid), ...d.portalImages }); delete d.portalImages; }
  Object.values(d.routers || {}).forEach(r => { r.blockedMacs = r.blockedMacs || []; r.staticLeases = r.staticLeases || []; r.dhcpLeasesList = r.dhcpLeasesList || []; r.portForwards = r.portForwards || []; });
  return d;
}
function loadIndex() {
  if (indexCache) { indexCache.sellerMap = indexCache.sellerMap || {}; indexCache.trashUsers = indexCache.trashUsers || {}; indexCache.installTokens = indexCache.installTokens || {}; return indexCache; }
  if (!storeCol && fs.existsSync(INDEX_FILE)) { indexCache = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8')); indexCache.sellerMap = indexCache.sellerMap || {}; indexCache.trashUsers = indexCache.trashUsers || {}; indexCache.installTokens = indexCache.installTokens || {}; return indexCache; }
  const uid = 'u_shohel';
  indexCache = { users: { shohel: { uid, username: 'shohel', name: 'Shohel (Owner)', email: 'admin@hotspot.local', passHash: hashPassword('123456'), isAdmin: true, active: true, createdAt: bdDate() } }, routerMap: { shohel: uid }, sellerMap: {}, trashUsers: {}, installTokens: {} };
  saveIndex(indexCache); saveTenant(uid, createDefaultTenant(uid, 'shohel', 'Hotspot Link')); return indexCache;
}
function saveIndex(idx) { indexCache = idx; if (storeCol) return storeCol.replaceOne({ _id: 'index' }, { _id: 'index', ...idx }, { upsert: true }).catch(e => console.error('saveIndex err:', e.message)); fs.writeFileSync(INDEX_FILE, JSON.stringify(idx, null, 2)); return Promise.resolve(); }

function tgApi(botToken, method, payload) {
  return new Promise(resolve => {
    try {
      const tok = String(botToken || '').trim();
      if (!tok || !/^[0-9]+:[A-Za-z0-9_-]+$/.test(tok)) return resolve({ ok: false, description: 'Invalid Bot Token format' });
      const body = JSON.stringify(payload);
      const req = https.request({ hostname: 'api.telegram.org', path: `/bot${tok}/${method}`, method: 'POST', timeout: 8000, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, resp => {
        let raw = ''; resp.on('data', c => raw += c); resp.on('end', () => { try { resolve(JSON.parse(raw)); } catch { resolve({ ok: false, description: 'Invalid JSON' }); } });
      });
      req.on('timeout', () => { req.destroy(); resolve({ ok: false, description: 'Timeout' }); });
      req.on('error', e => resolve({ ok: false, description: e.message })); req.write(body); req.end();
    } catch (e) { resolve({ ok: false, description: e.message }); }
  });
}

async function sendTelegram(tg, text, replyMarkup = null) {
  try {
    if (!tg || !tg.botToken || !tg.chatId) return { ok: false, error: 'Bot Token বা Chat ID ফাঁকা!' };
    const body = { chat_id: String(tg.chatId).trim(), text };
    if (replyMarkup) body.reply_markup = replyMarkup;
    const r = await tgApi(tg.botToken, 'sendMessage', body);
    return { ok: !!r.ok, error: r.description || '' };
  } catch (e) { return { ok: false, error: e.message }; }
}

function tgMainKeyboard(isOwner) {
  const rows = [[{ text: '📊 স্ট্যাটাস' }, { text: '📡 রাউটার' }, { text: '👥 ইউজার' }], [{ text: '🏠 মাসিক' }, { text: '🔔 পেন্ডিং' }, { text: '🎟️ ভাউচার' }], [{ text: '🛡️ Whitelist' }, { text: '🔍 আনইউজড' }]];
  if (isOwner) rows.push([{ text: '👑 বায়ারস' }, { text: '💸 পেআউট' }]);
  return { keyboard: rows, resize_keyboard: true };
}

async function handleTelegramCommand(uid, t, chatId, text) {
  try {
    const token = t.telegram.botToken; const cmd = text.trim(); const isOwner = uid === 'u_shohel';
    rotateStats(t, true);
    const send = (txt, kb) => tgApi(token, 'sendMessage', { chat_id: chatId, text: txt, ...(kb ? { reply_markup: kb } : {}) });
    if (cmd === '/start' || cmd === '/menu' || cmd === 'মেনু') {
      await send(`🤖 ${t.theme.brandName} Telegram Control\n\n/status — আজকের, গতকালের ও মোট আয়\n/routers — রাউটার কন্ট্রোল (Ping/WAN/Reboot)\n/users — অনলাইন কাস্টমার (Kick/Trust)\n/monthly — মাসিক হোম ইউজার রিনিউ\n/pending — পেন্ডিং পেমেন্ট রিকোয়েস্ট\n/voucher 15 1d — দ্রুত ভাউচার\n/unused — অব্যবহৃত ভাউচার লিস্ট\n/find <কোড/MAC> — স্ট্যাটাস খোঁজা\n/kick <MAC> — ইউজার কিক\n/ttl on|off — হটস্পট শেয়ারিং লক\n/whitelist aa:bb:cc:11:22:33${isOwner ? '\n/buyers — সব বায়ার কন্ট্রোল\n/payouts — বায়ার Withdraw\n/broadcast বার্তা — সবাইকে নোটিশ' : ''}`, tgMainKeyboard(isOwner));
    } else if (cmd === '/status' || cmd === '📊 স্ট্যাটাস') {
      const rList = Object.values(t.routers || {}); const now = Date.now();
      const onR = rList.filter(r => now - r.lastSeen < Math.max(90000, (r.heartbeatSec || 15) * 4000)).length;
      const onCust = rList.reduce((s, r) => s + Object.values(r.devices || {}).filter(d => d.online).length, 0);
      await send(`📊 ${t.theme.brandName} Live Status\n\n💰 আজকের বিক্রি: ৳${t.todayRev || 0}\n📆 গতকালের বিক্রি: ৳${t.yesterdayRev || 0}\n🗓️ এই মাসে: ৳${t.monthRev || 0} | মোট: ৳${t.earnings || 0}\n💼 Central Wallet: ৳${(t.wallet.balance || 0).toFixed(0)}\n📡 রাউটার অনলাইন: ${onR}/${rList.length}\n👥 লাইভ WiFi ইউজার: ${onCust}\n🎟️ অব্যবহৃত ভাউচার: ${t.vouchers.filter(v => v.status === 'unused').length}`);
    } else if (cmd === '/routers' || cmd === '📡 রাউটার') {
      const now = Date.now();
      for (const r of Object.values(t.routers || {})) {
        const on = now - r.lastSeen < Math.max(90000, (r.heartbeatSec || 15) * 4000);
        await send(`📡 ${r.name} (${r.id})\nস্ট্যাটাস: ${on ? '🟢 ONLINE' : '🔴 OFFLINE'}\nCPU: ${r.cpu}% | RAM: ${r.ramMb}MB | ROM: ${r.romFree || '-'}\nWAN: ${r.wanDownMbps || '0'} Mbps | Ping: ${r.wanPingMs || 0}ms`, { inline_keyboard: [[{ text: '📡 Ping', callback_data: `rc:${r.id}:PING_TEST` }, { text: '⚡ Test WAN', callback_data: `rc:${r.id}:TEST_WAN` }], [{ text: '↻ Restart Portal', callback_data: `rc:${r.id}:RESTART_NDS` }, { text: '🔌 Reboot', callback_data: `rc:${r.id}:REBOOT` }]] });
      }
    } else if (cmd === '/users' || cmd === '👥 ইউজার') {
      let cnt = 0;
      for (const r of Object.values(t.routers || {})) {
        for (const d of Object.values(r.devices || {}).filter(x => x.online).slice(0, 10)) {
          cnt++; await send(`📱 ${d.name} (${r.id})\nMAC: ${d.mac} | IP: ${d.ip}\n${d.voucherCode ? 'Code: ' + d.voucherCode + '\n' : ''}↓ ${d.downKbps||0} Kbps ↑ ${d.upKbps||0} Kbps`, { inline_keyboard: [[{ text: '🚫 Kick', callback_data: `da:${r.id}:kick:${d.mac}` }, { text: '🛡️ Whitelist', callback_data: `da:${r.id}:trust:${d.mac}` }]] });
        }
      }
      if (!cnt) await send('এই মুহূর্তে কোনো কাস্টমার অনলাইনে নেই।');
    } else if (cmd === '/monthly' || cmd === '🏠 মাসিক') {
      if (!t.monthlyUsers.length) return await send('কোনো মাসিক কাস্টমার নেই।');
      const now = Date.now();
      for (const m of t.monthlyUsers.slice(0, 10)) {
        const dLeft = m.active && m.expiresAt ? Math.max(0, Math.ceil((m.expiresAt - now) / 86400000)) : 0;
        await send(`🏠 ${m.name} (${m.phone})\nMAC: ${m.mac}\n৳${m.price} • ${m.active ? dLeft + ' দিন বাকি' : 'মেয়াদ শেষ'}`, { inline_keyboard: [[{ text: `↻ Renew 30d (৳${m.price})`, callback_data: `mr:${m.id}` }]] });
      }
    } else if ((cmd === '/buyers' || cmd === '👑 বায়ারস') && isOwner) {
      const idx = loadIndex(); const now = Date.now();
      for (const u of Object.values(idx.users).filter(x => !x.isAdmin).slice(0, 15)) {
        const bt = loadTenant(u.uid); if (!bt) continue; rotateStats(bt, true);
        const rList = Object.values(bt.routers || {}); const onR = rList.filter(r => now - r.lastSeen < Math.max(90000, (r.heartbeatSec || 15) * 4000)).length;
        const onD = rList.reduce((s, r) => s + Object.values(r.devices || {}).filter(d => d.online).length, 0);
        await send(`👤 ${u.name} (@${u.username})\n📞 ${u.phone || '-'} | RID: ${rList.map(r=>r.id).join(', ')}\n${onR>0?'🟢 Router ON':'🔴 Router OFF'} | 🌐 ${bt.lastAppOnlineAt || '-'}\n👥 ${onD} Live | Today: ৳${bt.todayRev||0}\nStatus: ${u.active!==false?'✅ Active':'⏸ Suspended'}`, { inline_keyboard: [[{ text: u.active!==false?'⏸ Suspend':'▶ Activate', callback_data: `bu:${u.uid}:toggle` }, { text: '🔓 Unlock MAC', callback_data: `bu:${u.uid}:unlock` }]] });
      }
    } else if (cmd === '/payouts' || cmd === '💸 পেআউট') {
      if (!isOwner) return await send('শুধু Platform Owner ব্যবহার করতে পারবেন।');
      let cnt = 0;
      for (const u of Object.values(loadIndex().users)) {
        const bt = loadTenant(u.uid); if (!bt) continue;
        for (const p of (bt.wallet.payouts || []).filter(x => x.status === 'Pending')) {
          cnt++; await send(`💸 Withdraw Request\nBuyer: ${u.name} (@${u.username})\nAmount: ৳${p.amount}\nTo: ${p.method}\nDate: ${p.date} ${p.time}`, { inline_keyboard: [[{ text: '✅ Mark Paid', callback_data: `po:${u.uid}:${p.id}:paid` }, { text: '❌ Reject', callback_data: `po:${u.uid}:${p.id}:reject` }]] });
        }
      }
      if (!cnt) await send('কোনো পেন্ডিং Withdraw রিকোয়েস্ট নেই।');
    } else if (cmd === '/pending' || cmd === '🔔 পেন্ডিং') {
      let cnt = 0;
      for (const rq of t.requests.filter(r => r.status === 'Pending' && !r.isCentral).slice(0, 8)) {
        cnt++; await send(`🔔 Pending #${rq.id}\n${rq.pkgName} (৳${rq.price})\nPhone: ${rq.phone} | Trx: ${rq.trxId}`, { inline_keyboard: [[{ text: '✅ Approve', callback_data: `rq:${rq.id}:approve` }, { text: '❌ Reject', callback_data: `rq:${rq.id}:reject` }]] });
      }
      if (isOwner) {
        for (const bu of Object.values(loadIndex().users)) {
          const bt = loadTenant(bu.uid); if (!bt) continue;
          for (const cr of bt.requests.filter(r => r.status === 'Pending' && r.isCentral).slice(0, 10)) {
            cnt++; await send(`🏦 Central Pending [@${bu.username}]\n${cr.pkgName} (৳${cr.price})\nPhone: ${cr.phone} | Trx: ${cr.trxId}`, { inline_keyboard: [[{ text: '✅ Approve Central', callback_data: `cr:${bu.uid}:${cr.id}:approve` }, { text: '❌ Reject', callback_data: `cr:${bu.uid}:${cr.id}:reject` }]] });
          }
          for (const sp of (bt.saasBilling.payments || []).filter(p => p.status === 'Pending').slice(0, 6)) {
            cnt++; await send(`💼 Buyer SaaS Fee [@${bu.username}]\nType: ${sp.type === 'activation' ? 'Lifetime Fee' : 'Commission'}\nAmount: ৳${sp.amount} | Trx: ${sp.trxId}`, { inline_keyboard: [[{ text: '✅ Approve Fee', callback_data: `sp:${bu.uid}:${sp.id}:approve` }, { text: '❌ Reject', callback_data: `sp:${bu.uid}:${sp.id}:reject` }]] });
          }
        }
      }
      if (!cnt) await send('কোনো পেন্ডিং রিকোয়েস্ট নেই।');
    } else if (cmd === '/unused' || cmd === '🔍 আনইউজড') {
      const un = t.vouchers.filter(v => v.status === 'unused').slice(-15).reverse();
      await send(un.length ? `🎟️ অব্যবহৃত ভাউচার (${un.length}টি):\n\n` + un.map(v => `• ${v.code} — ৳${v.price} (${v.validityLabel})`).join('\n') : 'কোনো অব্যবহৃত ভাউচার নেই।');
    } else if (cmd.startsWith('/find ')) {
      const q = cmd.slice(6).trim().toUpperCase();
      const v = t.vouchers.find(x => x.code === q || (x.usedByMac && x.usedByMac.toUpperCase() === q));
      if (v) {
        const rem = (v.status === 'active' && v.expiresAt) ? Math.max(0, Math.ceil((v.expiresAt - Date.now()) / 60000)) + 'm left' : v.status;
        await send(`🔍 Voucher: ${v.code}\nPrice: ৳${v.price} | Status: ${rem}\nUsed: ${((v.usedKb||0)/1024).toFixed(1)} MB / ${fmtMb(v.dataLimitMb)}\nMAC: ${v.usedByMac || '-'}`);
      } else await send('কোনো ভাউচার বা MAC পাওয়া যায়নি।');
    } else if (cmd.startsWith('/kick ')) {
      const mac = cmd.slice(6).trim().toLowerCase();
      Object.values(t.routers).forEach(r => r.pendingCommands.push(`KICK ${mac}`)); saveTenant(uid, t);
      await send(`🚫 Kick কমান্ড পাঠানো হয়েছে: ${mac}`);
    } else if (cmd.startsWith('/ttl ')) {
      const on = cmd.slice(5).trim().toLowerCase() === 'on';
      Object.values(t.routers).forEach(r => { r.antiTether = on; r.pendingCommands.push(`ANTI_TETHER ${on ? 'ON' : 'OFF'}`); }); saveTenant(uid, t);
      await send(`🛡️ Anti-Tethering (TTL=1): ${on ? 'ON ✅' : 'OFF ❌'}`);
    } else if (cmd.startsWith('/voucher') || cmd === '🎟️ ভাউচার') {
      const parts = cmd.split(/\s+/); const price = Number(parts[1]) || 15; const dur = (parts[2] || '1d').toLowerCase();
      let mins = 1440, vLab = '1 Day Validity';
      if (dur.endsWith('h')) { mins = (parseInt(dur) || 1) * 60; vLab = `${parseInt(dur) || 1} Hr Validity`; }
      else if (dur.endsWith('m')) { mins = parseInt(dur) || 30; vLab = `${mins} Min Validity`; }
      else if (dur.endsWith('d')) { mins = (parseInt(dur) || 1) * 1440; vLab = `${parseInt(dur) || 1} Day Validity`; }
      const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let code = ''; for (let j = 0; j < 6; j++) code += chars[Math.floor(Math.random() * chars.length)];
      t.vouchers.push({ code, price, minutes: mins, speedLimit: 'Unlimited', dataLimitMb: 0, usedKb: 0, warned80: false, refCount: 0, validityLabel: vLab, status: 'unused', createdBy: 'telegram', createdAt: new Date().toISOString(), usedByMac: null, expiresAt: null });
      saveTenant(uid, t); await send(`🎟️ নতুন ভাউচার তৈরি হয়েছে!\n\nCode: ${code}\nPrice: ৳${price}\nValidity: ${vLab}`);
    } else if (cmd.startsWith('/whitelist')) {
      const mac = (cmd.split(/\s+/)[1] || '').trim().toLowerCase();
      if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac)) return await send('সঠিক MAC দিন: /whitelist aa:bb:cc:11:22:33');
      if (!t.whitelist.some(w => w.mac === mac)) t.whitelist.push({ mac, note: 'Telegram VIP', addedAt: bdDate() });
      Object.values(t.routers).forEach(r => r.pendingCommands.push(`TRUST ${mac}`)); saveTenant(uid, t); await send(`🛡️ Whitelisted: ${mac}`);
    } else if (cmd.startsWith('/unwhitelist')) {
      const mac = (cmd.split(/\s+/)[1] || '').trim().toLowerCase(); t.whitelist = t.whitelist.filter(w => w.mac !== mac);
      Object.values(t.routers).forEach(r => { r.pendingCommands.push(`UNTRUST ${mac}`); r.pendingCommands.push(`KICK ${mac}`); }); saveTenant(uid, t); await send(`❌ Removed: ${mac}`);
    } else if (cmd === '🛡️ Whitelist') {
      await send(`🛡️ Whitelist (${t.whitelist.length}টি):\n${t.whitelist.map(w => `• ${w.mac} (${w.note})`).join('\n') || 'খালি'}\n\nযোগ করতে: /whitelist aa:bb:cc:11:22:33`);
    } else if (cmd.startsWith('/broadcast ') && isOwner) {
      const bTxt = cmd.slice(11).trim(); const now = Date.now();
      Object.values(loadIndex().users).forEach(u => { if (u.isAdmin) return; const bt = loadTenant(u.uid); if (bt) { bt.broadcastNotice = { id: now, text: bTxt, time: bdTime(), expiresAt: now + 5 * 60000 }; bt.adminMessages.push({ id: now, sender: 'Owner', text: '📢 ' + bTxt, time: bdTime() }); saveTenant(u.uid, bt); } });
      await send(`📢 Broadcast পাঠানো হয়েছে: "${bTxt}"`);
    } else if (cmd.startsWith('/msg ') && isOwner) {
      const m = cmd.match(/^\/msg\s+@?([a-z0-9_-]+)\s+(.+)$/i);
      if (m) { const u = loadIndex().users[m[1].toLowerCase()]; const bt = u ? loadTenant(u.uid) : null; if (bt) { bt.adminMessages.push({ id: Date.now(), sender: 'Owner', text: m[2], time: bdTime() }); bt.unreadOwnerMsg = true; saveTenant(u.uid, bt); await send(`✅ @${u.username}-কে পাঠানো হয়েছে।`); } else await send('বায়ার পাওয়া যায়নি।'); }
    }
  } catch (e) { console.error('TG CMD ERR:', e.message); }
}

async function approveSaasPayment(bt, payItem, ownerT) {
  if (!payItem || payItem.status !== 'Pending') return;
  payItem.status = 'Approved';
  const amt = Number(payItem.amount) || 0;
  if (payItem.type === 'activation') {
    bt.saasBilling.lifetimePaid = true;
    bt.saasBilling.lifetimePaidAt = bdDate() + ' ' + bdTime();
  } else {
    bt.saasBilling.commissionDue = Math.max(0, Math.round(((bt.saasBilling.commissionDue || 0) - amt) * 100) / 100);
    bt.saasBilling.commissionPaidTotal = (bt.saasBilling.commissionPaidTotal || 0) + amt;
  }
  saveTenant(bt.uid, bt);
  if (ownerT) { addRevenue(ownerT, amt); saveTenant('u_shohel', ownerT); }
  await sendTelegram(bt.telegram, `✅ আপনার ৳${amt} ${payItem.type === 'activation' ? 'Lifetime Activation' : 'Commission'} পেমেন্ট অনুমোদিত হয়েছে!`);
}

async function handleTelegramCallback(uid, t, cb) {
  try {
    const token = t.telegram.botToken; const parts = (cb.data || '').split(':'); const type = parts[0];
    const ans = txt => tgApi(token, 'answerCallbackQuery', { callback_query_id: cb.id, text: txt, show_alert: false });
    const edit = txt => tgApi(token, 'editMessageText', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, text: txt });
    if (type === 'rc') { const r = t.routers[parts[1]]; if (r) { r.pendingCommands.push(parts[2]); r.recentCommands.unshift({ cmd: parts[2], time: bdTime(), status: 'Queued (TG)' }); saveTenant(uid, t); await ans(`Sent: ${parts[2]}`); } }
    else if (type === 'da') { const r = t.routers[parts[1]]; if (r) { r.pendingCommands.push(parts[2] === 'kick' ? `KICK ${parts[3]}` : `TRUST ${parts[3]}`); if (parts[2] === 'trust' && !t.whitelist.some(w => w.mac === parts[3])) t.whitelist.push({ mac: parts[3], note: 'TG', addedAt: bdDate() }); saveTenant(uid, t); await ans(`${parts[2].toUpperCase()} Sent!`); } }
    else if (type === 'mr') { const mu = t.monthlyUsers.find(x => String(x.id) === parts[1]); if (mu) { mu.expiresAt = Math.max(Date.now(), mu.expiresAt || 0) + 30 * 86400000; mu.active = true; addRevenue(t, mu.price); Object.values(t.routers).forEach(r => r.pendingCommands.push(`TRUST ${mu.mac}`)); saveTenant(uid, t); await ans('Renewed 30d!'); await edit(`🏠 Renewed: ${mu.name} (+30 Days • ৳${mu.price})`); } }
    else if (type === 'bu' && uid === 'u_shohel') { const idx = loadIndex(); const u = Object.values(idx.users).find(x => x.uid === parts[1]); if (u) { if (parts[2] === 'toggle') { u.active = !(u.active !== false); saveIndex(idx); await ans(u.active?'Activated':'Suspended'); await edit(`👤 ${u.name}: ${u.active?'✅ Active':'⏸ Suspended'}`); } else if (parts[2] === 'unlock') { const bt = loadTenant(u.uid); if (bt) { Object.values(bt.routers).forEach(r=>r.routerMac=''); saveTenant(u.uid, bt); } await ans('MAC Unlocked!'); } } }
    else if (type === 'po' && uid === 'u_shohel') { const bt = loadTenant(parts[1]); const p = bt ? (bt.wallet.payouts || []).find(x => String(x.id) === parts[2]) : null; if (p && p.status === 'Pending') { if (parts[3] === 'paid') { p.status = 'Paid'; bt.wallet.pendingPayout = Math.max(0, (bt.wallet.pendingPayout || 0) - p.amount); bt.wallet.totalWithdrawn += p.amount; } else { p.status = 'Rejected'; bt.wallet.pendingPayout = Math.max(0, (bt.wallet.pendingPayout || 0) - p.amount); bt.wallet.balance += p.amount; } saveTenant(parts[1], bt); await sendTelegram(bt.telegram, `💸 Withdraw ${p.status}!\nAmount: ৳${p.amount}`); await ans(p.status); await edit(`💸 Payout ${p.status}: ৳${p.amount} (${p.method})`); } }
    else if (type === 'sp' && uid === 'u_shohel') { const bt = loadTenant(parts[1]); const sp = bt ? (bt.saasBilling.payments || []).find(x => String(x.id) === parts[2]) : null; if (!bt || !sp || sp.status !== 'Pending') return await ans('Already processed'); if (parts[3] === 'approve') { await approveSaasPayment(bt, sp, t); await ans('Approved!'); await edit(`✅ SaaS Fee Approved!\nBuyer: ${bt.theme.brandName}\nAmount: ৳${sp.amount}`); } else { sp.status = 'Rejected'; saveTenant(parts[1], bt); await ans('Rejected'); await edit(`❌ SaaS Fee Rejected`); } }
    else if (type === 'cr' && uid === 'u_shohel') { const bt = loadTenant(parts[1]); const rItem = bt ? bt.requests.find(x => String(x.id) === parts[2]) : null; if (!bt || !rItem || rItem.status !== 'Pending') return await ans('Already processed'); if (parts[3] === 'approve') { const code = await mintPaidVoucher(parts[1], bt, rItem, rItem.trxId, 'Central Owner Approve', t); await ans('Approved: ' + code); await edit(`✅ Central Approved!\nBuyer: ${bt.theme.brandName}\nPhone: ${rItem.phone} (৳${rItem.price})\nVoucher: ${code}`); } else { rItem.status = 'Rejected'; saveTenant(parts[1], bt); await ans('Rejected'); await edit(`❌ Central Rejected (${rItem.phone})`); } }
    else if (type === 'rq') { const rItem = t.requests.find(x => String(x.id) === parts[1]); if (!rItem || rItem.status !== 'Pending' || rItem.isCentral) return await ans('Cannot process'); if (parts[2] === 'approve') { const code = await mintPaidVoucher(uid, t, rItem, rItem.trxId, 'Telegram Approve', loadTenant('u_shohel')); await ans('Approved: ' + code); await edit(`✅ Approved!\nPhone: ${rItem.phone}\nVoucher: ${code}`); } else { rItem.status = 'Rejected'; saveTenant(uid, t); await ans('Rejected'); await edit(`❌ Rejected (${rItem.phone})`); } }
  } catch (e) { console.error('TG CB ERR:', e.message); }
}

async function pollAllTelegramBots() {
  const idx = loadIndex(); const seenTokens = new Set();
  for (const u of Object.values(idx.users)) {
    const t = loadTenant(u.uid); if (!t || !t.telegram || !t.telegram.botToken || !t.telegram.chatId) continue;
    const tok = t.telegram.botToken.trim(); if (seenTokens.has(tok) || !/^[0-9]+:[A-Za-z0-9_-]+$/.test(tok)) continue; seenTokens.add(tok);
    if (!tgPollState[u.uid]) tgPollState[u.uid] = { offset: 0 };
    try {
      const res = await tgApi(tok, 'getUpdates', { offset: tgPollState[u.uid].offset, timeout: 0, limit: 15 });
      if (!res || !res.ok || !Array.isArray(res.result)) continue;
      for (const upd of res.result) {
        tgPollState[u.uid].offset = upd.update_id + 1;
        if (upd.callback_query && upd.callback_query.message && String(upd.callback_query.message.chat.id) === String(t.telegram.chatId).trim()) await handleTelegramCallback(u.uid, t, upd.callback_query);
        else if (upd.message && upd.message.text && String(upd.message.chat.id) === String(t.telegram.chatId).trim()) {
          const msg = upd.message;
          if (msg.reply_to_message && (msg.reply_to_message.text || '').includes('Portal Chat')) { t.chat.push({ id: Date.now(), sender: 'Admin', text: msg.text.trim(), time: bdTime() }); t.chat = t.chat.slice(-40); saveTenant(u.uid, t); await tgApi(tok, 'sendMessage', { chat_id: msg.chat.id, text: '✅ রিপ্লাই পোর্টালে পাঠানো হয়েছে!' }); }
          else if (msg.reply_to_message && (msg.reply_to_message.text || '').includes('Buyer Message (@') && u.uid === 'u_shohel') {
            const m = msg.reply_to_message.text.match(/\(@([a-z0-9_-]+)\)/i);
            if (m && idx.users[m[1].toLowerCase()]) { const buid = idx.users[m[1].toLowerCase()].uid; const bt = loadTenant(buid); if (bt) { bt.adminMessages.push({ id: Date.now(), sender: 'Owner', text: msg.text.trim(), time: bdTime() }); bt.unreadOwnerMsg = true; saveTenant(buid, bt); await tgApi(tok, 'sendMessage', { chat_id: msg.chat.id, text: `✅ @${m[1]}-কে পাঠানো হয়েছে!` }); } }
          } else await handleTelegramCommand(u.uid, t, msg.chat.id, msg.text);
        }
      }
    } catch {}
  }
}

async function checkExpiredAll(uidFilter) {
  const idx = loadIndex(); const uids = uidFilter ? [uidFilter] : Object.values(idx.users).map(u => u.uid); const now = Date.now(); const alerts = [];
  for (const uid of uids) {
    const t = loadTenant(uid); if (!t) continue; let changed = rotateStats(t, false);
    for (const v of t.vouchers) {
      const expTime = v.expiresAt && now > v.expiresAt; const expData = v.dataLimitMb > 0 && (v.usedKb || 0) >= v.dataLimitMb * 1024;
      if (v.status === 'active' && (expTime || expData)) {
        changed = true; v.status = 'expired'; v.expiredAt = bdDate() + ' ' + bdTime(); v.expiredReason = expData ? 'Data Limit' : 'Time Over';
        if (v.usedByMac && v.usedByMac !== 'demo-device') Object.values(t.routers).forEach(r => r.pendingCommands.push(`KICK ${v.usedByMac}`));
        alerts.push({ tg: t.telegram, msg: `⌛ Voucher Expired (Used)!\nCode: ${v.code} (${v.expiredReason})\nUsed: ${((v.usedKb || 0) / 1024).toFixed(1)} MB / ${fmtMb(v.dataLimitMb)}\nMAC: ${v.usedByMac || 'Demo'}\nTime: ${bdTime()}` });
      }
    }
    const expList = t.vouchers.filter(v => v.status === 'expired');
    if (expList.length > 300) { let drop = expList.length - 300; t.vouchers = t.vouchers.filter(v => { if (v.status === 'expired' && drop > 0) { drop--; return false; } return true; }); changed = true; }
    t.monthlyUsers.forEach(mu => { if (mu.active && mu.expiresAt && now > mu.expiresAt) { mu.active = false; changed = true; Object.values(t.routers).forEach(r => { r.pendingCommands.push(`UNTRUST ${mu.mac}`); r.pendingCommands.push(`KICK ${mu.mac}`); }); alerts.push({ tg: t.telegram, msg: `🏠 Monthly Plan Expired!\nCustomer: ${mu.name} (${mu.phone})\nMAC: ${mu.mac}` }); } });
    const prevTrials = t.trialSessions.length;
    t.trialSessions = t.trialSessions.filter(ts => { if (now > ts.expiresAt) { if (ts.mac && ts.mac !== 'demo-device') Object.values(t.routers).forEach(r => r.pendingCommands.push(`KICK ${ts.mac}`)); return false; } return true; });
    if (t.trialSessions.length !== prevTrials) { changed = true; alerts.push({ tg: t.telegram, msg: `⌛ Free Trial Expired (${bdTime()})` }); }
    if (changed) saveTenant(uid, t);
  }
  for (const a of alerts) await sendTelegram(a.tg, a.msg).catch(() => {});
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

app.get('/manifest.json', (req, res) => res.json({ name: 'Hotspot Link Manager', short_name: 'Hotspot Link', start_url: '/', display: 'standalone', background_color: '#EEF2FA', theme_color: '#0A1128', icons: [{ src: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="22" fill="%230A1128"/><text x="50%" y="58%" dominant-baseline="middle" text-anchor="middle" font-size="55">📶</text></svg>', sizes: '192x192', type: 'image/svg+xml' }] }));
app.get('/sw.js', (req, res) => res.type('application/javascript').send('self.addEventListener("fetch",()=>{});'));
app.get('/api/health', (req, res) => res.json({ ok: true, db: storeCol ? 'MongoDB' : 'Local', time: bdTime() }));

app.post('/api/auth/register', async (req, res) => {
  const username = (req.body.username || '').trim().replace(/^@/, '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const password = String(req.body.password || '').trim(); const name = (req.body.name || username).trim();
  const brandName = (req.body.brandName || name).trim(); const phone = (req.body.phone || '').trim(); const email = (req.body.email || '').trim();
  const rid = (req.body.rid || username).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (username.length < 3 || password.length < 4 || !rid) return res.status(400).json({ error: 'সঠিক ইউজারনেম (৩+ অক্ষর), পাসওয়ার্ড (৪+ অক্ষর) ও Router ID দিন' });
  const idx = loadIndex();
  if (idx.users[username] || idx.sellerMap[username]) return res.status(400).json({ error: 'এই ইউজারনেমটি ইতিমধ্যে নেওয়া হয়েছে' });
  if (idx.routerMap[rid]) return res.status(400).json({ error: `Router ID "${rid}" ইতিমধ্যে ব্যবহৃত হয়েছে` });
  delete idx.trashUsers[username];
  const uid = 'u_' + crypto.randomBytes(6).toString('hex');
  idx.users[username] = { uid, username, name, phone, email, passHash: hashPassword(password), isAdmin: false, active: true, createdAt: bdDate() };
  idx.routerMap[rid] = uid; await saveIndex(idx);
  const t = createDefaultTenant(uid, rid, brandName);
  t.lastUserOnline = Date.now(); t.lastAppOnlineAt = bdTime();
  if (phone) { const cleanPh = phone.replace(/[^0-9]/g, ''); const waNum = cleanPh.startsWith('88') ? cleanPh : ('88' + cleanPh); t.payment.supportPhone = phone; t.payment.whatsapp = waNum; t.payment.bkash = phone; t.payment.nagad = phone; }
  saveTenant(uid, t);
  const ownerT = loadTenant('u_shohel'); if (ownerT) await sendTelegram(ownerT.telegram, `🆕 New Buyer!\nName: ${name} (${brandName})\nPhone: ${phone || '-'}\nUser: @${username} | RID: ${rid}`);
  res.json({ ok: true, token: signToken({ uid }), rid });
});

app.post('/api/auth/login', (req, res) => {
  const username = (req.body.username || '').trim().replace(/^@/, '').toLowerCase();
  const rawPass = String(req.body.password || ''); const password = rawPass.trim();
  const idx = loadIndex(); let user = idx.users[username];
  const checkPass = hash => verifyPassword(password, hash) || (rawPass !== password && verifyPassword(rawPass, hash));
  if (!user && idx.trashUsers[username]) {
    const tu = idx.trashUsers[username];
    if (checkPass(tu.passHash)) { user = { uid: tu.uid, username: tu.username, name: tu.name, phone: tu.phone || '', email: tu.email || '', passHash: tu.passHash, isAdmin: false, active: true, createdAt: tu.createdAt || bdDate() }; idx.users[username] = user; (tu.savedRouters || [username]).forEach(r => { if (!idx.routerMap[r]) idx.routerMap[r] = tu.uid; }); delete idx.trashUsers[username]; saveIndex(idx); }
  }
  if (user) {
    if (!checkPass(user.passHash)) return res.status(401).json({ error: 'ভুল ইউজারনেম বা পাসওয়ার্ড!' });
    if (user.active === false) return res.status(403).json({ error: 'আপনার অ্যাকাউন্টটি সাসপেন্ড করা আছে!' });
    let t = loadTenant(user.uid); if (!t) { t = createDefaultTenant(user.uid, username, user.name); }
    t.lastUserOnline = Date.now(); t.lastAppOnlineAt = bdTime(); saveTenant(user.uid, t);
    return res.json({ ok: true, token: signToken({ uid: user.uid }), rid: Object.keys(t.routers)[0] || username });
  }
  const sellerUid = idx.sellerMap[username];
  if (sellerUid) { const t = loadTenant(sellerUid); const s = t ? t.sellers.find(x => x.username === username) : null; if (s && checkPass(s.passHash)) return res.json({ ok: true, token: signToken({ uid: sellerUid, seller: username }), rid: Object.keys(t.routers)[0] }); }
  res.status(401).json({ error: 'ভুল ইউজারনেম বা পাসওয়ার্ড!' });
});

app.post('/api/auth/forgot', async (req, res) => {
  const username = (req.body.username || '').trim().replace(/^@/, '').toLowerCase(); const phone = (req.body.phone || '').trim();
  if (!username) return res.status(400).json({ error: 'আপনার Username লিখুন' });
  const idx = loadIndex(); const u = idx.users[username]; const ownerT = loadTenant('u_shohel');
  if (ownerT) {
    await sendTelegram(ownerT.telegram, `🔑 Forgot Password!\nUser: @${username}${u ? ` (${u.name})` : ''}\nPhone: ${phone || (u && u.phone) || '-'}\nTime: ${bdTime()}`);
    if (u) { const bt = loadTenant(u.uid); if (bt) { bt.adminMessages.push({ id: Date.now(), sender: 'Buyer', text: `🔑 পাসওয়ার্ড রিসেট রিকোয়েস্ট (${bdTime()})`, time: bdTime() }); bt.unreadBuyerMsg = true; saveTenant(u.uid, bt); } }
  }
  res.json({ ok: true, message: 'অ্যাডমিনের কাছে পাসওয়ার্ড রিসেট মেসেজ পাঠানো হয়েছে!' });
});

app.post('/api/account/avatar', authRequired, (req, res) => { const { dataUrl } = req.body; if (!dataUrl || !dataUrl.startsWith('data:image/')) return res.status(400).json({ error: 'সঠিক ছবি দিন' }); if (dataUrl.length > 220000) return res.status(400).json({ error: 'ছবি ১৫০ KB-এর কম হতে হবে' }); const imgs = loadImages(req.uid); const key = req.seller ? 'av_s_' + req.seller : 'avatar'; imgs[key] = dataUrl; saveImages(req.uid, imgs); res.json({ ok: true }); });
app.delete('/api/account/avatar', authRequired, (req, res) => { const imgs = loadImages(req.uid); const key = req.seller ? 'av_s_' + req.seller : 'avatar'; delete imgs[key]; saveImages(req.uid, imgs); res.json({ ok: true }); });
app.get('/api/account/avatar/:uid', (req, res) => { const imgs = loadImages(req.params.uid); const key = req.query.seller ? 'av_s_' + req.query.seller : 'avatar'; const dataUrl = imgs[key]; if (!dataUrl) return res.status(404).end(); const m = dataUrl.match(/^data:(image\/[a-zA-Z+]+);base64,(.+)$/); if (!m) return res.status(404).end(); res.setHeader('Content-Type', m[1]); res.setHeader('Cache-Control', 'public, max-age=600'); res.send(Buffer.from(m[2], 'base64')); });

// Buyer SaaS Payment Endpoints (৳500 Lifetime + Commission Due)
app.post('/api/billing/pay-manual', authRequired, ownerOnly, async (req, res) => {
  if (req.user.isAdmin) return res.status(400).json({ error: 'Owner does not pay fees' });
  const ownerT = loadTenant('u_shohel'); const bs = getBuyerBillingState(req.tenant, ownerT, false);
  const type = req.body.type === 'commission' ? 'commission' : 'activation';
  const phone = String(req.body.phone || '').trim(); const cleanTrx = String(req.body.trxId || '').trim().toUpperCase();
  const amount = type === 'activation' ? bs.activationFee : Math.max(Number(req.body.amount) || bs.commissionDue || 10, 1);
  if (!phone || !cleanTrx) return res.status(400).json({ error: 'মোবাইল নম্বর ও TrxID দিন' });
  const item = { id: Date.now(), type, amount, phone, trxId: cleanTrx, status: 'Pending', time: bdTime(), date: bdDate() };
  req.tenant.saasBilling.payments.unshift(item); req.tenant.saasBilling.payments = req.tenant.saasBilling.payments.slice(0, 20);
  const smsHit = (ownerT && ownerT.payment && ownerT.payment.smsEnabled) ? (ownerT.smsInbox || []).find(s => s.trxId === cleanTrx && s.amount >= amount) : null;
  if (smsHit) {
    smsHit.matched = true;
    await approveSaasPayment(req.tenant, item, ownerT);
    return res.json({ ok: true, autoApproved: true, message: '✅ SMS ভেরিফাই সফল! আপনার অ্যাকাউন্ট সাথে সাথে চালু হয়ে গেছে।' });
  }
  saveTenant(req.uid, req.tenant);
  if (ownerT) {
    await sendTelegram(ownerT.telegram, `💼 Buyer Fee Request [@${req.user.username}]\nType: ${type === 'activation' ? 'Lifetime Activation' : 'Commission Due'}\nAmount: ৳${amount}\nPhone: ${phone} | Trx: ${cleanTrx}`, { inline_keyboard: [[{ text: '✅ Approve Fee', callback_data: `sp:${req.uid}:${item.id}:approve` }, { text: '❌ Reject', callback_data: `sp:${req.uid}:${item.id}:reject` }]] });
  }
  res.json({ ok: true, message: 'পেমেন্ট রিকোয়েস্ট অ্যাডমিনের কাছে পাঠানো হয়েছে!' });
});

app.post('/api/billing/pay-online', authRequired, ownerOnly, async (req, res) => {
  const ownerT = loadTenant('u_shohel'); const bs = getBuyerBillingState(req.tenant, ownerT, false);
  const gp = (ownerT && ownerT.payment) || {};
  const type = req.body.type === 'commission' ? 'commission' : 'activation';
  const amount = type === 'activation' ? bs.activationFee : Math.max(Number(req.body.amount) || bs.commissionDue || 10, 1);
  const phone = String(req.body.phone || req.user.phone || '01700000000').trim();
  const gw = req.body.gateway; const reqId = Date.now();
  const proto = (req.headers['x-forwarded-proto'] || req.protocol).split(',')[0]; const selfUrl = `${proto}://${req.get('host')}`;
  const item = { id: reqId, type, amount, phone, trxId: 'SAAS-' + reqId, status: 'Pending', time: bdTime(), date: bdDate() };

  if (gw === 'paystation' && gp.paystationEnabled && gp.paystationMerchantId) {
    const inv = `SAAS${reqId}`; item.trxId = inv;
    req.tenant.saasBilling.payments.unshift(item); saveTenant(req.uid, req.tenant);
    const base = gp.paystationSandbox ? 'https://sandbox.paystation.com.bd' : 'https://api.paystation.com.bd';
    const psRes = await postJson(`${base}/initiate-payment`, {}, { merchantId: gp.paystationMerchantId, password: gp.paystationPassword, invoice_number: inv, currency: 'BDT', payment_amount: amount, pay_with_charge: 0, reference: req.uid, cust_name: req.user.name, cust_phone: phone, cust_email: 'buyer@hotspot.local', callback_url: `${selfUrl}/api/billing/cb?uid=${encodeURIComponent(req.uid)}&pid=${reqId}&gw=paystation` });
    if (psRes && psRes.payment_url) return res.json({ ok: true, payment_url: psRes.payment_url });
    return res.status(400).json({ error: psRes.message || 'PayStation Error' });
  }
  if (gw === 'bkash' && gp.bkashEnabled && gp.bkashAppKey) {
    const base = gp.bkashSandbox ? 'https://tokenized.sandbox.pay.bka.sh/v1.2.0-beta' : 'https://tokenized.pay.bka.sh/v1.2.0-beta';
    const tokRes = await postJson(`${base}/tokenized/checkout/token/grant`, { username: gp.bkashUsername, password: gp.bkashPassword }, { app_key: gp.bkashAppKey, app_secret: gp.bkashAppSecret });
    if (!tokRes.id_token) return res.status(400).json({ error: 'bKash Token Failed' });
    const crRes = await postJson(`${base}/tokenized/checkout/create`, { authorization: tokRes.id_token, 'x-app-key': gp.bkashAppKey }, { mode: '0011', payerReference: phone, callbackURL: `${selfUrl}/api/billing/cb?uid=${encodeURIComponent(req.uid)}&pid=${reqId}&gw=bkash`, amount: String(amount), currency: 'BDT', intent: 'sale', merchantInvoiceNumber: String(reqId) });
    if (!crRes.bkashURL) return res.status(400).json({ error: 'bKash Create Failed' });
    item.trxId = crRes.paymentID; req.tenant.saasBilling.payments.unshift(item); saveTenant(req.uid, req.tenant);
    return res.json({ ok: true, payment_url: crRes.bkashURL });
  }
  if (gw === 'uddoktapay' && gp.autoEnabled && gp.gatewayUrl && gp.apiKey) {
    const base = gp.gatewayUrl.replace(/\/+$/, '');
    req.tenant.saasBilling.payments.unshift(item); saveTenant(req.uid, req.tenant);
    const resp = await postJson(`${base}/api/checkout-v2`, { 'RT-UDDOKTAPAY-API-KEY': gp.apiKey }, { full_name: req.user.name, email: 'buyer@hotspot.local', amount: String(amount), metadata: { uid: req.uid, pid: String(reqId) }, redirect_url: `${selfUrl}/api/billing/cb?uid=${encodeURIComponent(req.uid)}&pid=${reqId}&gw=uddoktapay`, return_type: 'GET', cancel_url: `${selfUrl}/`, webhook_url: `${selfUrl}/api/billing/cb?uid=${encodeURIComponent(req.uid)}&pid=${reqId}&gw=uddoktapay` });
    if (resp && resp.status && resp.payment_url) return res.json({ ok: true, payment_url: resp.payment_url });
    return res.status(400).json({ error: resp.message || 'Gateway Error' });
  }
  res.status(400).json({ error: 'অ্যাডমিনের অনলাইন পেমেন্ট গেটওয়ে সেটআপ করা নেই' });
});

app.all('/api/billing/cb', async (req, res) => {
  const { uid, pid, gw, status, invoice_number, paymentID, invoice_id } = { ...req.query, ...req.body };
  const bt = uid ? loadTenant(uid) : null; const ownerT = loadTenant('u_shohel'); const gp = (ownerT && ownerT.payment) || {};
  const sp = bt ? (bt.saasBilling.payments || []).find(x => String(x.id) === String(pid)) : null;
  if (!bt || !sp) return res.redirect('/');
  let ok = false;
  if (gw === 'paystation' && status === 'Successful' && invoice_number) {
    const base = gp.paystationSandbox ? 'https://sandbox.paystation.com.bd' : 'https://api.paystation.com.bd';
    const vRes = await postJson(`${base}/transaction-status`, { merchantId: gp.paystationMerchantId }, { invoice_number });
    if (vRes && vRes.data && vRes.data.trx_status === 'Successful') ok = true;
  } else if (gw === 'bkash' && status === 'success' && paymentID) {
    const base = gp.bkashSandbox ? 'https://tokenized.sandbox.pay.bka.sh/v1.2.0-beta' : 'https://tokenized.pay.bka.sh/v1.2.0-beta';
    const tokRes = await postJson(`${base}/tokenized/checkout/token/grant`, { username: gp.bkashUsername, password: gp.bkashPassword }, { app_key: gp.bkashAppKey, app_secret: gp.bkashAppSecret });
    const exRes = tokRes.id_token ? await postJson(`${base}/tokenized/checkout/execute`, { authorization: tokRes.id_token, 'x-app-key': gp.bkashAppKey }, { paymentID }) : {};
    if (exRes.transactionStatus === 'Completed') { sp.trxId = exRes.trxID || paymentID; ok = true; }
  } else if (gw === 'uddoktapay' && invoice_id) {
    const vRes = await postJson(`${gp.gatewayUrl.replace(/\/+$/, '')}/api/verify-payment`, { 'RT-UDDOKTAPAY-API-KEY': gp.apiKey }, { invoice_id });
    if (vRes && vRes.status === 'COMPLETED') { sp.trxId = vRes.transaction_id || invoice_id; ok = true; }
  }
  if (ok) { await approveSaasPayment(bt, sp, ownerT); return res.redirect('/?saas_paid=1'); }
  res.redirect('/');
});

// Super Admin Users + App Online / Exact Last Seen + SaaS Billing Control
app.get('/api/admin/users', authRequired, (req, res) => {
  if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' });
  const idx = loadIndex(); const now = Date.now(); const ownerT = loadTenant('u_shohel');
  let totalOnlineRouters = 0, totalRev = 0, totalTodayRev = 0, totalVouchers = 0, totalLiveCustomers = 0, totalUserOnline = 0;
  const payouts = [], allLiveDevices = [], centralRequests = [], saasPayments = [];
  const users = Object.values(idx.users).map(u => {
    const t = loadTenant(u.uid); if (t) rotateStats(t, true);
    const rList = t ? Object.values(t.routers) : [];
    const onlineR = rList.filter(r => now - r.lastSeen < Math.max(90000, (r.heartbeatSec || 15) * 4000)).length;
    const userOnline = !!(t && t.lastUserOnline && (now - t.lastUserOnline < 45000));
    let liveCustomers = 0, offlineDevices = 0, blockedDevices = 0, lastRouterSeen = 0, buyerDevices = [];
    rList.forEach(r => {
      const rOnline = now - r.lastSeen < Math.max(90000, (r.heartbeatSec || 15) * 4000);
      const devs = Object.values(r.devices || {}); const bSet = new Set(r.blockedMacs || []);
      devs.forEach(d => {
        const isBlk = bSet.has(d.mac) || !!d.blocked; const isOn = rOnline && !!d.online && !isBlk;
        const dObj = { ...d, online: isOn, blocked: isBlk, rid: r.id, buyerName: u.name, buyerUser: u.username, routerOnline: rOnline };
        buyerDevices.push(dObj);
        if (isBlk) blockedDevices++; else if (isOn) { liveCustomers++; allLiveDevices.push(dObj); } else offlineDevices++;
      });
      bSet.forEach(bm => { if (!devs.some(d => d.mac === bm)) { blockedDevices++; buyerDevices.push({ mac: bm, ip: '-', name: (r.deviceAliases && r.deviceAliases[bm]) || `Blocked-${bm.slice(-5)}`, online: false, blocked: true, downloadedKb: 0, uploadedKb: 0, downKbps: 0, upKbps: 0, rid: r.id, buyerName: u.name, buyerUser: u.username, routerOnline: rOnline }); } });
      if (r.lastSeen > lastRouterSeen) lastRouterSeen = r.lastSeen;
    });
    if (userOnline) totalUserOnline++; totalOnlineRouters += onlineR; totalLiveCustomers += liveCustomers;
    const uToday = t ? (t.todayRev || 0) : 0;
    if (t) {
      totalRev += t.earnings || 0; totalTodayRev += uToday; totalVouchers += t.vouchers.length;
      (t.wallet.payouts || []).forEach(p => { if (p.status === 'Pending') payouts.push({ ...p, uid: u.uid, buyerName: u.name, username: u.username }); });
      (t.requests || []).forEach(rq => { if (rq.isCentral && rq.status === 'Pending') centralRequests.push({ ...rq, buyerUid: u.uid, buyerName: u.name, buyerUser: u.username }); });
      (t.saasBilling.payments || []).forEach(sp => { if (sp.status === 'Pending') saasPayments.push({ ...sp, uid: u.uid, buyerName: u.name, username: u.username }); });
    }
    const appLastSeenText = userOnline ? 'Online Now' : (t && t.lastUserOnline ? `${fmtAgo(t.lastUserOnline, now)}${t.lastAppOnlineAt ? ' (' + t.lastAppOnlineAt + ')' : ''}` : 'Never');
    const routerLastSeenText = onlineR > 0 ? 'Online' : fmtAgo(lastRouterSeen, now);
    const bs = t ? getBuyerBillingState(t, ownerT, !!u.isAdmin) : {};
    return {
      uid: u.uid, username: u.username, name: u.name, phone: u.phone || (t && t.payment ? t.payment.supportPhone : ''),
      isAdmin: !!u.isAdmin, active: u.active !== false, userOnline, appLastSeenText, routerLastSeenText,
      onlineRouters: onlineR, routers: rList.map(r => r.id), liveCustomers, offlineDevices, blockedDevices, devicesCount: buyerDevices.length, devicesList: buyerDevices,
      vouchersCount: t ? t.vouchers.length : 0, activeVouchers: t ? t.vouchers.filter(v => v.status === 'active').length : 0,
      earnings: t ? t.earnings : 0, todayRev: uToday, yesterdayRev: t ? (t.yesterdayRev || 0) : 0, monthRev: t ? (t.monthRev || 0) : 0,
      centralGross: (t && t.wallet.centralGross) || 0, centralFee: (t && t.wallet.centralFeePaid) || 0, walletBalance: (t && t.wallet.balance) || 0,
      billing: t ? t.billing : {}, saasBilling: bs, lastActiveText: routerLastSeenText, unreadFromBuyer: !!(t && t.unreadBuyerMsg)
    };
  });
  const trash = Object.values(idx.trashUsers || {}).map(tu => ({ uid: tu.uid, username: tu.username, name: tu.name, deletedAt: tu.deletedAt || '-' }));
  const ar = ownerT ? ownerT.buyerAutoReply : { enabled: true, text: '', geminiKey: '' };
  res.json({
    summary: { totalBuyers: users.length, totalUserOnline, totalOnlineRouters, totalLiveCustomers, totalRev, totalTodayRev, totalVouchers },
    users, trash, payouts, allLiveDevices, centralRequests, saasPayments,
    saasConfig: ownerT ? ownerT.saasConfig : defaultSaasConfig(),
    buyerAutoReply: { enabled: ar.enabled !== false, text: ar.text || '', geminiKey: (ar.geminiKey || ENV_GEMINI_KEY) ? '••••••' : '', aiActive: !!(ar.geminiKey || ENV_GEMINI_KEY) }
  });
});

app.post('/api/admin/saas-config', authRequired, (req, res) => {
  if (!req.user.isAdmin || req.seller) return res.status(403).json({ error: 'Admin only' });
  const ownerT = loadTenant('u_shohel'); if (!ownerT) return res.status(404).json({ error: 'Not found' });
  ownerT.saasConfig = {
    activationEnabled: !!req.body.activationEnabled,
    activationFee: Math.max(0, Number(req.body.activationFee) || 500),
    requireAfterRouterOnline: req.body.requireAfterRouterOnline !== false,
    commissionEnabled: !!req.body.commissionEnabled,
    freeVouchersLimit: Math.max(0, Number(req.body.freeVouchersLimit ?? 100)),
    commissionPct: Math.min(90, Math.max(0, Number(req.body.commissionPct ?? 5))),
    dueLimit: Math.max(0, Number(req.body.dueLimit ?? 100)),
    minVoucherPriceAfterFree: Math.max(1, Number(req.body.minVoucherPriceAfterFree ?? 5))
  };
  saveTenant('u_shohel', ownerT);
  res.json({ ok: true, saasConfig: ownerT.saasConfig });
});

app.post('/api/admin/users/:uid/saas-action', authRequired, async (req, res) => {
  if (!req.user.isAdmin || req.seller) return res.status(403).json({ error: 'Admin only' });
  const bt = loadTenant(req.params.uid); const ownerT = loadTenant('u_shohel');
  if (!bt) return res.status(404).json({ error: 'Not found' });
  const { action, payId, freeLimit, pct } = req.body;
  if (action === 'mark_paid') { bt.saasBilling.lifetimePaid = true; bt.saasBilling.lifetimePaidAt = bdDate() + ' ' + bdTime(); }
  else if (action === 'revoke_paid') { bt.saasBilling.lifetimePaid = false; }
  else if (action === 'clear_due') { bt.saasBilling.commissionDue = 0; }
  else if (action === 'toggle_exempt') { bt.saasBilling.exemptCommission = !bt.saasBilling.exemptCommission; }
  else if (action === 'set_custom') { bt.saasBilling.customFreeLimit = freeLimit === '' || freeLimit === null ? null : Number(freeLimit); bt.saasBilling.customPct = pct === '' || pct === null ? null : Number(pct); }
  else if (action === 'approve_pay') { const sp = (bt.saasBilling.payments || []).find(p => String(p.id) === String(payId)); await approveSaasPayment(bt, sp, ownerT); return res.json({ ok: true }); }
  else if (action === 'reject_pay') { const sp = (bt.saasBilling.payments || []).find(p => String(p.id) === String(payId)); if (sp && sp.status === 'Pending') sp.status = 'Rejected'; }
  saveTenant(req.params.uid, bt); res.json({ ok: true });
});

app.post('/api/admin/auto-reply', authRequired, (req, res) => {
  if (!req.user.isAdmin || req.seller) return res.status(403).json({ error: 'Admin only' });
  const ownerT = loadTenant('u_shohel'); if (!ownerT) return res.status(404).json({ error: 'Not found' });
  let gk = ownerT.buyerAutoReply.geminiKey || '';
  if (req.body.geminiKey !== undefined && !String(req.body.geminiKey).includes('•')) gk = String(req.body.geminiKey).trim();
  ownerT.buyerAutoReply = { enabled: !!req.body.enabled, geminiKey: gk, text: String(req.body.text || ownerT.buyerAutoReply.text || '').trim().slice(0, 300) };
  saveTenant('u_shohel', ownerT);
  res.json({ ok: true, buyerAutoReply: { enabled: ownerT.buyerAutoReply.enabled, text: ownerT.buyerAutoReply.text, geminiKey: (gk || ENV_GEMINI_KEY) ? '••••••' : '', aiActive: !!(gk || ENV_GEMINI_KEY) } });
});

app.post('/api/admin/users/:uid/impersonate', authRequired, (req, res) => { if (!req.user.isAdmin || req.seller) return res.status(403).json({ error: 'Admin only' }); const idx = loadIndex(); const u = Object.values(idx.users).find(x => x.uid === req.params.uid); if (!u) return res.status(404).json({ error: 'Buyer not found' }); const bt = loadTenant(u.uid); const rid = bt ? (Object.keys(bt.routers || {})[0] || u.username) : u.username; res.json({ ok: true, token: signToken({ uid: u.uid }), rid, name: u.name }); });
app.post('/api/admin/central-requests/:uid/:reqId/action', authRequired, async (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const bt = loadTenant(req.params.uid); const rItem = bt ? bt.requests.find(x => String(x.id) === req.params.reqId) : null; if (!bt || !rItem || rItem.status !== 'Pending') return res.status(404).json({ error: 'Not found' }); if (req.body.action === 'approve') await mintPaidVoucher(req.params.uid, bt, rItem, rItem.trxId, 'Central Owner Approve', req.tenant); else { rItem.status = 'Rejected'; saveTenant(req.params.uid, bt); } res.json({ ok: true }); });
app.post('/api/admin/payouts/:uid/:pid/action', authRequired, async (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const t = loadTenant(req.params.uid); if (!t) return res.status(404).json({ error: 'Not found' }); const p = (t.wallet.payouts || []).find(x => String(x.id) === req.params.pid); if (!p || p.status !== 'Pending') return res.status(400).json({ error: 'Already processed' }); if (req.body.action === 'paid') { p.status = 'Paid'; t.wallet.pendingPayout = Math.max(0, (t.wallet.pendingPayout || 0) - p.amount); t.wallet.totalWithdrawn += p.amount; } else { p.status = 'Rejected'; t.wallet.pendingPayout = Math.max(0, (t.wallet.pendingPayout || 0) - p.amount); t.wallet.balance += p.amount; } saveTenant(req.params.uid, t); await sendTelegram(t.telegram, `💸 Withdraw ${p.status}!\nAmount: ৳${p.amount} (${p.method})`); res.json({ ok: true }); });
app.post('/api/admin/users', authRequired, async (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const username = (req.body.username || '').trim().replace(/^@/, '').toLowerCase().replace(/[^a-z0-9_-]/g, ''); const password = String(req.body.password || '123456').trim() || '123456'; const name = (req.body.name || username).trim(); const rid = (req.body.rid || username).trim().toLowerCase().replace(/[^a-z0-9_-]/g, ''); const idx = loadIndex(); if (!username || idx.users[username] || idx.routerMap[rid]) return res.status(400).json({ error: 'Username বা Router ID ইতিমধ্যে আছে' }); const uid = 'u_' + crypto.randomBytes(6).toString('hex'); idx.users[username] = { uid, username, name, email: '', passHash: hashPassword(password), isAdmin: false, active: true, createdAt: bdDate() }; idx.routerMap[rid] = uid; await saveIndex(idx); saveTenant(uid, createDefaultTenant(uid, rid, name)); res.json({ ok: true }); });
app.post('/api/admin/users/:uid/toggle', authRequired, async (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const idx = loadIndex(); const u = Object.values(idx.users).find(x => x.uid === req.params.uid); if (!u || u.isAdmin) return res.status(400).json({ error: 'Cannot modify' }); u.active = !(u.active !== false); await saveIndex(idx); res.json({ ok: true }); });
app.post('/api/admin/users/:uid/reset-pass', authRequired, async (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const idx = loadIndex(); const u = Object.values(idx.users).find(x => x.uid === req.params.uid); const newPass = String(req.body.password || '').trim(); if (!u || newPass.length < 4) return res.status(400).json({ error: 'পাসওয়ার্ড ৪+ অক্ষর দিন' }); u.passHash = hashPassword(newPass); await saveIndex(idx); res.json({ ok: true, active: u.active !== false }); });
app.post('/api/admin/users/:uid/unlock-mac', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const t = loadTenant(req.params.uid); if (!t) return res.status(404).json({ error: 'Not found' }); Object.values(t.routers).forEach(r => { r.routerMac = ''; }); saveTenant(req.params.uid, t); res.json({ ok: true }); });
app.post('/api/admin/users/:uid/billing', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const t = loadTenant(req.params.uid); if (!t) return res.status(404).json({ error: 'Not found' }); const { planName, monthlyFee, paidUntil, amountPaid, note = '' } = req.body; if (planName) t.billing.planName = planName; if (monthlyFee !== undefined) t.billing.monthlyFee = Number(monthlyFee) || 0; if (paidUntil !== undefined) t.billing.paidUntil = paidUntil; if (note !== undefined) t.billing.notes = note; if (Number(amountPaid) > 0) { t.billing.invoices.unshift({ id: Date.now(), amount: Number(amountPaid), date: bdDate(), time: bdTime(), plan: t.billing.planName, note }); t.billing.invoices = t.billing.invoices.slice(0, 20); } saveTenant(req.params.uid, t); res.json({ ok: true, billing: t.billing }); });
app.post('/api/admin/broadcast', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const text = (req.body.text || '').trim(); if (!text) return res.status(400).json({ error: 'Empty' }); const idx = loadIndex(); const now = Date.now(); Object.values(idx.users).forEach(u => { if (u.isAdmin) return; const t = loadTenant(u.uid); if (t) { t.broadcastNotice = { id: now, text, time: bdTime(), expiresAt: now + 5 * 60000 }; t.adminMessages.push({ id: now, sender: 'Owner', text: '📢 ' + text, time: bdTime() }); t.adminMessages = t.adminMessages.slice(-40); saveTenant(u.uid, t); } }); res.json({ ok: true }); });
app.delete('/api/admin/users/:uid', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const idx = loadIndex(); const entry = Object.entries(idx.users).find(([, u]) => u.uid === req.params.uid); if (!entry) return res.status(404).json({ error: 'Not found' }); const [uname, u] = entry; if (u.isAdmin) return res.status(400).json({ error: 'Cannot delete owner' }); const savedRouters = Object.keys(idx.routerMap).filter(rid => idx.routerMap[rid] === u.uid); savedRouters.forEach(rid => delete idx.routerMap[rid]); Object.keys(idx.sellerMap).forEach(s => { if (idx.sellerMap[s] === u.uid) delete idx.sellerMap[s]; }); idx.trashUsers[uname] = { ...u, savedRouters, deletedAt: bdDate() }; delete idx.users[uname]; saveIndex(idx); res.json({ ok: true }); });
app.post('/api/admin/trash/:uid/restore', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const idx = loadIndex(); const entry = Object.entries(idx.trashUsers).find(([, u]) => u.uid === req.params.uid); if (!entry) return res.status(404).json({ error: 'Not found' }); const [uname, tu] = entry; idx.users[uname] = { uid: tu.uid, username: tu.username, name: tu.name, phone: tu.phone || '', email: tu.email || '', passHash: tu.passHash, isAdmin: false, active: true, createdAt: tu.createdAt || bdDate() }; (tu.savedRouters || [uname]).forEach(r => { if (!idx.routerMap[r]) idx.routerMap[r] = tu.uid; }); delete idx.trashUsers[uname]; saveIndex(idx); res.json({ ok: true }); });
app.delete('/api/admin/trash/:uid', authRequired, async (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const idx = loadIndex(); const entry = Object.entries(idx.trashUsers).find(([, u]) => u.uid === req.params.uid); if (!entry) return res.status(404).json({ error: 'Not found' }); const [uname] = entry; delete idx.trashUsers[uname]; saveIndex(idx); delete tenantCache[req.params.uid]; delete imgCache[req.params.uid]; if (storeCol) { try { await storeCol.deleteMany({ _id: { $in: [req.params.uid, 'imgs_' + req.params.uid] } }); } catch {} } const tFile = path.join(TENANTS_DIR, `${req.params.uid}.json`); if (fs.existsSync(tFile)) { try { fs.unlinkSync(tFile); } catch {} } res.json({ ok: true }); });
app.get('/api/admin/users/:uid/messages', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const t = loadTenant(req.params.uid); if (!t) return res.status(404).json({ error: 'Not found' }); t.unreadBuyerMsg = false; saveTenant(req.params.uid, t); res.json({ messages: t.adminMessages || [] }); });
app.post('/api/admin/users/:uid/messages', authRequired, (req, res) => { if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' }); const targetUid = req.params.uid; const t = loadTenant(targetUid); const text = (req.body.text || '').trim(); if (!t || !text) return res.status(400).json({ error: 'Invalid' }); t.adminMessages.push({ id: Date.now(), sender: 'Owner', text, time: bdTime() }); t.adminMessages = t.adminMessages.slice(-40); t.unreadOwnerMsg = true; t.unreadBuyerMsg = false; saveTenant(targetUid, t); res.json({ ok: true, messages: t.adminMessages }); });

// Buyer -> Owner Chat (100% Automatic Human-Like AI + Smart Fallback, Online OR Offline!)
app.post('/api/owner-chat', authRequired, ownerOnly, async (req, res) => {
  if (req.body.markRead) { req.tenant.unreadOwnerMsg = false; saveTenant(req.uid, req.tenant); return res.json({ ok: true }); }
  const text = (req.body.text || '').trim(); if (!text) return res.status(400).json({ error: 'Empty' });
  const now = Date.now();
  req.tenant.adminMessages.push({ id: now, sender: 'Buyer', text, time: bdTime() });
  req.tenant.unreadBuyerMsg = true; req.tenant.unreadOwnerMsg = false;
  const ownerT = loadTenant('u_shohel');
  const ownerWa = (ownerT && ownerT.payment && (ownerT.payment.whatsapp || ownerT.payment.supportPhone)) || '';
  const ar = (ownerT && ownerT.buyerAutoReply) || { enabled: true, geminiKey: '', text: '' };
  if (ar.enabled !== false) {
    const apiKey = ar.geminiKey || ENV_GEMINI_KEY;
    const sysPrompt = `You are a friendly Bangladeshi support assistant for "Hotspot Link" (OpenWrt Wi-Fi Hotspot SaaS). Reply briefly (2-4 sentences) in natural polite Bengali (or English if asked in English). Context: Buyers install OpenWrt agent from Link Router -> 15-min command in SSH/Termius, read Guide at /guide.html, manage vouchers/packages/portal from bottom-right Modules, and manage router from left 3-line menu. Owner WhatsApp: ${ownerWa || 'WhatsApp button'}.`;
    const replyTxt = await generateAiReply(apiKey, sysPrompt, req.tenant.adminMessages, text, tIn => pickBuyerSmartReply(tIn, ar.text, ownerWa));
    if (replyTxt) req.tenant.adminMessages.push({ id: Date.now(), sender: 'Owner', text: '🤖 ' + replyTxt, time: bdTime() });
  }
  req.tenant.adminMessages = req.tenant.adminMessages.slice(-40);
  saveTenant(req.uid, req.tenant);
  if (ownerT) await sendTelegram(ownerT.telegram, `📩 Buyer Message (@${req.user.username}):\n${text}`);
  res.json({ ok: true, messages: req.tenant.adminMessages });
});

// Dashboard
app.get('/api/dashboard', authRequired, (req, res) => {
  const t = req.tenant; rotateStats(t, true);
  const now = Date.now();
  if (!req.seller) {
    t.lastUserOnline = now; t.lastAppOnlineAt = bdTime();
    if (now - (t._lastOnlineSave || 0) > 60000) { t._lastOnlineSave = now; saveTenant(req.uid, t); }
  }
  if (!req.seller && !req.user.isAdmin && !t.welcomeSent) { t.welcomeSent = true; t.unreadOwnerMsg = true; t.adminMessages.push({ id: Date.now(), sender: 'Owner', text: `আসসালামু আলাইকুম ${req.user.name}! ${t.theme.brandName}-এ স্বাগতম। ওপরের '📖 গাইড' দেখে রাউটার সেটআপ করুন।`, time: bdTime() }); saveTenant(req.uid, t); }
  let rids = Object.keys(t.routers || {}); if (rids.length === 0) { const fallbackRid = req.user.username; t.routers[fallbackRid] = createRouterObj(fallbackRid, t.theme.brandName); saveTenant(req.uid, t); rids = [fallbackRid]; }
  const rid = (req.query.rid && t.routers[req.query.rid]) ? req.query.rid : rids[0];
  const r = t.routers[rid]; const isOnline = now - r.lastSeen < Math.max(90000, (r.heartbeatSec || 15) * 4000);
  const imgs = loadImages(req.uid); const ownerT = loadTenant('u_shohel');
  const ownerContact = { whatsapp: (ownerT && ownerT.payment && ownerT.payment.whatsapp) || '', phone: (ownerT && ownerT.payment && ownerT.payment.supportPhone) || '' };
  const saasBilling = getBuyerBillingState(t, ownerT, !!req.user.isAdmin);

  if (req.seller) {
    const meSeller = (t.sellers || []).find(s => s.username === req.seller) || { name: req.seller, salesCount: 0, salesAmount: 0 };
    const myVouchers = t.vouchers.filter(v => v.createdBy === req.seller);
    const vouchersEnriched = myVouchers.slice().reverse().map(v => ({ ...v, remainingMin: (v.status === 'active' && v.expiresAt) ? Math.max(0, Math.ceil((v.expiresAt - now) / 60000)) : null, usedMb: v.usedKb ? (v.usedKb / 1024).toFixed(1) : '0.0' }));
    return res.json({
      uid: req.uid, user: { username: req.seller, name: meSeller.name || req.seller, email: '', isAdmin: false, isSeller: true, sellerName: req.seller, hasAvatar: !!imgs['av_s_' + req.seller] },
      ownerContact, saasBilling, routerIds: [rid], earnings: meSeller.salesAmount || 0, todayRev: 0, yesterdayRev: 0, monthRev: 0,
      sellerStats: { salesCount: meSeller.salesCount || 0, salesAmount: meSeller.salesAmount || 0 },
      wallet: { balance: 0, paystationEarning: 0, centralFeePaid: 0, totalWithdrawn: 0, pendingPayout: 0, transactions: [], payouts: [] },
      billing: {}, theme: { brandName: t.theme.brandName, voucherFooter: t.theme.voucherFooter }, uploadedSlots: [],
      payment: { supportPhone: t.payment.supportPhone || '' }, telegram: { botToken: '', chatId: '' }, settings: {},
      packages: t.packages, promos: [], smsInbox: [], whitelist: [], requests: [], centralRequests: [], chat: [],
      monthlyUsers: [], sellers: [], broadcastNotice: null, adminMessages: [], unreadOwnerMsg: false, submissions: [],
      router: { id: r.id, name: r.name, online: isOnline, uptime: isOnline ? r.uptime : 'Offline', checklist: {} },
      stats: { totalVouchers: myVouchers.length, activeUsed: myVouchers.filter(v => v.status === 'active').length, unused: myVouchers.filter(v => v.status === 'unused').length, expired: myVouchers.filter(v => v.status === 'expired').length, onlineNow: 0 },
      devices: [], vouchers: vouchersEnriched
    });
  }

  const devicesMap = { ...(r.devices || {}) };
  (r.blockedMacs || []).forEach(bm => { if (!devicesMap[bm]) devicesMap[bm] = { mac: bm, ip: '-', name: (r.deviceAliases && r.deviceAliases[bm]) || `Blocked-${bm.slice(-5)}`, signal: null, voucherCode: '', online: false, downloadedKb: 0, uploadedKb: 0, downKbps: 0, upKbps: 0 }; devicesMap[bm].blocked = true; });
  const devices = Object.values(devicesMap).map(d => ({ ...d, blocked: (r.blockedMacs || []).includes(d.mac) }));
  const vouchersEnriched = t.vouchers.slice().reverse().map(v => ({ ...v, remainingMin: (v.status === 'active' && v.expiresAt) ? Math.max(0, Math.ceil((v.expiresAt - now) / 60000)) : null, usedMb: v.usedKb ? (v.usedKb / 1024).toFixed(1) : '0.0' }));
  const bcNotice = (t.broadcastNotice && now < t.broadcastNotice.expiresAt) ? t.broadcastNotice : null;
  const checklist = { added: true, firstSeen: !!r.firstSeenAt, online: isOnline, ndsOk: !!r.ndsOk, authOk: (r.authCount || 0) > 0, sessionOk: (r.sessionCount || 0) > 0 };
  const safePay = { ...t.payment, apiKey: t.payment.apiKey ? '••••••' : '', bkashAppSecret: t.payment.bkashAppSecret ? '••••••' : '', bkashPassword: t.payment.bkashPassword ? '••••••' : '', paystationPassword: t.payment.paystationPassword ? '••••••' : '', centralAvailable: !!(ownerT && ownerT.payment && ownerT.payment.centralPayEnabled), centralFeePct: ownerT ? (ownerT.payment.centralCommissionPct || 3) : 3 };

  let centralRequests = [], unreadBuyersCount = 0;
  if (req.user.isAdmin) {
    Object.values(loadIndex().users).forEach(u => {
      const bt = loadTenant(u.uid); if (!bt) return;
      if (bt.unreadBuyerMsg) unreadBuyersCount++;
      (bt.requests || []).forEach(rq => { if (rq.isCentral && rq.status === 'Pending') centralRequests.push({ ...rq, buyerUid: u.uid, buyerName: u.name, buyerUser: u.username }); });
    });
  }
  const totDown = r.wanTotalDownKb > 0 ? r.wanTotalDownKb : (r.totalDownKb || 0);
  const totUp = r.wanTotalUpKb > 0 ? r.wanTotalUpKb : (r.totalUpKb || 0);

  res.json({
    uid: req.uid, user: { username: req.user.username, name: req.user.name, email: req.user.email, isAdmin: !!req.user.isAdmin, isSeller: false, sellerName: null, hasAvatar: !!imgs.avatar },
    ownerContact, saasBilling, dbMode: req.user.isAdmin ? (storeCol ? 'MongoDB' : 'Local') : undefined, unreadBuyersCount,
    routerIds: rids, earnings: t.earnings || 0, todayRev: t.todayRev || 0, yesterdayRev: t.yesterdayRev || 0, monthRev: t.monthRev || 0,
    wallet: t.wallet, billing: t.billing, theme: t.theme, uploadedSlots: Object.keys(imgs),
    payment: safePay, telegram: { botToken: t.telegram.botToken ? '••••••' : '', chatId: t.telegram.chatId },
    settings: t.settings, packages: t.packages, promos: t.promos, smsInbox: (t.smsInbox || []).slice(0, 8), whitelist: t.whitelist, requests: t.requests, centralRequests, chat: t.chat,
    monthlyUsers: t.monthlyUsers.map(m => ({ ...m, daysLeft: m.active && m.expiresAt ? Math.max(0, Math.ceil((m.expiresAt - now) / 86400000)) : 0 })),
    sellers: t.sellers.map(s => ({ username: s.username, name: s.name, salesCount: s.salesCount || 0, salesAmount: s.salesAmount || 0 })),
    broadcastNotice: bcNotice, adminMessages: t.adminMessages || [], unreadOwnerMsg: !!t.unreadOwnerMsg, submissions: t.submissions.slice(0, 15),
    router: {
      id: r.id, name: r.name, location: r.location || 'Bangladesh', heartbeatSec: r.heartbeatSec || 15, enabled: r.enabled !== false, maintenanceMode: !!r.maintenanceMode, netPaused: !!r.netPaused,
      adminPass: r.adminPass, routerMac: r.routerMac || '', macLock: r.macLock !== false,
      online: isOnline, lastIp: r.lastIp || '-', lastPong: r.lastPong || '', firstSeenAt: r.firstSeenAt || '', uptime: isOnline ? r.uptime : 'Offline',
      cpu: isOnline ? r.cpu : 0, ramMb: isOnline ? r.ramMb : 0, ramTotalMb: r.ramTotalMb || 0, romFree: r.romFree || '-', flashPct: r.flashPct || 0, health: isOnline ? (r.health || 95) : 0,
      model: r.model || 'OpenWrt Router', fwVersion: r.fwVersion || '-', arch: r.arch || '-', kernel: r.kernel || '-',
      wanProto: r.wanProto || 'dhcp', wanIp: r.wanIp || '-', wanGw: r.wanGw || '-', wanDns: r.wanDns || '-', wanLink: r.wanLink || 'UP', wanDownMbps: r.wanDownMbps || '0.00', wanPingMs: isOnline ? (r.wanPingMs || 0) : 0,
      lanIp: r.lanIp || '192.168.1.1', lanMask: r.lanMask || '255.255.255.0', portsInfo: r.portsInfo || '',
      dhcpEnabled: r.dhcpEnabled !== false, dhcpStart: r.dhcpStart || 100, dhcpLimit: r.dhcpLimit || 150, dhcpLease: r.dhcpLease || '12h',
      staticLeases: r.staticLeases || [], dhcpLeasesList: r.dhcpLeasesList || [], portForwards: r.portForwards || [], wanPingAllow: r.wanPingAllow !== false,
      safeDns: !!r.safeDns, blockedDomains: r.blockedDomains || [], walledGarden: r.walledGarden || [], blockedMacs: r.blockedMacs || [], macFilterMode: r.macFilterMode || 'deny',
      ssid24: r.ssid24 || 'Hotspot_2.4G', ssid5: r.ssid5 || 'Hotspot_5G', wifi24On: r.wifi24On !== false, wifi5On: r.wifi5On !== false, wifi24Ch: r.wifi24Ch || 'auto', w24Enc: r.w24Enc || 'none', w5Enc: r.w5Enc || 'none',
      guestOn: !!r.guestOn, guestSsid: r.guestSsid || 'Guest_WiFi', guestPass: r.guestPass || '12345678', routerMode: r.routerMode || 'router', ledsOn: r.ledsOn !== false,
      antiTether: !!r.antiTether, rebootSchedule: r.rebootSchedule || 'off', ndsOk: !!r.ndsOk,
      liveDownMbps: isOnline ? (r.liveDownMbps || '0.00') : '0.00', liveUpMbps: isOnline ? (r.liveUpMbps || '0.00') : '0.00',
      bwHistory: r.bwHistory || Array(12).fill({ down: 0, up: 0, t: '' }), totalDownGb: (totDown / (1024 * 1024)).toFixed(2), totalUpGb: (totUp / (1024 * 1024)).toFixed(2),
      agentVersion: r.agentVersion, checklist, installLog: r.installLog || [], recentHeartbeats: r.recentHeartbeats || [], recentCommands: r.recentCommands || [], recentLogs: r.recentLogs || [],
      shellOutput: r.shellOutput || '', wifiScanList: r.wifiScanList || ''
    },
    stats: { totalVouchers: t.vouchers.length, activeUsed: t.vouchers.filter(v => v.status === 'active').length, unused: t.vouchers.filter(v => v.status === 'unused').length, expired: t.vouchers.filter(v => v.status === 'expired').length, onlineNow: isOnline ? devices.filter(d => d.online && !d.blocked).length : 0 },
    devices, vouchers: vouchersEnriched
  });
});

app.get('/api/report/csv', authRequired, ownerOnly, (req, res) => { const rows = [['Code', 'Price_BDT', 'Validity', 'Speed_Mbps', 'DataLimit_MB', 'Used_MB', 'Status', 'MAC', 'CreatedBy', 'CreatedAt']]; req.tenant.vouchers.forEach(v => rows.push([v.code, v.price, v.validityLabel, v.speedLimit, v.dataLimitMb || 0, ((v.usedKb || 0) / 1024).toFixed(1), v.status, v.usedByMac || '', v.createdBy || 'owner', v.createdAt || ''])); res.setHeader('Content-Disposition', `attachment; filename="hotspot-report-${req.user.username}.csv"`); res.type('text/csv; charset=utf-8').send('\uFEFF' + rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n')); });
app.post('/api/promos', authRequired, ownerOnly, (req, res) => { const code = (req.body.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, ''); const pct = Math.min(90, Math.max(1, Number(req.body.discountPct) || 10)); if (code.length < 2) return res.status(400).json({ error: 'সঠিক প্রোমো কোড দিন' }); if (req.tenant.promos.some(p => p.code === code)) return res.status(400).json({ error: 'এই কোডটি ইতিমধ্যে আছে' }); req.tenant.promos.push({ id: Date.now(), code, discountPct: pct }); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/promos/:id', authRequired, ownerOnly, (req, res) => { req.tenant.promos = req.tenant.promos.filter(p => String(p.id) !== req.params.id); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });

async function processIncomingSms(uid, t, rawMsg) {
  const msg = String(rawMsg || '').trim();
  const mAmt = msg.match(/(?:Tk\.?|BDT|Amount[:\s]*Tk\.?|received\s+Tk\.?)\s*([0-9,]+\.?[0-9]*)/i) || msg.match(/([0-9,]+\.?[0-9]*)\s*Tk/i);
  const mTrx = msg.match(/(?:TrxID|TxnID|TxnId|TxID|Transaction\s*ID)[:\s#]*([A-Z0-9]{6,18})/i);
  if (!mAmt || !mTrx) return { ignored: true, msg: 'No Amount/TrxID found' };
  const amount = parseFloat(mAmt[1].replace(/,/g, '')) || 0; const trxId = mTrx[1].toUpperCase();
  const entry = { id: Date.now(), trxId, amount, raw: msg.slice(0, 90), time: bdTime(), ts: Date.now(), matched: false };
  t.smsInbox.unshift(entry); t.smsInbox = t.smsInbox.slice(0, 30);
  if (t.payment.smsForwardTg !== false) await sendTelegram(t.telegram, `📩 SMS Forwarded!\nAmount: ৳${amount} | TrxID: ${trxId}\nText: "${msg.slice(0, 120)}"`);
  const matchReq = t.requests.find(r => r.status === 'Pending' && r.trxId === trxId && amount >= Number(r.price));
  if (matchReq) { entry.matched = true; await mintPaidVoucher(uid, t, matchReq, trxId, 'SMS Auto-Approve', loadTenant('u_shohel')); }
  else if (uid === 'u_shohel') {
    for (const bu of Object.values(loadIndex().users)) {
      const bt = loadTenant(bu.uid); if (!bt) continue;
      const bm = bt.requests.find(r => r.status === 'Pending' && r.isCentral && r.trxId === trxId && amount >= Number(r.price));
      if (bm) { entry.matched = true; await mintPaidVoucher(bu.uid, bt, bm, trxId, 'Central SMS Auto', t); break; }
      const sp = (bt.saasBilling.payments || []).find(p => p.status === 'Pending' && p.trxId === trxId && amount >= Number(p.amount));
      if (sp) { entry.matched = true; await approveSaasPayment(bt, sp, t); break; }
    }
  }
  saveTenant(uid, t); return { ok: true, trxId, amount, matched: entry.matched };
}

app.all('/api/sms-webhook/:uid/:smsKey', async (req, res) => { try { const t = loadTenant(req.params.uid); if (!t || !t.payment.smsEnabled || t.payment.smsKey !== req.params.smsKey) return res.status(403).json({ error: 'Invalid SMS key' }); const msg = req.body.message || req.body.text || req.body.body || req.body.sms || req.body.msg || req.query.msg || req.query.message || ''; res.json(await processIncomingSms(req.params.uid, t, msg)); } catch (e) { res.status(500).json({ error: e.message }); } });
app.post('/api/sms-test', authRequired, ownerOnly, async (req, res) => { const msg = req.body.message || `You have received Tk 15.00 from 01711000000. Fee Tk 0.00. TrxID TEST${Math.floor(1000+Math.random()*9000)}`; res.json(await processIncomingSms(req.uid, req.tenant, msg)); });
app.post('/api/sms-rotate', authRequired, ownerOnly, (req, res) => { req.tenant.payment.smsKey = crypto.randomBytes(8).toString('hex'); saveTenant(req.uid, req.tenant); res.json({ ok: true, smsKey: req.tenant.payment.smsKey }); });

app.post('/api/monthly', authRequired, ownerOnly, async (req, res) => { const { rid, name, phone = '', mac = '', price = 500, days = 30 } = req.body; const cleanMac = mac.trim().toLowerCase(); if (!name || !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(cleanMac)) return res.status(400).json({ error: 'সঠিক নাম ও MAC দিন' }); const mu = { id: Date.now(), name: name.trim(), phone: phone.trim(), mac: cleanMac, price: Number(price) || 0, days: Number(days) || 30, expiresAt: Date.now() + (Number(days) || 30) * 86400000, active: true }; req.tenant.monthlyUsers.unshift(mu); addRevenue(req.tenant, mu.price); if (req.tenant.routers[rid]) req.tenant.routers[rid].pendingCommands.push(`TRUST ${cleanMac}`); saveTenant(req.uid, req.tenant); await sendTelegram(req.tenant.telegram, `🏠 Monthly User Added!\nName: ${mu.name} (${mu.phone})\nMAC: ${cleanMac} | ৳${mu.price}`); res.json({ ok: true }); });
app.post('/api/monthly/:id/renew', authRequired, ownerOnly, async (req, res) => { const mu = req.tenant.monthlyUsers.find(x => String(x.id) === req.params.id); if (!mu) return res.status(404).json({ error: 'Not found' }); const days = Number(req.body.days) || mu.days || 30; mu.expiresAt = Math.max(Date.now(), mu.expiresAt || 0) + days * 86400000; mu.active = true; addRevenue(req.tenant, mu.price); if (req.tenant.routers[req.body.rid]) req.tenant.routers[req.body.rid].pendingCommands.push(`TRUST ${mu.mac}`); saveTenant(req.uid, req.tenant); await sendTelegram(req.tenant.telegram, `🏠 Monthly User Renewed!\nName: ${mu.name} | +${days}d | ৳${mu.price}`); res.json({ ok: true }); });
app.delete('/api/monthly/:id', authRequired, ownerOnly, (req, res) => { const mu = req.tenant.monthlyUsers.find(x => String(x.id) === req.params.id); if (mu) Object.values(req.tenant.routers).forEach(r => { r.pendingCommands.push(`UNTRUST ${mu.mac}`); r.pendingCommands.push(`KICK ${mu.mac}`); }); req.tenant.monthlyUsers = req.tenant.monthlyUsers.filter(x => String(x.id) !== req.params.id); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/settings/dns', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.body.rid]; if (!r) return res.status(404).json({ error: 'Not found' }); r.safeDns = !!req.body.safeDns; if (Array.isArray(req.body.blockedDomains)) r.blockedDomains = req.body.blockedDomains.map(x => x.trim().toLowerCase()).filter(Boolean); r.pendingCommands.push(`SAFE_DNS ${r.safeDns ? 'ON' : 'OFF'}|${(r.blockedDomains || []).join(',')}`); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/settings/walled-garden', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.body.rid]; if (!r) return res.status(404).json({ error: 'Not found' }); r.walledGarden = (req.body.domains || []).map(x => x.trim().toLowerCase()).filter(Boolean); r.pendingCommands.push(`WALLED_GARDEN ${r.walledGarden.join(',')}`); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });

app.post('/api/sellers', authRequired, ownerOnly, (req, res) => { const username = (req.body.username || '').trim().replace(/^@/, '').toLowerCase().replace(/[^a-z0-9_-]/g, ''); const password = String(req.body.password || '').trim(); const name = (req.body.name || username).trim(); if (username.length < 3 || password.length < 4) return res.status(400).json({ error: 'ইউজারনেম (৩+) ও পাসওয়ার্ড (৪+) দিন' }); const idx = loadIndex(); if (idx.users[username] || idx.sellerMap[username]) return res.status(400).json({ error: 'এই ইউজারনেম ইতিমধ্যে নেওয়া হয়েছে' }); idx.sellerMap[username] = req.uid; saveIndex(idx); req.tenant.sellers.push({ username, name, passHash: hashPassword(password), salesCount: 0, salesAmount: 0, createdAt: bdDate() }); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/sellers/:username/impersonate', authRequired, ownerOnly, (req, res) => { const s = req.tenant.sellers.find(x => x.username === req.params.username); if (!s) return res.status(404).json({ error: 'সেলার পাওয়া যায়নি' }); const rid = Object.keys(req.tenant.routers || {})[0] || req.user.username; res.json({ ok: true, token: signToken({ uid: req.uid, seller: s.username }), rid, name: s.name }); });
app.post('/api/sellers/:username/reset-pass', authRequired, ownerOnly, (req, res) => { const s = req.tenant.sellers.find(x => x.username === req.params.username); const np = String(req.body.password || '').trim(); if (!s || np.length < 4) return res.status(400).json({ error: 'পাসওয়ার্ড ৪+ অক্ষর দিন' }); s.passHash = hashPassword(np); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/sellers/:username', authRequired, ownerOnly, (req, res) => { const idx = loadIndex(); delete idx.sellerMap[req.params.username]; saveIndex(idx); req.tenant.sellers = req.tenant.sellers.filter(s => s.username !== req.params.username); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });

app.post('/api/theme/image', authRequired, ownerOnly, (req, res) => { const { slot, dataUrl } = req.body; if (!['hero', 'slide1', 'slide2', 'service'].includes(slot) || !dataUrl || !dataUrl.startsWith('data:image/')) return res.status(400).json({ error: 'সঠিক ছবি দিন' }); if (dataUrl.length > 1400000) return res.status(400).json({ error: 'ছবি ১ MB-এর কম হতে হবে!' }); const imgs = loadImages(req.uid); imgs[slot] = dataUrl; saveImages(req.uid, imgs); res.json({ ok: true }); });
app.delete('/api/theme/image/:slot', authRequired, ownerOnly, (req, res) => { const imgs = loadImages(req.uid); delete imgs[req.params.slot]; saveImages(req.uid, imgs); res.json({ ok: true }); });
app.get('/api/portal/img', (req, res) => { const { rid = 'shohel', slot } = req.query; const idx = loadIndex(); const uid = idx.routerMap[rid]; const imgs = uid ? loadImages(uid) : {}; const dataUrl = imgs[slot]; if (!dataUrl) return res.status(404).end(); const m = dataUrl.match(/^data:(image\/[a-zA-Z+]+);base64,(.+)$/); if (!m) return res.status(404).end(); res.setHeader('Content-Type', m[1]); res.setHeader('Cache-Control', 'public, max-age=120'); res.send(Buffer.from(m[2], 'base64')); });
app.post('/api/theme/links', authRequired, ownerOnly, (req, res) => { const { title, url, icon = '🔗' } = req.body; if (!title || !url) return res.status(400).json({ error: 'শিরোনাম ও লিংক দিন' }); req.tenant.theme.customLinks.push({ id: Date.now(), title, url, icon }); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/theme/links/:id', authRequired, ownerOnly, (req, res) => { req.tenant.theme.customLinks = req.tenant.theme.customLinks.filter(x => String(x.id) !== req.params.id); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/theme/highlights', authRequired, ownerOnly, (req, res) => { if (!req.body.text) return res.status(400).json({ error: 'লেখা দিন' }); req.tenant.theme.highlights.push({ id: Date.now(), text: req.body.text }); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/theme/highlights/:id', authRequired, ownerOnly, (req, res) => { req.tenant.theme.highlights = req.tenant.theme.highlights.filter(x => String(x.id) !== req.params.id); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });

app.post('/api/routers', authRequired, ownerOnly, (req, res) => { const rid = (req.body.rid || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, ''); if (rid.length < 2) return res.status(400).json({ error: 'সঠিক Router ID দিন' }); const idx = loadIndex(); if (idx.routerMap[rid]) return res.status(400).json({ error: 'এই Router ID ইতিমধ্যে নেওয়া হয়েছে!' }); idx.routerMap[rid] = req.uid; req.tenant.routers[rid] = createRouterObj(rid, req.body.name, req.body.location, req.body.heartbeatSec, req.body.adminPass); saveIndex(idx); saveTenant(req.uid, req.tenant); res.json({ ok: true, rid }); });
app.put('/api/routers/:rid', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.params.rid]; if (!r) return res.status(404).json({ error: 'Not found' }); if (req.body.name) r.name = req.body.name; if (req.body.location) r.location = req.body.location; if (req.body.heartbeatSec) r.heartbeatSec = Math.max(5, Math.min(120, Number(req.body.heartbeatSec) || 15)); if (req.body.enabled !== undefined) r.enabled = !!req.body.enabled; if (req.body.maintenanceMode !== undefined) r.maintenanceMode = !!req.body.maintenanceMode; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/routers/:rid', authRequired, ownerOnly, (req, res) => { const rids = Object.keys(req.tenant.routers); if (rids.length <= 1) return res.status(400).json({ error: 'কমপক্ষে ১টি রাউটার থাকতে হবে' }); const idx = loadIndex(); delete idx.routerMap[req.params.rid]; delete req.tenant.routers[req.params.rid]; saveIndex(idx); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/routers/:rid/rotate-key', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.params.rid]; if (!r) return res.status(404).json({ error: 'Not found' }); r.secret = crypto.randomBytes(12).toString('hex'); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/routers/:rid/install-token', authRequired, ownerOnly, (req, res) => {
  const rid = req.params.rid; if (!req.tenant.routers[rid]) return res.status(404).json({ error: 'Not found' });
  const idx = loadIndex(); const now = Date.now();
  Object.keys(idx.installTokens).forEach(k => { if (idx.installTokens[k].exp < now) delete idx.installTokens[k]; });
  const tok = crypto.randomBytes(16).toString('hex'); idx.installTokens[tok] = { uid: req.uid, rid, exp: now + 15 * 60000 }; saveIndex(idx);
  const proto = (req.headers['x-forwarded-proto'] || req.protocol).split(',')[0]; const base = `${proto}://${req.get('host')}`;
  res.json({
    ok: true, token: tok,
    wgetCmd: `(uclient-fetch -4 -T 25 --no-check-certificate -O /tmp/ah.sh "${base}/r/${tok}" || wget -4 -T 25 --no-check-certificate -O /tmp/ah.sh "${base}/r/${tok}" || curl -4 -skL -m 25 -o /tmp/ah.sh "${base}/r/${tok}") && sh /tmp/ah.sh`,
    uclientCmd: `uclient-fetch -4 -T 25 --no-check-certificate -O /tmp/ah.sh "${base}/r/${tok}" && sh /tmp/ah.sh`
  });
});
app.post('/api/routers/:rid/mac-lock', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.params.rid]; if (!r) return res.status(404).json({ error: 'Not found' }); if (req.body.unlock) r.routerMac = ''; if (req.body.macLock !== undefined) r.macLock = !!req.body.macLock; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.get('/api/credentials/:rid', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.params.rid]; if (!r) return res.status(404).send('Not found'); res.setHeader('Content-Disposition', `attachment; filename="credentials-${r.id}.txt"`); res.type('text/plain').send(`Router ID: ${r.id}\nSecret: ${r.secret}\n\nইনস্টল কমান্ডের জন্য ড্যাশবোর্ড > Link Router > "ইনস্টল কমান্ড" বাটন ব্যবহার করুন।\n`); });

const cleanVal = s => String(s || '').replace(/[\r\n|;`$&<>]/g, '').trim();
app.post('/api/router/control', authRequired, ownerOnly, (req, res) => {
  const r = req.tenant.routers[req.body.rid]; if (!r) return res.status(404).json({ error: 'Router not found' });
  const { type } = req.body; let cmd = '';
  if (type === 'wan') {
    const proto = ['dhcp', 'pppoe', 'static'].includes(req.body.proto) ? req.body.proto : 'dhcp';
    if (proto === 'pppoe' && (!cleanVal(req.body.user) || !cleanVal(req.body.pass))) return res.status(400).json({ error: 'PPPoE Username এবং Password দিন' });
    if (proto === 'static' && (!cleanVal(req.body.ip) || !cleanVal(req.body.gw))) return res.status(400).json({ error: 'Static IP এবং Gateway দিন' });
    r.wanProto = proto;
    cmd = `SET_WAN ${proto}|${cleanVal(req.body.user)}|${cleanVal(req.body.pass)}|${cleanVal(req.body.ip)}|${cleanVal(req.body.mask || '255.255.255.0')}|${cleanVal(req.body.gw)}|${cleanVal(req.body.dns)}`;
  } else if (type === 'wifi') {
    const enc24 = req.body.enc24 === 'psk2' ? 'psk2' : 'none'; const enc5 = req.body.enc5 === 'psk2' ? 'psk2' : 'none';
    const p24 = cleanVal(req.body.pass24), p5 = cleanVal(req.body.pass5);
    if (enc24 === 'psk2' && p24 && p24.length < 8) return res.status(400).json({ error: '2.4G WPA2 পাসওয়ার্ড কমপক্ষে ৮ অক্ষর হতে হবে! হটস্পটের জন্য Open / None দিন' });
    if (enc5 === 'psk2' && p5 && p5.length < 8) return res.status(400).json({ error: '5G WPA2 পাসওয়ার্ড কমপক্ষে ৮ অক্ষর হতে হবে! হটস্পটের জন্য Open / None দিন' });
    r.wifi24On = req.body.wifi24On !== false; r.wifi5On = req.body.wifi5On !== false; r.w24Enc = enc24; r.w5Enc = enc5;
    if (req.body.ssid24) r.ssid24 = cleanVal(req.body.ssid24); if (req.body.ssid5) r.ssid5 = cleanVal(req.body.ssid5);
    r.wifi24Ch = cleanVal(req.body.channel || 'auto');
    cmd = `SET_WIFI ${r.wifi24On ? '1' : '0'}|${enc24}|${r.ssid24}|${p24}|${r.wifi5On ? '1' : '0'}|${enc5}|${r.ssid5}|${p5}|${r.wifi24Ch}`;
  } else if (type === 'guest') {
    const gp = cleanVal(req.body.pass || '');
    if (gp && gp.length < 8) return res.status(400).json({ error: 'Guest পাসওয়ার্ড দিলে কমপক্ষে ৮ অক্ষর দিন, নইলে ফাঁকা রাখুন' });
    r.guestOn = !!req.body.enabled; r.guestSsid = cleanVal(req.body.ssid || 'Guest_WiFi'); r.guestPass = gp;
    cmd = `SET_GUEST ${r.guestOn ? '1' : '0'}|${r.guestSsid}|${r.guestPass}`;
  } else if (type === 'mode') { r.routerMode = req.body.mode === 'ap' ? 'ap' : 'router'; cmd = `SET_MODE ${r.routerMode}`; }
  else if (type === 'backup_net') { cmd = `SET_BACKUP_NET ${cleanVal(req.body.mode)}|${cleanVal(req.body.ssid)}|${cleanVal(req.body.pass)}`; }
  else if (type === 'lan') { r.lanIp = cleanVal(req.body.lanIp || '192.168.1.1'); r.lanMask = cleanVal(req.body.lanMask || '255.255.255.0'); cmd = `SET_LAN ${r.lanIp}|${r.lanMask}`; }
  else if (type === 'dhcp') { r.dhcpEnabled = req.body.enabled !== false; r.dhcpStart = Number(req.body.start) || 100; r.dhcpLimit = Number(req.body.limit) || 150; r.dhcpLease = cleanVal(req.body.lease || '12h'); cmd = `SET_DHCP ${r.dhcpEnabled ? '1' : '0'}|${r.dhcpStart}|${r.dhcpLimit}|${r.dhcpLease}`; }
  else if (type === 'static_lease') {
    const mac = cleanVal(req.body.mac).toLowerCase(), ip = cleanVal(req.body.ip), name = cleanVal(req.body.name || 'Device');
    if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) || !ip) return res.status(400).json({ error: 'সঠিক MAC ও IP দিন' });
    r.staticLeases = r.staticLeases.filter(x => x.mac !== mac); r.staticLeases.push({ mac, ip, name });
    cmd = `STATIC_LEASE ADD|${mac}|${ip}|${name}`;
  } else if (type === 'del_static_lease') { const mac = cleanVal(req.body.mac).toLowerCase(); r.staticLeases = r.staticLeases.filter(x => x.mac !== mac); cmd = `STATIC_LEASE DEL|${mac}`; }
  else if (type === 'port_forward') {
    const name = cleanVal(req.body.name || 'Port'), proto = ['tcp', 'udp', 'tcp udp'].includes(req.body.proto) ? req.body.proto : 'tcp';
    const ext = Number(req.body.extPort) || 0, intIp = cleanVal(req.body.destIp), intPort = Number(req.body.destPort) || ext;
    if (!ext || !intIp) return res.status(400).json({ error: 'পোর্ট ও লোকাল IP দিন' });
    const id = String(Date.now()).slice(-6);
    r.portForwards = r.portForwards || []; r.portForwards.push({ id, name, proto, extPort: ext, destIp: intIp, destPort: intPort });
    cmd = `SET_PF ADD|${id}|${proto}|${ext}|${intIp}|${intPort}`;
  } else if (type === 'del_pf') { const id = cleanVal(req.body.id); r.portForwards = (r.portForwards || []).filter(p => p.id !== id); cmd = `SET_PF DEL|${id}`; }
  else if (type === 'wan_ping') { r.wanPingAllow = !!req.body.allow; cmd = `WAN_PING ${r.wanPingAllow ? '1' : '0'}`; }
  else if (type === 'name_time') { const hname = cleanVal(req.body.hostname || r.id), tz = cleanVal(req.body.timezone || 'Asia/Dhaka'); r.name = hname; cmd = `SET_SYS ${hname}|${tz}`; }
  else if (type === 'led') { r.ledsOn = !!req.body.ledsOn; cmd = `SET_LED ${r.ledsOn ? 'ON' : 'OFF'}`; }
  else if (type === 'admin_pass') { const np = cleanVal(req.body.password); if (np.length < 4) return res.status(400).json({ error: 'পাসওয়ার্ড ৪+ অক্ষর দিন' }); cmd = `SET_ROOT_PASS ${np}`; }
  else if (type === 'shell') { const sh = String(req.body.shell || '').replace(/[\r\n]/g, ' ').trim(); if (!sh) return res.status(400).json({ error: 'কমান্ড লিখুন' }); r.shellOutput = 'Running command on router... (wait ~15s)'; cmd = `SHELL ${sh}`; }
  else if (type === 'wifi_scan') { r.wifiScanList = 'Scanning nearby Wi-Fi... (wait ~15s)'; cmd = `WIFI_SCAN`; }
  else if (type === 'hotspot_toggle') {
    const mode = req.body.mode || (req.body.enabled ? 'on' : 'free');
    if (mode === 'pause') { r.enabled = true; r.maintenanceMode = true; r.netPaused = true; r.pendingCommands.push('PAUSE_NET 1'); cmd = ''; }
    else if (mode === 'free') { r.enabled = false; r.maintenanceMode = false; r.netPaused = false; r.pendingCommands.push('PAUSE_NET 0'); cmd = 'STOP_NDS'; }
    else { r.enabled = true; r.maintenanceMode = false; r.netPaused = false; r.pendingCommands.push('PAUSE_NET 0'); cmd = 'RESTART_NDS'; }
  } else return res.status(400).json({ error: 'Invalid control type' });

  if (cmd) { r.pendingCommands.push(cmd); r.recentCommands.unshift({ cmd: cmd.split('|')[0].slice(0, 28), time: bdTime(), status: 'Queued' }); r.recentCommands = r.recentCommands.slice(0, 12); }
  saveTenant(req.uid, req.tenant); res.json({ ok: true });
});

app.post('/api/settings/wifi', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.body.rid]; if (!r) return res.status(404).json({ error: 'Not found' }); if (req.body.ssid24) { r.ssid24 = req.body.ssid24.trim(); r.pendingCommands.push(`SET_SSID_24 ${r.ssid24}`); } if (req.body.ssid5) { r.ssid5 = req.body.ssid5.trim(); r.pendingCommands.push(`SET_SSID_5G ${r.ssid5}`); } saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/settings/tether', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.body.rid]; if (!r) return res.status(404).json({ error: 'Not found' }); r.antiTether = !!req.body.antiTether; r.pendingCommands.push(`ANTI_TETHER ${r.antiTether ? 'ON' : 'OFF'}`); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/settings/reboot-schedule', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.body.rid]; if (!r) return res.status(404).json({ error: 'Not found' }); r.rebootSchedule = req.body.schedule || 'off'; r.pendingCommands.push(`REBOOT_CRON ${r.rebootSchedule}`); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/devices/rename', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.body.rid]; const mac = (req.body.mac || '').toLowerCase(); if (!r || !mac) return res.status(400).json({ error: 'Invalid' }); r.deviceAliases = r.deviceAliases || {}; r.deviceAliases[mac] = (req.body.alias || '').trim(); if (r.devices[mac]) r.devices[mac].name = r.deviceAliases[mac] || r.devices[mac].name; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.get('/api/backup', authRequired, ownerOnly, (req, res) => { const b = { exportedAt: new Date().toISOString(), earnings: req.tenant.earnings, wallet: req.tenant.wallet, theme: req.tenant.theme, payment: req.tenant.payment, packages: req.tenant.packages, promos: req.tenant.promos, vouchers: req.tenant.vouchers, monthlyUsers: req.tenant.monthlyUsers, whitelist: req.tenant.whitelist }; res.setHeader('Content-Disposition', `attachment; filename="hotspot-backup-${req.user.username}.json"`); res.type('application/json').send(JSON.stringify(b, null, 2)); });
app.post('/api/restore', authRequired, ownerOnly, (req, res) => { const d = req.body; if (!d || !Array.isArray(d.vouchers)) return res.status(400).json({ error: 'Invalid' }); if (d.earnings !== undefined) req.tenant.earnings = Number(d.earnings) || 0; if (d.wallet) req.tenant.wallet = d.wallet; if (d.theme) req.tenant.theme = d.theme; if (d.payment) req.tenant.payment = d.payment; if (Array.isArray(d.packages)) req.tenant.packages = d.packages; if (Array.isArray(d.promos)) req.tenant.promos = d.promos; req.tenant.vouchers = d.vouchers; if (Array.isArray(d.monthlyUsers)) req.tenant.monthlyUsers = d.monthlyUsers; if (Array.isArray(d.whitelist)) req.tenant.whitelist = d.whitelist; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });

app.post('/api/vouchers', authRequired, (req, res) => {
  const ownerT = loadTenant('u_shohel');
  const bs = getBuyerBillingState(req.tenant, ownerT, !!req.user.isAdmin);
  if (bs.needsActivation) return res.status(403).json({ error: `ভাউচার তৈরি করতে আগে ৳${bs.activationFee} এককালীন লাইফটাইম অ্যাক্টিভেশন ফি পরিশোধ করুন!`, billingLock: 'activation' });
  if (bs.needsCommissionPay) return res.status(403).json({ error: `কমিশন বকেয়া ৳${bs.commissionDue} হয়েছে (লিমিট ৳${bs.dueLimit})! পেমেন্ট করে আবার তৈরি করুন।`, billingLock: 'commission' });

  const { customCode = '', count = 1, days = 1, hrs = 0, mins = 0, speedLimit = 'Unlimited', dataLimitMb = 0, price = 15 } = req.body;
  const numPrice = Number(price) || 0;
  const totalMinutes = Math.max(1, (Number(days) || 0) * 1440 + (Number(hrs) || 0) * 60 + (Number(mins) || 0));
  const qty = customCode.trim() ? 1 : Math.min(Math.max(1, parseInt(count) || 1), 100);
  if (bs.commissionEnabled && (bs.vouchersCreatedTotal + qty > bs.freeVouchersLimit) && numPrice < bs.minVoucherPriceAfterFree) {
    return res.status(400).json({ error: `ফ্রি কোটা (${bs.freeVouchersLimit}টি) শেষ হলে ভাউচারের দাম কমপক্ষে ৳${bs.minVoucherPriceAfterFree} দিতে হবে` });
  }

  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; const created = [];
  for (let i = 0; i < qty; i++) {
    let code = customCode.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (!code) for (let j = 0; j < 6; j++) code += chars[Math.floor(Math.random() * chars.length)];
    if (req.tenant.vouchers.some(v => v.code === code)) { if (customCode.trim()) return res.status(400).json({ error: 'এই কোডটি ইতিমধ্যে আছে!' }); i--; continue; }
    const validityLabel = (`${Number(days)>0?days+' Day ':''}${Number(hrs)>0?hrs+' Hr ':''}${Number(mins)>0?mins+' Min ':''}`.trim() || '1 Day') + ' Validity';
    const v = { code, price: numPrice, minutes: totalMinutes, speedLimit: speedLimit || 'Unlimited', dataLimitMb: Number(dataLimitMb) || 0, usedKb: 0, warned80: false, refCount: 0, validityLabel, status: 'unused', createdBy: req.seller || 'owner', createdAt: new Date().toISOString(), usedByMac: null, expiresAt: null };
    req.tenant.vouchers.push(v); created.push(v);

    if (!req.user.isAdmin) {
      req.tenant.saasBilling.vouchersCreatedTotal = (req.tenant.saasBilling.vouchersCreatedTotal || 0) + 1;
      if (bs.commissionEnabled && req.tenant.saasBilling.vouchersCreatedTotal > bs.freeVouchersLimit) {
        const fee = Math.round(((Math.max(numPrice, bs.minVoucherPriceAfterFree) * bs.commissionPct) / 100) * 100) / 100;
        if (fee > 0) {
          if ((req.tenant.wallet.balance || 0) >= fee) {
            req.tenant.wallet.balance = Math.round((req.tenant.wallet.balance - fee) * 100) / 100;
            req.tenant.saasBilling.commissionPaidTotal = Math.round(((req.tenant.saasBilling.commissionPaidTotal || 0) + fee) * 100) / 100;
            if (ownerT) { addRevenue(ownerT, fee); saveTenant('u_shohel', ownerT); }
          } else {
            req.tenant.saasBilling.commissionDue = Math.round(((req.tenant.saasBilling.commissionDue || 0) + fee) * 100) / 100;
          }
        }
      }
    }
  }
  if (req.seller) { const s = req.tenant.sellers.find(x => x.username === req.seller); if (s) { s.salesCount = (s.salesCount || 0) + created.length; s.salesAmount = (s.salesAmount || 0) + (created.length * numPrice); } }
  saveTenant(req.uid, req.tenant); res.json({ ok: true, created });
});

app.delete('/api/vouchers/expired/clear', authRequired, (req, res) => { if (req.seller) req.tenant.vouchers = req.tenant.vouchers.filter(v => !(v.status === 'expired' && v.createdBy === req.seller)); else req.tenant.vouchers = req.tenant.vouchers.filter(v => v.status !== 'expired'); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/vouchers/:code', authRequired, ownerOnly, (req, res) => { req.tenant.vouchers = req.tenant.vouchers.filter(v => v.code !== req.params.code); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/reset-mac', authRequired, ownerOnly, (req, res) => { const v = req.tenant.vouchers.find(x => x.code.toUpperCase() === (req.body.code || '').trim().toUpperCase()); if (!v) return res.status(404).json({ error: 'ভাউচার পাওয়া যায়নি' }); if (v.usedByMac && req.tenant.routers[req.body.rid]) req.tenant.routers[req.body.rid].pendingCommands.push(`KICK ${v.usedByMac}`); v.usedByMac = null; v.status = 'unused'; v.expiresAt = null; v.usedKb = 0; v.warned80 = false; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/packages', authRequired, ownerOnly, (req, res) => { if (!req.body.name) return res.status(400).json({ error: 'প্যাকেজের নাম দিন' }); req.tenant.packages.push({ id: Date.now(), name: req.body.name, labelBn: req.body.labelBn || req.body.name, speed: req.body.speed || 'Unlimited', dataLimitMb: Number(req.body.dataLimitMb) || 0, price: Number(req.body.price) || 10, minutes: Number(req.body.minutes) || 1440 }); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.put('/api/packages/:id', authRequired, ownerOnly, (req, res) => { const p = req.tenant.packages.find(x => String(x.id) === req.params.id); if (!p) return res.status(404).json({ error: 'Not found' }); if (req.body.price !== undefined) p.price = Number(req.body.price); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/packages/:id', authRequired, ownerOnly, (req, res) => { req.tenant.packages = req.tenant.packages.filter(p => String(p.id) !== req.params.id); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });

app.post('/api/devices/action', authRequired, ownerOnly, (req, res) => {
  const r = req.tenant.routers[req.body.rid]; const mac = String(req.body.mac || '').trim().toLowerCase(); const { action } = req.body;
  if (!r || !mac || !['kick', 'trust', 'block', 'unblock'].includes(action)) return res.status(400).json({ error: 'Invalid' });
  r.blockedMacs = r.blockedMacs || []; let cmd = '';
  if (action === 'kick') cmd = `KICK ${mac}`;
  else if (action === 'trust') { cmd = `TRUST ${mac}`; if (!req.tenant.whitelist.some(w => w.mac === mac)) req.tenant.whitelist.push({ mac, note: (r.devices[mac] && r.devices[mac].name) || 'Whitelisted', addedAt: bdDate() }); }
  else if (action === 'block') { if (!r.blockedMacs.includes(mac)) r.blockedMacs.push(mac); if (r.devices[mac]) { r.devices[mac].online = false; r.devices[mac].blocked = true; } cmd = `BLOCK_MAC ${mac}`; }
  else if (action === 'unblock') { r.blockedMacs = r.blockedMacs.filter(m => m !== mac); if (r.devices[mac]) r.devices[mac].blocked = false; cmd = `UNBLOCK_MAC ${mac}`; }
  r.pendingCommands.push(cmd); r.recentCommands.unshift({ cmd, time: bdTime(), status: 'Queued' }); r.recentCommands = r.recentCommands.slice(0, 12);
  saveTenant(req.uid, req.tenant); res.json({ ok: true });
});

app.post('/api/whitelist', authRequired, ownerOnly, (req, res) => { const mac = (req.body.mac || '').trim().toLowerCase(); if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac)) return res.status(400).json({ error: 'সঠিক MAC দিন' }); if (!req.tenant.whitelist.some(w => w.mac === mac)) req.tenant.whitelist.push({ mac, note: req.body.note || 'VIP', addedAt: bdDate() }); if (req.tenant.routers[req.body.rid]) req.tenant.routers[req.body.rid].pendingCommands.push(`TRUST ${mac}`); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/whitelist/:mac', authRequired, ownerOnly, (req, res) => { const mac = req.params.mac.toLowerCase(); req.tenant.whitelist = req.tenant.whitelist.filter(w => w.mac !== mac); Object.values(req.tenant.routers).forEach(r => r.pendingCommands.push(`UNTRUST ${mac}`)); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/remote/command', authRequired, ownerOnly, (req, res) => { const r = req.tenant.routers[req.body.rid]; const { command, arg = '' } = req.body; const fullCmd = arg ? `${command} ${arg}` : command; if (!r || !['RESTART_NDS', 'STOP_NDS', 'REBOOT', 'UPDATE_AGENT', 'FACTORY_RESET', 'PING_TEST', 'TEST_WAN', 'KICK', 'TRUST', 'BLOCK_MAC', 'UNBLOCK_MAC'].includes(command)) return res.status(400).json({ error: 'Invalid' }); r.pendingCommands.push(fullCmd); r.recentCommands.unshift({ cmd: fullCmd, time: bdTime(), status: 'Queued' }); r.recentCommands = r.recentCommands.slice(0, 12); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });

app.post('/api/requests/:id/action', authRequired, ownerOnly, async (req, res) => { const rItem = req.tenant.requests.find(x => String(x.id) === req.params.id); if (!rItem) return res.status(404).json({ error: 'Not found' }); if (rItem.isCentral && !req.user.isAdmin) return res.status(403).json({ error: 'Central পেমেন্ট শুধু অ্যাডমিন অনুমোদন করবে!' }); if (req.body.action === 'approve' && rItem.status === 'Pending') await mintPaidVoucher(req.uid, req.tenant, rItem, rItem.trxId, 'Admin Approve', loadTenant('u_shohel')); else if (req.body.action === 'reject') { rItem.status = 'Rejected'; saveTenant(req.uid, req.tenant); } res.json({ ok: true }); });
app.post('/api/chat/reply', authRequired, ownerOnly, (req, res) => { if (!req.body.text) return res.status(400).json({ error: 'Empty' }); req.tenant.chat.push({ id: Date.now(), sender: 'Admin', text: req.body.text, time: bdTime() }); req.tenant.chat = req.tenant.chat.slice(-40); saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.delete('/api/chat', authRequired, ownerOnly, (req, res) => { req.tenant.chat = []; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/wallet/action', authRequired, ownerOnly, async (req, res) => {
  const amt = Number(req.body.amount) || 0; if (amt <= 0) return res.status(400).json({ error: 'সঠিক পরিমাণ দিন' });
  if (req.body.type === 'deposit') { if (!req.user.isAdmin) return res.status(403).json({ error: 'শুধু Central পেমেন্ট থেকেই ব্যালেন্স যোগ হবে!' }); req.tenant.wallet.balance += amt; req.tenant.wallet.totalDeposit += amt; }
  else {
    if (amt > req.tenant.wallet.balance) return res.status(400).json({ error: 'ব্যালেন্স কম!' });
    req.tenant.wallet.balance -= amt;
    if (req.uid === 'u_shohel') req.tenant.wallet.totalWithdrawn += amt;
    else { req.tenant.wallet.pendingPayout = (req.tenant.wallet.pendingPayout || 0) + amt; req.tenant.wallet.payouts.unshift({ id: Date.now(), amount: amt, method: req.body.method || req.tenant.payment.bkash || req.tenant.payment.supportPhone, status: 'Pending', time: bdTime(), date: bdDate() }); const ownerT = loadTenant('u_shohel'); if (ownerT) await sendTelegram(ownerT.telegram, `💸 Payout Request from @${req.user.username}!\nAmount: ৳${amt} | To: ${req.body.method || '-'}`); }
  }
  req.tenant.wallet.transactions.unshift({ id: Date.now(), type: req.body.type, amount: amt, time: bdTime() }); saveTenant(req.uid, req.tenant); res.json({ ok: true });
});
app.post('/api/theme', authRequired, ownerOnly, (req, res) => { req.tenant.theme = { ...req.tenant.theme, ...req.body }; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/payment', authRequired, ownerOnly, (req, res) => { const p = { ...req.tenant.payment, ...req.body }; ['apiKey', 'bkashAppSecret', 'bkashPassword', 'paystationPassword'].forEach(k => { if (req.body[k] && String(req.body[k]).includes('•')) p[k] = req.tenant.payment[k]; }); if (req.uid !== 'u_shohel') { delete p.centralPayEnabled; delete p.centralCommissionPct; } req.tenant.payment = p; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/settings', authRequired, ownerOnly, (req, res) => { req.tenant.settings = { ...req.tenant.settings, ...req.body }; saveTenant(req.uid, req.tenant); res.json({ ok: true }); });
app.post('/api/telegram', authRequired, ownerOnly, async (req, res) => { if (req.body.botToken && !req.body.botToken.includes('•')) req.tenant.telegram.botToken = req.body.botToken.trim(); req.tenant.telegram.chatId = (req.body.chatId || '').trim(); req.tenant.telegram.notifyLogin = true; req.tenant.telegram.notifyRequest = true; saveTenant(req.uid, req.tenant); if (req.body.test) { const tgRes = await sendTelegram(req.tenant.telegram, `✅ ${req.tenant.theme.brandName} Telegram Bot Active!\nকমান্ড তালিকা পেতে /menu লিখুন।`, tgMainKeyboard(req.user.isAdmin)); if (!tgRes.ok) return res.status(400).json({ error: 'Telegram Error: ' + tgRes.error }); } res.json({ ok: true }); });
app.post('/api/account', authRequired, ownerOnly, async (req, res) => { const idx = loadIndex(); const u = Object.values(idx.users).find(x => x.uid === req.uid); if (u) { if (req.body.name) u.name = req.body.name; if (req.body.email !== undefined) u.email = req.body.email; const np = String(req.body.newPassword || '').trim(); if (np && np.length >= 4) u.passHash = hashPassword(np); await saveIndex(idx); } res.json({ ok: true }); });

app.get(['/portal', '/p/:rid'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'portal.html')));
app.get('/api/portal/config', (req, res) => {
  const rid = req.query.rid || 'shohel'; const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null; const r = t ? t.routers[rid] : null;
  if (!t) return res.status(404).json({ error: 'Not found' });
  const ownerT = loadTenant('u_shohel'); const useC = !!(t.payment.useCentralPay && ownerT && ownerT.payment.centralPayEnabled);
  const gp = useC ? ownerT.payment : t.payment;
  const pubPay = { manualEnabled: useC ? (gp.manualEnabled !== false) : (t.payment.manualEnabled !== false), bkash: useC ? gp.bkash : t.payment.bkash, nagad: useC ? gp.nagad : t.payment.nagad, rocket: useC ? gp.rocket : t.payment.rocket, whatsapp: t.payment.whatsapp, supportPhone: t.payment.supportPhone, bkashMerchantReady: !!(gp.bkashEnabled && gp.bkashAppKey && gp.bkashAppSecret && gp.bkashUsername && gp.bkashPassword), paystationReady: !!(gp.paystationEnabled && gp.paystationMerchantId && gp.paystationPassword), autoPayReady: !!(gp.autoEnabled && gp.gatewayUrl && gp.apiKey) };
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

app.post('/api/portal/pay-bkash', async (req, res) => {
  const ctx = resolvePayContext(req.body.rid || 'shohel', req.body.packageId, req.body.promoCode);
  if (!ctx || !ctx.gp.bkashEnabled || !ctx.gp.bkashAppKey) return res.status(400).json({ error: 'bKash API সেটআপ করা নেই' });
  const { uid, t, pkg, finalPrice, isCentral, gp } = ctx; const reqId = Date.now(); const base = gp.bkashSandbox ? 'https://tokenized.sandbox.pay.bka.sh/v1.2.0-beta' : 'https://tokenized.pay.bka.sh/v1.2.0-beta';
  const proto = (req.headers['x-forwarded-proto'] || req.protocol).split(',')[0]; const selfUrl = `${proto}://${req.get('host')}`;
  const tokRes = await postJson(`${base}/tokenized/checkout/token/grant`, { username: gp.bkashUsername, password: gp.bkashPassword }, { app_key: gp.bkashAppKey, app_secret: gp.bkashAppSecret });
  if (!tokRes.id_token) return res.status(400).json({ error: tokRes.statusMessage || 'bKash Token Grant Failed' });
  const crRes = await postJson(`${base}/tokenized/checkout/create`, { authorization: tokRes.id_token, 'x-app-key': gp.bkashAppKey }, { mode: '0011', payerReference: req.body.phone || '01700000000', callbackURL: `${selfUrl}/api/portal/bkash-cb?rid=${encodeURIComponent(req.body.rid||'shohel')}&reqId=${reqId}`, amount: String(finalPrice), currency: 'BDT', intent: 'sale', merchantInvoiceNumber: String(reqId) });
  if (!crRes.bkashURL) return res.status(400).json({ error: crRes.statusMessage || 'bKash Create Failed' });
  t.requests.unshift({ id: reqId, phone: req.body.phone || '-', trxId: crRes.paymentID, pkgName: pkg.name, price: finalPrice, minutes: pkg.minutes, speed: pkg.speed, dataLimitMb: pkg.dataLimitMb || 0, status: 'Pending', voucherCode: null, isCentral, time: bdTime() });
  saveTenant(uid, t); res.json({ ok: true, payment_url: crRes.bkashURL });
});
app.get('/api/portal/bkash-cb', async (req, res) => {
  const { rid = 'shohel', reqId, paymentID, status } = req.query; const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null; const ownerT = loadTenant('u_shohel');
  if (!t || status !== 'success' || !paymentID) return res.redirect(`/p/${encodeURIComponent(rid)}`);
  const rItem = t.requests.find(x => String(x.id) === String(reqId)); if (!rItem) return res.redirect(`/p/${encodeURIComponent(rid)}`);
  const gp = rItem.isCentral ? ownerT.payment : t.payment; const base = gp.bkashSandbox ? 'https://tokenized.sandbox.pay.bka.sh/v1.2.0-beta' : 'https://tokenized.pay.bka.sh/v1.2.0-beta';
  const tokRes = await postJson(`${base}/tokenized/checkout/token/grant`, { username: gp.bkashUsername, password: gp.bkashPassword }, { app_key: gp.bkashAppKey, app_secret: gp.bkashAppSecret });
  const exRes = tokRes.id_token ? await postJson(`${base}/tokenized/checkout/execute`, { authorization: tokRes.id_token, 'x-app-key': gp.bkashAppKey }, { paymentID }) : {};
  if (exRes.transactionStatus === 'Completed') { const code = await mintPaidVoucher(uid, t, rItem, exRes.trxID || paymentID, 'bKash Merchant', ownerT); return res.redirect(`/p/${encodeURIComponent(rid)}?code=${encodeURIComponent(code)}&paid=1`); }
  res.redirect(`/p/${encodeURIComponent(rid)}`);
});

app.post('/api/portal/pay-paystation', async (req, res) => {
  const ctx = resolvePayContext(req.body.rid || 'shohel', req.body.packageId, req.body.promoCode);
  if (!ctx || !ctx.gp.paystationEnabled || !ctx.gp.paystationMerchantId) return res.status(400).json({ error: 'PayStation API সেটআপ করা নেই' });
  const { uid, t, pkg, finalPrice, isCentral, gp } = ctx; const reqId = Date.now(); const inv = `AH${reqId}`; const base = gp.paystationSandbox ? 'https://sandbox.paystation.com.bd' : 'https://api.paystation.com.bd';
  const proto = (req.headers['x-forwarded-proto'] || req.protocol).split(',')[0]; const selfUrl = `${proto}://${req.get('host')}`;
  t.requests.unshift({ id: reqId, phone: req.body.phone || '-', trxId: inv, pkgName: pkg.name, price: finalPrice, minutes: pkg.minutes, speed: pkg.speed, dataLimitMb: pkg.dataLimitMb || 0, status: 'Pending', voucherCode: null, isCentral, time: bdTime() });
  saveTenant(uid, t);
  const psRes = await postJson(`${base}/initiate-payment`, {}, { merchantId: gp.paystationMerchantId, password: gp.paystationPassword, invoice_number: inv, currency: 'BDT', payment_amount: finalPrice, pay_with_charge: 0, reference: req.body.rid || 'shohel', cust_name: req.body.phone || 'Customer', cust_phone: req.body.phone || '01700000000', cust_email: 'user@hotspot.local', callback_url: `${selfUrl}/api/portal/paystation-cb?rid=${encodeURIComponent(req.body.rid||'shohel')}&reqId=${reqId}` });
  if (psRes && psRes.payment_url) return res.json({ ok: true, payment_url: psRes.payment_url });
  res.status(400).json({ error: psRes.message || 'PayStation Error' });
});
app.get('/api/portal/paystation-cb', async (req, res) => {
  const { rid = 'shohel', reqId, status, invoice_number, trx_id } = req.query; const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null; const ownerT = loadTenant('u_shohel');
  const rItem = t ? t.requests.find(x => String(x.id) === String(reqId)) : null;
  if (!t || !rItem || !invoice_number || status !== 'Successful') return res.redirect(`/p/${encodeURIComponent(rid)}`);
  const gp = rItem.isCentral ? ownerT.payment : t.payment; const base = gp.paystationSandbox ? 'https://sandbox.paystation.com.bd' : 'https://api.paystation.com.bd';
  const vRes = await postJson(`${base}/transaction-status`, { merchantId: gp.paystationMerchantId }, { invoice_number });
  if (vRes && vRes.data && vRes.data.trx_status === 'Successful') { const code = await mintPaidVoucher(uid, t, rItem, trx_id || vRes.data.trx_id || invoice_number, 'PayStation', ownerT); return res.redirect(`/p/${encodeURIComponent(rid)}?code=${encodeURIComponent(code)}&paid=1`); }
  res.redirect(`/p/${encodeURIComponent(rid)}`);
});

app.post('/api/portal/pay-auto', async (req, res) => {
  const ctx = resolvePayContext(req.body.rid || 'shohel', req.body.packageId, req.body.promoCode);
  if (!ctx || !ctx.gp.autoEnabled || !ctx.gp.gatewayUrl || !ctx.gp.apiKey) return res.status(400).json({ error: 'UddoktaPay সেটআপ করা নেই' });
  const { uid, t, pkg, finalPrice, isCentral, gp } = ctx; const reqId = Date.now(); const base = gp.gatewayUrl.replace(/\/+$/, ''); const proto = (req.headers['x-forwarded-proto'] || req.protocol).split(',')[0]; const selfUrl = `${proto}://${req.get('host')}`;
  t.requests.unshift({ id: reqId, phone: req.body.phone || '-', trxId: 'AUTO-' + reqId, pkgName: pkg.name, price: finalPrice, minutes: pkg.minutes, speed: pkg.speed, dataLimitMb: pkg.dataLimitMb || 0, status: 'Pending', voucherCode: null, isCentral, time: bdTime() }); saveTenant(uid, t);
  const resp = await postJson(`${base}/api/checkout-v2`, { 'RT-UDDOKTAPAY-API-KEY': gp.apiKey }, { full_name: req.body.phone || 'Customer', email: 'customer@hotspot.local', amount: String(finalPrice), metadata: { rid: req.body.rid || 'shohel', reqId: String(reqId), uid }, redirect_url: `${selfUrl}/api/portal/pay-verify?rid=${encodeURIComponent(req.body.rid||'shohel')}&reqId=${reqId}`, return_type: 'GET', cancel_url: `${selfUrl}/p/${encodeURIComponent(req.body.rid||'shohel')}`, webhook_url: `${selfUrl}/api/portal/pay-webhook?rid=${encodeURIComponent(req.body.rid||'shohel')}&reqId=${reqId}` });
  if (resp && resp.status && resp.payment_url) return res.json({ ok: true, payment_url: resp.payment_url });
  res.status(400).json({ error: resp.message || 'পেমেন্ট গেটওয়ে এরর!' });
});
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
      return res.status(400).json({ error: !v ? 'ভুল ভাউচার কোড!' : (v.status === 'expired' ? 'এই ভাউচারটির মেয়াদ শেষ (Used)!' : 'ভাউচারটি ইতিমধ্যে অন্য ফোনে ব্যবহৃত!') });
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
  if (!params.hid || !params.gatewayaddress) return res.json({ ok: true, demo: true, message: 'সফল! ইন্টারনেট চালু হয়েছে' + bonusNote });
  const tok = crypto.createHash('sha256').update(params.hid + FAS_KEY).digest('hex');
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
  if (smsHit) { smsHit.matched = true; const code = await mintPaidVoucher(uid, t, reqItem, cleanTrx, isCentral ? 'Central SMS Auto' : 'Personal SMS Auto', ownerT); return res.json({ ok: true, autoApproved: true, voucherCode: code, requestId: reqItem.id }); }
  saveTenant(uid, t);
  if (isCentral && ownerT) await sendTelegram(ownerT.telegram, `🏦 Central Manual Req [${t.theme.brandName}]\n${pkg.name} (৳${finalPrice}) | Ph: ${phone} | Trx: ${cleanTrx}`, { inline_keyboard: [[{ text: '✅ Approve Central', callback_data: `cr:${uid}:${reqItem.id}:approve` }, { text: '❌ Reject', callback_data: `cr:${uid}:${reqItem.id}:reject` }]] });
  await sendTelegram(t.telegram, `💳 New Manual Request [${rid}]\nPackage: ${pkg.name} (৳${finalPrice})\nPhone: ${phone} | TrxID: ${cleanTrx}`);
  res.json({ ok: true, requestId: reqItem.id });
});
app.get('/api/portal/request-status', (req, res) => { const idx = loadIndex(); const t = idx.routerMap[req.query.rid || 'shohel'] ? loadTenant(idx.routerMap[req.query.rid || 'shohel']) : null; const rItem = t ? t.requests.find(x => String(x.id) === String(req.query.id)) : null; if (!rItem) return res.status(404).json({ error: 'Not found' }); res.json({ status: rItem.status, voucherCode: rItem.voucherCode }); });

app.post('/api/portal/chat', async (req, res) => {
  const { rid = 'shohel', text } = req.body; const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null;
  if (!t || !text) return res.status(400).json({ error: 'Invalid' });
  const cleanMsg = String(text).trim();
  t.chat.push({ id: Date.now(), sender: 'Customer', text: cleanMsg, time: bdTime() });
  if (t.theme && t.theme.portalAutoReply !== false) {
    const ownerT = loadTenant('u_shohel');
    const apiKey = (ownerT && ownerT.buyerAutoReply && ownerT.buyerAutoReply.geminiKey) || ENV_GEMINI_KEY;
    const pkgsInfo = (t.packages || []).map(p => `${p.name}: ${p.price} BDT (${p.labelBn})`).join('; ');
    const p = t.payment || {};
    const sysPrompt = `You are a polite Bangladeshi Wi-Fi customer care assistant for "${(t.theme && t.theme.brandName) || 'Wi-Fi Zone'}". Reply briefly (2-3 sentences) in natural Bengali. Packages: ${pkgsInfo}. Payment: bKash ${p.bkash || '-'}, Nagad ${p.nagad || '-'}, Phone: ${p.supportPhone || '-'}.`;
    const replyTxt = await generateAiReply(apiKey, sysPrompt, t.chat, cleanMsg, mIn => pickPortalSmartReply(mIn, t));
    if (replyTxt) t.chat.push({ id: Date.now() + 1, sender: 'Admin', text: '🤖 ' + replyTxt, time: bdTime() });
  }
  t.chat = t.chat.slice(-40); saveTenant(uid, t);
  await sendTelegram(t.telegram, `💬 Portal Chat [${rid}]:\n"${cleanMsg}"`);
  res.json({ ok: true, chat: t.chat.slice(-20) });
});

// Crash-Proof Heartbeat
app.post('/api/router/heartbeat', async (req, res) => {
  try {
    const b = req.body || {};
    const { rid, rmac = '', pong = 0, ndsOk = 0, healed = '', wanDown = '', wanPing = 0, rxB = 0, txB = 0, sigs = '', logs = '', cpu = 0, ramMb = 0, ramTot = 0, romFree = '', flashPct = 0, uptime = '0m', model = '', fw = '', arch = '', kern = '', wanProto = '', wanIp = '', wanGw = '', wanDns = '', wanLink = '', lanIp = '', lanMask = '', ports = '', dhcpEn = 1, dhcpStart = 100, dhcpLimit = 150, dhcpLease = '12h', ssid24 = '', ssid5 = '', w24On = 1, w5On = 1, w24Ch = 'auto', w24Enc = 'none', w5Enc = 'none', gOn = 0, gSsid = '', ledsOn = 1, cmdOut = '', wScan = '', leases = '', nds = {} } = b;
    const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null; const r = t ? t.routers[rid] : null;
    if (!r || r.secret !== req.headers['x-router-secret']) return res.status(403).send('');
    if (rmac) { if (!r.routerMac) r.routerMac = rmac; else if (r.macLock !== false && r.routerMac !== rmac) return res.status(403).send('MAC_LOCKED'); }

    const now = Date.now(); const wasOffline = !r.firstSeenAt || !!r.offlineAlertSent || (r.lastSeen && now - r.lastSeen > 120000);
    const dtSec = r.lastSeen ? Math.max((now - r.lastSeen) / 1000, 1) : 15;
    r.lastSeen = now; r.online = true; r.offlineAlertSent = false; if (!r.firstSeenAt) r.firstSeenAt = bdTime();
    r.lastIp = (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
    r.ndsOk = !!ndsOk; r.cpu = Number(cpu) || 0; r.ramMb = Number(ramMb) || 0; if (ramTot) r.ramTotalMb = Number(ramTot) || 0;
    if (romFree) r.romFree = romFree; if (flashPct !== undefined) r.flashPct = Number(flashPct) || 0; r.uptime = uptime;
    if (model) r.model = model; if (fw) r.fwVersion = fw; if (arch) r.arch = arch; if (kern) r.kernel = kern;
    if (wanProto) r.wanProto = wanProto; if (wanIp) r.wanIp = wanIp; if (wanGw) r.wanGw = wanGw; if (wanDns) r.wanDns = wanDns; if (wanLink) r.wanLink = wanLink;
    if (lanIp) r.lanIp = lanIp; if (lanMask) r.lanMask = lanMask; if (ports) r.portsInfo = ports;
    r.dhcpEnabled = !!Number(dhcpEn); if (dhcpStart) r.dhcpStart = Number(dhcpStart) || 100; if (dhcpLimit) r.dhcpLimit = Number(dhcpLimit) || 150; if (dhcpLease) r.dhcpLease = dhcpLease;
    if (wanDown) r.wanDownMbps = wanDown; if (wanPing) r.wanPingMs = Number(wanPing) || 0;
    if (logs) r.recentLogs = String(logs).split('||').filter(Boolean).slice(-15);
    if (ssid24) r.ssid24 = ssid24; if (ssid5) r.ssid5 = ssid5;
    r.wifi24On = !!Number(w24On); r.wifi5On = !!Number(w5On); if (w24Ch) r.wifi24Ch = w24Ch;
    if (w24Enc) r.w24Enc = w24Enc.startsWith('psk') ? 'psk2' : 'none';
    if (w5Enc) r.w5Enc = w5Enc.startsWith('psk') ? 'psk2' : 'none';
    r.guestOn = !!Number(gOn); if (gSsid) r.guestSsid = gSsid; r.ledsOn = !!Number(ledsOn);
    if (cmdOut) r.shellOutput = cmdOut; if (wScan) r.wifiScanList = wScan;
    r.health = Math.max(10, 100 - Math.round(r.cpu * 0.6));
    if (pong) { r.lastPong = bdTime() + ' (Pong!)'; r.authCount = (r.authCount || 0) + 1; const pCmd = (r.recentCommands || []).find(x => x.cmd === 'PING_TEST' && x.status !== 'Pong!'); if (pCmd) pCmd.status = 'Pong!'; }

    let changed = !r._bootSynced; r._bootSynced = true; const alerts = [];
    if (healed) alerts.push({ tg: t.telegram, msg: `🏥 Auto-Healed Router [${rid}]:\n${healed} (${bdTime()})` });
    const sigMap = {}; if (typeof sigs === 'string') sigs.split(';').forEach(row => { const [m, dbm] = row.split('|'); if (m && dbm) sigMap[m.toLowerCase()] = dbm; });
    const hostMap = {}; const leaseList = [];
    if (typeof leases === 'string') leases.split(';').forEach(row => { const [m, ip, h] = row.split('|'); if (m) { const lm = m.toLowerCase(); hostMap[lm] = { ip, host: h && h !== '*' ? h : 'Device' }; leaseList.push({ mac: lm, ip, host: hostMap[lm].host }); } });
    r.dhcpLeasesList = leaseList;

    Object.keys(r.devices).forEach(m => { r.devices[m].online = false; r.devices[m].downKbps = 0; r.devices[m].upKbps = 0; });
    const safeNds = nds && typeof nds === 'object' ? nds : {};
    const clients = Array.isArray(safeNds.clients) ? safeNds.clients : Object.values(safeNds.clients || {}); let downSum = 0, upSum = 0, liveDownKbps = 0, liveUpKbps = 0;
    for (const c of clients) {
      if (!c || !c.mac) continue; const mac = String(c.mac).toLowerCase(); const prev = r.devices[mac] || { downloadedKb: 0, uploadedKb: 0 };
      const dk = Number(c.downloaded !== undefined ? c.downloaded : c.download_this_session) || 0;
      const uk = Number(c.uploaded !== undefined ? c.uploaded : c.upload_this_session) || 0;
      const dDelta = dk >= prev.downloadedKb ? dk - prev.downloadedKb : dk; const uDelta = uk >= prev.uploadedKb ? uk - prev.uploadedKb : uk;
      downSum += dDelta; upSum += uDelta;
      const dKbps = Math.round((dDelta * 8) / dtSec), uKbps = Math.round((uDelta * 8) / dtSec);
      if (c.state === 'Authenticated') { liveDownKbps += dKbps; liveUpKbps += uKbps; }
      const activeV = t.vouchers.find(v => v.status === 'active' && v.usedByMac === mac);
      if (activeV) { activeV.usedKb = (activeV.usedKb || 0) + dDelta + uDelta; if (activeV.dataLimitMb > 0 && !activeV.warned80 && activeV.usedKb >= activeV.dataLimitMb * 1024 * 0.8) { activeV.warned80 = true; changed = true; alerts.push({ tg: t.telegram, msg: `⚠️ 80% Data Used [${rid}]\nCode: ${activeV.code}\nUsed: ${(activeV.usedKb/1024).toFixed(1)} MB / ${fmtMb(activeV.dataLimitMb)}` }); } }
      const alias = (r.deviceAliases && r.deviceAliases[mac]) || (r.devices[mac] && r.devices[mac].name) || (hostMap[mac] && hostMap[mac].host) || `User-${mac.slice(-5)}`;
      r.devices[mac] = { mac, ip: c.ip || (hostMap[mac] && hostMap[mac].ip) || '-', name: alias, signal: sigMap[mac] || null, voucherCode: activeV ? activeV.code : '', online: c.state === 'Authenticated', blocked: (r.blockedMacs || []).includes(mac), downloadedKb: dk, uploadedKb: uk, downKbps: dKbps, upKbps: uKbps };
    }
    r.totalDownKb += downSum; r.totalUpKb += upSum;
    const nRx = Number(rxB) || 0, nTx = Number(txB) || 0;
    if (nRx > 0 || nTx > 0) {
      if (r._prevRxBytes > 0) {
        const dRxKb = nRx >= r._prevRxBytes ? (nRx - r._prevRxBytes) / 1024 : (nRx / 1024);
        const dTxKb = nTx >= r._prevTxBytes ? (nTx - r._prevTxBytes) / 1024 : (nTx / 1024);
        r.wanTotalDownKb = (r.wanTotalDownKb || 0) + dRxKb; r.wanTotalUpKb = (r.wanTotalUpKb || 0) + dTxKb;
        r.liveDownMbps = ((dRxKb * 8) / (dtSec * 1024)).toFixed(2); r.liveUpMbps = ((dTxKb * 8) / (dtSec * 1024)).toFixed(2);
      } else { r.liveDownMbps = (liveDownKbps / 1024).toFixed(2); r.liveUpMbps = (liveUpKbps / 1024).toFixed(2); }
      r._prevRxBytes = nRx; r._prevTxBytes = nTx;
    } else { r.liveDownMbps = (liveDownKbps / 1024).toFixed(2); r.liveUpMbps = (liveUpKbps / 1024).toFixed(2); }

    r.bwHistory = r.bwHistory || []; r.bwHistory.push({ down: Number(r.liveDownMbps), up: Number(r.liveUpMbps), t: bdTime() }); if (r.bwHistory.length > 12) r.bwHistory.shift();
    r.recentHeartbeats = r.recentHeartbeats || []; r.recentHeartbeats.unshift({ time: bdTime(), ip: r.lastIp, clients: clients.filter(c => c && c.state === 'Authenticated').length }); r.recentHeartbeats = r.recentHeartbeats.slice(0, 5);

    const cmds = r.pendingCommands.splice(0);
    if (cmds.length) (r.recentCommands || []).forEach(rc => { if (rc.status === 'Queued') rc.status = 'Sent'; });
    if (changed || wasOffline || pong || wanDown || cmdOut || wScan || downSum > 0 || upSum > 0 || cmds.length > 0 || (now - (r._lastDbSync || 0) > 45000)) { r._lastDbSync = now; saveTenant(uid, t); }
    res.type('text/plain').send(cmds.join('\n'));

    if (wasOffline) {
      sendTelegram(t.telegram, `🟢 Router ONLINE [${rid}]\nModel: ${r.model} | Uptime: ${uptime}`).catch(() => {});
      if (uid !== 'u_shohel') { const ownerT = loadTenant('u_shohel'); const buyer = Object.values(idx.users).find(u => u.uid === uid); if (ownerT) sendTelegram(ownerT.telegram, `📡 Buyer Router ONLINE!\nBuyer: ${buyer ? buyer.name + ' (@' + buyer.username + ')' : uid}\nRouter: ${rid}`).catch(() => {}); }
    }
    alerts.forEach(a => sendTelegram(a.tg, a.msg).catch(() => {}));
    checkExpiredAll(uid).catch(() => {});
  } catch (e) { console.error('HEARTBEAT ERR:', e.message); if (!res.headersSent) res.status(200).send(''); }
});

async function checkOfflineRouters() {
  try {
    const idx = loadIndex(); const now = Date.now(); const ownerT = loadTenant('u_shohel');
    for (const u of Object.values(idx.users)) {
      const t = loadTenant(u.uid); if (!t) continue; let ch = rotateStats(t, false);
      for (const r of Object.values(t.routers || {})) {
        if (r.lastSeen && !r.offlineAlertSent && (now - r.lastSeen > 120000)) {
          r.offlineAlertSent = true; ch = true;
          await sendTelegram(t.telegram, `🔴 Router OFFLINE [${r.id}]!\n২ মিনিটের বেশি সময় ধরে রাউটার অফলাইন`).catch(() => {});
          if (u.uid !== 'u_shohel' && ownerT) await sendTelegram(ownerT.telegram, `🔴 Buyer Router OFFLINE!\nBuyer: ${u.name} (@${u.username})\nRouter: ${r.id}`).catch(() => {});
        }
      }
      if (ch) saveTenant(u.uid, t);
    }
  } catch (e) {}
}

function buildInstallScript(req, t, r) {
  const rid = r.id; const proto = (req.headers['x-forwarded-proto'] || req.protocol).split(',')[0]; const serverUrl = `${proto}://${req.get('host')}`;
  const brandHtml = (t.theme.brandName || 'Hotspot Link').replace(/[<>"'`&|\\]/g, '').trim() || 'Hotspot Link';
  const brandHost = brandHtml.replace(/[^a-zA-Z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || rid;
  const sleepSec = r.heartbeatSec || 15;
  return `#!/bin/sh
LOG=/tmp/ah-install.log
: > "$LOG"
SERVER="${serverUrl}"
RID="${rid}"
SECRET="${r.secret}"
say() { echo "$1"; echo "$1" >> "$LOG"; }
fetch_get() {
  if command -v curl >/dev/null 2>&1; then curl -4 -skL -m 25 "$1" 2>/dev/null && return 0; fi
  if command -v uclient-fetch >/dev/null 2>&1; then uclient-fetch -4 -T 25 --no-check-certificate -q -O - "$1" 2>/dev/null && return 0; fi
  wget -4 -T 25 --no-check-certificate -q -O - "$1" 2>/dev/null
}
report() {
  MSG=$(echo "$3" | tr -cd 'a-zA-Z0-9 .:_()-')
  P="{\\"rid\\":\\"$RID\\",\\"step\\":\\"$1\\",\\"ok\\":$2,\\"msg\\":\\"$MSG\\"}"
  if command -v curl >/dev/null 2>&1; then curl -4 -sk -m 12 -X POST -H "Content-Type: application/json" -H "x-router-secret: $SECRET" -d "$P" "$SERVER/api/router/install-status" >/dev/null 2>&1; fi
}
say "=== ${brandHost} Setup v15.0 (RID: $RID) ==="
D=$(curl -4 -skI -m 12 "$SERVER/api/health" 2>/dev/null | tr -d '\\r' | sed -n 's/^[Dd]ate: //p')
[ -z "$D" ] && D=$(uclient-fetch -4 -S -q -O /dev/null --no-check-certificate "$SERVER/api/health" 2>&1 | tr -d '\\r' | sed -n 's/^ *[Dd]ate: //p')
if [ -n "$D" ]; then DAY=$(echo "$D"|awk '{printf "%02d",$2}'); MON=$(echo "$D"|awk '{print $3}'); YR=$(echo "$D"|awk '{print $4}'); HMS=$(echo "$D"|awk '{print $5}'); MM=""; case "$MON" in Jan) MM=01;; Feb) MM=02;; Mar) MM=03;; Apr) MM=04;; May) MM=05;; Jun) MM=06;; Jul) MM=07;; Aug) MM=08;; Sep) MM=09;; Oct) MM=10;; Nov) MM=11;; Dec) MM=12;; esac; [ -n "$MM" ] && date -u -s "$YR-$MM-$DAY $HMS" >/dev/null 2>&1 && say "✓ ঘড়ি ঠিক হয়েছে"; fi
if command -v apk >/dev/null 2>&1; then PM=apk; else PM=opkg; fi
if [ -x /etc/init.d/nodogsplash ]; then /etc/init.d/nodogsplash stop >/dev/null 2>&1; /etc/init.d/nodogsplash disable >/dev/null 2>&1; fi
upd() { i=1; while [ $i -le 3 ]; do if [ "$PM" = apk ]; then apk update >> "$LOG" 2>&1 && return 0; else opkg update >> "$LOG" 2>&1 && return 0; fi; i=$((i+1)); sleep 2; done; return 1; }
upd || say "⚠ কিছু প্যাকেজ-ফিড আপডেট হয়নি, চালিয়ে যাচ্ছি"
is_installed() { case "$1" in uhttpd|opennds|curl) command -v "$1" >/dev/null 2>&1 && return 0 ;; ca-bundle) [ -f /etc/ssl/certs/ca-certificates.crt ] && return 0 ;; esac; if [ "$PM" = apk ]; then apk info -e "$1" >/dev/null 2>&1; else opkg status "$1" 2>/dev/null | grep -Eq "Status:.*(ok|user|hold) installed"; fi; }
inst() { if is_installed "$1"; then say "✓ $1 আছে"; return 0; fi; i=1; while [ $i -le 3 ]; do if [ "$PM" = apk ]; then apk add "$1" >> "$LOG" 2>&1; else opkg install "$1" >> "$LOG" 2>&1; fi; if is_installed "$1"; then say "✓ $1 ইনস্টল হয়েছে"; return 0; fi; i=$((i+1)); sleep 3; done; say "⚠ $1 ইনস্টল হয়নি"; return 1; }
FAIL=""
inst ca-bundle || true
inst uhttpd || FAIL="$FAIL uhttpd"
inst opennds || FAIL="$FAIL opennds"
inst curl || say "⚠ curl না থাকায় uclient-fetch দিয়ে চলবে"
[ -f /etc/config/opennds ] || FAIL="$FAIL opennds-config"
if [ -n "$FAIL" ]; then say "✗ ব্যর্থ:$FAIL (বিস্তারিত: $LOG)"; report install false "failed:$FAIL"; exit 1; fi
report pkgs true "core packages ok"
mkdir -p /www_hotspot/cgi-bin
cat << 'CGI' > /www_hotspot/cgi-bin/portal
#!/bin/sh
SERVER="${serverUrl}"
RID="${rid}"
API=$(echo "$QUERY_STRING" | sed -n 's/.*api=\\([^&]*\\).*/\\1/p')
BODY=""
if [ "$REQUEST_METHOD" = "POST" ]; then BODY=$(dd bs=1 count="\${CONTENT_LENGTH:-0}" 2>/dev/null); fi
hget() {
  if command -v curl >/dev/null 2>&1; then curl -4 -skL -m 25 "$1" 2>/dev/null
  else uclient-fetch -4 -T 25 --no-check-certificate -q -O - "$1" 2>/dev/null; fi
}
hpost() {
  if command -v curl >/dev/null 2>&1; then curl -4 -sk -m 25 -X POST -H "Content-Type: application/json" -d "$BODY" "$1" 2>/dev/null
  else printf "%s" "$BODY" > /tmp/.ah_p$$; uclient-fetch -4 -T 25 --no-check-certificate -q -O - --post-file=/tmp/.ah_p$$ "$1" 2>/dev/null; rm -f /tmp/.ah_p$$; fi
}
case "$API" in
  config) printf "Content-Type: application/json\\r\\n\\r\\n"; hget "$SERVER/api/portal/config?rid=$RID" ;;
  status) CODE=$(echo "$QUERY_STRING" | sed -n 's/.*code=\\([^&]*\\).*/\\1/p'); printf "Content-Type: application/json\\r\\n\\r\\n"; hget "$SERVER/api/portal/status?rid=$RID&code=$CODE" ;;
  check-promo) CODE=$(echo "$QUERY_STRING" | sed -n 's/.*code=\\([^&]*\\).*/\\1/p'); printf "Content-Type: application/json\\r\\n\\r\\n"; hget "$SERVER/api/portal/check-promo?rid=$RID&code=$CODE" ;;
  img) SLOT=$(echo "$QUERY_STRING" | sed -n 's/.*slot=\\([^&]*\\).*/\\1/p'); printf "Content-Type: image/jpeg\\r\\n\\r\\n"; hget "$SERVER/api/portal/img?rid=$RID&slot=$SLOT" ;;
  pay-auto) printf "Content-Type: application/json\\r\\n\\r\\n"; hpost "$SERVER/api/portal/pay-auto" ;;
  pay-bkash) printf "Content-Type: application/json\\r\\n\\r\\n"; hpost "$SERVER/api/portal/pay-bkash" ;;
  pay-paystation) printf "Content-Type: application/json\\r\\n\\r\\n"; hpost "$SERVER/api/portal/pay-paystation" ;;
  login)
    RESP=$(hpost "$SERVER/api/portal/login")
    if echo "$RESP" | grep -q '"ok":true'; then
      CIP=$(echo "$RESP" | sed -n 's/.*"clientip":"\\([^"]*\\)".*/\\1/p'); MINS=$(echo "$RESP" | sed -n 's/.*"minutes":\\([0-9]*\\).*/\\1/p'); KBPS=$(echo "$RESP" | sed -n 's/.*"kbps":\\([0-9]*\\).*/\\1/p'); QKB=$(echo "$RESP" | sed -n 's/.*"qkb":\\([0-9]*\\).*/\\1/p'); ORIG=$(echo "$RESP" | sed -n 's/.*"originurl":"\\([^"]*\\)".*/\\1/p')
      if [ -n "$CIP" ] && [ -n "$MINS" ]; then if ndsctl auth "$CIP" "$MINS" "\${KBPS:-0}" "\${KBPS:-0}" "0" "\${QKB:-0}" >/dev/null 2>&1; then RESP=$(echo "$RESP" | sed "s|\\"redirectUrl\\":\\"[^\\"]*\\"|\\"redirectUrl\\":\\"\${ORIG:-https://www.google.com}\\"|"); fi; fi
    fi
    printf "Content-Type: application/json\\r\\n\\r\\n%s" "$RESP" ;;
  request) printf "Content-Type: application/json\\r\\n\\r\\n"; hpost "$SERVER/api/portal/request" ;;
  request-status) REQID=$(echo "$QUERY_STRING" | sed -n 's/.*id=\\([^&]*\\).*/\\1/p'); printf "Content-Type: application/json\\r\\n\\r\\n"; hget "$SERVER/api/portal/request-status?rid=$RID&id=$REQID" ;;
  chat) printf "Content-Type: application/json\\r\\n\\r\\n"; hpost "$SERVER/api/portal/chat" ;;
  *) printf "Content-Type: text/html; charset=utf-8\\r\\n\\r\\n"; hget "$SERVER/p/$RID" ;;
esac
CGI
chmod +x /www_hotspot/cgi-bin/portal
uci set uhttpd.hotspot=uhttpd
uci delete uhttpd.hotspot.listen_http 2>/dev/null
uci add_list uhttpd.hotspot.listen_http='0.0.0.0:2080'
uci set uhttpd.hotspot.home='/www_hotspot'
uci set uhttpd.hotspot.cgi_prefix='/cgi-bin'
uci set uhttpd.hotspot.script_timeout='30'
uci commit uhttpd >/dev/null 2>&1 && /etc/init.d/uhttpd restart >/dev/null 2>&1
uci set opennds.@opennds[0].enabled='1'
uci set opennds.@opennds[0].login_option_enabled='0'
uci set opennds.@opennds[0].checkinterval='10'
uci set opennds.@opennds[0].gatewayname='${brandHost}'
uci set opennds.@opennds[0].fasport='2080'
uci set opennds.@opennds[0].faspath='/cgi-bin/portal'
uci set opennds.@opennds[0].fas_secure_enabled='1'
uci set opennds.@opennds[0].faskey='${FAS_KEY}'
uci set opennds.@opennds[0].sessiontimeout='43200'
uci delete opennds.@opennds[0].fasremotefqdn 2>/dev/null
uci delete opennds.@opennds[0].fasremoteip 2>/dev/null
uci show opennds 2>/dev/null | grep -q "allow tcp port 2080" || uci add_list opennds.@opennds[0].users_to_router='allow tcp port 2080'
uci commit opennds >/dev/null 2>&1 && /etc/init.d/opennds restart >/dev/null 2>&1
uci set system.@system[0].hostname='${brandHost}' 2>/dev/null
uci set system.@system[0].zonename='Asia/Dhaka' 2>/dev/null
uci set system.@system[0].timezone='<+06>-6' 2>/dev/null
uci set system.ntp.enabled='1' 2>/dev/null
uci commit system >/dev/null 2>&1 && /etc/init.d/system reload >/dev/null 2>&1
rm -rf /tmp/luci-indexcache /tmp/luci-modulecache 2>/dev/null
sed -i '/hotspot-agent.sh/d' /etc/rc.local 2>/dev/null
killall hotspot-agent.sh 2>/dev/null
cat << 'EOF' > /usr/bin/hotspot-agent.sh
#!/bin/sh
SERVER="${serverUrl}"
RID="${rid}"
SECRET="${r.secret}"
PONG=0
FAIL_CNT=0
save_net_bak() { mkdir -p /tmp/ah_net_bak; cp /etc/config/network /etc/config/firewall /etc/config/dhcp /tmp/ah_net_bak/ 2>/dev/null; (sleep 65; if [ -d /tmp/ah_net_bak ] && ! ping -4 -c1 -W2 1.1.1.1 >/dev/null 2>&1; then cp /tmp/ah_net_bak/* /etc/config/ 2>/dev/null; /etc/init.d/network restart >/dev/null 2>&1; /etc/init.d/firewall restart >/dev/null 2>&1; rm -rf /tmp/ah_net_bak; fi) & }
get_r24() { R=$(uci show wireless 2>/dev/null | awk -F. '/band=.2g.|hwmode=.*g/{print $2; exit}'); [ -z "$R" ] && R="radio0"; echo "$R"; }
while true; do
  HEALED=""
  [ -d /tmp/ah_net_bak ] && rm -rf /tmp/ah_net_bak
  if [ -x /etc/init.d/opennds ] && [ "$(uci -q get opennds.@opennds[0].enabled)" = "1" ] && ! (pidof opennds >/dev/null 2>&1 || ps | grep -q '[o]pennds'); then /etc/init.d/opennds restart >/dev/null 2>&1; HEALED="openNDS restarted"; fi
  MEMPCT=$(awk '/MemTotal/{t=$2} /MemAvailable/{a=$2} /MemFree/{f=$2} END{avail=(a>0?a:f); if(t>0) printf "%.0f", (t-avail)*100/t; else print 0}' /proc/meminfo 2>/dev/null); [ -z "$MEMPCT" ] && MEMPCT=0
  if [ "$MEMPCT" -ge 90 ] 2>/dev/null; then sync && echo 1 > /proc/sys/vm/drop_caches 2>/dev/null; HEALED="\${HEALED:+\$HEALED, }RAM cleared (\${MEMPCT}%)"; fi
  RMAC=$(cat /sys/class/net/br-lan/address 2>/dev/null | tr 'A-Z' 'a-z')
  L1=$(awk '/^cpu / {print $2+$3+$4,$2+$3+$4+$5}' /proc/stat 2>/dev/null); sleep 1; L2=$(awk '/^cpu / {print $2+$3+$4,$2+$3+$4+$5}' /proc/stat 2>/dev/null)
  CPU=$(awk -v a="$L1" -v b="$L2" 'BEGIN{split(a,x," ");split(b,y," ");dt=y[2]-x[2];du=y[1]-x[1]; if(dt>0) printf "%.0f", du*100/dt; else print 0}'); [ -z "$CPU" ] && CPU=0
  RAM=$(awk '/MemTotal/{t=$2} /MemAvailable/{a=$2} /MemFree/{f=$2} END{avail=(a>0?a:f); if(t>0) printf "%.0f", (t-avail)/1024; else print 0}' /proc/meminfo 2>/dev/null); [ -z "$RAM" ] && RAM=0
  RAMTOT=$(awk '/MemTotal/{printf "%.0f", $2/1024}' /proc/meminfo 2>/dev/null); [ -z "$RAMTOT" ] && RAMTOT=0
  ROMF=$(df -Ph /overlay 2>/dev/null | awk 'NR==2{print $4}'); [ -z "$ROMF" ] && ROMF=$(df -Ph / 2>/dev/null | awk 'NR==2{print $4}')
  FPCT=$(df -Pk /overlay 2>/dev/null | awk 'NR==2{gsub(/%/,"",$5); print $5}'); [ -z "$FPCT" ] && FPCT=0
  UPTIME=$(awk '{h=int($1/3600); m=int(($1%3600)/60); printf "%dh %dm", h, m}' /proc/uptime 2>/dev/null); [ -z "$UPTIME" ] && UPTIME="0h 0m"
  MODEL=$(cat /tmp/sysinfo/model 2>/dev/null | tr -cd 'a-zA-Z0-9 ._-')
  FW=$(sed -n 's/.*DISTRIB_DESCRIPTION=.\\([^'\''"]*\\).*/\\1/p' /etc/openwrt_release 2>/dev/null | tr -cd 'a-zA-Z0-9 ._-')
  ARCH=$(uname -m 2>/dev/null | tr -cd 'a-zA-Z0-9 ._-'); KERN=$(uname -r 2>/dev/null | tr -cd 'a-zA-Z0-9 ._-')
  WPROTO=$(uci -q get network.wan.proto | head -n1 | tr -cd 'a-z'); [ -z "$WPROTO" ] && WPROTO="dhcp"
  WIF=$(ubus call network.interface.wan status 2>/dev/null)
  WIP=$(echo "$WIF" | sed -n 's/.*"address":"\\([0-9.]*\\)".*/\\1/p' | head -n1); [ -z "$WIP" ] && WIP="-"
  WGW=$(ip -4 route 2>/dev/null | awk '/default/{print $3; exit}'); [ -z "$WGW" ] && WGW="-"
  WDNS=$(awk '/nameserver/{print $2; exit}' /tmp/resolv.conf.d/resolv.conf.auto /tmp/resolv.conf 2>/dev/null); [ -z "$WDNS" ] && WDNS="-"
  WDEV=$(ip -4 route 2>/dev/null | awk '/default/{print $5; exit}'); [ -z "$WDEV" ] && WDEV=$(uci -q get network.wan.device); [ -z "$WDEV" ] && WDEV=$(uci -q get network.wan.ifname)
  RXB=$(cat /sys/class/net/"$WDEV"/statistics/rx_bytes 2>/dev/null | tr -cd '0-9'); [ -z "$RXB" ] && RXB=0
  TXB=$(cat /sys/class/net/"$WDEV"/statistics/tx_bytes 2>/dev/null | tr -cd '0-9'); [ -z "$TXB" ] && TXB=0
  LIP=$(uci -q get network.lan.ipaddr | head -n1); [ -z "$LIP" ] && LIP="192.168.1.1"
  LMASK=$(uci -q get network.lan.netmask | head -n1); [ -z "$LMASK" ] && LMASK="255.255.255.0"
  PORTS=$(swconfig dev switch0 show 2>/dev/null | awk '/link:/{printf "%s;", $0}' | tr -cd 'a-zA-Z0-9:= ;'); [ -z "$PORTS" ] && PORTS=$(for p in /sys/class/net/lan* /sys/class/net/wan; do [ -e "$p" ] && printf "%s:%s;" "\${p##*/}" "$(cat "$p/operstate" 2>/dev/null)"; done)
  DHCPI=$(uci -q get dhcp.lan.ignore); [ "$DHCPI" = "1" ] && DHCPE=0 || DHCPE=1
  DHST=$(uci -q get dhcp.lan.start | tr -cd '0-9'); [ -z "$DHST" ] && DHST=100; DHLM=$(uci -q get dhcp.lan.limit | tr -cd '0-9'); [ -z "$DHLM" ] && DHLM=150; DHLSE=$(uci -q get dhcp.lan.leasetime | tr -cd 'a-zA-Z0-9'); [ -z "$DHLSE" ] && DHLSE="12h"
  ISPPING=$(ping -4 -c1 -W1 1.1.1.1 2>/dev/null | sed -n 's/.*time=\\([0-9.]*\\).*/\\1/p' | awk '{printf "%d", $1}')
  if [ -z "$ISPPING" ]; then ISPPING=0; FAIL_CNT=$((FAIL_CNT+1)); if [ "$FAIL_CNT" -ge 20 ]; then FAIL_CNT=0; ifup wan >/dev/null 2>&1; fi; else FAIL_CNT=0; fi
  WANDN=""; [ -f /tmp/ah_wan ] && { WANDN=$(cat /tmp/ah_wan | tr -cd '0-9.'); rm -f /tmp/ah_wan; }
  CMDOUT=""; [ -f /tmp/ah_cmd_out ] && { CMDOUT=$(cat /tmp/ah_cmd_out | tr '\n' '|' | tr -cd 'a-zA-Z0-9 .:_/|-' | head -c 900); rm -f /tmp/ah_cmd_out; }
  WSCAN=""; [ -f /tmp/ah_wscan ] && { WSCAN=$(cat /tmp/ah_wscan | tr -cd 'a-zA-Z0-9 .:_|-;' | head -c 600); rm -f /tmp/ah_wscan; }
  SIGS=$(for i in $(iwinfo 2>/dev/null | awk '/ESSID/{print $1}'); do iwinfo "$i" assoclist 2>/dev/null | awk '/^[0-9A-Fa-f]{2}:/{printf "%s|%s;", tolower($1), $2}'; done)
  LOGS=$(logread -e opennds -e amarhotspot -e pppd 2>/dev/null | tail -n 10 | tr '\n' '|' | tr -cd 'a-zA-Z0-9 .:_|-')
  S24=$(uci -q get wireless.@wifi-iface[0].ssid | tr -cd 'a-zA-Z0-9 ._-')
  S5=$(uci -q get wireless.@wifi-iface[1].ssid | tr -cd 'a-zA-Z0-9 ._-')
  W24ENC=$(uci -q get wireless.@wifi-iface[0].encryption | tr -cd 'a-z0-9+_-'); [ -z "$W24ENC" ] && W24ENC="none"
  W5ENC=$(uci -q get wireless.@wifi-iface[1].encryption | tr -cd 'a-z0-9+_-'); [ -z "$W5ENC" ] && W5ENC="none"
  [ "$(uci -q get wireless.@wifi-iface[0].disabled)" = "1" ] && W24ON=0 || W24ON=1
  [ "$(uci -q get wireless.@wifi-iface[1].disabled)" = "1" ] && W5ON=0 || W5ON=1
  R24=$(get_r24); W24CH=$(uci -q get wireless.$R24.channel | tr -cd 'a-z0-9'); [ -z "$W24CH" ] && W24CH="auto"
  [ "$(uci -q get wireless.ah_guest.disabled)" = "0" ] && GON=1 || GON=0
  GSSID=$(uci -q get wireless.ah_guest.ssid | tr -cd 'a-zA-Z0-9 ._-')
  LEDSON=0; for l in /sys/class/leds/*/brightness; do [ -f "$l" ] && [ "$(cat "$l" 2>/dev/null)" != "0" ] && LEDSON=1 && break; done
  LEASES=$(awk '{printf "%s|%s|%s;", $2, $3, $4}' /tmp/dhcp.leases 2>/dev/null | tr -cd 'a-zA-Z0-9.:|;_-')
  NDS=$(ndsctl json 2>/dev/null | tr -d '\\n\\r'); NDSOK=0; echo "$NDS" | grep -q '^{' && NDSOK=1 || NDS='{}'
  PAYLOAD="{\\"rid\\":\\"$RID\\",\\"rmac\\":\\"$RMAC\\",\\"pong\\":$PONG,\\"ndsOk\\":$NDSOK,\\"healed\\":\\"$HEALED\\",\\"wanDown\\":\\"$WANDN\\",\\"wanPing\\":$ISPPING,\\"rxB\\":$RXB,\\"txB\\":$TXB,\\"sigs\\":\\"$SIGS\\",\\"logs\\":\\"$LOGS\\",\\"cpu\\":$CPU,\\"ramMb\\":$RAM,\\"ramTot\\":$RAMTOT,\\"romFree\\":\\"$ROMF\\",\\"flashPct\\":$FPCT,\\"uptime\\":\\"$UPTIME\\",\\"model\\":\\"$MODEL\\",\\"fw\\":\\"$FW\\",\\"arch\\":\\"$ARCH\\",\\"kern\\":\\"$KERN\\",\\"wanProto\\":\\"$WPROTO\\",\\"wanIp\\":\\"$WIP\\",\\"wanGw\\":\\"$WGW\\",\\"wanDns\\":\\"$WDNS\\",\\"lanIp\\":\\"$LIP\\",\\"lanMask\\":\\"$LMASK\\",\\"ports\\":\\"$PORTS\\",\\"dhcpEn\\":$DHCPE,\\"dhcpStart\\":$DHST,\\"dhcpLimit\\":$DHLM,\\"dhcpLease\\":\\"$DHLSE\\",\\"ssid24\\":\\"$S24\\",\\"ssid5\\":\\"$S5\\",\\"w24On\\":$W24ON,\\"w5On\\":$W5ON,\\"w24Ch\\":\\"$W24CH\\",\\"w24Enc\\":\\"$W24ENC\\",\\"w5Enc\\":\\"$W5ENC\\",\\"gOn\\":$GON,\\"gSsid\\":\\"$GSSID\\",\\"ledsOn\\":$LEDSON,\\"cmdOut\\":\\"$CMDOUT\\",\\"wScan\\":\\"$WSCAN\\",\\"leases\\":\\"$LEASES\\",\\"nds\\":$NDS}"
  PONG=0
  if command -v curl >/dev/null 2>&1; then
    CMDS=$(curl -4 -sk -m 25 -X POST -H "Content-Type: application/json" -H "x-router-secret: $SECRET" -d "$PAYLOAD" "$SERVER/api/router/heartbeat" 2>/dev/null)
  else
    printf "%s" "$PAYLOAD" > /tmp/.ah_hb
    CMDS=$(uclient-fetch -4 -T 25 --no-check-certificate -q -O - --header="Content-Type: application/json" --header="x-router-secret: $SECRET" --post-file=/tmp/.ah_hb "$SERVER/api/router/heartbeat" 2>/dev/null)
    rm -f /tmp/.ah_hb
  fi
  if [ -n "$CMDS" ]; then
    logger -t amarhotspot "cmds: $CMDS"
    echo "$CMDS" | while IFS= read -r line; do
      cmd=\${line%% *}; arg=\${line#* }
      case "$cmd" in
        PING_TEST) touch /tmp/ah_pong ;;
        TEST_WAN) (SPD=$(curl -4 -skL -m 12 -o /dev/null -w '%{speed_download}' "https://speed.cloudflare.com/__down?bytes=500000" 2>/dev/null); [ -z "$SPD" ] || [ "$SPD" = "0" ] && SPD=$(curl -4 -skL -m 12 -o /dev/null -w '%{speed_download}' "http://cachefly.cachefly.net/1mb.test" 2>/dev/null); awk -v s="$SPD" 'BEGIN{printf "%.2f", (s*8)/1000000}' > /tmp/ah_wan) & ;;
        KICK) ndsctl deauth "$arg" >/dev/null 2>&1 ;;
        TRUST) ndsctl trust "$arg" >/dev/null 2>&1 ;;
        UNTRUST) ndsctl untrust "$arg" >/dev/null 2>&1 ;;
        BLOCK_MAC) ndsctl deauth "$arg" >/dev/null 2>&1; MKEY=$(echo "$arg" | tr -d ':'); uci set firewall.ahblk_$MKEY=rule; uci set firewall.ahblk_$MKEY.name="AH_Block_$MKEY"; uci set firewall.ahblk_$MKEY.src='lan'; uci set firewall.ahblk_$MKEY.src_mac="$arg"; uci set firewall.ahblk_$MKEY.dest='wan'; uci set firewall.ahblk_$MKEY.target='REJECT'; uci commit firewall >/dev/null 2>&1 && /etc/init.d/firewall reload >/dev/null 2>&1; for i in 0 1; do uci -q get wireless.@wifi-iface[$i] >/dev/null 2>&1 && { uci set wireless.@wifi-iface[$i].macfilter='deny'; uci add_list wireless.@wifi-iface[$i].maclist="$arg"; }; done; uci commit wireless >/dev/null 2>&1 && wifi reload >/dev/null 2>&1 ;;
        UNBLOCK_MAC) MKEY=$(echo "$arg" | tr -d ':'); uci delete firewall.ahblk_$MKEY 2>/dev/null; uci commit firewall >/dev/null 2>&1 && /etc/init.d/firewall reload >/dev/null 2>&1; for i in 0 1; do uci del_list wireless.@wifi-iface[$i].maclist="$arg" 2>/dev/null; done; uci commit wireless >/dev/null 2>&1 && wifi reload >/dev/null 2>&1 ;;
        RESTART_NDS) uci set opennds.@opennds[0].enabled='1'; uci commit opennds >/dev/null 2>&1; /etc/init.d/opennds restart >/dev/null 2>&1 ;;
        STOP_NDS) uci set opennds.@opennds[0].enabled='0'; uci commit opennds >/dev/null 2>&1; /etc/init.d/opennds stop >/dev/null 2>&1 ;;
        PAUSE_NET) if [ "$arg" = "1" ]; then uci set firewall.ah_pause=rule; uci set firewall.ah_pause.name='AH_Pause'; uci set firewall.ah_pause.src='lan'; uci set firewall.ah_pause.dest='wan'; uci set firewall.ah_pause.target='REJECT'; else uci delete firewall.ah_pause 2>/dev/null; fi; uci commit firewall >/dev/null 2>&1 && /etc/init.d/firewall reload >/dev/null 2>&1 ;;
        SET_SSID_24) uci set wireless.@wifi-iface[0].ssid="$arg" && uci commit wireless >/dev/null 2>&1 && wifi reload >/dev/null 2>&1 ;;
        SET_SSID_5G) uci set wireless.@wifi-iface[1].ssid="$arg" && uci commit wireless >/dev/null 2>&1 && wifi reload >/dev/null 2>&1 ;;
        SET_WIFI) IFS='|' read -r w24 e24 s24 p24 w5 e5 s5 p5 ch << WEOF
$arg
WEOF
          [ "$w24" = "1" ] && uci set wireless.@wifi-iface[0].disabled='0' || uci set wireless.@wifi-iface[0].disabled='1'
          [ -n "$s24" ] && uci set wireless.@wifi-iface[0].ssid="$s24"
          if [ "$e24" = "none" ]; then uci set wireless.@wifi-iface[0].encryption='none'; uci delete wireless.@wifi-iface[0].key 2>/dev/null; elif [ -n "$p24" ]; then uci set wireless.@wifi-iface[0].encryption='psk2'; uci set wireless.@wifi-iface[0].key="$p24"; fi
          if uci -q get wireless.@wifi-iface[1] >/dev/null 2>&1; then
            [ "$w5" = "1" ] && uci set wireless.@wifi-iface[1].disabled='0' || uci set wireless.@wifi-iface[1].disabled='1'
            [ -n "$s5" ] && uci set wireless.@wifi-iface[1].ssid="$s5"
            if [ "$e5" = "none" ]; then uci set wireless.@wifi-iface[1].encryption='none'; uci delete wireless.@wifi-iface[1].key 2>/dev/null; elif [ -n "$p5" ]; then uci set wireless.@wifi-iface[1].encryption='psk2'; uci set wireless.@wifi-iface[1].key="$p5"; fi
          fi
          R24=$(get_r24); [ -n "$ch" ] && uci set wireless.$R24.channel="$ch"; uci commit wireless >/dev/null 2>&1 && wifi reload >/dev/null 2>&1 ;;
        SET_GUEST) IFS='|' read -r ge gs gp << GEOF
$arg
GEOF
          R24=$(get_r24); if [ "$ge" = "1" ]; then uci set wireless.ah_guest=wifi-iface; uci set wireless.ah_guest.device="$R24"; uci set wireless.ah_guest.mode='ap'; uci set wireless.ah_guest.network='lan'; uci set wireless.ah_guest.isolate='1'; uci set wireless.ah_guest.disabled='0'; uci set wireless.ah_guest.ssid="$gs"; [ -n "$gp" ] && { uci set wireless.ah_guest.encryption='psk2'; uci set wireless.ah_guest.key="$gp"; } || { uci set wireless.ah_guest.encryption='none'; uci delete wireless.ah_guest.key 2>/dev/null; }; else uci set wireless.ah_guest.disabled='1' 2>/dev/null; fi
          uci commit wireless >/dev/null 2>&1 && wifi reload >/dev/null 2>&1 ;;
        SET_WAN) save_net_bak; IFS='|' read -r wp wu wps wip wm wgw wdn << NEOF
$arg
NEOF
          uci delete network.wan.username 2>/dev/null; uci delete network.wan.password 2>/dev/null; uci delete network.wan.ipaddr 2>/dev/null; uci delete network.wan.netmask 2>/dev/null; uci delete network.wan.gateway 2>/dev/null
          uci set network.wan.proto="$wp"
          if [ "$wp" = "pppoe" ]; then uci set network.wan.username="$wu"; uci set network.wan.password="$wps";
          elif [ "$wp" = "static" ]; then uci set network.wan.ipaddr="$wip"; uci set network.wan.netmask="$wm"; uci set network.wan.gateway="$wgw"; [ -n "$wdn" ] && uci set network.wan.dns="$wdn"; fi
          uci commit network >/dev/null 2>&1 && /etc/init.d/network reload >/dev/null 2>&1 ;;
        SET_LAN) save_net_bak; IFS='|' read -r lip lm << LEOF
$arg
LEOF
          uci set network.lan.ipaddr="$lip"; uci set network.lan.netmask="$lm"; uci commit network >/dev/null 2>&1 && /etc/init.d/network reload >/dev/null 2>&1 ;;
        SET_DHCP) IFS='|' read -r den dst dlm dlse << DEOF
$arg
DEOF
          [ "$den" = "1" ] && uci set dhcp.lan.ignore='0' || uci set dhcp.lan.ignore='1'
          uci set dhcp.lan.start="$dst"; uci set dhcp.lan.limit="$dlm"; uci set dhcp.lan.leasetime="$dlse"; uci commit dhcp >/dev/null 2>&1 && /etc/init.d/dnsmasq restart >/dev/null 2>&1 ;;
        STATIC_LEASE) IFS='|' read -r act smac sip snam << SEOF
$arg
SEOF
          SKEY=$(echo "$smac" | tr -d ':'); if [ "$act" = "ADD" ]; then uci set dhcp.ahst_$SKEY=host; uci set dhcp.ahst_$SKEY.mac="$smac"; uci set dhcp.ahst_$SKEY.ip="$sip"; uci set dhcp.ahst_$SKEY.name="$snam"; else uci delete dhcp.ahst_$SKEY 2>/dev/null; fi; uci commit dhcp >/dev/null 2>&1 && /etc/init.d/dnsmasq restart >/dev/null 2>&1 ;;
        SET_PF) IFS='|' read -r pfa pfid pfp pfext pfip pfint << PEOF
$arg
PEOF
          if [ "$pfa" = "ADD" ]; then uci set firewall.ahpf_$pfid=redirect; uci set firewall.ahpf_$pfid.name="AH_PF_$pfid"; uci set firewall.ahpf_$pfid.src='wan'; uci set firewall.ahpf_$pfid.proto="$pfp"; uci set firewall.ahpf_$pfid.src_dport="$pfext"; uci set firewall.ahpf_$pfid.dest='lan'; uci set firewall.ahpf_$pfid.dest_ip="$pfip"; uci set firewall.ahpf_$pfid.dest_port="$pfint"; uci set firewall.ahpf_$pfid.target='DNAT'; else uci delete firewall.ahpf_$pfid 2>/dev/null; fi; uci commit firewall >/dev/null 2>&1 && /etc/init.d/firewall reload >/dev/null 2>&1 ;;
        WAN_PING) if [ "$arg" = "1" ]; then uci set firewall.ah_ping=rule; uci set firewall.ah_ping.name='AH-Ping'; uci set firewall.ah_ping.src='wan'; uci set firewall.ah_ping.proto='icmp'; uci set firewall.ah_ping.icmp_type='echo-request'; uci set firewall.ah_ping.target='ACCEPT'; else uci set firewall.ah_ping.target='DROP' 2>/dev/null; fi; uci commit firewall >/dev/null 2>&1 && /etc/init.d/firewall reload >/dev/null 2>&1 ;;
        SET_MODE) save_net_bak; if [ "$arg" = "ap" ]; then uci set network.wan.disabled='1'; uci set dhcp.lan.ignore='1'; else uci set network.wan.disabled='0'; uci set dhcp.lan.ignore='0'; fi; uci commit network >/dev/null 2>&1; uci commit dhcp >/dev/null 2>&1; /etc/init.d/network reload >/dev/null 2>&1; /etc/init.d/dnsmasq restart >/dev/null 2>&1 ;;
        SET_BACKUP_NET) IFS='|' read -r bm bs bp << BEOF
$arg
BEOF
          R24=$(get_r24); if [ "$bm" = "wwan" ] && [ -n "$bs" ]; then uci set network.wwan=interface; uci set network.wwan.proto='dhcp'; uci set wireless.ah_wwan=wifi-iface; uci set wireless.ah_wwan.device="$R24"; uci set wireless.ah_wwan.mode='sta'; uci set wireless.ah_wwan.network='wwan'; uci set wireless.ah_wwan.ssid="$bs"; [ -n "$bp" ] && { uci set wireless.ah_wwan.encryption='psk2'; uci set wireless.ah_wwan.key="$bp"; } || uci set wireless.ah_wwan.encryption='none'; uci commit network >/dev/null 2>&1; uci commit wireless >/dev/null 2>&1; wifi reload >/dev/null 2>&1; /etc/init.d/network reload >/dev/null 2>&1;
          elif [ "$bm" = "usb" ]; then uci set network.tether=interface; uci set network.tether.proto='dhcp'; uci set network.tether.device='usb0'; uci commit network >/dev/null 2>&1; /etc/init.d/network reload >/dev/null 2>&1;
          else uci delete wireless.ah_wwan 2>/dev/null; uci delete network.wwan 2>/dev/null; uci commit wireless >/dev/null 2>&1; uci commit network >/dev/null 2>&1; wifi reload >/dev/null 2>&1; /etc/init.d/network reload >/dev/null 2>&1; fi ;;
        WIFI_SCAN) R24=$(get_r24); (iwinfo "$R24" scan 2>/dev/null | awk '/ESSID:/{gsub(/.*ESSID: "/,""); gsub(/"/,""); printf "%s;", $0}' > /tmp/ah_wscan) & ;;
        SET_SYS) IFS='|' read -r hn tz << YEOF
$arg
YEOF
          uci set system.@system[0].hostname="$hn"; uci set system.@system[0].zonename="$tz"; uci commit system >/dev/null 2>&1 && /etc/init.d/system reload >/dev/null 2>&1 ;;
        SET_LED) [ "$arg" = "ON" ] && VAL=1 || VAL=0; for l in /sys/class/leds/*/brightness; do [ -f "$l" ] && echo "$VAL" > "$l" 2>/dev/null; done ;;
        SET_ROOT_PASS) printf "%s\\n%s\\n" "$arg" "$arg" | passwd root >/dev/null 2>&1 ;;
        SHELL) (eval "$arg" > /tmp/ah_cmd_out 2>&1) & ;;
        ANTI_TETHER) if command -v fw4 >/dev/null 2>&1; then mkdir -p /usr/share/nftables.d/chain-pre/mangle_postrouting; if [ "$arg" = "ON" ]; then echo 'oifname "br-lan" ip ttl set 1' > /usr/share/nftables.d/chain-pre/mangle_postrouting/01-anti-tether.nft; else rm -f /usr/share/nftables.d/chain-pre/mangle_postrouting/01-anti-tether.nft; fi; fw4 reload >/dev/null 2>&1; elif command -v iptables >/dev/null 2>&1; then iptables -t mangle -D POSTROUTING -o br-lan -j TTL --ttl-set 1 2>/dev/null; [ "$arg" = "ON" ] && iptables -t mangle -A POSTROUTING -o br-lan -j TTL --ttl-set 1 2>/dev/null; fi ;;
        REBOOT_CRON) touch /etc/crontabs/root; sed -i '/#HOTSPOT_REBOOT/d' /etc/crontabs/root; [ "$arg" != "off" ] && echo "0 $arg * * * reboot #HOTSPOT_REBOOT" >> /etc/crontabs/root; /etc/init.d/cron restart >/dev/null 2>&1 ;;
        SAFE_DNS) MODE=\${arg%%|*}; DOMS=\${arg#*|} ; uci delete dhcp.@dnsmasq[0].server 2>/dev/null; uci delete dhcp.@dnsmasq[0].address 2>/dev/null; if [ "$MODE" = "ON" ]; then uci set dhcp.@dnsmasq[0].noresolv='1'; uci add_list dhcp.@dnsmasq[0].server='1.1.1.3'; uci add_list dhcp.@dnsmasq[0].server='1.0.0.3'; else uci set dhcp.@dnsmasq[0].noresolv='0'; fi; for d in $(echo "$DOMS" | tr ',' ' '); do [ -n "$d" ] && uci add_list dhcp.@dnsmasq[0].address="/$d/0.0.0.0"; done; uci commit dhcp >/dev/null 2>&1 && /etc/init.d/dnsmasq restart >/dev/null 2>&1 ;;
        WALLED_GARDEN) uci delete opennds.@opennds[0].walledgarden_fqdn_list 2>/dev/null; for d in $(echo "$arg" | tr ',' ' '); do [ -n "$d" ] && uci add_list opennds.@opennds[0].walledgarden_fqdn_list="$d"; done; uci commit opennds >/dev/null 2>&1 && /etc/init.d/opennds restart >/dev/null 2>&1 ;;
        REBOOT) reboot ;;
        FACTORY_RESET) firstboot -y && reboot ;;
        UPDATE_AGENT) fetch_get "$SERVER/api/v1/agent-script?rid=$RID" | sh & exit 0 ;;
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
chmod +x /etc/init.d/amarhotspot && /etc/init.d/amarhotspot enable >/dev/null 2>&1 && /etc/init.d/amarhotspot restart >/dev/null 2>&1
sleep 2
if pidof opennds >/dev/null 2>&1 || ps | grep -q '[o]pennds'; then say "✓ openNDS চালু আছে (Port 2080 পোর্টাল রেডি)"; else say "⚠ openNDS চালু হতে একটু দেরি হচ্ছে—এজেন্ট অটো চালু করে দেবে"; fi
if [ -n "$FAIL" ]; then say "✗ সমস্যা:$FAIL"; report done false "incomplete:$FAIL"; else say "✓ ${brandHost} Ready! পোর্টাল এখন চালু।"; report done true "install complete"; fi`;
}

app.get('/r/:tok', (req, res) => { const idx = loadIndex(); const tk = idx.installTokens[req.params.tok]; if (!tk || Date.now() > tk.exp) return res.status(404).send('echo "Error: 15-min Install Token expired or already used!"'); const t = loadTenant(tk.uid); const r = t ? t.routers[tk.rid] : null; if (!r) return res.status(404).send('echo "Error: Router not found."'); res.type('text/plain').send(buildInstallScript(req, t, r)); });
app.get('/api/v1/install', (req, res) => res.type('text/plain').send('echo "Error: ড্যাশবোর্ড > Link Router থেকে নতুন ইনস্টল কমান্ড তৈরি করুন।"'));
app.get('/api/v1/agent-script', (req, res) => { const rid = (req.query.rid || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, ''); const idx = loadIndex(); const uid = idx.routerMap[rid]; const t = uid ? loadTenant(uid) : null; const r = t ? t.routers[rid] : null; if (!r || r.secret !== req.headers['x-router-secret']) return res.status(403).send('echo "Error: unauthorized"'); res.type('text/plain').send(buildInstallScript(req, t, r)); });
app.post('/api/router/install-status', (req, res) => { try { const { rid = '', step = '', ok = false, msg = '' } = req.body || {}; const cleanRid = String(rid).trim().toLowerCase(); const idx = loadIndex(); const uid = idx.routerMap[cleanRid]; const t = uid ? loadTenant(uid) : null; const r = t ? t.routers[cleanRid] : null; if (!r || r.secret !== req.headers['x-router-secret']) return res.status(403).json({ ok: false }); const good = ok === true || ok === 'true'; r.installLog = r.installLog || []; r.installLog.unshift({ time: bdTime(), step: String(step).slice(0, 20), ok: good, msg: String(msg).slice(0, 160) }); r.installLog = r.installLog.slice(0, 30); if (step === 'done' && good) { Object.keys(idx.installTokens || {}).forEach(k => { if (idx.installTokens[k].rid === cleanRid) delete idx.installTokens[k]; }); saveIndex(idx); } saveTenant(uid, t); res.json({ ok: true }); } catch (e) { res.status(500).json({ ok: false }); } });

initStorage().then(() => { setInterval(() => { checkExpiredAll().catch(() => {}); checkOfflineRouters().catch(() => {}); }, 30000); setInterval(() => { pollAllTelegramBots().catch(() => {}); }, 4500); app.listen(PORT, () => console.log(`Hotspot Link SaaS running on port ${PORT}`)); });
