const express = require('express');
const path = require('path');
const admin = require('firebase-admin');
const { Readable } = require('stream');
const linkcheck = require('./linkcheck');
const ai = require('./ai');
// ---- Push (kivinjari + APK): imewekwa humu ndani ili server.js iwe faili moja, bila push.js ----
const { makePush, kindText } = (() => {
  const module = { exports: {} };
  // ---- Push notifications: kivinjari (FCM web) + APK (FCM ya Android) ----
  // Tokens zinahifadhiwa kwenye users/{uid}/tokens/{token} na uwanja p = 'web' | 'android'.
  const KIND = { Picha: '\u{1F4F7} Picha', Video: '\u{1F3A5} Video', Sauti: '\u{1F3A4} Ujumbe wa sauti', Sticker: 'Sticker', Gif: 'GIF', Hati: '\u{1F4C4} Hati', Faili: '\u{1F4C4} Faili' };
  const CHANNEL = { message: 'messages', group: 'groups', call: 'calls', test: 'messages' };
  const DEAD = /not-registered|invalid-argument|invalid-registration|unregistered/i;

  function kindText(t) {
    const m = /^\[(.+)\]$/.exec(String(t || '').trim());
    return m ? (KIND[m[1]] || m[1]) : String(t || '').slice(0, 120);
  }
  const str = o => { const r = {}; Object.keys(o).forEach(k => { if (o[k] != null && o[k] !== '') r[k] = String(o[k]).slice(0, 800); }); return r; };

  // msg: { type, title, body, open, tag, ttl (sekunde) }
  function build(msg, tokens) {
    const ttl = Math.max(10, msg.ttl || 3600), tag = msg.tag || '';
    const data = str({ type: msg.type, title: msg.title, body: msg.body, open: msg.open, tag, ts: Date.now() });
    const common = { data, notification: { title: msg.title, body: msg.body } };
    const web = Object.assign({ tokens: tokens.web }, common, {
      webpush: {
        headers: { Urgency: 'high', TTL: String(ttl) },
        notification: { icon: '/icon-192.png', badge: '/icon-192.png', tag: tag || undefined, renotify: !!tag },
        fcmOptions: { link: '/' + (msg.open ? '?open=' + encodeURIComponent(msg.open) : '') }
      }
    });
    const android = Object.assign({ tokens: tokens.android }, common, {
      android: {
        priority: 'high', ttl: ttl * 1000,
        collapseKey: msg.type === 'call' ? undefined : (tag || undefined),
        notification: { channelId: CHANNEL[msg.type] || 'messages', tag: tag || undefined, sound: 'default', defaultVibrateTimings: true, priority: 'high', visibility: 'private' }
      }
    });
    return { web, android };
  }

  function makePush(admin, log) {
    log = log || console;
    async function sendPush(db, uid, msg) {
      const out = { web: 0, android: 0, sent: 0, failed: 0, errors: [] };
      const snap = await db.collection('users').doc(uid).collection('tokens').get();
      if (snap.empty) return out;
      const docs = { web: [], android: [] };
      snap.docs.forEach(d => ((d.data() || {}).p === 'android' ? docs.android : docs.web).push(d));
      out.web = docs.web.length; out.android = docs.android.length;
      const payload = build(msg, { web: docs.web.map(d => d.id), android: docs.android.map(d => d.id) });
      for (const k of ['web', 'android']) {
        if (!docs[k].length) continue;
        try {
          const r = await admin.messaging().sendEachForMulticast(payload[k]);
          r.responses.forEach((x, i) => {
            if (x.success) { out.sent++; return; }
            out.failed++;
            const code = (x.error && x.error.code) || '';
            if (out.errors.length < 4) out.errors.push(k + ':' + code);
            if (DEAD.test(code)) docs[k][i].ref.delete().catch(() => {});
          });
        } catch (e) { out.failed += docs[k].length; out.errors.push(k + ':' + (e.code || e.message)); log.error('push', k, e.message); }
      }
      return out;
    }
    async function eachLimit(arr, n, fn) {
      let i = 0; const run = async () => { while (i < arr.length) { const x = arr[i++]; try { await fn(x); } catch (e) { log.error('push item', e.message); } } };
      await Promise.all(Array.from({ length: Math.min(n, arr.length) }, run));
    }
    // Inatuma kwa watu wengi kwa wakati mmoja (hadi 15), ikiheshimu muted/blocked
    async function pushMany(db, uids, msg, meta) {
      meta = meta || {};
      await eachLimit(uids, 15, async u => {
        const ud = (await db.collection('users').doc(u).get()).data() || {};
        if ((ud.muted || []).includes(meta.from) || (ud.blocked || []).includes(meta.from) || (meta.gid && (ud.muted || []).includes('g:' + meta.gid))) return;
        await sendPush(db, u, msg);
      });
    }
    return { sendPush, pushMany, eachLimit };
  }
  module.exports = { makePush, build, kindText, CHANNEL };
  return module.exports;
})();

