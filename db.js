// طبقة قاعدة البيانات: PostgreSQL
//  - على السحابة: اضبط DATABASE_URL (مثلاً رابط Neon المجاني)
//  - محلياً بدون DATABASE_URL: قاعدة PostgreSQL مدمجة (PGlite) تُحفظ في مجلد data/
import fs from 'node:fs';
import path from 'node:path';

let impl;

if (process.env.DATABASE_URL) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    max: 5,
    idleTimeoutMillis: 20_000,
    connectionTimeoutMillis: 20_000, // Neon المجاني قد يحتاج لحظات ليستيقظ بعد الخمول
  });
  pool.on('error', (e) => console.error('pg pool error:', e.message)); // لا نُسقط الخادم عند قطع اتصال خامل
  impl = {
    kind: 'postgres',
    query: async (sql, params = []) => (await pool.query(sql, params)).rows,
    exec: async (sql) => { await pool.query(sql); },
    tx: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn({ query: async (sql, params = []) => (await client.query(sql, params)).rows });
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
  };
} else {
  const { PGlite } = await import('@electric-sql/pglite');
  const dir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
  fs.mkdirSync(dir, { recursive: true });
  const lite = new PGlite(path.join(dir, 'pg'));
  await lite.waitReady;
  impl = {
    kind: 'pglite',
    query: async (sql, params = []) => (await lite.query(sql, params)).rows,
    exec: async (sql) => { await lite.exec(sql); },
    // PGlite اتصال واحد، فالمعاملات تُنفَّذ بالتسلسل تلقائياً
    tx: (fn) => lite.transaction((t) => fn({ query: async (sql, params = []) => (await t.query(sql, params)).rows })),
  };
}

export const query = impl.query;
export const tx = impl.tx;
export const dbKind = impl.kind;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cities (
  id   SERIAL PRIMARY KEY,
  name TEXT UNIQUE NOT NULL
);

CREATE TABLE IF NOT EXISTS carriers (
  id    SERIAL PRIMARY KEY,
  name  TEXT UNIQUE NOT NULL,
  price INTEGER NOT NULL,          -- بالليرة السورية الجديدة
  seats INTEGER NOT NULL,
  runs  TEXT NOT NULL              -- جدول المواعيد (JSON) للعرض
);

CREATE TABLE IF NOT EXISTS carrier_cities (
  carrier_id INTEGER NOT NULL REFERENCES carriers(id),
  city_id    INTEGER NOT NULL REFERENCES cities(id),
  PRIMARY KEY (carrier_id, city_id)
);

CREATE TABLE IF NOT EXISTS trips (
  id           SERIAL PRIMARY KEY,
  carrier_id   INTEGER NOT NULL REFERENCES carriers(id),
  label        TEXT,
  service_date TEXT NOT NULL,       -- يوم الرحلة 'YYYY-MM-DD'
  checkin_at   TEXT NOT NULL,       -- موعد التواجد 'YYYY-MM-DDTHH:MM' (توقيت محلي)
  departs_at   TEXT NOT NULL,       -- موعد الانطلاق
  price        INTEGER NOT NULL,
  seats_total  INTEGER NOT NULL,
  UNIQUE (carrier_id, departs_at)
);
CREATE INDEX IF NOT EXISTS idx_trips_date ON trips (service_date);

