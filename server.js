'use strict';

/**
 * Ad-Unlock Video Bot
 * Telegram bot + Mini App (Monetag rewarded ads) + Admin panel
 * Database: Firebase Firestore  |  Hosting: Render (from GitHub)
 */

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { Telegraf } = require('telegraf');
const admin = require('firebase-admin');

// ─────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────
const BOT_TOKEN = process.env.BOT_TOKEN;
// অ্যাডমিন কি: Render Environment-এ ADMIN_KEY নামে দিন (পুরনো নাম ADMIN_PASSWORD-ও চলবে)
const ADMIN_PASSWORD = process.env.ADMIN_KEY || process.env.ADMIN_PASSWORD;
const PORT = process.env.PORT || 3000;
const APP_URL = (process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');

function requireEnv(name, value) {
  if (!value) {
    console.error(`❌ Environment variable ${name} সেট করা নেই।`);
    process.exit(1);
  }
}
requireEnv('BOT_TOKEN', BOT_TOKEN);
requireEnv('ADMIN_KEY', ADMIN_PASSWORD);
requireEnv('FIREBASE_SERVICE_ACCOUNT', process.env.FIREBASE_SERVICE_ACCOUNT);

const SESSION_SECRET =
  process.env.SESSION_SECRET ||
  crypto.createHash('sha256').update(`${ADMIN_PASSWORD}::${BOT_TOKEN}`).digest('hex');

// ─────────────────────────────────────────────────────────────
// Firebase
// ─────────────────────────────────────────────────────────────
function loadServiceAccount() {
  let raw = process.env.FIREBASE_SERVICE_ACCOUNT.trim();
  if (!raw.startsWith('{')) raw = Buffer.from(raw, 'base64').toString('utf8'); // base64 হলেও চলবে
  const sa = JSON.parse(raw);
  if (sa.private_key) sa.private_key = sa.private_key.replace(/\\n/g, '\n');
  return sa;
}

admin.initializeApp({ credential: admin.credential.cert(loadServiceAccount()) });
const db = admin.firestore();
db.settings({ ignoreUndefinedProperties: true });
const { FieldValue, FieldPath } = admin.firestore;

const usersCol = db.collection('users');
const videosCol = db.collection('videos');
const statsDoc = db.collection('stats').doc('global');
const settingsDoc = db.collection('config').doc('settings');

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();

function httpError(status, code) {
  const e = new Error(code);
  e.status = status;
  e.code = code;
  return e;
}
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const hmac = (data) => crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function isHttpUrl(s) {
  return typeof s === 'string' && /^https?:\/\/\S+$/i.test(s.trim());
}
function isVideoLink(s) {
  return typeof s === 'string' && /^(https?:\/\/|tg:\/\/)\S+$/i.test(s.trim());
}

// ─────────────────────────────────────────────────────────────
// Settings (cached)
// ─────────────────────────────────────────────────────────────
const DEFAULT_SETTINGS = {
  zoneId: '', // Monetag zone ID
  sdkSrc: '//libtl.com/sdk.js', // Monetag SDK URL
  defaultAdsRequired: 3, // প্রতি ভিডিওর ডিফল্ট অ্যাড সংখ্যা
  minAdSeconds: 5, // অ্যাড টাইমার: বাটনে চাপার পর কত সেকেন্ড অপেক্ষা করলে কাউন্ট হবে
  testMode: false, // true হলে আসল অ্যাড না দেখিয়ে সিমুলেট করবে
  welcomeMessage: 'স্বাগতম! 🎬\nঅ্যাড দেখে আপনার পছন্দের ভিডিও আনলক করুন। নিচের বাটনে চাপ দিন 👇',
  buttonText: '🎬 ভিডিও দেখুন',
};

let settingsCache = { at: 0, data: null };
async function getSettings(force = false) {
  if (!force && settingsCache.data && now() - settingsCache.at < 30000) return settingsCache.data;
  const snap = await settingsDoc.get();
  const data = { ...DEFAULT_SETTINGS, ...(snap.exists ? snap.data() : {}) };
  settingsCache = { at: now(), data };
  return data;
}
const invalidateSettings = () => (settingsCache = { at: 0, data: null });

// ─────────────────────────────────────────────────────────────
// Videos (cached)
// ─────────────────────────────────────────────────────────────
let videosCache = { at: 0, list: null };
async function getVideos(force = false) {
  if (!force && videosCache.list && now() - videosCache.at < 20000) return videosCache.list;
  const snap = await videosCol.orderBy('createdAt', 'desc').get();
  const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  videosCache = { at: now(), list };
  return list;
}
const invalidateVideos = () => (videosCache = { at: 0, list: null });

function requiredFor(video, settings) {
  const n = parseInt(video.adsRequired, 10);
  return n > 0 ? n : settings.defaultAdsRequired;
}
function isUnlocked(user, video, settings) {
  const progress = (user.progress && user.progress[video.id]) || 0;
  return (user.unlocked || []).includes(video.id) || progress >= requiredFor(video, settings);
}

// ─────────────────────────────────────────────────────────────
// Users
// ─────────────────────────────────────────────────────────────
async function upsertUser(from, { fromBot = false } = {}) {
  const ref = usersCol.doc(String(from.id));
  const snap = await ref.get();
  const base = {
    firstName: from.first_name || '',
    lastName: from.last_name || '',
    username: from.username || '',
    usernameLower: (from.username || '').toLowerCase(),
    languageCode: from.language_code || '',
    lastSeen: now(),
  };
  if (!snap.exists) {
    const data = {
      ...base,
      id: String(from.id),
      joinedAt: now(),
      banned: false,
      botBlocked: false,
      progress: {},
      unlocked: [],
      adsWatched: 0,
      pendingAd: null,
    };
    await ref.set(data);
    return data;
  }
  const upd = { ...base };
  if (fromBot) upd.botBlocked = false;
  await ref.update(upd);
  return { ...snap.data(), ...upd };
}

async function setBotBlocked(userId, value) {
  try {
    await usersCol.doc(String(userId)).update({ botBlocked: !!value });
  } catch (_) {
    /* ইউজার ডক না থাকলে ইগনোর */
  }
}

// ─────────────────────────────────────────────────────────────
// Telegram initData validation
// ─────────────────────────────────────────────────────────────
function validateInitData(initData) {
  if (!initData || typeof initData !== 'string') return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');

  const entries = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');

  const a = Buffer.from(calc, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  const authDate = parseInt(params.get('auth_date') || '0', 10);
  if (!authDate || Date.now() / 1000 - authDate > 86400) return null; // ২৪ ঘণ্টার বেশি পুরনো হলে বাতিল

  try {
    const user = JSON.parse(params.get('user') || 'null');
    if (!user || !user.id) return null;
    return user;
  } catch (_) {
    return null;
  }
}

// Mini App auth middleware
const appAuth = wrap(async (req, res, next) => {
  const tgUser = validateInitData(req.get('x-init-data'));
  if (!tgUser) throw httpError(401, 'invalid_init_data');

  let user;
  if (req.path === '/init') {
    user = await upsertUser(tgUser);
  } else {
    const snap = await usersCol.doc(String(tgUser.id)).get();
    user = snap.exists ? snap.data() : await upsertUser(tgUser);
  }
  if (user.banned) throw httpError(403, 'banned');

  req.tgUser = tgUser;
  req.userRef = usersCol.doc(String(tgUser.id));
  req.userData = user;
  next();
});

// ─────────────────────────────────────────────────────────────
// Admin auth (stateless signed token)
// ─────────────────────────────────────────────────────────────
function signAdminToken() {
  const body = b64url(JSON.stringify({ role: 'admin', exp: now() + 12 * 3600 * 1000 }));
  return `${body}.${hmac(body)}`;
}
function verifyAdminToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return false;
  const [body, sig] = token.split('.');
  if (!safeEqual(sig, hmac(body))) return false;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return p.role === 'admin' && p.exp > now();
  } catch (_) {
    return false;
  }
}
const adminAuth = (req, res, next) => {
  const h = req.get('authorization') || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!verifyAdminToken(token)) return res.status(401).json({ error: 'unauthorized' });
  res.set('Cache-Control', 'no-store');
  next();
};

