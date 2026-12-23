// بوت تيلجرام لدروب: قائمة بأزرار، وحجز خطوة بخطوة، واستعلام عن التذكرة
import { createHash } from 'node:crypto';

const BASE = process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';
const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const OWNER = process.env.OWNER_CHAT_ID || '';
const TZ = Number(process.env.TZ_OFFSET_HOURS) || 3;
const PUBLIC = process.env.PUBLIC_URL || 'https://duroob-7964e.containers.snapdeploy.app';
let site = '';
const sessions = new Map(); // خطوة الحجز الحالية واختيارات كل زبون

const tg = (method, body) =>
  fetch(`${BASE}/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then((r) => r.json());

const send = (chat_id, text, keyboard) =>
  tg('sendMessage', {
    chat_id,
    text,
    ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
  });
const btn = (text, data) => ({ text, callback_data: data });
const chunk = (a, n) => (a.length ? [a.slice(0, n), ...chunk(a.slice(n), n)] : []);

async function api(path, opts) {
  const r = await fetch(site + path, opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'تعذّر تنفيذ الطلب');
  return data;
}
const json = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const today = () => new Date(Date.now() + TZ * 3600e3).toISOString().slice(0, 10);
const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const hhmm = (v) => {
  const m = String(v ?? '').match(/(\d{2}):(\d{2})/);
  return m ? `${m[1]}:${m[2]}` : '--:--';
};
const money = (n) => `${Number(n).toLocaleString('en')} ل.س`;
const cleanPhone = (p) => {
  const d = String(p).replace(/\D/g, '');
  return d.length >= 8 && d.length <= 15 ? String(p).trim() : null;
};

const MENU = [
  [btn('📝 احجز رحلة', 'book')],
  [btn('🚌 رحلات اليوم', 'browse')],
  [btn('🎫 تذكرتي', 'ticket')],
  [btn('❓ مساعدة', 'help')],
];
const menu = (chat, text = 'ماذا تريد أن تفعل؟') => send(chat, text, MENU);
const HELP =
  'دروب: احجز مقعدك في رحلات الحافلات من حمص.\n\n' +
  '• احجز رحلة: تختار المدينة والتاريخ والرحلة وعدد المقاعد، ثم تكتب اسمك ورقمك.\n' +
  '• رحلات اليوم: تعرض الرحلات المتاحة لليوم.\n' +
  '• تذكرتي: تُدخل رمز حجزك ورقم هاتفك لترى تفاصيله.\n' +
  '• أرسل /cancel في أي وقت لإلغاء الخطوة الحالية.';

const details = (s) =>
  [
    `المدينة: ${s.cityName}`,
    `التاريخ: ${s.date}`,
    `الشركة: ${s.trip.carrier_name}`,
    `الانطلاق: ${hhmm(s.trip.departs_at)}`,
    `المقاعد: ${s.seats}`,
    `الاسم: ${s.name}`,
    `الهاتف: ${s.phone}`,
    `الإجمالي: ${money(s.trip.price * s.seats)}`,
  ].join('\n');

// ---------- الحجز خطوة بخطوة ----------
async function startBook(chat) {
  const cities = await api('/api/cities');
  sessions.set(chat, { step: 'city' });
  const rows = chunk(cities.map((c) => btn(c.name, `c:${c.id}`)), 2);
  return send(chat, 'إلى أي مدينة تريد السفر؟ (الانطلاق من حمص)', [...rows, [btn('↩️ القائمة', 'menu')]]);
}

async function askDate(chat) {
  const s = sessions.get(chat);
  if (!s?.cityId) return menu(chat, 'انتهت الجلسة، ابدأ من جديد.');
  s.step = 'date';
  const t = today();
  const rows = [0, 1, 2].map((n) => {
    const d = addDays(t, n);
    const label = n === 0 ? `اليوم ${d}` : n === 1 ? `غداً ${d}` : d;
    return [btn(label, `d:${d}`)];
  });
  return send(chat, `المدينة: ${s.cityName}\nاختر تاريخ السفر:`, [...rows, [btn('↩️ القائمة', 'menu')]]);
}

async function showTrips(chat, date) {
  const s = sessions.get(chat);
  if (!s?.cityId) return menu(chat, 'انتهت الجلسة، ابدأ من جديد.');
  const trips = await api(`/api/trips?to=${s.cityId}&date=${date}`);
  const open = trips.filter((t) => t.seats_left > 0).slice(0, 10);
  if (!open.length) {
    return send(chat, `لا توجد رحلات متاحة بتاريخ ${date}.`, [
      [btn('📅 اختر تاريخاً آخر', 'redate')],
      [btn('↩️ القائمة', 'menu')],
    ]);
  }
  s.date = date;
  s.trips = open;
  s.step = 'trip';
  const rows = open.map((t) => [btn(`${hhmm(t.departs_at)} · ${t.carrier_name} · متاح ${t.seats_left}`, `t:${t.id}`)]);
  return send(chat, `رحلات ${date} إلى ${s.cityName}:\nاختر الرحلة:`, [...rows, [btn('↩️ القائمة', 'menu')]]);
}

async function pickTrip(chat, id) {
  const s = sessions.get(chat);
  const trip = s?.trips?.find((t) => String(t.id) === String(id));
  if (!trip) return menu(chat, 'هذه الرحلة لم تعد متاحة. ابدأ الحجز من جديد.');
  s.trip = trip;
  s.step = 'seats';
  const max = Math.min(6, trip.seats_left);
  const nums = Array.from({ length: max }, (_, i) => btn(String(i + 1), `s:${i + 1}`));
  return send(
    chat,
    `الرحلة: ${trip.carrier_name}\nالانطلاق ${hhmm(trip.departs_at)} · سعر المقعد ${money(trip.price)}\n\nكم مقعداً تحتاج؟`,
    [...chunk(nums, 3), [btn('↩️ القائمة', 'menu')]]
  );
}

async function confirmBooking(chat, from) {
  const s = sessions.get(chat);
  if (!s || s.step !== 'confirm') return menu(chat, 'انتهت الجلسة، ابدأ من جديد.');
  const b = await api(
    '/api/bookings',
    json({ tripId: s.trip.id, cityId: s.cityId, qty: s.seats, name: s.name, phone: s.phone })
  );
  sessions.delete(chat);
  await send(
    chat,
    `✅ تم الحجز بنجاح\nرمز الحجز: ${b.code}\n${details(s)}\n\nاحتفظ بالرمز، ويمكنك متابعة حجزك من زر «🎫 تذكرتي».`,
    MENU
  );
  if (OWNER && String(OWNER) !== String(chat)) {
    const who = from?.username ? `@${from.username}` : `معرّف ${from?.id ?? '؟'}`;
    await send(OWNER, `حجز جديد عبر البوت (${who})\nرمز الحجز: ${b.code}\n${details(s)}`);
  }
}

// ---------- تذكرتي ----------
async function askTicketCode(chat) {
  sessions.set(chat, { step: 'ticket_code' });
  return send(chat, 'أرسل رمز الحجز (مثل DR-ABC123):', [[btn('↩️ القائمة', 'menu')]]);
}

// ---------- تصفح رحلات اليوم ----------
async function browse(chat) {
  const cities = await api('/api/cities');
  return send(chat, 'اختر المدينة لعرض رحلات اليوم:', [
    ...chunk(cities.map((c) => btn(c.name, `bc:${c.id}`)), 2),
    [btn('↩️ القائمة', 'menu')],
  ]);
}

async function browseCity(chat, id) {
  const cities = await api('/api/cities');
  const city = cities.find((c) => String(c.id) === String(id));
  const trips = await api(`/api/trips?to=${Number(id)}&date=${today()}`);
  const open = trips.filter((t) => t.seats_left > 0);
  const text = open.length
    ? `رحلات اليوم إلى ${city?.name ?? ''}:\n` +
      open.slice(0, 15).map((t) => `• ${hhmm(t.departs_at)} · ${t.carrier_name} · متاح ${t.seats_left}`).join('\n')
    : `لا توجد رحلات متاحة اليوم إلى ${city?.name ?? ''}.`;
  return send(chat, text, [[btn('📝 احجز رحلة', 'book')], [btn('↩️ القائمة', 'menu')]]);
}

// ---------- معالجة الرسائل النصية ----------
async function onMessage(m) {
  const chat = m.chat.id;
  const text = (m.text || '').trim();
  if (!text) return;
  if (text.startsWith('/')) {
    const cmd = text.split(/\s+/)[0].split('@')[0].toLowerCase();
    if (cmd === '/cancel') {
      sessions.delete(chat);
      return menu(chat, 'تم إلغاء الخطوة. ماذا تريد؟');
    }
    if (cmd === '/myid') return send(chat, `رقم محادثتك: ${chat}`);
    return menu(chat);
  }
  const s = sessions.get(chat);
  try {
    if (!s) return menu(chat, 'اختر من الأزرار أدناه.');
    if (s.step === 'name') {
      if (text.length < 2 || text.length > 60) return send(chat, 'اكتب اسمك الكامل (بين حرفين و60 حرفاً).');
      s.name = text;
      s.step = 'phone';
      return send(chat, 'اكتب رقم هاتفك (مثل 0944123456):');
    }
    if (s.step === 'phone') {
      const p = cleanPhone(text);
      if (!p) return send(chat, 'الرقم غير صحيح، اكتبه مرة أخرى (مثل 0944123456):');
      s.phone = p;
      s.step = 'confirm';
      return send(chat, `راجع حجزك:\n${details(s)}`, [
        [btn('✅ تأكيد الحجز', 'ok')],
        [btn('❌ إلغاء', 'no')],
      ]);
    }
    if (s.step === 'ticket_code') {
      s.code = text.toUpperCase();
      s.step = 'ticket_phone';
      return send(chat, 'أرسل رقم الهاتف الذي حجزت به:');
    }
    if (s.step === 'ticket_phone') {
      const b = await api('/api/bookings/lookup', json({ code: s.code, phone: text }));
      sessions.delete(chat);
      const st = b.status === 'cancelled' ? 'ملغى' : 'مؤكد';
      return send(
        chat,
        `🎫 حجزك\nرمز الحجز: ${b.code}\nالوجهة: ${b.city_name}\nالشركة: ${b.trip.carrier_name}\nالتاريخ: ${b.trip.service_date}\nالانطلاق: ${hhmm(b.trip.departs_at)}\nالمقاعد: ${b.qty}\nالإجمالي: ${money(b.total)}\nالحالة: ${st}`,
        MENU
      );
    }
    return send(chat, 'اختر من الأزرار أدناه، أو أرسل /cancel.', MENU);
  } catch (e) {
    return send(chat, `تعذّر: ${e.message}`, MENU);
  }
}

// ---------- معالجة الأزرار ----------
async function onCallback(q) {
  tg('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
  const chat = q.message.chat.id;
  const [key, val] = String(q.data || '').split(/:(.*)/);
  try {
    switch (key) {
      case 'menu':
        sessions.delete(chat);
        return menu(chat);
      case 'help':
        return send(chat, HELP, MENU);
      case 'book':
        return startBook(chat);
      case 'browse':
        return browse(chat);
      case 'bc':
        return browseCity(chat, val);
      case 'ticket':
        return askTicketCode(chat);
      case 'c': {
        const cities = await api('/api/cities');
        const city = cities.find((c) => String(c.id) === String(val));
        if (!city) return startBook(chat);
        sessions.set(chat, { step: 'city', cityId: city.id, cityName: city.name });
        return askDate(chat);
      }
      case 'redate':
        return askDate(chat);
      case 'd':
        return showTrips(chat, val);
      case 't':
        return pickTrip(chat, val);
      case 's': {
        const s = sessions.get(chat);
        if (!s?.trip) return menu(chat, 'انتهت الجلسة، ابدأ من جديد.');
        s.seats = Number(val);
        s.step = 'name';
        return send(chat, 'اكتب اسمك الكامل:');
      }
      case 'ok':
        return confirmBooking(chat, q.from);
      case 'no':
        sessions.delete(chat);
        return menu(chat, 'تم الإلغاء، ولم يُحجز أي شيء.');
      default:
        return menu(chat);
    }
  } catch (e) {
    return send(chat, `تعذّر: ${e.message}`, MENU);
  }
}

// ---------- الاستقبال والتشغيل ----------
const ALLOWED = ['message', 'callback_query'];

export const webhookSecret = () => createHash('sha256').update(TOKEN).digest('hex').slice(0, 40);

// يُستدعى من server.js عند وصول تحديث من تيلجرام (Webhook)
export async function handleUpdate(u) {
  if (u?.message) await onMessage(u.message);
  if (u?.callback_query) await onCallback(u.callback_query);
}

let offset = 0;
async function loop() {
  for (;;) {
    try {
      const r = await tg('getUpdates', { offset, timeout: 25, allowed_updates: ALLOWED });
      if (!r.ok) {
        console.error('telegram:', r.description || 'خطأ');
        await new Promise((s) => setTimeout(s, 5000));
        continue;
      }
      for (const u of r.result || []) {
        offset = u.update_id + 1;
        await handleUpdate(u);
      }
    } catch (e) {
      console.error('telegram:', e.message);
      await new Promise((s) => setTimeout(s, 5000));
    }
  }
}

async function registerWebhook() {
  const r = await tg('setWebhook', {
    url: `${PUBLIC}/telegram`,
    secret_token: webhookSecret(),
    allowed_updates: ALLOWED,
    drop_pending_updates: true,
  });
  console.log(r.ok ? 'تم تسجيل الـ Webhook' : `فشل الـ Webhook: ${r.description}`);
}

export async function start(port) {
  if (!TOKEN) return console.log('بوت تيلجرام: غير مفعّل (لا يوجد TELEGRAM_BOT_TOKEN)');
  site = `http://127.0.0.1:${port}`;
  if (process.env.TELEGRAM_WEBHOOK === '1') {
    console.log('بوت تيلجرام يعمل (Webhook)');
    return registerWebhook();
  }
  console.log('بوت تيلجرام يعمل (Polling)');
  loop();
}
