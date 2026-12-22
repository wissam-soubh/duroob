// لوحة الإدارة: حساب مدير واحد (ADMIN_USER / ADMIN_PASSWORD) وجلسة بكوكي موقّع
import express from 'express';
import crypto from 'node:crypto';
import { query, tx, ensureTrips, resetRunTrips, nowLocal, addMinutes } from './db.js';
import { HttpError, rateLimit } from './util.js';

const USER = process.env.ADMIN_USER || 'admin';
const PASS = process.env.ADMIN_PASSWORD || '';
const adminEnabled = PASS.length >= 8;
if (!adminEnabled) {
  console.warn(
    PASS
      ? 'ADMIN_PASSWORD أقصر من ٨ أحرف: لوحة الإدارة معطّلة.'
      : 'ADMIN_PASSWORD غير مضبوطة: لوحة الإدارة معطّلة.'
  );
}

export const admin = express.Router();

// ---------- الجلسة ----------
const COOKIE = 'duroob_admin';
const SESSION_MS = 12 * 3600e3;
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
// تغيير كلمة المرور (أو SESSION_SECRET) يُنهي كل الجلسات القائمة
const SECRET = sha('duroob-session|' + (process.env.SESSION_SECRET || PASS));
const sign = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');

function issueSession(req, res) {
  const payload = JSON.stringify({ u: USER, e: Date.now() + SESSION_MS });
  res.cookie(COOKIE, `${Buffer.from(payload).toString('base64url')}.${sign(payload)}`, {
    httpOnly: true,
    sameSite: 'strict',
    secure: req.secure,
    maxAge: SESSION_MS,
    path: '/',
  });
}

function hasSession(req) {
  const raw = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith(`${COOKIE}=`));
  if (!raw) return false;
  const [b64, sig] = decodeURIComponent(raw.slice(COOKIE.length + 1)).split('.');
  if (!b64 || !sig) return false;
  const payload = Buffer.from(b64, 'base64url').toString();
  const expected = sign(payload);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  try {
    const p = JSON.parse(payload);
    return p.u === USER && p.e > Date.now();
  } catch {
    return false;
  }
}

admin.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!adminEnabled) return next(new HttpError(503, 'لوحة الإدارة غير مفعّلة: اضبط ADMIN_PASSWORD (٨ أحرف على الأقل).'));
  // حماية إضافية من الطلبات القادمة من مواقع أخرى
  if (req.method !== 'GET') {
    const origin = req.get('origin');
    if (origin) {
      let host;
      try { host = new URL(origin).host; } catch { /* يُرفض أدناه */ }
      if (host !== req.get('host')) return next(new HttpError(403, 'طلب مرفوض'));
    }
  }
  next();
});

admin.get('/me', (req, res) => res.json({ authed: hasSession(req) }));

admin.post('/login', rateLimit('admin-login', 8, 10 * 60_000), (req, res) => {
  const userOk = same(req.body?.user ?? '', USER);
  const passOk = same(req.body?.password ?? '', PASS);
  if (!(userOk && passOk)) throw new HttpError(401, 'اسم المستخدم أو كلمة المرور غير صحيحة');
  issueSession(req, res);
  res.json({ ok: true });
});

admin.post('/logout', (req, res) => {
  res.clearCookie(COOKIE, { path: '/' });
  res.json({ ok: true });
});

admin.use((req, res, next) => (hasSession(req) ? next() : next(new HttpError(401, 'سجّل الدخول أولاً'))));

// ---------- التحقق من المدخلات ----------
const bad = (m) => new HttpError(400, m);
const str = (v, min, max, label) => {
  const s = String(v ?? '').trim();
  if (s.length < min || s.length > max) throw bad(max === min ? `${label} مطلوب` : `${label}: بين ${min} و${max} حرفاً`);
  return s;
};
const int = (v, min, max, label) => {
  const n = Number(v);
  if (v === '' || v == null || !Number.isInteger(n) || n < min || n > max) throw bad(`${label}: رقم صحيح بين ${min} و${max}`);
  return n;
};
const hhmm = (v, label) => {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v ?? ''))) throw bad(`${label}: وقت غير صالح`);
  return String(v);
};
const ymd = (v) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '')) || Number.isNaN(Date.parse(v))) throw bad('تاريخ غير صالح');
  return String(v);
};
const idOf = (v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(404, 'غير موجود');
  return n;
};
const dup = (e, msg) => (e.code === '23505' ? new HttpError(409, msg) : e);

