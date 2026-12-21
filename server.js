import express from 'express';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { query, tx, dbKind, initSchema, ensureTrips, nowLocal, addMinutes, DAY_NAMES } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '20kb' }));

// ترويسات أمان أساسية
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
      "font-src https://fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'none'",
  });
  next();
});

// ---------- أدوات مساعدة ----------
const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const normDigits = (s) =>
  String(s ?? '')
    .replace(/[٠-٩]/g, (d) => AR_DIGITS.indexOf(d))
    .replace(/\D/g, '');
const samePhone = (a, b) => {
  const x = normDigits(a).slice(-9);
  const y = normDigits(b).slice(-9);
  return x.length >= 8 && x === y;
};

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newCode() {
  const bytes = crypto.randomBytes(6);
  let s = '';
  for (const b of bytes) s += ALPHABET[b % ALPHABET.length];
  return `DR-${s}`;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// تحديد معدل بسيط في الذاكرة لمسارات الحجز
const hits = new Map();
function rateLimit(max, windowMs) {
  return (req, res, next) => {
    const now = Date.now();
    const arr = (hits.get(req.ip) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) return next(new HttpError(429, 'محاولات كثيرة، حاول بعد قليل'));
    arr.push(now);
    hits.set(req.ip, arr);
    next();
  };
}
setInterval(() => hits.clear(), 10 * 60 * 1000).unref();

const TRIP_SELECT = `
  SELECT t.id, t.label, t.service_date, t.checkin_at, t.departs_at, t.price, t.seats_total,
         c.id AS carrier_id, c.name AS carrier_name,
         t.seats_total - (SELECT COUNT(*)::int FROM booking_seats s WHERE s.trip_id = t.id) AS seats_left
    FROM trips t
    JOIN carriers c ON c.id = t.carrier_id`;

// وجهات كل شركة: بيانات شبه ثابتة نحفظها في الذاكرة لتقليل الاستعلامات (مهم مع Neon)
let carrierCities = new Map();
async function refreshCarrierCities() {
  const rows = await query(
    `SELECT cc.carrier_id, ci.id, ci.name FROM carrier_cities cc JOIN cities ci ON ci.id = cc.city_id ORDER BY ci.id`
  );
  const m = new Map();
  for (const r of rows) {
    if (!m.has(r.carrier_id)) m.set(r.carrier_id, []);
    m.get(r.carrier_id).push({ id: r.id, name: r.name });
  }
  carrierCities = m;
}
const citiesOf = (carrierId) => carrierCities.get(carrierId) || [];
const shapeTrip = (t) => ({ ...t, cities: citiesOf(t.carrier_id) });

// ---------- واجهات API ----------
// لا تلمس قاعدة البيانات عمداً: فحوص الصحة الدورية لن توقظ Neon ولن تستهلك ساعاته المجانية
app.get('/api/health', (req, res) => {
  res.json({ ok: true, db: dbKind, time: nowLocal() });
});

app.get('/api/cities', async (req, res) => {
  res.json(await query('SELECT id, name FROM cities ORDER BY id'));
});

// الشركات الناقلة مع وجهاتها ومواعيدها (للعرض)
app.get('/api/carriers', async (req, res) => {
  const rows = await query('SELECT id, name, price, seats, runs FROM carriers ORDER BY id');
  res.json(
    rows.map((c) => ({
      ...c,
      runs: JSON.parse(c.runs).map((r) => ({
        label: r.label,
        days: r.days.length === 7 ? 'يومياً' : r.days.map((d) => DAY_NAMES[d]).join(' · '),
        checkin: r.checkin,
        depart: r.depart,
      })),
      cities: citiesOf(c.id),
    }))
  );
});

app.get('/api/trips', async (req, res) => {
  const to = Number(req.query.to);
  const date = String(req.query.date || '');
  if (!Number.isInteger(to)) throw new HttpError(400, 'اختر الوجهة');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, 'تاريخ غير صالح');
  const rows = await query(
    `${TRIP_SELECT}
      JOIN carrier_cities cc ON cc.carrier_id = t.carrier_id
     WHERE cc.city_id = $1 AND t.service_date = $2 AND t.departs_at > $3
     ORDER BY t.departs_at`,
    [to, date, nowLocal()]
  );
  res.json(rows.map(shapeTrip));
});

app.get('/api/trips/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) throw new HttpError(404, 'الرحلة غير موجودة');
  const [trip] = await query(`${TRIP_SELECT} WHERE t.id = $1`, [id]);
  if (!trip) throw new HttpError(404, 'الرحلة غير موجودة');
  const taken = (await query('SELECT seat FROM booking_seats WHERE trip_id = $1 ORDER BY seat', [trip.id])).map((r) => r.seat);
  res.json({ ...shapeTrip(trip), taken });
});

async function loadBooking(code) {
  const [b] = await query(
    `SELECT b.*, ci.name AS city_name FROM bookings b JOIN cities ci ON ci.id = b.city_id WHERE b.code = $1`,
    [String(code).toUpperCase()]
  );
  if (!b) return null;
  const [trip] = await query(`${TRIP_SELECT} WHERE t.id = $1`, [b.trip_id]);
  const seats = (await query('SELECT seat FROM booking_seats WHERE booking_id = $1 ORDER BY seat', [b.id])).map((r) => r.seat);
  return { ...b, trip: shapeTrip(trip), seats };
}

