// أدوات مشتركة بين الخادم ولوحة الإدارة
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
export const normDigits = (s) =>
  String(s ?? '')
    .replace(/[٠-٩]/g, (d) => AR_DIGITS.indexOf(d))
    .replace(/\D/g, '');

export const samePhone = (a, b) => {
  const x = normDigits(a).slice(-9);
  const y = normDigits(b).slice(-9);
  return x.length >= 8 && x === y;
};

// تحديد معدل بسيط في الذاكرة. لكل مسار اسمه وعدّاده المستقل لكل عنوان IP
const hits = new Map();
export function rateLimit(name, max, windowMs) {
  return (req, res, next) => {
    const key = `${name}|${req.ip}`;
    const now = Date.now();
    const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) return next(new HttpError(429, 'محاولات كثيرة، حاول بعد قليل'));
    arr.push(now);
    hits.set(key, arr);
    next();
  };
}
setInterval(() => hits.clear(), 15 * 60 * 1000).unref();