// Usiache server ianguke kwa hitilafu zisizotarajiwa (mfano mteja kukata muunganisho)
process.on('unhandledRejection', e => console.error('unhandledRejection:', e && e.message));
process.on('uncaughtException', e => console.error('uncaughtException:', e && e.message));

let pushReady = false;
try {
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  pushReady = true;
} catch (e) {
  console.warn('FIREBASE_SERVICE_ACCOUNT haijawekwa au si sahihi: push imezimwa.');
  admin.initializeApp({ projectId: 'project-93be748e-5db2-4856-ac5' }); // inatosha kuthibitisha token za watumiaji
}

const push = makePush(admin);

// ---- Hifadhi (hifadhi ya faili) ----
const HF = (process.env.HIFADHI_BASE_URL || 'https://safi-space-manager.lovable.app').replace(/\/$/, '');
const HK = process.env.HIFADHI_API_KEY; // SIRI: weka Railway Variables tu
const MAX_BYTES = 300 * 1024 * 1024;
const hmsg = (s, d) => d.error || d.message || (s === 401 ? 'Server haijaunganishwa vizuri na Hifadhi (angalia HIFADHI_API_KEY)' : s === 409 ? 'Hifadhi imejaa au kuna mgongano wa faili' : s === 413 ? 'Faili ni kubwa mno' : s === 422 ? 'Hifadhi imekataa faili hili' : s === 503 ? 'Hifadhi haipatikani kwa sasa, jaribu tena' : 'Hifadhi imekataa ombi (' + s + ')');
const hitsL = new Map();
const limitedL = uid => { const n = Date.now(), a = (hitsL.get(uid) || []).filter(x => n - x < 3600e3); a.push(n); hitsL.set(uid, a); return a.length > 150; };
const linkCache = new Map();
const hits = new Map();
const mediaCache = new Map();
const limited = uid => { const n = Date.now(), a = (hits.get(uid) || []).filter(x => n - x < 3600e3); a.push(n); hits.set(uid, a); return a.length > 200; };
async function authed(req, res) {
  try {
    const t = (req.headers.authorization || '').replace('Bearer ', '');
    return (await admin.auth().verifyIdToken(t)).uid;
  } catch (e) { res.sendStatus(401); return null; }
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));
app.use((req, res, next) => {
  res.set('Permissions-Policy', 'camera=(self), microphone=(self)');
  next();
});

