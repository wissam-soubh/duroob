// بوت تيلجرام لدروب: /start و/help و/myid و/trips و/book
// يستعمل واجهة الموقع نفسها (منطق الحجز والتحقق واحد)، ولا يحتاج مكتبات إضافية.
const BASE = process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';
const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const OWNER = process.env.OWNER_CHAT_ID || '';
const TZ = Number(process.env.TZ_OFFSET_HOURS) || 3;
let site = '';

const tg = (method, body) =>
  fetch(`${BASE}/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then((r) => r.json());

const send = (chat_id, text) => tg('sendMessage', { chat_id, text });

async function api(path, opts) {
  const r = await fetch(site + path, opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'تعذّر تنفيذ الطلب');
  return data;
}

const today = () => new Date(Date.now() + TZ * 3600e3).toISOString().slice(0, 10);
const hhmm = (v) => {
  const m = String(v ?? '').match(/(\d{2}):(\d{2})/);
  return m ? `${m[1]}:${m[2]}` : '--:--';
};
const money = (n) => `${Number(n).toLocaleString('en')} ل.س`;

const HELP = [
  'أهلاً بك في دروب',
  '/trips : عرض المدن',
  '/trips رقم_المدينة [التاريخ YYYY-MM-DD] : رحلات مدينة',
  '/book رقم_الرحلة رقم_المدينة عدد_المقاعد الاسم الهاتف',
  'مثال: /book 12 2 2 أحمد علي 0944123456',
].join('\n');

async function cmdTrips(chat, args) {
  if (!args[0]) {
    const cities = await api('/api/cities');
    return send(chat, 'المدن (أرسل /trips رقم_المدينة):\n' + cities.map((c) => `${c.id} - ${c.name}`).join('\n'));
  }
  const to = args[0];
  const date = args[1] || today();
  const trips = await api(`/api/trips?to=${encodeURIComponent(to)}&date=${encodeURIComponent(date)}`);
  if (!trips.length) return send(chat, `لا توجد رحلات بتاريخ ${date}.`);
  const lines = trips.slice(0, 15).map(
    (t) => `#${t.id} - ${t.carrier_name}\n  الانطلاق ${hhmm(t.departs_at)} | المتاح ${t.seats_left} | ${money(t.price)}`
  );
  return send(chat, `رحلات ${date}:\n\n${lines.join('\n\n')}\n\nللحجز: /book رقم_الرحلة ${to} عدد الاسم الهاتف`);
}

async function cmdBook(chat, from, args) {
  if (args.length < 5) return send(chat, 'الصيغة: /book رقم_الرحلة رقم_المدينة عدد_المقاعد الاسم الهاتف');
  const [tripId, cityId, qty] = args;
  const phone = args[args.length - 1];
  const name = args.slice(3, -1).join(' ');
  const b = await api('/api/bookings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tripId: Number(tripId), cityId: Number(cityId), qty: Number(qty), name, phone }),
  });
  const summary = [
    `رمز الحجز: ${b.code}`,
    `الاسم: ${b.name}`,
    `الهاتف: ${b.phone}`,
    `الوجهة: ${b.city_name}`,
    `الشركة: ${b.trip.carrier_name}`,
    `الانطلاق: ${hhmm(b.trip.departs_at)}`,
    `المقاعد: ${b.qty}`,
    `الإجمالي: ${money(b.total)}`,
  ];
  await send(chat, `تم الحجز بنجاح.\n${summary.join('\n')}\n\nاحتفظ برمز الحجز.`);
  if (OWNER && String(OWNER) !== String(chat)) {
    const who = from?.username ? `@${from.username}` : `معرّف ${from?.id ?? '؟'}`;
    await send(OWNER, `حجز جديد عبر البوت (${who}):\n${summary.join('\n')}`);
  }
}

async function onMessage(m) {
  const chat = m.chat.id;
  const text = (m.text || '').trim();
  if (!text.startsWith('/')) return;
  const [raw, ...args] = text.split(/\s+/);
  const cmd = raw.split('@')[0].toLowerCase();
  try {
    if (cmd === '/start' || cmd === '/help') return await send(chat, HELP);
    if (cmd === '/myid') return await send(chat, `رقم محادثتك: ${chat}`);
    if (cmd === '/trips') return await cmdTrips(chat, args);
    if (cmd === '/book') return await cmdBook(chat, m.from, args);
    return await send(chat, 'أمر غير معروف. أرسل /help');
  } catch (e) {
    return send(chat, `تعذّر: ${e.message}`);
  }
}

let offset = 0;
async function loop() {
  for (;;) {
    try {
      const r = await tg('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] });
      if (!r.ok) {
        console.error('telegram:', r.description || 'خطأ');
        await new Promise((s) => setTimeout(s, 5000));
        continue;
      }
      for (const u of r.result || []) {
        offset = u.update_id + 1;
        if (u.message) await onMessage(u.message);
      }
    } catch (e) {
      console.error('telegram:', e.message);
      await new Promise((s) => setTimeout(s, 5000));
    }
  }
}

function start(port) {
  if (!TOKEN) return console.log('بوت تيلجرام: غير مفعّل (لا يوجد TELEGRAM_BOT_TOKEN)');
  site = `http://127.0.0.1:${port}`;
  console.log('بوت تيلجرام يعمل');
  loop();
}

export { start };