const loginAttempts = new Map(); // ip -> {count, resetAt}
function loginLimited(ip) {
  const rec = loginAttempts.get(ip);
  if (!rec || rec.resetAt < now()) return false;
  return rec.count >= 8;
}
function loginFailed(ip) {
  const rec = loginAttempts.get(ip);
  if (!rec || rec.resetAt < now()) loginAttempts.set(ip, { count: 1, resetAt: now() + 15 * 60 * 1000 });
  else rec.count++;
}

// ─────────────────────────────────────────────────────────────
// Telegram bot
// ─────────────────────────────────────────────────────────────
const bot = new Telegraf(BOT_TOKEN);
let botUsername = '';

function openAppMarkup(text) {
  if (!APP_URL) return undefined;
  return { inline_keyboard: [[{ text: text || '🎬 ভিডিও দেখুন', web_app: { url: APP_URL } }]] };
}

bot.start(async (ctx) => {
  const user = await upsertUser(ctx.from, { fromBot: true });
  if (user.banned) return ctx.reply('⛔ আপনাকে এই বট ব্যবহার করা থেকে ব্লক করা হয়েছে।');
  const s = await getSettings();
  return ctx.reply(s.welcomeMessage, { reply_markup: openAppMarkup(s.buttonText) });
});

bot.on('my_chat_member', async (ctx) => {
  const upd = ctx.myChatMember;
  if (!upd || upd.chat.type !== 'private') return;
  const status = upd.new_chat_member.status;
  if (status === 'kicked') await setBotBlocked(upd.from.id, true);
  else if (status === 'member') await setBotBlocked(upd.from.id, false);
});