app.post('/api/notify', async (req, res) => {
  if (!pushReady) return res.status(503).json({ error: 'push disabled' });
  try {
    const idToken = (req.headers.authorization || '').replace('Bearer ', '');
    const me = await admin.auth().verifyIdToken(idToken);
    const { type, to, cid, callId, fromName, text, video, gid } = req.body || {};
    const db = admin.firestore();
    const name = String(fromName || 'Mtu').slice(0, 40);
    let targets = [], title = name, open = '', tag = '', ttl = 3600;
    if (type === 'message') {
      const ids = String(cid || '').split('_');
      if (!ids.includes(me.uid) || !ids.includes(to) || to === me.uid) return res.sendStatus(403);
      targets = [to]; open = 'chat:' + me.uid; tag = 'c:' + me.uid;
    } else if (type === 'call') {
      const d = await db.collection('calls').doc(String(callId || 'x')).get();
      const members = d.exists ? d.data().members : [];
      if (!members.includes(me.uid)) return res.sendStatus(403);
      targets = members.filter(u => u !== me.uid);
      title = name + ' anapiga ' + (video ? 'video' : 'sauti'); open = 'call:' + callId; tag = 'call:' + callId; ttl = 60;
    } else if (type === 'group') {
      const d = await db.collection('groups').doc(String(gid || 'x')).get();
      const gd = d.exists ? d.data() : null;
      if (!gd || !(gd.members || []).includes(me.uid)) return res.sendStatus(403);
      title = String(gd.name || 'Kundi').slice(0, 40);
      if (gd.cid) { try { const c = await db.collection('communities').doc(String(gd.cid)).get(); if (c.exists) title += ' \u2022 ' + String(c.data().name || '').slice(0, 30); } catch (e) {} }
      targets = (gd.members || []).filter(u => u !== me.uid); open = 'group:' + gid; tag = 'g:' + gid;
    } else return res.sendStatus(400);
    const body = type === 'call' ? 'Fungua SwiftChat kujibu' : (type === 'group' ? name + ': ' : '') + (kindText(text) || 'Ujumbe mpya');
    await push.pushMany(db, targets, { type, title, body, open, tag, ttl }, { from: me.uid, gid: type === 'group' ? gid : undefined });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.sendStatus(500);
  }
});

// Jaribu arifa: inatuma ujumbe wa majaribio kwa vifaa vyote vya mtumiaji (kivinjari na APK) na kurudisha matokeo
const hitsT = new Map();
app.post('/api/push/test', async (req, res) => {
  if (!pushReady) return res.status(503).json({ error: 'push disabled' });
  try {
    const me = await admin.auth().verifyIdToken((req.headers.authorization || '').replace('Bearer ', ''));
    const n = Date.now(), a = (hitsT.get(me.uid) || []).filter(x => n - x < 600e3); a.push(n); hitsT.set(me.uid, a);
    if (a.length > 10) return res.sendStatus(429);
    res.json(await push.sendPush(admin.firestore(), me.uid, { type: 'test', title: 'SwiftChat', body: 'Arifa ya majaribio imefika \u2713', open: '', tag: 'test', ttl: 120 }));
  } catch (e) { console.error(e); res.sendStatus(500); }
});