app.post('/api/bookings', rateLimit(15, 60_000), async (req, res) => {
  const { tripId, cityId, seats, name, phone } = req.body ?? {};
  const cleanName = String(name ?? '').trim();
  if (cleanName.length < 2 || cleanName.length > 60) throw new HttpError(400, 'أدخل اسماً صحيحاً');
  if (normDigits(phone).length < 8 || normDigits(phone).length > 15)
    throw new HttpError(400, 'رقم الهاتف غير صحيح');
  if (!Array.isArray(seats) || seats.length < 1 || seats.length > 6)
    throw new HttpError(400, 'اختر من مقعد إلى ٦ مقاعد');
  const seatList = [...new Set(seats.map(Number))];
  if (seatList.length !== seats.length || seatList.some((s) => !Number.isInteger(s) || s < 1))
    throw new HttpError(400, 'مقاعد غير صالحة');
  if (!Number.isInteger(Number(tripId)) || !Number.isInteger(Number(cityId))) throw new HttpError(400, 'بيانات غير صالحة');

  let code;
  try {
    code = await tx(async (t) => {
      // قفل صف الرحلة يسلسل الحجوزات المتزامنة على الرحلة نفسها
      const [trip] = await t.query('SELECT * FROM trips WHERE id = $1 FOR UPDATE', [Number(tripId)]);
      if (!trip) throw new HttpError(404, 'الرحلة غير موجودة');
      if (trip.departs_at <= nowLocal()) throw new HttpError(400, 'انطلقت هذه الرحلة بالفعل');
      if (seatList.some((s) => s > trip.seats_total)) throw new HttpError(400, 'مقاعد غير صالحة');
      const served = await t.query('SELECT 1 FROM carrier_cities WHERE carrier_id = $1 AND city_id = $2', [trip.carrier_id, Number(cityId)]);
      if (!served.length) throw new HttpError(400, 'هذه الشركة لا تسافر إلى الوجهة المختارة');

      const c = newCode();
      const [bk] = await t.query(
        'INSERT INTO bookings (code, trip_id, city_id, name, phone, total) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
        [c, trip.id, Number(cityId), cleanName, normDigits(phone), trip.price * seatList.length]
      );
      for (const seat of seatList)
        await t.query('INSERT INTO booking_seats (booking_id, trip_id, seat) VALUES ($1, $2, $3)', [bk.id, trip.id, seat]);
      return c;
    });
  } catch (e) {
    // القيد الفريد (trip_id, seat) هو خط الدفاع الأخير ضد الحجز المزدوج
    if (e.code === '23505' && /booking_seats/.test(`${e.table ?? ''} ${e.constraint ?? ''} ${e.message ?? ''}`))
      throw new HttpError(409, 'عذراً، تم حجز أحد المقاعد للتو. اختر مقاعد أخرى.');
    throw e;
  }
  res.status(201).json(await loadBooking(code));
});

app.post('/api/bookings/lookup', rateLimit(30, 60_000), async (req, res) => {
  const b = await loadBooking(req.body?.code ?? '');
  if (!b || !samePhone(b.phone, req.body?.phone)) throw new HttpError(404, 'لم نجد حجزاً بهذه البيانات');
  res.json(b);
});

app.post('/api/bookings/cancel', rateLimit(15, 60_000), async (req, res) => {
  const b = await loadBooking(req.body?.code ?? '');
  if (!b || !samePhone(b.phone, req.body?.phone)) throw new HttpError(404, 'لم نجد حجزاً بهذه البيانات');
  if (b.status === 'cancelled') throw new HttpError(400, 'الحجز ملغى مسبقاً');
  if (addMinutes(nowLocal(), 120) >= b.trip.departs_at)
    throw new HttpError(400, 'لا يمكن الإلغاء قبل أقل من ساعتين من الانطلاق');
  await tx(async (t) => {
    await t.query('DELETE FROM booking_seats WHERE booking_id = $1', [b.id]);
    await t.query("UPDATE bookings SET status = 'cancelled' WHERE id = $1", [b.id]);
  });
  res.json(await loadBooking(b.code));
});

app.use('/api', (req, res, next) => next(new HttpError(404, 'غير موجود')));

// ---------- الواجهة الثابتة ----------
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));

// ---------- معالج الأخطاء ----------
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError) err = new HttpError(400, 'بيانات غير صالحة');
  const status = err.status || 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: status === 500 ? 'خطأ في الخادم' : err.message });
});

async function refreshTrips() {
  await initSchema();
  await ensureTrips(14);
  await refreshCarrierCities();
}
// قد تحتاج قاعدة Neon المجانية لحظات لتستيقظ، فنعيد المحاولة قبل الاستسلام
for (let attempt = 1; ; attempt++) {
  try {
    await refreshTrips();
    break;
  } catch (e) {
    console.error(`تعذّر الاتصال بقاعدة البيانات (محاولة ${attempt}/4): ${e.message}`);
    if (attempt >= 4) {
      console.error('تحقق من قيمة DATABASE_URL في إعدادات البيئة.');
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, 3000 * attempt));
  }
}
setInterval(() => refreshTrips().catch((e) => console.error('ensureTrips failed:', e.message)), 6 * 3600e3).unref();

const port = Number(process.env.PORT) || 3000;
app.listen(port, '0.0.0.0', () => console.log(`دروب يعمل على المنفذ ${port} (قاعدة البيانات: ${dbKind})`));