bot.on('message', async (ctx) => {
  if (ctx.chat.type !== 'private') return;
  const user = await upsertUser(ctx.from, { fromBot: true });
  if (user.banned) return;
  const s = await getSettings();
  return ctx.reply('ভিডিও দেখতে নিচের বাটনে চাপ দিন 👇', { reply_markup: openAppMarkup(s.buttonText) });
});

bot.catch((err) => console.error('Bot error:', err && err.message));

// ─────────────────────────────────────────────────────────────
// Express app
// ─────────────────────────────────────────────────────────────
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '200kb' }));
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  next();
});

app.get('/healthz', (req, res) => res.json({ ok: true }));
app.get('/', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'index.html'));
});
app.get('/admin', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'admin.html'));
});

// ───────────── Mini App API ─────────────
const appApi = express.Router();
appApi.use(appAuth);

function publicVideo(v, user, settings) {
  const required = requiredFor(v, settings);
  const unlocked = isUnlocked(user, v, settings);
  const progress = unlocked ? required : Math.min((user.progress && user.progress[v.id]) || 0, required);
  return {
    id: v.id,
    title: v.title,
    description: v.description || '',
    thumbnail: v.thumbnail || '',
    required,
    progress,
    unlocked,
  };
}

appApi.get(
  '/init',
  wrap(async (req, res) => {
    const [settings, videos] = await Promise.all([getSettings(), getVideos()]);
    const user = req.userData;
    res.json({
      user: { id: String(req.tgUser.id), firstName: req.tgUser.first_name || '' },
      config: {
        zoneId: settings.zoneId,
        sdkSrc: settings.sdkSrc,
        testMode: !!settings.testMode,
        minAdSeconds: settings.minAdSeconds,
      },
      videos: videos.filter((v) => v.active !== false).map((v) => publicVideo(v, user, settings)),
    });
  })
);

appApi.post(
  '/ad/start',
  wrap(async (req, res) => {
    const videoId = String((req.body && req.body.videoId) || '');
    const [settings, videos] = await Promise.all([getSettings(), getVideos()]);
    const video = videos.find((v) => v.id === videoId && v.active !== false);
    if (!video) throw httpError(404, 'video_not_found');
    if (isUnlocked(req.userData, video, settings)) return res.json({ unlocked: true });

    const nonce = crypto.randomBytes(12).toString('hex');
    await req.userRef.update({ pendingAd: { nonce, videoId, startedAt: now() } });
    res.json({ nonce });
  })
);

