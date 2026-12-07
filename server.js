// WhatsApp sender for the clinic-booking pitch — separate service, separate session.
//
// It sends ONE personalised message to doctors who are on WhatsApp, on a strict schedule:
// at most `perDay` a day, at least `gapMin` minutes apart, only inside the daily window,
// hard cap reset at midnight Cairo. One auto-reply per number, ever. Non-responders are
// retired after `expireDays`. A daily report goes to the owner's number at 21:00 Cairo.
// Everything lives in /data/send.json so a restart never loses the queue or double-sends.

const express = require('express');
const multer = require('multer');
const QRCode = require('qrcode');
const XLSX = require('xlsx');
const pino = require('pino');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || '/data';
const AUTH_DIR = path.join(DATA_DIR, 'wa-auth');
const SEND_FILE = path.join(DATA_DIR, 'send.json');
const ACCESS_TOKEN = process.env.ACCESS_TOKEN || '';
const LOGIN_PHONE = process.env.LOGIN_PHONE || '201093521776';
const REPORT_TO = process.env.REPORT_TO || '201208008329';

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(AUTH_DIR, { recursive: true });

const toLatin = (s) => String(s == null ? '' : s)
  .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x660))
  .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x6F0));

function normalize(raw) {
  let d = toLatin(raw).replace(/[^\d]/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  else if (/^01\d{9}$/.test(d)) d = '20' + d.slice(1);
  else if (/^1\d{9}$/.test(d)) d = '20' + d;
  return d;
}

// ---------------------------------------------------------------- message
const DEFAULT_MESSAGE = [
  'السلام عليكم يا دكتور {الاسم}، مع حضرتك م. ابراهيم احمد مهندس برمجيات.',
  '',
  'كنت عامل نظام حجز للعيادات على الواتساب، وحابب آخد رأي حضرتك فيه: المريض بيكتب إنه عايز يحجز، والبرنامج يرد عليه لوحده، يشوف الأوقات الفاضية، يدّيله رقم دوره، ويفكّره قبل ميعاده. والسكرتارية تشوف كل الحجوزات في جدول واحد، من غير ما حد يتدخل.',
  '',
  'يعني مفيش مكالمات ضايعة ولا حجز مكتوب باليد، والاستقبال شغال ٢٤ ساعة.',
  '',
  'لو شايف إنه ممكن يفيد عيادتك، رد بكلمة «موافق» وأنا أبعتلك عرض مختصر بيشرح طريقة عمله. ولو مش مناسب، رد بكلمة «لا»، وشكراً لحضرتك.',
].join('\n');
const AUTO_REPLY_TEXT = 'شكرًا لوقتك، هنرد عليك في أقرب وقت.';

// ---------------------------------------------------------------- whatsapp
const wa = (() => {
  let sock = null, connected = false, connecting = false, qr = null, timer = null, attempts = 0, lastReason = null;
  let pairing = null;
  const PAIR_TTL = 60;

  function scheduleReconnect(ms) {
    if (timer) return;
    if (ms === undefined) ms = Math.min(15000, 2000 * Math.pow(2, Math.min(attempts, 3))) + Math.random() * 2000;
    attempts++;
    timer = setTimeout(() => { timer = null; connect().catch(() => {}); }, ms);
  }

  async function connect() {
    if (connecting) return;
    connecting = true;
    try {
      const B = await import('@whiskeysockets/baileys');
      const makeWASocket = B.default.default || B.default;
      const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = B;
      const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
      let version; try { ({ version } = await fetchLatestBaileysVersion()); } catch (e) { console.error('version fetch failed:', e.message); }
      if (sock) { try { sock.ev.removeAllListeners(); sock.end(undefined); } catch {} }
      const opts = {
        auth: state, logger: pino({ level: 'silent' }), markOnlineOnConnect: false, syncFullHistory: false,
        keepAliveIntervalMs: 25000, connectTimeoutMs: 60000,
      };
      if (version) opts.version = version;
      const mine = sock = makeWASocket(opts);
      mine.ev.on('creds.update', saveCreds);
      mine.ev.on('connection.update', (u) => {
        if (mine !== sock) return;
        if (u.qr) qr = u.qr;
        if (u.connection === 'open') { connected = true; qr = null; pairing = null; attempts = 0; lastReason = null; console.log('whatsapp linked'); }
        if (u.connection === 'close') {
          connected = false; qr = null;
          const code = u.lastDisconnect && u.lastDisconnect.error && u.lastDisconnect.error.output && u.lastDisconnect.error.output.statusCode;
          lastReason = code || 'network';
          if (code === DisconnectReason.loggedOut) {
            try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch {}
            fs.mkdirSync(AUTH_DIR, { recursive: true });
            attempts = 0; scheduleReconnect(2000);
          } else if (code === DisconnectReason.connectionReplaced) scheduleReconnect(60000 + Math.random() * 30000);
          else scheduleReconnect();
        }
      });
      mine.ev.on('messages.upsert', async (ev) => {
        try {
          if (!ev || ev.type !== 'notify') return;
          for (const m of ev.messages || []) {
            if (!m || !m.message || (m.key && m.key.fromMe)) continue;
            const jid = String((m.key && m.key.remoteJid) || '');
            if (!jid.endsWith('@s.whatsapp.net')) continue;
            const num = jid.split('@')[0].split(':')[0];
            const txt = (m.message.conversation
              || (m.message.extendedTextMessage && m.message.extendedTextMessage.text)
              || (m.message.imageMessage && m.message.imageMessage.caption)
              || '').trim();
            // the owner's number drives the sender by WhatsApp commands
            if (normalize(num) === normalize(sender.ownerNumber())) { await ownerCommand(m, txt); continue; }
            await sender.onInbound(num, txt);
          }
        } catch (e) { console.error('inbound', e.message); }
      });
    } catch (e) {
      console.error('connect failed, will retry:', e.message);
      connected = false; lastReason = 'network'; scheduleReconnect();
    } finally { connecting = false; }
  }

  return {
    connect,
    status: () => ({
      connected, qr, hasAuth: fs.existsSync(path.join(AUTH_DIR, 'creds.json')),
      retries: attempts, reason: lastReason,
      me: connected && sock && sock.user ? String(sock.user.id || '').split(':')[0].split('@')[0] : '',
      pairing: pairing ? { code: pairing.code, remaining: Math.max(0, PAIR_TTL - Math.round((Date.now() - pairing.at) / 1000)) } : null,
      pairTtl: PAIR_TTL,
    }),
    async pairCode(phone) {
      if (connected) throw new Error('الرقم متصل بالفعل.');
      if (!sock) throw new Error('الاتصال لسه بيبدأ، استنى ثانيتين وجرب تاني.');
      const digits = normalize(phone);
      if (digits.length < 10 || digits.length > 15) throw new Error('رقم غلط، اكتبه بكود الدولة.');
      const raw = await sock.requestPairingCode(digits);
      const code = String(raw || '').trim();
      if (!code) throw new Error('مفيش كود، جرب تاني.');
      pairing = { code: code.length === 8 ? code.replace(/(.{4})(.{4})/, '$1-$2') : code, at: Date.now() };
      return pairing.code;
    },
    resetSession() {
      pairing = null;
      try { if (sock) sock.end(undefined); } catch {}
      connected = false; qr = null; attempts = 0;
      scheduleReconnect(1500);
    },
    async isOnWhatsApp(num) {
      if (!connected || !sock) throw new Error('واتساب مش متصل');
      const digits = normalize(num);
      const r = await sock.onWhatsApp(digits + '@s.whatsapp.net');
      return Array.isArray(r) && r.length > 0 && !!r[0].exists;
    },
    async downloadMedia(msg) {
      const B = await import('@whiskeysockets/baileys');
      const dl = B.downloadMediaMessage || (B.default && B.default.downloadMediaMessage);
      if (!dl) throw new Error('download helper missing');
      return dl(msg, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
    },
    async sendText(num, text) {
      if (!connected || !sock) throw new Error('واتساب مش متصل');
      const digits = normalize(num);
      if (digits.length < 8) throw new Error('رقم غلط');
      await sock.sendMessage(digits + '@s.whatsapp.net', { text: String(text) });
      return true;
    },
  };
})();

// ---------------------------------------------------------------- sender
const sender = (() => {
  const DEFAULTS = {
    perDay: 10, gapMin: 30, gapMax: 30, windowStart: 11, windowEnd: 18,
    expireDays: 3, reportTo: REPORT_TO, reportHour: 21, warmup: false,
  };
  let st = null;

  function blank() {
    return {
      cfg: Object.assign({}, DEFAULTS, { message: DEFAULT_MESSAGE, autoReply: AUTO_REPLY_TEXT }),
      paused: true, queue: [], repliedNums: {}, daily: {}, lastSentAt: null, reportsSent: {}, builtFrom: null,
    };
  }
  function load() {
    try {
      const j = JSON.parse(fs.readFileSync(SEND_FILE, 'utf8'));
      st = Object.assign(blank(), j);
      st.cfg = Object.assign(blank().cfg, j.cfg || {});
      if (!Array.isArray(st.queue)) st.queue = [];
      if (!st.repliedNums) st.repliedNums = {};
      if (!st.daily) st.daily = {};
      if (!st.reportsSent) st.reportsSent = {};
    } catch (e) { st = blank(); }
    return st;
  }
  function save() { try { fs.writeFileSync(SEND_FILE, JSON.stringify(st)); } catch (e) { console.error('save failed', e.message); } }

  function cairo(d) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(new Date(d || Date.now()));
    const g = (t) => (parts.find((p) => p.type === t) || {}).value;
    return { date: g('year') + '-' + g('month') + '-' + g('day'), hour: Number(g('hour')) % 24, minute: Number(g('minute')) };
  }
  function day(k) {
    const key = k || cairo().date;
    if (!st.daily[key]) st.daily[key] = { sent: 0, replies: 0, interested: 0, expired: 0 };
    return st.daily[key];
  }
  function cap() { return st.cfg.warmup ? Math.min(5, st.cfg.perDay) : st.cfg.perDay; }
  function counts() {
    const c = { total: st.queue.length, new: 0, sent: 0, replied: 0, interested: 0, expired: 0 };
    for (const r of st.queue) {
      if (r.status === 'sent') c.sent++;
      else if (r.status === 'interested') c.interested++;
      else if (r.status === 'expired') c.expired++;
      else c.new++;
      if (r.repliedAt) c.replied++;
    }
    return c;
  }
  function buildQueue(items, source) {
    const prev = new Map(st.queue.map((r) => [r.num, r]));
    const seen = new Set();
    const q = [];
    for (const it of items || []) {
      const num = normalize(it.num);
      if (!num || seen.has(num)) continue;
      seen.add(num);
      const old = prev.get(num);
      q.push(old || { num, name: it.name || '', status: 'new', sentAt: null, repliedAt: null, expiredAt: null, reply: '' });
      if (old && it.name) old.name = it.name;
    }
    st.queue = q;
    st.builtFrom = source || null;
    save();
    return counts();
  }
  const personalize = (name) => String(st.cfg.message || DEFAULT_MESSAGE).replace(/\{الاسم\}/g, name || '');
  async function sendTo(num, text) { await wa.sendText(num, text); st.lastSentAt = Date.now(); save(); }

  function expireOld() {
    const cut = Date.now() - st.cfg.expireDays * 86400000;
    let n = 0;
    for (const r of st.queue) if (r.status === 'sent' && r.sentAt && r.sentAt < cut) { r.status = 'expired'; r.expiredAt = Date.now(); n++; }
    if (n) { day().expired += n; save(); }
    return n;
  }

  async function tick() {
    if (!st) return { sent: false, why: 'no state' };
    expireOld();
    if (st.paused) return { sent: false, why: 'paused' };
    await maybeReport();
    const t = cairo();
    const d = day(t.date);
    if (d.sent >= cap()) return { sent: false, why: 'daily cap' };
    const hf = t.hour + t.minute / 60;
    if (hf < st.cfg.windowStart || hf >= st.cfg.windowEnd) return { sent: false, why: 'outside window' };
    const gap = (st.cfg.gapMin + Math.random() * Math.max(0, st.cfg.gapMax - st.cfg.gapMin)) * 60000;
    if (st.lastSentAt && Date.now() - st.lastSentAt < gap) return { sent: false, why: 'gap' };
    const next = st.queue.find((r) => r.status === 'new');
    if (!next) return { sent: false, why: 'queue empty' };
    try { await sendTo(next.num, personalize(next.name)); }
    catch (e) { next.lastError = String(e.message || e); save(); return { sent: false, why: 'send failed: ' + next.lastError }; }
    next.status = 'sent'; next.sentAt = Date.now(); d.sent++; save();
    console.log('sent to', next.num);
    return { sent: true, num: next.num };
  }

  async function onInbound(num, text) {
    const key = normalize(num);
    if (!key) return { handled: false };
    if (st.repliedNums[key]) return { handled: false, why: 'already replied' };
    const t = cairo();
    const row = st.queue.find((r) => r.num === key);
    st.repliedNums[key] = new Date().toISOString();
    if (row) {
      row.repliedAt = Date.now(); row.reply = String(text || '').slice(0, 500);
      if (row.status !== 'expired') row.status = 'interested';
    }
    day(t.date).replies++; day(t.date).interested++;
    save();
    try { await sendTo(key, st.cfg.autoReply || AUTO_REPLY_TEXT); } catch (e) { console.error('auto-reply failed', e.message); }
    return { handled: true, num: key };
  }

  function reportText(k) {
    const t = cairo();
    const d = day(k || t.date);
    const c = counts();
    return [
      'تقرير إرسال الدكاترة — ' + (k || t.date),
      'اتبعت النهاردة: ' + d.sent,
      'ردود النهاردة: ' + d.replies,
      'مهتمين: ' + c.interested,
      'اتشالوا (منتهي): ' + c.expired,
      'فاضل في القائمة: ' + c.new,
      'إجمالي القائمة: ' + c.total,
    ].join('\n');
  }
  async function maybeReport() {
    const t = cairo();
    if (t.hour < st.cfg.reportHour) return false;
    if (st.reportsSent[t.date]) return false;
    try { await wa.sendText(st.cfg.reportTo, reportText(t.date)); st.reportsSent[t.date] = new Date().toISOString(); save(); return true; }
    catch (e) { console.error('report failed', e.message); return false; }
  }
  async function testSend() {
    const first = st.queue.find((r) => r.status === 'new') || st.queue[0];
    const name = (first && first.name) || 'أحمد';
    await wa.sendText(st.cfg.reportTo, personalize(name));
    return { to: st.cfg.reportTo, name };
  }
  async function testReport() { await wa.sendText(st.cfg.reportTo, reportText()); return { to: st.cfg.reportTo }; }
  function setPaused(v) { st.paused = !!v; save(); return st.paused; }
  function setCfg(patch) {
    for (const k of ['perDay', 'gapMin', 'gapMax', 'windowStart', 'windowEnd', 'expireDays', 'reportHour']) {
      if (patch[k] !== undefined && patch[k] !== null && patch[k] !== '') st.cfg[k] = Number(patch[k]);
    }
    if (patch.reportTo) st.cfg.reportTo = normalize(patch.reportTo);
    if (patch.warmup !== undefined) st.cfg.warmup = !!patch.warmup;
    if (typeof patch.message === 'string' && patch.message.trim()) st.cfg.message = patch.message;
    save();
    return st.cfg;
  }
  function rows(limit) {
    return st.queue.slice(0, limit || 500).map((r) => ({ num: r.num, name: r.name, status: r.status, sentAt: r.sentAt, repliedAt: r.repliedAt, reply: r.reply || '' }));
  }
  function view() {
    const t = cairo();
    return {
      paused: st.paused,
      cfg: { perDay: st.cfg.perDay, gapMin: st.cfg.gapMin, gapMax: st.cfg.gapMax, windowStart: st.cfg.windowStart, windowEnd: st.cfg.windowEnd, expireDays: st.cfg.expireDays, reportTo: st.cfg.reportTo, reportHour: st.cfg.reportHour, warmup: !!st.cfg.warmup },
      cap: cap(), counts: counts(), today: day(t.date), todayKey: t.date,
      cairoTime: t.hour + ':' + String(t.minute).padStart(2, '0'),
      lastSentAt: st.lastSentAt, builtFrom: st.builtFrom,
    };
  }
  function ownerNumber() { return st.cfg.reportTo; }
  function addItems(items) {
    const have = new Set(st.queue.map((r) => r.num));
    for (const it of items || []) {
      const num = normalize(it.num);
      if (!num || have.has(num)) continue;
      have.add(num);
      st.queue.push({ num, name: it.name || 'حضرتك', status: 'new', sentAt: null, repliedAt: null, expiredAt: null, reply: '' });
    }
    save();
    return counts();
  }
  load();
  return { load, save, tick, ownerNumber, addItems, onInbound, buildQueue, testSend, testReport, view, counts, setPaused, setCfg, rows, reportText, expireOld, maybeReport, _state: () => st };
})();

setInterval(() => { sender.tick().catch((e) => console.error('tick', e.message)); }, 30000);

// ---------------------------------------------------------------- owner commands
// «ابدأ» / «إيقاف» / «تقرير» / «الحالة», a list of numbers (text or xlsx/csv file) to add,
// or one number to check. Only the owner's own number gets these.
async function ownerCommand(msg, text) {
  const owner = sender.ownerNumber();
  const say = (t) => wa.sendText(owner, t).catch((e) => console.error('owner reply failed', e.message));
  const t = String(text || '').trim();
  const low = t.toLowerCase();
  try {
    if (/^(ابدأ|ابدا|start|تشغيل)$/.test(low)) { sender.setPaused(false); return await say('تم التشغيل ✅ هبعت 10 رسايل في اليوم، كل 30 دقيقة، بين 11 الصبح و6 المغرب.'); }
    if (/^(إيقاف|ايقاف|stop|قف|وقف)$/.test(low)) { sender.setPaused(true); return await say('تم الإيقاف ⏸️ مفيش رسايل هتطلع لحد ما تكتب «ابدأ».'); }
    if (/^(تقرير|report)$/.test(low)) { return await say(sender.reportText()); }
    if (/^(الحالة|حالة|status)$/.test(low)) {
      const v = sender.view();
      return await say('الحالة: ' + (v.paused ? 'متوقف' : 'شغال') + ' — النهاردة ' + v.today.sent + ' من ' + v.cap +
        ' — فاضل في القايمة ' + v.counts.new + ' — ردوا: ' + v.counts.replied + ' — مهتمين: ' + v.counts.interested + ' — الساعة ' + v.cairoTime);
    }
    // a document with numbers
    const doc = msg.message && (msg.message.documentMessage || msg.message.documentWithCaptionMessage);
    if (doc) {
      const buf = await wa.downloadMedia(msg);
      const wb = XLSX.read(buf, { type: 'buffer', raw: false });
      const aoa = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '' });
      const items = [];
      for (const row of aoa) {
        const cells = row.map((c) => String(c == null ? '' : c).trim());
        let num = '';
        for (const c of cells) { const d = normalize(c); if (/^20\d{10}$/.test(d)) { num = d; break; } }
        if (!num) continue;
        let name = cells[0] || '';
        const spec = cells[1] || '';
        if (spec && name.includes(spec)) name = name.slice(0, name.indexOf(spec));
        items.push({ num, name: name.replace(/\s+/g, ' ').trim() || 'حضرتك' });
      }
      if (!items.length) return await say('الملف مفيهوش أرقام صالحة.');
      const c = sender.addItems(items);
      return await say('اتضاف ' + items.length + ' رقم من الملف. القايمة بقت ' + c.total + ' (لم يُرسل: ' + c.new + ').');
    }
    // numbers written in the message
    const found = (t.match(/(?:\+?20|0)?1\d{9}/g) || []).map(normalize).filter((n) => /^20\d{10}$/.test(n));
    if (found.length === 1 && found.length === 1 && t.replace(/[\s\-+()]/g, '').length <= 16) {
      const ok = await wa.isOnWhatsApp(found[0]);
      return await say('الرقم ' + found[0] + ': ' + (ok ? 'متاح على واتساب ✅' : 'مش متاح على واتساب ❌'));
    }
    if (found.length) {
      const c = sender.addItems(found.map((n) => ({ num: n, name: 'حضرتك' })));
      return await say('اتضاف ' + found.length + ' رقم. القايمة بقت ' + c.total + ' (لم يُرسل: ' + c.new + ').');
    }
    return await say('أوامر: «ابدأ» — «إيقاف» — «تقرير» — «الحالة». أو ابعت أرقام/ملف إكسل لإضافتهم، أو رقم واحد أعرفك متاح على واتساب ولا لأ.');
  } catch (e) { await say('مشكلة: ' + String(e.message || e)); }
}