CREATE TABLE IF NOT EXISTS bookings (
  id         SERIAL PRIMARY KEY,
  code       TEXT UNIQUE NOT NULL,
  trip_id    INTEGER NOT NULL REFERENCES trips(id),
  city_id    INTEGER NOT NULL REFERENCES cities(id),   -- الوجهة التي اختارها المسافر
  name       TEXT NOT NULL,
  phone      TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','cancelled')),
  total      INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- القيد الفريد هنا هو ما يمنع حجز المقعد نفسه مرتين حتى مع الطلبات المتزامنة
CREATE TABLE IF NOT EXISTS booking_seats (
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  trip_id    INTEGER NOT NULL REFERENCES trips(id),
  seat       INTEGER NOT NULL,
  UNIQUE (trip_id, seat)
);
`;

// يُستدعى عند بدء التشغيل (داخل حلقة إعادة المحاولة في server.js)
export const initSchema = () => impl.exec(SCHEMA);

// ---------- أدوات الوقت ----------
const TZ_OFFSET_HOURS = Number(process.env.TZ_OFFSET_HOURS ?? 3); // توقيت دمشق UTC+3

export function nowLocal() {
  return new Date(Date.now() + TZ_OFFSET_HOURS * 3600e3).toISOString().slice(0, 16);
}

export function addMinutes(localStr, minutes) {
  const d = new Date(localStr + ':00Z');
  d.setUTCMinutes(d.getUTCMinutes() + minutes);
  return d.toISOString().slice(0, 16);
}

// ---------- الإعدادات: الشركات والمواعيد والأسعار ----------
// الانطلاق دائماً من حمص — كراج الخليج (محطة الانطلاق الدولي)
// أيام الأسبوع: 0=الأحد ... 6=السبت
// nextDay: الانطلاق بعد منتصف الليل (اليوم التالي) بينما التواجد في مساء يوم الرحلة
export const DAY_NAMES = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
const ALL = [0, 1, 2, 3, 4, 5, 6];

const CARRIERS = [
  {
    name: 'الامبراطور', price: 3000, seats: 40,
    cities: ['الأردن'],
    runs: [
      { label: 'رحلة صباحية', days: ALL, checkin: '08:30', depart: '09:00' },
      { label: 'رحلة مسائية', days: [6, 1, 3], checkin: '23:30', depart: '00:00', nextDay: true },
    ],
  },
  {
    name: 'سعد', price: 4000, seats: 40,
    cities: ['الرياض'],
    runs: [{ label: 'رحلة مسائية', days: [0, 2, 4], checkin: '22:00', depart: '22:30' }],
  },
  {
    name: 'سمايا الذهبية', price: 4000, seats: 40,
    cities: ['مكة المكرمة', 'المدينة المنورة', 'جدة', 'تبوك'],
    runs: [{ label: 'رحلة فجرية', days: [0, 2, 4], checkin: '02:00', depart: '02:30' }],
  },
  {
    // لم تصلنا مواعيدها بعد: تظهر في الموقع بلا رحلات إلى أن تُضاف هنا
    name: 'نجمة المملكة', price: 4000, seats: 40,
    cities: ['مكة المكرمة', 'المدينة المنورة', 'جدة'],
    runs: [],
  },
];

async function seed(t) {
  for (const c of CARRIERS) {
    for (const n of c.cities) await t.query('INSERT INTO cities (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [n]);
    const [{ id }] = await t.query(
      `INSERT INTO carriers (name, price, seats, runs) VALUES ($1, $2, $3, $4)
       ON CONFLICT (name) DO UPDATE SET price = EXCLUDED.price, seats = EXCLUDED.seats, runs = EXCLUDED.runs
       RETURNING id`,
      [c.name, c.price, c.seats, JSON.stringify(c.runs)]
    );
    for (const n of c.cities) {
      await t.query(
        `INSERT INTO carrier_cities (carrier_id, city_id)
         SELECT $1, id FROM cities WHERE name = $2 ON CONFLICT DO NOTHING`,
        [id, n]
      );
    }
  }
}

// يضمن وجود رحلات للأيام القادمة (يُستدعى عند التشغيل وبشكل دوري)
export async function ensureTrips(days = 14) {
  await tx(async (t) => {
    await seed(t);
    const ids = new Map((await t.query('SELECT id, name FROM carriers')).map((r) => [r.name, r.id]));
    const today = nowLocal().slice(0, 10);
    for (let d = 0; d < days; d++) {
      const date = addMinutes(`${today}T00:00`, d * 1440).slice(0, 10);
      const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
      for (const c of CARRIERS) {
        for (const run of c.runs) {
          if (!run.days.includes(weekday)) continue;
          const departDate = run.nextDay ? addMinutes(`${date}T00:00`, 1440).slice(0, 10) : date;
          await t.query(
            `INSERT INTO trips (carrier_id, label, service_date, checkin_at, departs_at, price, seats_total)
             VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (carrier_id, departs_at) DO NOTHING`,
            [ids.get(c.name), run.label, date, `${date}T${run.checkin}`, `${departDate}T${run.depart}`, c.price, c.seats]
          );
        }
      }
    }
  });
}