appApi.post(
  '/ad/complete',
  wrap(async (req, res) => {
    const videoId = String((req.body && req.body.videoId) || '');
    const nonce = String((req.body && req.body.nonce) || '');
    const [settings, videos] = await Promise.all([getSettings(), getVideos()]);
    const video = videos.find((v) => v.id === videoId && v.active !== false);
    if (!video) throw httpError(404, 'video_not_found');
    const required = requiredFor(video, settings);

    let newlyUnlocked = false;
    let counted = false;
    let result = null;

    await db.runTransaction(async (tx) => {
      newlyUnlocked = false;
      counted = false;
      const snap = await tx.get(req.userRef);
      if (!snap.exists) throw httpError(404, 'user_not_found');
      const u = snap.data();
      if (u.banned) throw httpError(403, 'banned');

      if (isUnlocked(u, video, settings)) {
        result = { progress: required, required, unlocked: true };
        return;
      }

      const p = u.pendingAd;
      if (!p || p.nonce !== nonce || p.videoId !== videoId) throw httpError(400, 'invalid_ad_session');
      const elapsed = (now() - p.startedAt) / 1000;
      if (elapsed < settings.minAdSeconds) throw httpError(400, 'too_fast');
      if (elapsed > 30 * 60) throw httpError(400, 'expired');

      const cur = Math.min(((u.progress && u.progress[videoId]) || 0) + 1, required);
      const upd = {
        pendingAd: null,
        adsWatched: FieldValue.increment(1),
        [`progress.${videoId}`]: cur,
      };
      if (cur >= required) {
        upd.unlocked = FieldValue.arrayUnion(videoId);
        newlyUnlocked = true;
      }
      tx.update(req.userRef, upd);
      counted = true;
      result = { progress: cur, required, unlocked: cur >= required };
    });

    // পরিসংখ্যান (ফেইল করলেও সমস্যা নেই)
    if (counted) {
      const statUpd = { totalAds: FieldValue.increment(1) };
      if (newlyUnlocked) statUpd.totalUnlocks = FieldValue.increment(1);
      statsDoc.set(statUpd, { merge: true }).catch(() => {});
    }

    // আনলক হলে বট থেকে লিংক পাঠিয়ে দিই
    if (newlyUnlocked) {
      bot.telegram
        .sendMessage(req.tgUser.id, `✅ আনলক হয়েছে: ${video.title}\n\n${video.url}`)
        .catch(() => {});
    }

    res.json(result);
  })
);

appApi.get(
  '/video/:id/link',
  wrap(async (req, res) => {
    const [settings, videos] = await Promise.all([getSettings(), getVideos()]);
    const video = videos.find((v) => v.id === req.params.id && v.active !== false);
    if (!video) throw httpError(404, 'video_not_found');
    if (!isUnlocked(req.userData, video, settings)) throw httpError(403, 'locked');
    res.json({ url: video.url, title: video.title });
  })
);

app.use('/api/app', appApi);

// ───────────── Admin API ─────────────
app.post(
  '/api/admin/login',
  wrap(async (req, res) => {
    const ip = req.ip;
    if (loginLimited(ip)) throw httpError(429, 'too_many_attempts');
    const pw = String((req.body && req.body.password) || '');
    if (!safeEqual(pw, ADMIN_PASSWORD)) {
      loginFailed(ip);
      throw httpError(401, 'wrong_password');
    }
    loginAttempts.delete(ip);
    res.json({ token: signAdminToken() });
  })
);

const adminApi = express.Router();
adminApi.use(adminAuth);

const countOf = (q) => q.count().get().then((s) => s.data().count);

adminApi.get(
  '/stats',
  wrap(async (req, res) => {
    const day = now() - 24 * 3600 * 1000;
    const [total, banned, botBlocked, active, new24, act24, videos, statsSnap] = await Promise.all([
      countOf(usersCol),
      countOf(usersCol.where('banned', '==', true)),
      countOf(usersCol.where('botBlocked', '==', true)),
      countOf(usersCol.where('banned', '==', false).where('botBlocked', '==', false)),
      countOf(usersCol.where('joinedAt', '>=', day)),
      countOf(usersCol.where('lastSeen', '>=', day)),
      countOf(videosCol),
      statsDoc.get(),
    ]);
    const st = statsSnap.exists ? statsSnap.data() : {};
    res.json({
      total,
      active,
      banned,
      botBlocked,
      new24,
      active24: act24,
      videos,
      totalAds: st.totalAds || 0,
      totalUnlocks: st.totalUnlocks || 0,
    });
  })
);