app.post('/api/upload/prepare', async (req, res) => {
  try {
    if (!HK) return res.status(503).json({ error: 'HIFADHI_API_KEY haijawekwa kwenye server' });
    const uid = await authed(req, res); if (!uid) return;
    if (limited(uid)) return res.status(429).json({ error: 'Umepakia mara nyingi, jaribu baadaye' });
    const { name, size, mime } = req.body || {};
    if (!name || !Number.isInteger(size) || size <= 0 || size > MAX_BYTES)
      return res.status(400).json({ error: 'Faili si sahihi au ni kubwa mno (kikomo 300 MB)' });
    const r = await fetch(HF + '/api/public/v1/files', {
      method: 'POST',
      headers: { 'x-api-key': HK, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: String(name).slice(0, 120), size_bytes: size, mime_type: String(mime || 'application/octet-stream') })
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status === 401 ? 502 : r.status).json({ error: hmsg(r.status, d) });
    res.json({ upload_id: d.upload_id, upload_url: d.upload_url, upload_headers: d.upload_headers, mime_type: d.mime_type || mime });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Hitilafu ya server' }); }
});

app.post('/api/upload/complete', async (req, res) => {
  try {
    if (!HK) return res.status(503).json({ error: 'HIFADHI_API_KEY haijawekwa kwenye server' });
    const uid = await authed(req, res); if (!uid) return;
    const id = String((req.body || {}).upload_id || '');
    if (!/^[\w-]{8,64}$/.test(id)) return res.status(400).json({ error: 'upload_id si sahihi' });
    let r, d;
    for (let a = 0; a < 3; a++) {
      r = await fetch(HF + '/api/public/v1/uploads/' + id, { method: 'POST', headers: { 'x-api-key': HK } });
      d = await r.json().catch(() => ({}));
      if (r.ok && d.file) break;
      if (r.status !== 409 && r.status < 500) break;
      await new Promise(x => setTimeout(x, 1000 * (a + 1)));
    }
    if (!r.ok || !d.file) return res.status(r.ok ? 502 : r.status).json({ error: hmsg(r.status, d) });
    res.json({ id: d.file.id, name: d.file.name, category: d.file.category, url: '/api/media/' + d.file.id });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Hitilafu ya server' }); }
});

// ---- Gemini AI (majibu kwa siku), sticker za AI, na GIF ----
const LIM_CHAT = +process.env.AI_DAILY_LIMIT || 3;
const LIM_STK = +process.env.AI_STICKER_LIMIT || 5;
const LIM_TR = +process.env.AI_TRANSLATE_LIMIT || 30;
const memQ = new Map();
const today = () => new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10); // saa za Afrika Mashariki
// delta: 0 = soma, 1 = tumia, -1 = rudisha. Inatumia Firestore ikiwa FIREBASE_SERVICE_ACCOUNT ipo, vinginevyo kumbukumbu ya server.
async function quota(uid, kind, limit, delta) {
  const day = today(), id = uid + '_' + kind;
  if (pushReady) {
    const fs = admin.firestore(), ref = fs.collection('aiq').doc(id);
    return fs.runTransaction(async t => {
      const s = await t.get(ref), n0 = s.exists && s.data().d === day ? s.data().n : 0;
      if (delta > 0 && n0 >= limit) return { ok: false, left: 0 };
      const n = Math.max(0, n0 + delta);
      if (delta) t.set(ref, { d: day, n, uid });
      return { ok: true, left: Math.max(0, limit - n) };
    });
  }
  const m = memQ.get(id), n0 = m && m.d === day ? m.n : 0;
  if (delta > 0 && n0 >= limit) return { ok: false, left: 0 };
  const n = Math.max(0, n0 + delta);
  if (delta) memQ.set(id, { d: day, n });
  return { ok: true, left: Math.max(0, limit - n) };
}
app.get('/api/ai/status', async (req, res) => {
  try {
    const uid = await authed(req, res); if (!uid) return;
    const [c, s] = await Promise.all([quota(uid, 'chat', LIM_CHAT, 0), quota(uid, 'stk', LIM_STK, 0)]);
    res.json({ ai: ai.available(), gif: !!process.env.GIPHY_API_KEY, chatLeft: c.left, chatLimit: LIM_CHAT, stkLeft: s.left, stkLimit: LIM_STK });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Hitilafu ya server' }); }
});
app.post('/api/ai/chat', async (req, res) => {
  try {
    const uid = await authed(req, res); if (!uid) return;
    if (!ai.available()) return res.status(503).json({ error: 'AI haijawekwa kwenye server (OPENAI_API_KEY, LOVABLE_API_KEY au GEMINI_API_KEY).' });
    if (pushReady) {
      const ud = (await admin.firestore().collection('users').doc(uid).get()).data() || {};
      if (!(ud.me && ud.me.phone)) return res.status(403).json({ error: 'Unganisha namba yako ya simu kwanza.' });
    }
    const msgs = (Array.isArray((req.body || {}).messages) ? req.body.messages : []).slice(-8)
      .map(m => ({ r: m.r === 'a' ? 'a' : 'u', t: String(m.t || '').slice(0, 1500) })).filter(m => m.t);
    if (!msgs.length || msgs[msgs.length - 1].r !== 'u') return res.status(400).json({ error: 'Ujumbe si sahihi' });
    const q = await quota(uid, 'chat', LIM_CHAT, 1);
    if (!q.ok) return res.status(429).json({ error: 'Umefikia kikomo cha leo. Jaribu tena kesho.', left: 0 });
    try {
      const reply = await ai.chat(msgs, req.body.lang);
      res.json({ reply, left: q.left });
    } catch (e) {
      await quota(uid, 'chat', LIM_CHAT, -1).catch(() => {});
      console.error('gemini chat:', e.message);
      res.status(e.code === 'blocked' ? 422 : 502).json({ error: e.code === 'blocked' ? 'Gemini haikuweza kujibu swali hilo. Jaribu kuuliza tofauti.' : ai.hint(e), detail: e.code === 'blocked' ? '' : String(e.message || '').slice(0, 200), left: q.left + 1 });
    }
  } catch (e) { console.error(e); res.status(500).json({ error: 'Hitilafu ya server' }); }
});
app.post('/api/ai/sticker', async (req, res) => {
  try {
    const uid = await authed(req, res); if (!uid) return;
    if (!ai.available()) return res.status(503).json({ error: 'AI haijawekwa kwenye server (OPENAI_API_KEY, LOVABLE_API_KEY au GEMINI_API_KEY).' });
    const prompt = String((req.body || {}).prompt || '').trim();
    if (prompt.length < 2) return res.status(400).json({ error: 'Eleza sticker unayotaka.' });
    const q = await quota(uid, 'stk', LIM_STK, 1);
    if (!q.ok) return res.status(429).json({ error: 'Umefikia kikomo cha sticker za AI cha leo. Jaribu tena kesho.' });
    try {
      const img = await ai.sticker(prompt);
      res.json({ mime: img.mime, data: img.data, left: q.left, limit: LIM_STK });
    } catch (e) {
      await quota(uid, 'stk', LIM_STK, -1).catch(() => {});
      console.error('gemini sticker:', e.message);
      res.status(e.code === 'blocked' ? 422 : 502).json({ error: e.code === 'blocked' ? 'Gemini haikuweza kutengeneza sticker hiyo. Jaribu maelezo mengine.' : ai.hint(e), detail: e.code === 'blocked' ? '' : String(e.message || '').slice(0, 200) });
    }
  } catch (e) { console.error(e); res.status(500).json({ error: 'Hitilafu ya server' }); }
});
app.get('/api/ai/diag', async (req, res) => {
  try {
    const uid = await authed(req, res); if (!uid) return;
    if (limitedL(uid)) return res.status(429).json({ error: 'Maombi mengi sana' });
    res.json(await ai.diag());
  } catch (e) { console.error(e); res.status(500).json({ error: 'Hitilafu ya server' }); }
});

// ICE servers kwa simu (STUN + TURN). TURN inahitajika kwenye mitandao mingi ya simu ili sauti ipite.
app.get('/api/turn', async (req, res) => {
  try {
    const uid = await authed(req, res); if (!uid) return;
    const T = process.env, out = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
    let kind = 'public';
    try {
      if (T.TURN_URLS) {
        out.push({ urls: T.TURN_URLS.split(',').map(x => x.trim()).filter(Boolean), username: T.TURN_USERNAME || '', credential: T.TURN_CREDENTIAL || '' });
        kind = 'own';
      } else if (T.METERED_DOMAIN && T.METERED_API_KEY) {
        const r = await fetch('https://' + T.METERED_DOMAIN + '/api/v1/turn/credentials?apiKey=' + encodeURIComponent(T.METERED_API_KEY));
        const a = r.ok ? await r.json() : null;
        if (Array.isArray(a) && a.length) { a.forEach(x => out.push(x)); kind = 'own'; }
      } else if (T.CF_TURN_KEY_ID && T.CF_TURN_API_TOKEN) {
        const r = await fetch('https://rtc.live.cloudflare.com/v1/turn/keys/' + encodeURIComponent(T.CF_TURN_KEY_ID) + '/credentials/generate-ice-servers', {
          method: 'POST', headers: { Authorization: 'Bearer ' + T.CF_TURN_API_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify({ ttl: 86400 })
        });
        const d = r.ok ? await r.json() : null;
        const l = d && d.iceServers ? [].concat(d.iceServers) : [];
        if (l.length) { l.forEach(x => out.push(x)); kind = 'own'; }
      }
    } catch (e) { console.error('turn:', e.message); }
    if (kind === 'public') {
      // Seva ya umma ya majaribio (Open Relay). Ni ya pamoja na ina kikomo; weka TURN yako mwenyewe kwa uhakika zaidi.
      out.push({ urls: ['turn:openrelay.metered.ca:80', 'turn:openrelay.metered.ca:443', 'turn:openrelay.metered.ca:443?transport=tcp'], username: 'openrelayproject', credential: 'openrelayproject' });
    }
    res.set('Cache-Control', 'no-store');
    res.json({ iceServers: out, kind });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Hitilafu ya server' }); }
});

app.post('/api/ai/translate', async (req, res) => {
  try {
    const uid = await authed(req, res); if (!uid) return;
    if (!ai.available()) return res.status(503).json({ error: 'Tafsiri haijawekwa kwenye server (OPENAI_API_KEY, LOVABLE_API_KEY au GEMINI_API_KEY).' });
    const text = String((req.body || {}).text || '').trim().slice(0, 2000), to = String((req.body || {}).to || '');
    if (!text) return res.status(400).json({ error: 'Hakuna maandishi ya kutafsiri.' });
    const q = await quota(uid, 'tr', LIM_TR, 1);
    if (!q.ok) return res.status(429).json({ error: 'Umefikia kikomo cha tafsiri cha leo. Jaribu tena kesho.' });
    try {
      res.json({ text: await ai.translate(text, to), left: q.left });
    } catch (e) {
      await quota(uid, 'tr', LIM_TR, -1).catch(() => {});
      console.error('gemini translate:', e.message);
      res.status(e.code === 'lang' ? 400 : e.code === 'blocked' ? 422 : 502).json({ error: e.code === 'lang' ? 'Lugha haitambuliki.' : e.code === 'blocked' ? 'Gemini haikuweza kutafsiri ujumbe huo.' : ai.hint(e) });
    }
  } catch (e) { console.error(e); res.status(500).json({ error: 'Hitilafu ya server' }); }
});
app.get('/api/gif/search', async (req, res) => {
  try {
    const uid = await authed(req, res); if (!uid) return;
    const k = process.env.GIPHY_API_KEY;
    if (!k) return res.status(503).json({ error: 'nokey' });
    if (limitedL(uid)) return res.status(429).json({ error: 'Maombi mengi sana' });
    const q = String(req.query.q || '').trim().slice(0, 60);
    const url = q
      ? 'https://api.giphy.com/v1/gifs/search?api_key=' + encodeURIComponent(k) + '&q=' + encodeURIComponent(q) + '&limit=24&rating=pg-13'
      : 'https://api.giphy.com/v1/gifs/trending?api_key=' + encodeURIComponent(k) + '&limit=24&rating=pg-13';
    const r = await fetch(url), d = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(502).json({ error: 'GIF hazipatikani kwa sasa' });
    res.json((d.data || []).map(g => ({ id: g.id, u: (g.images.fixed_height || g.images.original).url, p: (g.images.fixed_width_small || g.images.fixed_height || g.images.original).url })));
  } catch (e) { console.error(e); res.status(500).json({ error: 'Hitilafu ya server' }); }
});

// Ukaguzi wa viungo vinavyotumwa kwenye chat
app.post('/api/link/check', async (req, res) => {
  try {
    const uid = await authed(req, res); if (!uid) return;
    if (limitedL(uid)) return res.status(429).json({ error: 'Maombi mengi sana, jaribu baadaye' });
    let u;
    try { u = new URL(String((req.body || {}).url || '').trim().slice(0, 2000)); } catch (e) { return res.status(400).json({ error: 'Kiungo si sahihi' }); }
    if (!/^https?:$/.test(u.protocol)) return res.status(400).json({ error: 'Kiungo si sahihi' });
    const hit = linkCache.get(u.href);
    if (hit && hit.exp > Date.now()) return res.json(hit.v);
    const v = await linkcheck.check(u.href, process.env.SAFE_BROWSING_KEY);
    if (linkCache.size > 2000) linkCache.clear();
    linkCache.set(u.href, { v, exp: Date.now() + 3600e3 });
    res.json(v);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Hitilafu ya server' }); }
});

// Kiungo cha kudumu: server inapitisha faili (inasaidia Range kwa video/sauti, na ?dl=1 kupakua)
async function signedUrl(id, force) {
  let c = mediaCache.get(id);
  if (!force && c && c.exp > Date.now()) return c.url;
  const r = await fetch(HF + '/api/public/v1/files?id=' + id, { headers: { 'x-api-key': HK } });
  if (!r.ok) return null;
  const d = await r.json();
  const f = d.file || (d.files && d.files[0]) || d;
  if (!f || !f.url) return null;
  if (mediaCache.size > 5000) mediaCache.clear();
  mediaCache.set(id, { url: f.url, exp: Date.now() + 4 * 3600e3 });
  return f.url;
}
app.get('/api/media/:id', async (req, res) => {
  try {
    const id = req.params.id;
    if (!HK || !/^[0-9a-f-]{36}$/i.test(id)) return res.sendStatus(400);
    let url = await signedUrl(id, false);
    if (!url) return res.sendStatus(404);
    const h = {};
    if (req.headers.range) h.Range = req.headers.range;
    let r = await fetch(url, { headers: h });
    if (r.status === 400 || r.status === 401 || r.status === 403) {
      url = await signedUrl(id, true);
      if (!url) return res.sendStatus(404);
      r = await fetch(url, { headers: h });
    }
    res.status(r.status);
    ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'].forEach(k => {
      const x = r.headers.get(k); if (x) res.set(k, x);
    });
    if (r.status < 400) res.set('Cache-Control', 'private, max-age=31536000, immutable');
    if (req.query.dl) {
      const n = String(req.query.n || 'file').replace(/[\r\n"\\\/]+/g, '_').slice(0, 100);
      res.set('Content-Disposition', 'attachment; filename="' + n.replace(/[^\x20-\x7e]/g, '_') + "\"; filename*=UTF-8''" + encodeURIComponent(n));
    }
    if (!r.body) return res.end();
    const body = Readable.fromWeb(r.body);
    res.on('close', () => body.destroy());
    body.on('error', () => { try { res.end(); } catch (e) {} });
    body.pipe(res);
  } catch (e) { console.error(e); if (!res.headersSent) res.sendStatus(500); else res.end(); }
});


// ---- Ujumbe uliopangwa: unatumwa hata app ikiwa imefungwa (inahitaji FIREBASE_SERVICE_ACCOUNT) ----
async function pushUsers(uids, title, body, meta) {
  if (!pushReady) return;
  const g = !!meta.gid;
  await push.pushMany(admin.firestore(), uids, { type: g ? 'group' : 'message', title, body, open: g ? 'group:' + meta.gid : 'chat:' + meta.from, tag: g ? 'g:' + meta.gid : 'c:' + meta.from, ttl: 3600 }, meta);
}
const sanitizeMsg = m => {
  m = m || {}; const o = {};
  if (typeof m.t === 'string') o.t = m.t.slice(0, 4000);
  if (typeof m.to === 'string') o.to = m.to.slice(0, 4000);
  if (typeof m.tl === 'string') o.tl = m.tl.slice(0, 8);
  if (['big', 'small', 'shake', 'bubbles', 'ink'].includes(m.fx)) o.fx = m.fx;
  if (m.vo === true) o.vo = true;
  if (m.r && typeof m.r === 'object' && typeof m.r.id === 'string') o.r = { id: m.r.id.slice(0, 40), u: String(m.r.u || '').slice(0, 40), n: String(m.r.n || '').slice(0, 40), t: String(m.r.t || '').slice(0, 100) };
  return o;
};
async function deliverScheduled(x) {
  const fs = admin.firestore(), F = admin.firestore.FieldValue, m = sanitizeMsg(x.m), now = Date.now();
  if (!m.t || !x.from) return;
  const pv = m.vo ? '[Ujumbe wa mara moja]' : m.t.slice(0, 60);
  if (x.gid) {
    const gr = fs.collection('groups').doc(String(x.gid)), g = (await gr.get()).data();
    if (!g || !(g.members || []).includes(x.from)) return;
    if (g.mode === 'selected' && g.admin !== x.from && !(g.speakers || []).includes(x.from)) return;
    delete m.vo;
    await gr.collection('messages').add(Object.assign({}, m, { from: x.from, fn: String(x.fn || '').slice(0, 40), ts: now }));
    await gr.update({ last: pv, lt: now, lf: String(x.fn || '').slice(0, 40), lu: x.from });
    await pushUsers((g.members || []).filter(u => u !== x.from), String(g.name || 'Kundi').slice(0, 40), String(x.fn || '') + ': ' + pv, { from: x.from, gid: x.gid });
  } else {
    const ids = String(x.cid || '').split('_');
    if (!ids.includes(x.from) || !ids.includes(x.to) || x.from === x.to) return;
    const u = (await fs.collection('users').doc(x.to).get()).data() || {};
    if ((u.blocked || []).includes(x.from)) return;
    await fs.collection('chats').doc(x.cid).collection('messages').add(Object.assign({}, m, { from: x.from, ts: now, dl: false, rd: false }));
    await fs.collection('inbox').doc(x.to).collection('from').doc(x.from).set({ uid: x.from, name: String(x.fn || '').slice(0, 40), code: String(x.fc || '').slice(0, 12), last: pv, ts: now, n: F.increment(1) }, { merge: true });
    await pushUsers([x.to], String(x.fn || 'Mtu').slice(0, 40), pv, { from: x.from });
  }
}
async function runScheduled() {
  if (!pushReady) return;
  try {
    const fs = admin.firestore(), sn = await fs.collection('sched').where('at', '<=', Date.now()).limit(25).get();
    for (const d of sn.docs) {
      const x = await fs.runTransaction(async t => { const s = await t.get(d.ref); if (!s.exists) return null; t.delete(d.ref); return s.data(); });
      if (!x) continue;
      try { await deliverScheduled(x); } catch (e) { console.error('sched deliver', e.message); }
    }
  } catch (e) { console.error('sched tick', e.message); }
}
if (pushReady) setInterval(runScheduled, 15000);


// Kadi ya mwaliko (preview) kwenye WhatsApp/Telegram: / inajaza og:tags, bila kubadilisha app
const escH = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let INDEX_HTML = null;
app.get('/', async (req, res, next) => {
  try {
    if (!INDEX_HTML) INDEX_HTML = require('fs').readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
    const origin = (req.headers['x-forwarded-proto'] || req.protocol) + '://' + req.get('host');
    let title = 'SwiftChat', desc = 'Tuma. Pokea. Shirikiana.';
    const inv = String(req.query.inv || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
    if (inv && pushReady) {
      try { const d = await admin.firestore().collection('codes').doc(inv).get(); if (d.exists) { title = String(d.data().name || 'Rafiki').slice(0, 40) + ' amekualika kwenye SwiftChat'; desc = 'Jiunge na uanze kuchati. Code: ' + inv; } } catch (e) {}
    }
    const cm = String(req.query.comm || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40), ct = String(req.query.t || '');
    if (cm && ct && pushReady) {
      try { const d = (await admin.firestore().collection('communities').doc(cm).get()).data(); if (d && d.invOn && d.inv === ct) { title = String(d.name || 'Community').slice(0, 40) + ' - mwaliko wa community'; desc = 'Jiunge na community ya SwiftChat.'; } } catch (e) {}
    }
    const tags = '<meta property="og:type" content="website"><meta property="og:title" content="' + escH(title) + '"><meta property="og:description" content="' + escH(desc) + '"><meta property="og:image" content="' + escH(origin) + '/icon-512.png"><meta property="og:url" content="' + escH(origin + req.originalUrl) + '"><meta name="twitter:card" content="summary">';
    res.set('Cache-Control', 'no-cache').type('html').send(INDEX_HTML.replace('</head>', tags + '</head>'));
  } catch (e) { next(); }
});

app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (req, res) => res.json({ ok: true, push: pushReady, pushv: 2, storage: !!HK, sched: pushReady, ai: ai.available() }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
const port = process.env.PORT || 3000;
app.listen(port, '0.0.0.0', () => console.log('Unganisha inaendesha port ' + port));
