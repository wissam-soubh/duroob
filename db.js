// طبقة قاعدة البيانات: PostgreSQL
//  - على السحابة: اضبط DATABASE_URL (مثلاً رابط Neon المجاني)
//  - محلياً بدون DATABASE_URL: قاعدة PostgreSQL مدمجة (PGlite) تُحفظ في مجلد data/
import fs from 'node:fs';
import path from 'node:path';

let impl;

if (process.env.DATABASE_URL) {
  const { default: pg } = await import('pg');
  // Supabase وNeon يفرضان اتصالاً مشفراً (TLS). نزيل sslmode من الرابط ونضبط التشفير بأنفسنا
  // حتى لا يفشل الاتصال بخطأ "self-signed certificate". للاتصال بقاعدة محلية بلا تشفير: DATABASE_SSL=off
  let dbUrl = process.env.DATABASE_URL.trim();
  let host = '';
  try {
    const u = new URL(dbUrl);
    host = u.hostname;
    u.searchParams.delete('sslmode');
    dbUrl = u.toString();
  } catch {}
  const local = ['localhost', '127.0.0.1', '::1'].includes(host);
  const ssl = process.env.DATABASE_SSL === 'off' || local ? false : { rejectUnauthorized: false };
  const pool = new pg.Pool({
    connectionString: dbUrl,
    ssl,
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
  let PGlite;
  try {
    ({ PGlite } = await import('@electric-sql/pglite'));
  } catch {
    console.error('DATABASE_URL غير مضبوطة. أضف رابط قاعدة البيانات (Neon أو Supabase) في متغيرات البيئة ثم أعد التشغيل.');
    process.exit(1);
  }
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
  id     SERIAL PRIMARY KEY,
  name   TEXT UNIQUE NOT NULL,
  price  INTEGER NOT NULL,                 -- بالليرة السورية الجديدة
  seats  INTEGER NOT NULL,
  note   TEXT NOT NULL DEFAULT '',         -- ملاحظة تظهر للزوار (مثلاً: المواعيد غير ثابتة)
  active BOOLEAN NOT NULL DEFAULT TRUE     -- إخفاء الشركة بدل حذفها
);

CREATE TABLE IF NOT EXISTS carrier_cities (
  carrier_id INTEGER NOT NULL REFERENCES carriers(id) ON DELETE CASCADE,
  city_id    INTEGER NOT NULL REFERENCES cities(id),
  PRIMARY KEY (carrier_id, city_id)
);

-- المواعيد الثابتة المتكررة أسبوعياً: منها تُولَّد الرحلات تلقائياً
CREATE TABLE IF NOT EXISTS carrier_runs (
  id         SERIAL PRIMARY KEY,
  carrier_id INTEGER NOT NULL REFERENCES carriers(id) ON DELETE CASCADE,
  label      TEXT NOT NULL DEFAULT '',
  days       INTEGER[] NOT NULL,           -- 0=الأحد ... 6=السبت
  checkin    TEXT NOT NULL,                -- 'HH:MM'
  depart     TEXT NOT NULL,
  next_day   BOOLEAN NOT NULL DEFAULT FALSE  -- الانطلاق بعد منتصف الليل (اليوم التالي)
);

-- run_id فارغ = رحلة استثنائية أضافها المدير يدوياً
CREATE TABLE IF NOT EXISTS trips (
  id           SERIAL PRIMARY KEY,
  carrier_id   INTEGER NOT NULL REFERENCES carriers(id),
  run_id       INTEGER REFERENCES carrier_runs(id) ON DELETE SET NULL,
  label        TEXT,
  service_date TEXT NOT NULL,       -- يوم الرحلة 'YYYY-MM-DD'
  checkin_at   TEXT NOT NULL,       -- موعد التواجد 'YYYY-MM-DDTHH:MM' (توقيت محلي)
  departs_at   TEXT NOT NULL,       -- موعد الانطلاق
  price        INTEGER NOT NULL,
  seats_total  INTEGER NOT NULL,
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled'))
);

CREATE TABLE IF NOT EXISTS events (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  kind TEXT NOT NULL,
  code TEXT,
  detail TEXT
);
CREATE TABLE IF NOT EXISTS bookings (
  id         SERIAL PRIMARY KEY,
  code       TEXT UNIQUE NOT NULL,
  trip_id    INTEGER NOT NULL REFERENCES trips(id),
  city_id    INTEGER NOT NULL REFERENCES cities(id),   -- الوجهة التي اختارها المسافر
  name       TEXT NOT NULL,
  phone      TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','cancelled')),
  qty        INTEGER NOT NULL DEFAULT 1,               -- عدد المقاعد المحجوزة
  total      INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

// ترقية قواعد بيانات الإصدارات السابقة (تُتجاهل إن كانت الأعمدة موجودة)
const UPGRADE = `
ALTER TABLE carriers ADD COLUMN IF NOT EXISTS note TEXT NOT NULL DEFAULT '';
ALTER TABLE carriers ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS run_id INTEGER REFERENCES carrier_runs(id) ON DELETE SET NULL;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE trips DROP CONSTRAINT IF EXISTS trips_carrier_id_departs_at_key;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS qty INTEGER NOT NULL DEFAULT 1;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS tg_id BIGINT;
CREATE INDEX IF NOT EXISTS bookings_tg_idx ON bookings (tg_id);
`;

const INDEXES = `
CREATE INDEX IF NOT EXISTS idx_trips_date ON trips (service_date);
CREATE INDEX IF NOT EXISTS idx_bookings_trip ON bookings (trip_id);
-- رحلة واحدة لكل موعد ثابت في كل يوم، ولا قيد على الرحلات الاستثنائية
CREATE UNIQUE INDEX IF NOT EXISTS uq_trips_run_day ON trips (run_id, service_date) WHERE run_id IS NOT NULL;
`;

// كانت المواعيد في الإصدار السابق عموداً نصياً داخل carriers: ننقلها إلى جدولها
async function importLegacyRuns() {
  const col = await query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'carriers' AND column_name = 'runs'`);
  if (!col.length) return;
  await tx(async (t) => {
    for (const c of await t.query('SELECT id, runs FROM carriers')) {
      for (const r of JSON.parse(c.runs || '[]')) {
        await t.query(
          'INSERT INTO carrier_runs (carrier_id, label, days, checkin, depart, next_day) VALUES ($1,$2,$3,$4,$5,$6)',
          [c.id, r.label || '', r.days, r.checkin, r.depart, !!r.nextDay]
        );
      }
    }
    // ربط الرحلات القديمة بمواعيدها كي لا تُعتبر استثنائية
    await t.query(
      `UPDATE trips t SET run_id = r.id FROM carrier_runs r
        WHERE t.run_id IS NULL AND r.carrier_id = t.carrier_id AND r.label = COALESCE(t.label, '')
          AND r.checkin = substr(t.checkin_at, 12, 5)`
    );
    await t.query('ALTER TABLE carriers DROP COLUMN runs');
  });
}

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

// ---------- البيانات الأولية (تُدخَل مرة واحدة فقط عند أول تشغيل) ----------
// بعدها تصبح قاعدة البيانات هي المرجع، وتُعدَّل كل التفاصيل من لوحة الإدارة /admin
// الانطلاق دائماً من حمص — كراج الخليج (محطة الانطلاق الدولي)
export const DAY_NAMES = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
const ALL = [0, 1, 2, 3, 4, 5, 6];

const SEED = [
  {
    name: 'الامبراطور', price: 3000, seats: 40, note: '',
    cities: ['الأردن'],
    runs: [
      { label: 'رحلة صباحية', days: ALL, checkin: '08:30', depart: '09:00', nextDay: false },
      { label: 'رحلة مسائية', days: [6, 1, 3], checkin: '23:30', depart: '00:00', nextDay: true },
    ],
  },
  {
    name: 'سعد', price: 4000, seats: 40, note: '',
    cities: ['الرياض'],
    runs: [{ label: 'رحلة مسائية', days: [0, 2, 4], checkin: '22:00', depart: '22:30', nextDay: false }],
  },
  {
    name: 'سمايا الذهبية', price: 4000, seats: 40, note: '',
    cities: ['مكة المكرمة', 'المدينة المنورة', 'جدة', 'تبوك'],
    runs: [{ label: 'رحلة فجرية', days: [0, 2, 4], checkin: '02:00', depart: '02:30', nextDay: false }],
  },
  {
    // مواعيدها غير ثابتة: تُضاف رحلاتها من لوحة الإدارة كرحلات استثنائية
    name: 'نجمة المملكة', price: 4000, seats: 40,
    note: 'مواعيد رحلات هذه الشركة غير ثابتة وتتغير من رحلة لأخرى، وتُعلَن قبل كل رحلة.',
    cities: ['مكة المكرمة', 'المدينة المنورة', 'جدة'],
    runs: [],
  },
];

async function seedIfEmpty() {
  const [{ n }] = await query('SELECT COUNT(*)::int AS n FROM carriers');
  if (n > 0) return;
  await tx(async (t) => {
    for (const c of SEED) {
      for (const name of c.cities) await t.query('INSERT INTO cities (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [name]);
      const [{ id }] = await t.query(
        'INSERT INTO carriers (name, price, seats, note) VALUES ($1,$2,$3,$4) RETURNING id',
        [c.name, c.price, c.seats, c.note]
      );
      await t.query(
        'INSERT INTO carrier_cities (carrier_id, city_id) SELECT $1, id FROM cities WHERE name = ANY($2::text[])',
        [id, c.cities]
      );
      for (const r of c.runs) {
        await t.query(
          'INSERT INTO carrier_runs (carrier_id, label, days, checkin, depart, next_day) VALUES ($1,$2,$3,$4,$5,$6)',
          [id, r.label, r.days, r.checkin, r.depart, r.nextDay]
        );
      }
    }
  });
}

// كان الحجز في الإصدار السابق بأرقام مقاعد محددة (جدول booking_seats): نحوّله إلى عدد مقاعد
async function migrateSeats() {
  const old = await query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'booking_seats'`);
  if (!old.length) return;
  await tx(async (t) => {
    await t.query(
      `UPDATE bookings b SET qty = GREATEST(1, CASE WHEN b.status = 'confirmed'
          THEN (SELECT COUNT(*) FROM booking_seats s WHERE s.booking_id = b.id)
          ELSE b.total / GREATEST(1, (SELECT price FROM trips t WHERE t.id = b.trip_id)) END)`
    );
    await t.query('DROP TABLE booking_seats');
  });
}

// يُستدعى عند بدء التشغيل (داخل حلقة إعادة المحاولة في server.js)
export async function initSchema() {
  await impl.exec(SCHEMA);
  await impl.exec(UPGRADE);
  await importLegacyRuns();
  await migrateSeats();
  await impl.exec(INDEXES);
  await seedIfEmpty();
}

// يولّد رحلات الأيام القادمة من المواعيد الثابتة للشركات الفعّالة (لا يكرر ما هو موجود)
export async function ensureTrips(days = 14) {
  await tx(async (t) => {
    const runs = await t.query(
      `SELECT r.id, r.carrier_id, r.label, r.days, r.checkin, r.depart, r.next_day, c.price, c.seats
         FROM carrier_runs r JOIN carriers c ON c.id = r.carrier_id WHERE c.active`
    );
    const today = nowLocal().slice(0, 10);
    for (let d = 0; d < days; d++) {
      const date = addMinutes(`${today}T00:00`, d * 1440).slice(0, 10);
      const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
      for (const r of runs) {
        if (!r.days.includes(weekday)) continue;
        const departDate = r.next_day ? addMinutes(`${date}T00:00`, 1440).slice(0, 10) : date;
        await t.query(
          `INSERT INTO trips (carrier_id, run_id, label, service_date, checkin_at, departs_at, price, seats_total)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
          [r.carrier_id, r.id, r.label, date, `${date}T${r.checkin}`, `${departDate}T${r.depart}`, r.price, r.seats]
        );
      }
    }
  });
}

// بعد تعديل موعد ثابت: تُحذف رحلاته القادمة التي لا حجوزات عليها ليعاد توليدها بالمواعيد الجديدة
// تُعيد عدد الرحلات القادمة التي بقيت كما هي لأن عليها حجوزات
export async function resetRunTrips(runId) {
  const now = nowLocal();
  await query(
    `DELETE FROM trips t WHERE t.run_id = $1 AND t.status = 'active' AND t.departs_at > $2
        AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.trip_id = t.id)`,
    [runId, now]
  );
  const [r] = await query(
    `SELECT COUNT(*)::int AS n FROM trips WHERE run_id = $1 AND status = 'active' AND departs_at > $2`,
    [runId, now]
  );
  return r.n;
}