// Settings
adminApi.get(
  '/settings',
  wrap(async (req, res) => {
    const s = await getSettings(true);
    res.json({ settings: s, appUrl: APP_URL, botUsername });
  })
);

adminApi.put(
  '/settings',
  wrap(async (req, res) => {
    const b = req.body || {};
    const clean = {};
    if (b.zoneId !== undefined) clean.zoneId = String(b.zoneId).trim().replace(/[^\w-]/g, '');
    if (b.sdkSrc !== undefined) {
      const v = String(b.sdkSrc).trim();
      if (v && !/^(https?:)?\/\/\S+$/i.test(v)) throw httpError(400, 'invalid_sdk_src');
      clean.sdkSrc = v || DEFAULT_SETTINGS.sdkSrc;
    }
    if (b.defaultAdsRequired !== undefined) {
      const n = parseInt(b.defaultAdsRequired, 10);
      if (!(n >= 1 && n <= 50)) throw httpError(400, 'ads_required_1_to_50');
      clean.defaultAdsRequired = n;
    }
    if (b.minAdSeconds !== undefined) {
      const n = parseInt(b.minAdSeconds, 10);
      if (!(n >= 0 && n <= 120)) throw httpError(400, 'min_seconds_0_to_120');
      clean.minAdSeconds = n;
    }
    if (b.testMode !== undefined) clean.testMode = !!b.testMode;
    if (b.welcomeMessage !== undefined) clean.welcomeMessage = String(b.welcomeMessage).slice(0, 1000);
    if (b.buttonText !== undefined) clean.buttonText = String(b.buttonText).slice(0, 60) || DEFAULT_SETTINGS.buttonText;

    await settingsDoc.set(clean, { merge: true });
    invalidateSettings();
    res.json({ ok: true, settings: await getSettings(true) });
  })
);

// Videos
function parseVideoBody(b, partial = false) {
  const out = {};
  if (!partial || b.title !== undefined) {
    const t = String(b.title || '').trim();
    if (!t) throw httpError(400, 'title_required');
    out.title = t.slice(0, 150);
  }
  if (!partial || b.url !== undefined) {
    const u = String(b.url || '').trim();
    if (!isVideoLink(u)) throw httpError(400, 'valid_url_required');
    out.url = u;
  }
  if (b.description !== undefined) out.description = String(b.description).trim().slice(0, 500);
  if (b.thumbnail !== undefined) {
    const t = String(b.thumbnail).trim();
    if (t && !isHttpUrl(t)) throw httpError(400, 'invalid_thumbnail');
    out.thumbnail = t;
  }
  if (b.adsRequired !== undefined) {
    const n = parseInt(b.adsRequired, 10);
    out.adsRequired = n > 0 ? Math.min(n, 50) : 0; // 0 = ডিফল্ট ব্যবহার হবে
  }
  if (b.active !== undefined) out.active = !!b.active;
  return out;
}

adminApi.get(
  '/videos',
  wrap(async (req, res) => {
    res.json({ videos: await getVideos(true) });
  })
);

adminApi.post(
  '/videos',
  wrap(async (req, res) => {
    const data = parseVideoBody(req.body || {});
    const doc = {
      description: '',
      thumbnail: '',
      adsRequired: 0,
      active: true,
      ...data,
      createdAt: now(),
      updatedAt: now(),
    };
    const ref = await videosCol.add(doc);
    invalidateVideos();
    res.json({ id: ref.id });
  })
);

adminApi.put(
  '/videos/:id',
  wrap(async (req, res) => {
    const data = parseVideoBody(req.body || {}, true);
    data.updatedAt = now();
    await videosCol.doc(req.params.id).update(data);
    invalidateVideos();
    res.json({ ok: true });
  })
);

adminApi.delete(
  '/videos/:id',
  wrap(async (req, res) => {
    await videosCol.doc(req.params.id).delete();
    invalidateVideos();
    res.json({ ok: true });
  })
);

// Users
function mapUser(d) {
  const u = d.data();
  return {
    id: d.id,
    name: [u.firstName, u.lastName].filter(Boolean).join(' ') || '(নামহীন)',
    username: u.username || '',
    joinedAt: u.joinedAt || 0,
    lastSeen: u.lastSeen || 0,
    banned: !!u.banned,
    botBlocked: !!u.botBlocked,
    adsWatched: u.adsWatched || 0,
    unlockedCount: (u.unlocked || []).length,
  };
}