// الانطلاق بعد منتصف الليل يعني أن وقته أصغر من وقت التواجد
function checkOrder(checkin, depart, nextDay) {
  if (nextDay !== depart < checkin) {
    throw bad(
      nextDay
        ? 'عند اختيار «بعد منتصف الليل» يجب أن يكون وقت الانطلاق أصغر من وقت التواجد'
        : 'وقت الانطلاق قبل وقت التواجد. إن كان الانطلاق بعد منتصف الليل فعّل الخيار'
    );
  }
}

// ---------- الشركات والوجهات ----------
admin.get('/carriers', async (req, res) => {
  const [carriers, links, runs, cities] = await Promise.all([
    query('SELECT id, name, price, seats, note, active FROM carriers ORDER BY id'),
    query('SELECT carrier_id, city_id FROM carrier_cities'),
    query('SELECT id, carrier_id, label, days, checkin, depart, next_day FROM carrier_runs ORDER BY checkin, id'),
    query('SELECT id, name FROM cities ORDER BY id'),
  ]);
  res.json({
    cities,
    carriers: carriers.map((c) => ({
      ...c,
      city_ids: links.filter((l) => l.carrier_id === c.id).map((l) => l.city_id),
      runs: runs.filter((r) => r.carrier_id === c.id),
    })),
  });
});

function carrierBody(b = {}) {
  const cityIds = Array.isArray(b.city_ids) ? [...new Set(b.city_ids.map(Number))] : [];
  if (cityIds.some((n) => !Number.isInteger(n) || n < 1)) throw bad('وجهات غير صالحة');
  return {
    name: str(b.name, 2, 40, 'اسم الشركة'),
    price: int(b.price, 0, 100_000_000, 'سعر التذكرة'),
    seats: int(b.seats, 1, 80, 'عدد المقاعد'),
    note: str(b.note, 0, 200, 'الملاحظة'),
    active: b.active !== false,
    cityIds,
  };
}

async function setCities(t, carrierId, cityIds) {
  const found = await t.query('SELECT id FROM cities WHERE id = ANY($1::int[])', [cityIds]);
  if (found.length !== cityIds.length) throw bad('وجهة غير موجودة');
  await t.query('DELETE FROM carrier_cities WHERE carrier_id = $1', [carrierId]);
  await t.query('INSERT INTO carrier_cities (carrier_id, city_id) SELECT $1, id FROM cities WHERE id = ANY($2::int[])', [carrierId, cityIds]);
}

admin.post('/carriers', async (req, res) => {
  const c = carrierBody(req.body);
  let id;
  try {
    id = await tx(async (t) => {
      const [r] = await t.query(
        'INSERT INTO carriers (name, price, seats, note, active) VALUES ($1,$2,$3,$4,$5) RETURNING id',
        [c.name, c.price, c.seats, c.note, c.active]
      );
      await setCities(t, r.id, c.cityIds);
      return r.id;
    });
  } catch (e) {
    throw dup(e, 'يوجد شركة بهذا الاسم');
  }
  res.status(201).json({ id });
});

admin.put('/carriers/:id', async (req, res) => {
  const id = idOf(req.params.id);
  const c = carrierBody(req.body);
  try {
    await tx(async (t) => {
      const r = await t.query(
        'UPDATE carriers SET name=$2, price=$3, seats=$4, note=$5, active=$6 WHERE id=$1 RETURNING id',
        [id, c.name, c.price, c.seats, c.note, c.active]
      );
      if (!r.length) throw new HttpError(404, 'الشركة غير موجودة');
      await setCities(t, id, c.cityIds);
      // السعر الجديد يسري على الرحلات القادمة المولَّدة من المواعيد الثابتة (الحجوزات القائمة تبقى بسعرها)
      const now = nowLocal();
      await t.query(
        "UPDATE trips SET price = $2 WHERE carrier_id = $1 AND run_id IS NOT NULL AND status = 'active' AND departs_at > $3",
        [id, c.price, now]
      );
      // السعة الجديدة تسري إلا إذا كان المحجوز أكبر منها
      await t.query(
        `UPDATE trips t SET seats_total = $2
          WHERE carrier_id = $1 AND run_id IS NOT NULL AND departs_at > $3
            AND COALESCE((SELECT SUM(b.qty) FROM bookings b WHERE b.trip_id = t.id AND b.status = 'confirmed'), 0) <= $2`,
        [id, c.seats, now]
      );
    });
  } catch (e) {
    throw dup(e, 'يوجد شركة بهذا الاسم');
  }
  await ensureTrips(14);
  res.json({ ok: true });
});

admin.post('/cities', async (req, res) => {
  try {
    const [r] = await query('INSERT INTO cities (name) VALUES ($1) RETURNING id', [str(req.body?.name, 2, 40, 'اسم الوجهة')]);
    res.status(201).json({ id: r.id });
  } catch (e) {
    throw dup(e, 'هذه الوجهة موجودة');
  }
});