// ---------------------------------------------------------------- page
const PAGE = fs.readFileSync(path.join(__dirname, 'page.html'), 'utf8');

// ---------------------------------------------------------------- http
const app = express();
app.use(express.json({ limit: '2mb' }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10e6 } });

app.get('/health', (req, res) => {
  const st = wa.status();
  const sv = sender.view();
  res.json({
    ok: true,
    whatsapp: { connected: st.connected, me: st.me, retries: st.retries, reason: st.reason, hasAuth: st.hasAuth },
    sender: { paused: sv.paused, counts: sv.counts, today: sv.today, cap: sv.cap },
  });
});

app.use((req, res, next) => {
  if (!ACCESS_TOKEN) return next();
  const t = String(req.query.t || req.get('x-access-token') || '');
  if (t === ACCESS_TOKEN) return next();
  res.status(401).type('text/plain').send('unauthorized');
});

app.get('/api/state', async (req, res) => {
  const st = wa.status();
  let qrUrl = null;
  if (st.qr) { try { qrUrl = await QRCode.toDataURL(st.qr, { margin: 1, width: 520 }); } catch {} }
  res.json({
    connected: st.connected, me: st.me, hasAuth: st.hasAuth, qr: qrUrl, reason: st.reason,
    pairing: st.pairing, pairTtl: st.pairTtl, loginPhone: LOGIN_PHONE,
    sender: Object.assign({ rows: sender.rows(600) }, sender.view()),
  });
});