adminApi.get(
  '/users',
  wrap(async (req, res) => {
    const filter = String(req.query.filter || 'all');
    const q = String(req.query.q || '').trim().replace(/^@/, '').toLowerCase();
    const limit = Math.min(parseInt(req.query.limit, 10) || 30, 100);
    const after = req.query.after ? String(req.query.after) : null;

    let docs = [];
    let next = null;

    if (q) {
      if (/^\d+$/.test(q)) {
        const d = await usersCol.doc(q).get();
        if (d.exists) docs = [d];
      } else {
        docs = (await usersCol.where('usernameLower', '==', q).limit(20).get()).docs;
      }
    } else {
      let query = usersCol;
      if (filter === 'active') query = query.where('banned', '==', false).where('botBlocked', '==', false);
      else if (filter === 'banned') query = query.where('banned', '==', true);
      else if (filter === 'botBlocked') query = query.where('botBlocked', '==', true);

      query = query.orderBy(FieldPath.documentId()).limit(limit);
      if (after) query = query.startAfter(after);
      const snap = await query.get();
      docs = snap.docs;
      if (docs.length === limit) next = docs[docs.length - 1].id;
    }

    res.json({ users: docs.map(mapUser), next });
  })
);

adminApi.post(
  '/users/purge',
  wrap(async (req, res) => {
    const field = req.body && req.body.filter;
    if (!['botBlocked', 'banned'].includes(field)) throw httpError(400, 'invalid_filter');
    let deleted = 0;
    for (;;) {
      const snap = await usersCol.where(field, '==', true).limit(400).get();
      if (snap.empty) break;
      const batch = db.batch();
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      deleted += snap.size;
    }
    res.json({ deleted });
  })
);

adminApi.post(
  '/users/:id/ban',
  wrap(async (req, res) => {
    const banned = !!(req.body && req.body.banned);
    await usersCol.doc(req.params.id).update({ banned });
    res.json({ ok: true, banned });
  })
);

adminApi.delete(
  '/users/:id',
  wrap(async (req, res) => {
    await usersCol.doc(req.params.id).delete();
    res.json({ ok: true });
  })
);

// Broadcast
const bc = {
  running: false,
  total: 0,
  sent: 0,
  failed: 0,
  blocked: 0,
  startedAt: 0,
  finishedAt: 0,
  error: null,
};

function buildMessage(b) {
  const text = String(b.text || '').trim();
  const photo = String(b.photo || '').trim();
  if (!text && !photo) throw httpError(400, 'text_required');
  if (photo && !isHttpUrl(photo)) throw httpError(400, 'invalid_photo_url');
  if (photo && text.length > 1024) throw httpError(400, 'caption_too_long_1024');
  if (text.length > 4096) throw httpError(400, 'text_too_long_4096');

  const rows = [];
  const btnText = String(b.buttonText || '').trim();
  const btnUrl = String(b.buttonUrl || '').trim();
  if (btnText || btnUrl) {
    if (!btnText || !isHttpUrl(btnUrl)) throw httpError(400, 'invalid_button');
    rows.push([{ text: btnText.slice(0, 60), url: btnUrl }]);
  }
  if (b.openAppButton && APP_URL) rows.push([{ text: '🎬 অ্যাপ খুলুন', web_app: { url: APP_URL } }]);

  return { text, photo, markup: rows.length ? { inline_keyboard: rows } : undefined };
}

async function sendBroadcastMessage(chatId, m) {
  const extra = { parse_mode: 'HTML', reply_markup: m.markup };
  if (m.photo) return bot.telegram.sendPhoto(chatId, m.photo, { caption: m.text || undefined, ...extra });
  return bot.telegram.sendMessage(chatId, m.text, extra);
}