admin.put('/cities/:id', async (req, res) => {
  try {
    const r = await query('UPDATE cities SET name = $2 WHERE id = $1 RETURNING id', [idOf(req.params.id), str(req.body?.name, 2, 40, 'اسم الوجهة')]);
    if (!r.length) throw new HttpError(404, 'الوجهة غير موجودة');
  } catch (e) {
    throw dup(e, 'هذه الوجهة موجودة');
  }
  res.json({ ok: true });
});

admin.delete('/cities/:id', async (req, res) => {
  const id = idOf(req.params.id);
  const [u] = await query(
    `SELECT (SELECT COUNT(*)::int FROM carrier_cities WHERE city_id = $1) AS links,
            (SELECT COUNT(*)::int FROM bookings WHERE city_id = $1) AS bookings`,
    [id]
  );
  if (u.links || u.bookings) throw new HttpError(409, 'لا يمكن حذف وجهة مرتبطة بشركة أو بحجوزات. أزلها من الشركات أولاً.');
  await query('DELETE FROM cities WHERE id = $1', [id]);
  res.json({ ok: true });
});

// ---------- المواعيد الثابتة ----------
function runBody(b = {}) {
  const days = Array.isArray(b.days) ? [...new Set(b.days.map(Number))].sort() : [];
  if (!days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw bad('اختر يوماً واحداً على الأقل');
  const checkin = hhmm(b.checkin, 'وقت التواجد');
  const depart = hhmm(b.depart, 'وقت الانطلاق');
  const nextDay = b.next_day === true;
  checkOrder(checkin, depart, nextDay);
  return { label: str(b.label, 0, 40, 'الوصف'), days, checkin, depart, nextDay };
}

admin.post('/carriers/:id/runs', async (req, res) => {
  const carrierId = idOf(req.params.id);
  const r = runBody(req.body);
  const [car] = await query('SELECT id FROM carriers WHERE id = $1', [carrierId]);
  if (!car) throw new HttpError(404, 'الشركة غير موجودة');
  const [row] = await query(
    'INSERT INTO carrier_runs (carrier_id, label, days, checkin, depart, next_day) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
    [carrierId, r.label, r.days, r.checkin, r.depart, r.nextDay]
  );
  await ensureTrips(14);
  res.status(201).json({ id: row.id });
});

admin.put('/runs/:id', async (req, res) => {
  const id = idOf(req.params.id);
  const r = runBody(req.body);
  const upd = await query(
    'UPDATE carrier_runs SET label=$2, days=$3, checkin=$4, depart=$5, next_day=$6 WHERE id=$1 RETURNING id',
    [id, r.label, r.days, r.checkin, r.depart, r.nextDay]
  );
  if (!upd.length) throw new HttpError(404, 'الموعد غير موجود');
  const kept = await resetRunTrips(id);
  await ensureTrips(14);
  res.json({ ok: true, kept });
});

admin.delete('/runs/:id', async (req, res) => {
  const id = idOf(req.params.id);
  const kept = await resetRunTrips(id); // الرحلات التي عليها حجوزات تبقى وتصبح رحلات مستقلة
  await query('DELETE FROM carrier_runs WHERE id = $1', [id]);
  res.json({ ok: true, kept });
});

// ---------- الرحلات (العادية والاستثنائية) ----------
admin.get('/trips', async (req, res) => {
  const since = addMinutes(nowLocal(), -1440).slice(0, 10); // نشمل أمس لرحلات ما بعد منتصف الليل
  res.json(
    await query(
      `SELECT t.id, t.run_id, t.label, t.service_date, t.checkin_at, t.departs_at, t.price, t.seats_total, t.status,
              c.id AS carrier_id, c.name AS carrier_name,
              COALESCE((SELECT SUM(b.qty)::int FROM bookings b WHERE b.trip_id = t.id AND b.status = 'confirmed'), 0) AS seats_taken,
              (SELECT COUNT(*)::int FROM bookings b WHERE b.trip_id = t.id AND b.status = 'confirmed') AS bookings
         FROM trips t JOIN carriers c ON c.id = t.carrier_id
        WHERE t.service_date >= $1 ORDER BY t.departs_at, t.id LIMIT 500`,
      [since]
    )
  );
});

function tripTimes(b, date) {
  const checkin = hhmm(b.checkin, 'وقت التواجد');
  const depart = hhmm(b.depart, 'وقت الانطلاق');
  const nextDay = b.next_day === true;
  checkOrder(checkin, depart, nextDay);
  const departDate = nextDay ? addMinutes(`${date}T00:00`, 1440).slice(0, 10) : date;
  return { checkin_at: `${date}T${checkin}`, departs_at: `${departDate}T${depart}` };
}

const optional = (v) => v === '' || v == null;

admin.post('/trips', async (req, res) => {
  const b = req.body ?? {};
  const [car] = await query('SELECT id, price, seats FROM carriers WHERE id = $1', [int(b.carrier_id, 1, 1e9, 'الشركة')]);
  if (!car) throw bad('الشركة غير موجودة');
  const date = ymd(b.service_date);
  const tm = tripTimes(b, date);
  const price = optional(b.price) ? car.price : int(b.price, 0, 100_000_000, 'السعر');
  const seats = optional(b.seats) ? car.seats : int(b.seats, 1, 80, 'عدد المقاعد');
  const label = str(b.label, 0, 40, 'الوصف') || 'رحلة استثنائية';
  const [r] = await query(
    `INSERT INTO trips (carrier_id, run_id, label, service_date, checkin_at, departs_at, price, seats_total)
     VALUES ($1, NULL, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [car.id, label, date, tm.checkin_at, tm.departs_at, price, seats]
  );
  res.status(201).json({ id: r.id });
});

admin.put('/trips/:id', async (req, res) => {
  const id = idOf(req.params.id);
  const b = req.body ?? {};
  await tx(async (t) => {
    const [trip] = await t.query('SELECT * FROM trips WHERE id = $1 FOR UPDATE', [id]);
    if (!trip) throw new HttpError(404, 'الرحلة غير موجودة');
    // تاريخ الرحلة المولَّدة من موعد ثابت لا يتغيّر (وإلا أُعيد توليدها في تاريخها الأصلي)
    const date = trip.run_id ? trip.service_date : ymd(b.service_date);
    const tm = tripTimes(b, date);
    const price = int(b.price, 0, 100_000_000, 'السعر');
    const seats = int(b.seats, 1, 80, 'عدد المقاعد');
    const [{ m }] = await t.query("SELECT COALESCE(SUM(qty), 0)::int AS m FROM bookings WHERE trip_id = $1 AND status = 'confirmed'", [id]);
    if (seats < m) throw bad(`لا يمكن تقليل المقاعد عن ${m}: هناك ${m} مقعد محجوز`);
    const label = str(b.label, 0, 40, 'الوصف') || trip.label || '';
    await t.query(
      'UPDATE trips SET label=$2, service_date=$3, checkin_at=$4, departs_at=$5, price=$6, seats_total=$7 WHERE id=$1',
      [id, label, date, tm.checkin_at, tm.departs_at, price, seats]
    );
  });
  res.json({ ok: true });
});

// إلغاء الرحلة: تختفي من الموقع وتُلغى حجوزاتها (يبقى سجلها كي لا تُولَّد من جديد)
admin.post('/trips/:id/cancel', async (req, res) => {
  const id = idOf(req.params.id);
  const cancelled = await tx(async (t) => {
    const [trip] = await t.query('SELECT id FROM trips WHERE id = $1 FOR UPDATE', [id]);
    if (!trip) throw new HttpError(404, 'الرحلة غير موجودة');
    await t.query("UPDATE trips SET status = 'cancelled' WHERE id = $1", [id]);
    const rows = await t.query("UPDATE bookings SET status = 'cancelled' WHERE trip_id = $1 AND status = 'confirmed' RETURNING id", [id]);
    return rows.length;
  });
  res.json({ cancelled_bookings: cancelled });
});

admin.post('/trips/:id/restore', async (req, res) => {
  const r = await query("UPDATE trips SET status = 'active' WHERE id = $1 RETURNING id", [idOf(req.params.id)]);
  if (!r.length) throw new HttpError(404, 'الرحلة غير موجودة');
  res.json({ ok: true });
});

// ---------- الحجوزات ----------
admin.get('/trips/:id/bookings', async (req, res) => {
  res.json(
    await query(
      `SELECT b.id, b.code, b.name, b.phone, b.status, b.qty, b.total, b.created_at, ci.name AS city_name
         FROM bookings b JOIN cities ci ON ci.id = b.city_id WHERE b.trip_id = $1 ORDER BY b.id`,
      [idOf(req.params.id)]
    )
  );
});

admin.post('/bookings/:id/cancel', async (req, res) => {
  const id = idOf(req.params.id);
  await tx(async (t) => {
    const [b] = await t.query('SELECT id, status FROM bookings WHERE id = $1 FOR UPDATE', [id]);
    if (!b) throw new HttpError(404, 'الحجز غير موجود');
    if (b.status === 'cancelled') throw bad('الحجز ملغى مسبقاً');
    await t.query("UPDATE bookings SET status = 'cancelled' WHERE id = $1", [id]);
  });
  res.json({ ok: true });
});
