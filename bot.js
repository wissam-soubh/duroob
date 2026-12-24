// بوت تيلجرام لدروب: قائمة بأزرار، وحجز خطوة بخطوة، واستعلام عن التذكرة
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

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
    signal: AbortSignal.timeout(40_000),
  }).then((r) => r.json());

const send = (chat_id, text, keyboard) =>
  tg('sendMessage', {
    chat_id,
    text,
    ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
  });
const btn = (text, data) => ({ text, callback_data: data });
const sendHtml = (chat_id, html, keyboard) =>
  tg('sendMessage', {
    chat_id,
    text: html,
    parse_mode: 'HTML',
    ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
  });
const esc = (v) => String(v ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const botHeaders = () => ({ 'x-bot-secret': webhookSecret() });
const botJson = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json', ...botHeaders() }, body: JSON.stringify(body) });
const chunk = (a, n) => (a.length ? [a.slice(0, n), ...chunk(a.slice(n), n)] : []);

// الطلبات تصل من 127.0.0.1، فنعطي كل محادثة تيلجرام مفتاحاً خاصاً بها لتحديد المعدل
// حتى لا يتشارك كل زبائن البوت عدّاداً واحداً (فيحجب أحدهم الجميع)
const chatCtx = new AsyncLocalStorage();
async function api(path, opts = {}) {
  const r = await fetch(site + path, {
    ...opts,
    headers: {
      ...(opts.headers || {}),
      'x-forwarded-for': `tg-${chatCtx.getStore()?.chat ?? 'x'}`,
      'x-bot-key': webhookSecret(), // يثبت للخادم أن الطلب من البوت نفسه
      ...(chatCtx.getStore()?.user ? { 'x-tg-user': chatCtx.getStore().user } : {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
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
  if (!m) return '--:--';
  const h = Number(m[1]);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m[2]} ${h < 12 ? 'صباحاً' : 'مساءً'}`;
};
// التاريخ بالعربية مثل: الأربعاء 23 كانون الأول 2026
const fmtDay = (iso) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString('ar-SY-u-nu-latn', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  });
// سطرا التواجد والانطلاق (مع تنبيه إن كان الانطلاق بعد منتصف الليل)
const nextDay = (t) => String(t.departs_at).slice(0, 10) > String(t.checkin_at).slice(0, 10);
const timesLines = (t) =>
  `التواجد في الكراج: ${hhmm(t.checkin_at)}\nالانطلاق: ${hhmm(t.departs_at)}${nextDay(t) ? ' (بعد منتصف الليل)' : ''}`;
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
const menu = (chat, text = 'ماذا تريد أن تفعل؟') =>
  send(chat, text, String(chat) === String(OWNER) ? [...MENU, [btn('👥 قائمة الركاب اليوم', 'pax')]] : MENU);

// قائمة ركاب اليوم لكل الرحلات، للمالك فقط
async function passengerList(chat) {
  if (String(chat) !== String(OWNER)) return menu(chat);
  const cities = await api('/api/cities');
  const t = today();
  const parts = [];
  for (const c of cities) {
    const trips = await api(`/api/trips?to=${c.id}&date=${t}`);
    for (const trip of trips) {
      const rows = await api(`/api/bot/trip-passengers?trip=${trip.id}`, { headers: botHeaders() });
      if (!rows.length) continue;
      const seats = rows.reduce((n, r) => n + r.qty, 0);
      parts.push(
        `${c.name} · ${trip.carrier_name} · ${hhmm(trip.departs_at)} (${seats} مقعد)\n` +
          rows.map((r) => `- ${r.name} · ${r.phone} · ${r.qty}`).join('\n')
      );
    }
  }
  return send(chat, parts.length ? `ركاب اليوم ${fmtDay(t)}:\n\n${parts.join('\n\n')}` : 'لا يوجد ركاب مسجلون لليوم.', MENU);
}
const HELP =
  'دروب: احجز مقعدك في رحلات الحافلات من حمص.\n\n' +
  '• احجز رحلة: تختار المدينة والتاريخ والرحلة وعدد المقاعد، ثم تكتب اسمك ورقمك.\n' +
  '• رحلات اليوم: تعرض الرحلات المتاحة لليوم.\n' +
  '• تذكرتي: تُدخل رمز حجزك ورقم هاتفك لترى تفاصيله.\n' +
  '• أرسل /cancel في أي وقت لإلغاء الخطوة الحالية.';

const details = (s) =>
  [
    `المدينة: ${s.cityName}`,
    `التاريخ: ${fmtDay(s.date)}`,
    `الشركة: ${s.trip.carrier_name}`,
    timesLines(s.trip),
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
  const days = Array.from({ length: 14 }, (_, n) => addDays(t, n));
  // نعرض فقط الأيام التي فيها رحلات متاحة (الرحلات الاستثنائية تظهر تلقائياً)
  const counts = await Promise.all(
    days.map(async (d) => (await api(`/api/trips?to=${s.cityId}&date=${d}`)).filter((x) => x.seats_left > 0).length)
  );
  s.openDays = days.filter((_, i) => counts[i] > 0);
  if (!s.openDays.length) {
    return send(chat, `لا توجد رحلات متاحة إلى ${s.cityName} خلال الأيام القادمة.`, [[btn('↩️ القائمة', 'menu')]]);
  }
  return renderDays(chat, 0);
}

// نعرض أربعة أيام في الصفحة، مع «التالي» و«السابق» لبقية الأيام
async function renderDays(chat, page) {
  const s = sessions.get(chat);
  const t = today();
  const tomorrow = addDays(t, 1);
  const per = 4;
  const pages = Math.ceil(s.openDays.length / per);
  const slice = s.openDays.slice(page * per, page * per + per);
  const rows = slice.map((d) => {
    const label = d === t ? `اليوم: ${fmtDay(d)}` : d === tomorrow ? `غداً: ${fmtDay(d)}` : fmtDay(d);
    return [btn(label, `d:${d}`)];
  });
  const nav = [];
  if (page > 0) nav.push(btn('⬅️ السابق', `dp:${page - 1}`));
  if (page < pages - 1) nav.push(btn('التالي ➡️', `dp:${page + 1}`));
  return send(chat, `المدينة: ${s.cityName}\nاختر يوم السفر (${page + 1} من ${pages}):`, [
    ...rows,
    ...(nav.length ? [nav] : []),
    [btn('↩️ القائمة', 'menu')],
  ]);
}

async function showTrips(chat, date) {
  const s = sessions.get(chat);
  if (!s?.cityId) return menu(chat, 'انتهت الجلسة، ابدأ من جديد.');
  const trips = await api(`/api/trips?to=${s.cityId}&date=${date}`);
  const open = trips.filter((t) => t.seats_left > 0).slice(0, 10);
  if (!open.length) {
    return send(chat, `لا توجد رحلات متاحة بتاريخ ${fmtDay(date)}.`, [
      [btn('📅 اختر تاريخاً آخر', 'redate')],
      [btn('↩️ القائمة', 'menu')],
    ]);
  }
  s.date = date;
  s.trips = open;
  s.step = 'trip';
  const rows = open.map((t) => [btn(`${hhmm(t.departs_at)} · ${t.carrier_name}`, `t:${t.id}`)]);
  return send(chat, `رحلات ${fmtDay(date)} إلى ${s.cityName}:\nاختر الرحلة:`, [...rows, [btn('↩️ القائمة', 'menu')]]);
}

async function pickTrip(chat, id) {
  const s = sessions.get(chat);
  const trip = s?.trips?.find((t) => String(t.id) === String(id));
  if (!trip) return menu(chat, 'هذه الرحلة لم تعد متاحة. ابدأ الحجز من جديد.');
  s.trip = trip;
  s.step = 'seats';
  const max = 6; // لا نكشف عدد المقاعد المتبقية، والخادم يرفض الزيادة عن المتاح
  const nums = Array.from({ length: max }, (_, i) => btn(String(i + 1), `s:${i + 1}`));
  return send(
    chat,
    `الرحلة: ${trip.carrier_name}\n${timesLines(trip)}\nسعر المقعد: ${money(trip.price)}\n\nكم مقعداً تحتاج؟`,
    [...chunk(nums, 3), [btn('7 مقاعد أو أكثر', 'smore')], [btn('↩️ القائمة', 'menu')]]
  );
}

async function confirmBooking(chat, from) {
  const s = sessions.get(chat);
  if (!s || s.step !== 'confirm') return menu(chat, 'انتهت الجلسة، ابدأ من جديد.');
  const b = await api(
    '/api/bookings',
    botJson({ tripId: s.trip.id, cityId: s.cityId, qty: s.seats, name: s.name, phone: s.phone, tg_id: chat })
  );
  sessions.delete(chat);
  await sendHtml(
    chat,
    `✅ <b>تم الحجز بنجاح</b>\nرمز الحجز: <code>${esc(b.code)}</code> (اضغط عليه لنسخه)\n${esc(details(s))}\n\nتجد حجزك دائمًا من زر «🎫 تذكرتي» دون حاجة لأي رمز.`,
    MENU
  );
  // إشعار المالك يُرسل الآن من الخادم (يشمل الحجز من الموقع والبوت)
}

// ---------- تذكرتي: حجوزات الزبون تظهر تلقائيًا ----------
async function myBookings(chat) {
  return api(`/api/bot/my-bookings?tg=${chat}`, { headers: botHeaders() });
}

async function showMyTickets(chat) {
  const list = await myBookings(chat);
  if (!list.length) {
    return send(chat, 'لا توجد حجوزات من البوت على حسابك.\n\nحجزت من الموقع؟ اضغط «البحث برمز الحجز» واكتب الرمز ورقم هاتفك، وستظهر لك تذكرتك.', [
      [btn('🔎 البحث برمز الحجز', 'tcode')],
      [btn('↩️ القائمة', 'menu')],
    ]);
  }
  await send(chat, `لديك ${list.length} حجز${list.length > 1 ? 'اً' : ''}:`);
  for (const b of list) {
    const cancelled = b.status === 'cancelled';
    const html =
      `🎫 <b>${esc(b.city_name)}</b> · ${esc(b.trip.carrier_name)}\n` +
      `رمز الحجز: <code>${esc(b.code)}</code>\n` +
      `التاريخ: ${esc(fmtDay(b.trip.service_date))}\n` +
      `${esc(timesLines(b.trip))}\n` +
      `المقاعد: ${b.qty} · الإجمالي: ${esc(money(b.total))}\n` +
      `الحالة: ${cancelled ? 'ملغى' : 'مؤكد'}`;
    await sendHtml(chat, html, cancelled ? null : [[btn('❌ إلغاء هذا الحجز', `cx:${b.code}`)]]);
  }
  return send(chat, 'اضغط على الرمز لنسخه.', MENU);
}

async function askCancel(chat, code) {
  return send(chat, `هل تريد إلغاء الحجز ${code}؟\nلا يمكن التراجع عن الإلغاء.`, [
    [btn('✅ نعم، ألغِ الحجز', `cy:${code}`)],
    [btn('↩️ لا، رجوع', 'menu')],
  ]);
}

async function doCancel(chat, code) {
  const b = (await myBookings(chat)).find((x) => x.code === code);
  if (!b) return menu(chat, 'لم نجد هذا الحجز في حسابك.');
  await api('/api/bookings/cancel', json({ code, phone: b.phone }));
  return send(chat, `تم إلغاء الحجز ${code}، وعادت المقاعد للبيع.`, MENU);
}

async function askTicketCode(chat) {
  sessions.set(chat, { step: 'ticket_code' });
  return send(
    chat,
    '🔎 البحث عن تذكرة\n\nاكتب رمز الحجز الذي ظهر لك في الموقع، مثل:\nDR-ABC123',
    [[btn('↩️ القائمة', 'menu')]]
  );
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
      open.slice(0, 15).map((t) => `• ${t.carrier_name}: تواجد ${hhmm(t.checkin_at)} · انطلاق ${hhmm(t.departs_at)} `).join('\n')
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
    if (s.step === 'seats_text') {
      const n = Number(text);
      if (!Number.isInteger(n) || n < 1 || n > 200) return send(chat, 'اكتب عدداً صحيحاً من 1 إلى 200:');
      s.seats = n;
      s.step = 'name';
      return send(chat, 'اكتب اسمك الكامل:');
    }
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
      const cancelled = b.status === 'cancelled';
      sessions.set(chat, { step: 'ticket_view', code: b.code, phone: text });
      const st = cancelled ? 'ملغى' : 'مؤكد';
      const kb = cancelled ? MENU : [[btn('❌ إلغاء هذا الحجز', `cx:${b.code}`)], [btn('↩️ القائمة', 'menu')]];
      return send(
        chat,
        `🎫 حجزك\nرمز الحجز: ${b.code}\nالوجهة: ${b.city_name}\nالشركة: ${b.trip.carrier_name}\nالتاريخ: ${fmtDay(b.trip.service_date)}\n${timesLines(b.trip)}\nالمقاعد: ${b.qty}\nالإجمالي: ${money(b.total)}\nالحالة: ${st}`,
        kb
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
  const chat = q.message?.chat?.id;
  if (!chat) return;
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
        return showMyTickets(chat);
      case 'tcode':
        return askTicketCode(chat);
      case 'cx':
        if (val) return askCancel(chat, val);
        return menu(chat);
      case 'cy':
        if (val) return doCancel(chat, val);
        return menu(chat);
      case 'c': {
        const cities = await api('/api/cities');
        const city = cities.find((c) => String(c.id) === String(val));
        if (!city) return startBook(chat);
        sessions.set(chat, { step: 'city', cityId: city.id, cityName: city.name });
        return askDate(chat);
      }
      case 'dp': {
        const s = sessions.get(chat);
        if (!s?.openDays) return askDate(chat);
        return renderDays(chat, Number(val));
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
      case 'pax':
        return passengerList(chat);
      case 'smore': {
        const s = sessions.get(chat);
        if (!s?.trip) return menu(chat, 'انتهت الجلسة، ابدأ من جديد.');
        s.step = 'seats_text';
        return send(chat, 'اكتب عدد المقاعد التي تريدها:');
      }
      case 'ok':
        return confirmBooking(chat, q.from);
      case 'cx': {
        const s = sessions.get(chat);
        if (s?.step !== 'ticket_view') return menu(chat, 'انتهت الجلسة، افتح تذكرتك من جديد.');
        return send(chat, `هل تريد إلغاء الحجز ${s.code}؟\nلا يمكن التراجع عن الإلغاء.`, [
          [btn('✅ نعم، ألغِ الحجز', 'cy')],
          [btn('↩️ لا، رجوع', 'menu')],
        ]);
      }
      case 'cy': {
        const s = sessions.get(chat);
        if (s?.step !== 'ticket_view') return menu(chat, 'انتهت الجلسة، افتح تذكرتك من جديد.');
        await api('/api/bookings/cancel', json({ code: s.code, phone: s.phone }));
        sessions.delete(chat);
        return send(chat, `تم إلغاء الحجز ${s.code}، وعادت المقاعد للبيع.`, MENU);
      }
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

// هل الطلب قادم من البوت نفسه؟ (مفتاح داخلي لا يعرفه الزوار) ومن أي اسم مستخدم
export const isBotRequest = (req) => !!TOKEN && req.get('x-bot-key') === webhookSecret();
export const botUser = (req) => (isBotRequest(req) ? String(req.get('x-tg-user') || '') : '');
export const sourceLabel = (req) => {
  if (!isBotRequest(req)) return 'من الموقع';
  const u = botUser(req);
  return u ? `عبر البوت (@${u})` : 'عبر البوت';
};

// إشعار لصاحب الموقع (يُستدعى من الخادم عند إلغاء حجز من الموقع أو من البوت)
export function notifyOwner(text) {
  if (!TOKEN || !OWNER) return;
  send(OWNER, text).catch((e) => console.error('telegram notify:', e.message));
}
export const bookingSummary = (b) =>
  [
    `رمز الحجز: ${b.code}`,
    `الاسم: ${b.name}`,
    `الهاتف: ${b.phone}`,
    `الوجهة: ${b.city_name}`,
    `الشركة: ${b.trip.carrier_name}`,
    `التاريخ: ${fmtDay(b.trip.service_date)}`,
    timesLines(b.trip),
    `المقاعد: ${b.qty}`,
    `الإجمالي: ${money(b.total)}`,
  ].join('\n');

// يُستدعى من server.js عند وصول تحديث من تيلجرام (Webhook)
export async function handleUpdate(u) {
  const chat = u?.message?.chat ?? u?.callback_query?.message?.chat;
  if (!chat || chat.type !== 'private') return; // البوت للمحادثات الخاصة فقط
  const raw = u.message?.from?.username ?? u.callback_query?.from?.username ?? '';
  const user = /^[A-Za-z0-9_]{3,32}$/.test(raw) ? raw : ''; // اسم مستخدم تيلجرام الصالح فقط
  await chatCtx.run({ chat: chat.id, user }, async () => {
    if (u.message) await onMessage(u.message);
    if (u.callback_query) await onCallback(u.callback_query);
  });
}

// تنظيف الجلسات المهجورة (بعد 30 دقيقة) حتى لا تتراكم في الذاكرة
const touched = new Map();
const origSet = sessions.set.bind(sessions);
sessions.set = (k, v) => (touched.set(k, Date.now()), origSet(k, v));
setInterval(() => {
  const cut = Date.now() - 30 * 60_000;
  for (const [k, t] of touched) if (t < cut) { touched.delete(k); sessions.delete(k); }
}, 5 * 60_000).unref();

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
  // لا نستخدم drop_pending_updates: الحاوية تستيقظ بسبب رسالة زبون، وإسقاطها يضيّع تلك الرسالة
  const r = await tg('setWebhook', {
    url: `${PUBLIC.replace(/\/+$/, '')}/telegram`,
    secret_token: webhookSecret(),
    allowed_updates: ALLOWED,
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