async function sendWithRetry(chatId, m) {
  try {
    await sendBroadcastMessage(chatId, m);
    return 'sent';
  } catch (e) {
    const code = e && e.response && e.response.error_code;
    const desc = (e && e.response && e.response.description) || '';
    if (code === 429) {
      const wait = ((e.response.parameters && e.response.parameters.retry_after) || 5) + 1;
      await sleep(wait * 1000);
      try {
        await sendBroadcastMessage(chatId, m);
        return 'sent';
      } catch (e2) {
        return 'failed';
      }
    }
    if (code === 403 || /chat not found|user is deactivated/i.test(desc)) {
      await setBotBlocked(chatId, true);
      return 'blocked';
    }
    return 'failed';
  }
}

async function runBroadcast(m) {
  try {
    bc.total = await countOf(usersCol.where('banned', '==', false).where('botBlocked', '==', false));
    let last = null;
    for (;;) {
      let q = usersCol
        .where('banned', '==', false)
        .where('botBlocked', '==', false)
        .orderBy(FieldPath.documentId())
        .select()
        .limit(500);
      if (last) q = q.startAfter(last);
      const snap = await q.get();
      if (snap.empty) break;
      const ids = snap.docs.map((d) => d.id);
      last = ids[ids.length - 1];

      for (let i = 0; i < ids.length; i += 25) {
        const chunk = ids.slice(i, i + 25);
        const results = await Promise.all(chunk.map((id) => sendWithRetry(id, m)));
        results.forEach((r) => {
          if (r === 'sent') bc.sent++;
          else if (r === 'blocked') bc.blocked++;
          else bc.failed++;
        });
        await sleep(1000); // ~২৫ মেসেজ/সেকেন্ড, টেলিগ্রাম লিমিটের ভেতরে
      }
    }
  } catch (e) {
    bc.error = e.message;
    console.error('Broadcast error:', e);
  } finally {
    bc.running = false;
    bc.finishedAt = now();
    db.collection('broadcasts')
      .add({ ...bc, text: m.text.slice(0, 200) })
      .catch(() => {});
  }
}

adminApi.post(
  '/broadcast',
  wrap(async (req, res) => {
    const b = req.body || {};
    const m = buildMessage(b);

    if (b.target === 'one') {
      const uid = String(b.userId || '').trim();
      if (!/^\d+$/.test(uid)) throw httpError(400, 'invalid_user_id');
      const r = await sendWithRetry(uid, m);
      return res.json({ test: true, result: r });
    }

    if (bc.running) throw httpError(409, 'broadcast_already_running');
    Object.assign(bc, {
      running: true,
      total: 0,
      sent: 0,
      failed: 0,
      blocked: 0,
      startedAt: now(),
      finishedAt: 0,
      error: null,
    });
    runBroadcast(m); // ব্যাকগ্রাউন্ডে চলবে
    res.json({ started: true });
  })
);

adminApi.get('/broadcast/status', (req, res) => res.json(bc));

app.use('/api/admin', adminApi);

// ───────────── Errors ─────────────
app.use('/api', (req, res) => res.status(404).json({ error: 'not_found' }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.code || err.message || 'server_error' });
});

// ─────────────────────────────────────────────────────────────
// Start
// ─────────────────────────────────────────────────────────────
async function main() {
  const me = await bot.telegram.getMe();
  botUsername = me.username;
  console.log(`🤖 Bot: @${botUsername}`);

  const allowed = ['message', 'my_chat_member', 'callback_query'];

  if (APP_URL) {
    // Webhook মোড (Render-এ)
    const domain = APP_URL.replace(/^https?:\/\//, '');
    const hook = await bot.createWebhook({ domain, allowed_updates: allowed });
    app.use(hook);
    try {
      await bot.telegram.setChatMenuButton({
        menuButton: { type: 'web_app', text: '🎬 ভিডিও', web_app: { url: APP_URL } },
      });
    } catch (e) {
      console.warn('Menu button সেট করা যায়নি:', e.message);
    }
    console.log(`🔗 Webhook সেট হয়েছে: ${domain}`);
  } else {
    // লোকাল ডেভেলপমেন্ট: polling
    console.warn('⚠️  APP_URL নেই — polling মোডে চলছে (Mini App বাটন কাজ করবে না, HTTPS URL লাগবে)।');
    await bot.telegram.deleteWebhook();
    bot.launch({ allowedUpdates: allowed });
  }

  app.listen(PORT, () => console.log(`🚀 Server চলছে port ${PORT}`));
}

main().catch((e) => {
  console.error('Startup error:', e);
  process.exit(1);
});

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