app.post('/api/pair', async (req, res) => {
  try { res.json({ ok: true, code: await wa.pairCode(String((req.body && req.body.phone) || LOGIN_PHONE)) }); }
  catch (e) { res.status(400).json({ error: String(e.message || e) }); }
});

app.post('/api/reset-session', (req, res) => { wa.resetSession(); res.json({ ok: true }); });

// build the queue from an uploaded doctors sheet: rows whose availability cell says نعم,
// or every row when the sheet has no such column
app.post('/api/sender/build', upload.single('file'), (req, res) => {
  try {
    let items = [];
    let source = 'ملف مرفوع';
    if (req.file) {
      source = req.file.originalname;
      const wb = XLSX.read(req.file.buffer, { type: 'buffer', raw: false });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      const aoa = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '' });
      let head = null;
      if (aoa.length && !aoa[0].some((c) => /\d{7,}/.test(String(c)))) { head = aoa[0].map((c) => String(c).trim()); }
      let availIdx = head ? head.findIndex((h) => /واتساب/.test(h)) : -1;
      for (const row of aoa) {
        const cells = row.map((c) => String(c == null ? '' : c).trim());
        let num = '';
        for (const c of cells) { const d = normalize(c); if (d.length >= 10 && d.length <= 15 && /^20\d{10}$/.test(d)) { num = d; break; } }
        if (!num) continue;
        if (availIdx >= 0) {
          const v = cells[availIdx] || '';
          if (!/نعم/.test(v)) continue;
        }
        let name = cells[0] || '';
        if (head && head[1]) { const spec = cells[1] || ''; if (spec && name.includes(spec)) name = name.slice(0, name.indexOf(spec)); }
        items.push({ num, name: name.replace(/\s+/g, ' ').trim() || 'حضرتك' });
      }
    } else if (req.body && Array.isArray(req.body.items)) {
      items = req.body.items;
      source = 'قايمة يدوية';
    }
    if (!items.length) return res.status(400).json({ error: 'مفيش أرقام متاحة في الملف' });
    res.json({ ok: true, source, counts: sender.buildQueue(items, source) });
  } catch (e) { res.status(400).json({ error: 'الملف مش مقروء: ' + e.message }); }
});

app.get('/api/sender', (req, res) => res.json(Object.assign({ ok: true, rows: sender.rows(600) }, sender.view())));
app.post('/api/sender/pause', (req, res) => res.json({ ok: true, paused: sender.setPaused(true) }));
app.post('/api/sender/resume', (req, res) => res.json({ ok: true, paused: sender.setPaused(false) }));
app.post('/api/sender/cfg', (req, res) => { try { res.json({ ok: true, cfg: sender.setCfg(req.body || {}) }); } catch (e) { res.status(400).json({ error: String(e.message || e) }); } });
app.post('/api/sender/test', async (req, res) => { try { res.json({ ok: true, result: await sender.testSend() }); } catch (e) { res.status(400).json({ error: String(e.message || e) }); } });
app.post('/api/sender/test-report', async (req, res) => { try { res.json({ ok: true, result: await sender.testReport() }); } catch (e) { res.status(400).json({ error: String(e.message || e) }); } });
app.get('/', (req, res) => res.type('html').send(PAGE));

app.listen(PORT, () => {
  console.log('sender on ' + PORT + ' | report to ' + REPORT_TO);
  wa.connect().catch((e) => console.error('connect', e));
});
