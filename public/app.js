// واجهة دروب — جافاسكربت خالص بدون مكتبات
const $ = (sel, root = document) => root.querySelector(sel);
const LOCALE = 'ar-SY';
const CURRENCY = 'ل.س';
const ORIGIN = 'حمص';
const STATION = 'كراج الخليج — محطة الانطلاق الدولي';
// رقم واتساب الذي تصله التذاكر (بصيغة دولية بلا + ولا مسافات)
const WA_NUMBER = '963930027098';

// ---------- أدوات ----------
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n) => Number(n).toLocaleString(LOCALE);
const money = (n) => `${num(n)} ${CURRENCY}`;
const parse = (s) => new Date(s); // 'YYYY-MM-DDTHH:MM' تُفسَّر كوقت محلي
const fmtClock = (hhmm) => parse(`2000-01-01T${hhmm}`).toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit' });
const fmtTime = (s) => parse(s).toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit' });
const fmtDate = (s) => parse(s).toLocaleDateString(LOCALE, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const dateKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
// يوضح الموعد إذا وقع بعد منتصف الليل (مثلاً: ١٢:٠٠ ص فجر الأحد)
const dayNote = (t, field) => (t[field].slice(0, 10) !== t.service_date ? ' (بعد منتصف الليل)' : '');

async function api(url, body) {
  const res = await fetch(url, body
    ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
    : undefined);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'حدث خطأ، حاول مجدداً'), { status: res.status });
  return data;
}

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 3800);
}

// ---------- الحالة ----------
const state = { cities: [], carriers: [], trips: [], qty: 1, trip: null, searchCity: null };
const store = {
  get: () => { try { return JSON.parse(localStorage.getItem('duroob.bookings') || '[]'); } catch { return []; } },
  add(code, phone) {
    try {
      const list = this.get().filter((b) => b.code !== code);
      list.unshift({ code, phone });
      localStorage.setItem('duroob.bookings', JSON.stringify(list.slice(0, 5)));
    } catch { /* التخزين غير متاح */ }
  },
};

// ---------- التهيئة ----------
async function init() {
  $('#year').textContent = new Date().getFullYear().toLocaleString(LOCALE, { useGrouping: false });
  const [cities, carriers] = await Promise.all([api('/api/cities'), api('/api/carriers')]);
  state.cities = cities;
  state.carriers = carriers;

  $('#to').innerHTML = cities.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
  const today = dateKey(new Date());
  $('#date').min = today;
  $('#date').value = today;

  renderCarriers();
  renderSaved();
}

function renderCarriers() {
  $('#route-grid').innerHTML = state.carriers
    .map((c) => {
      const runs = c.runs
        .map(
          (r) => `<div class="run"><b>${esc(r.label)}</b> · ${esc(r.days)}<br>
            التواجد ${fmtClock(r.checkin)} · الانطلاق ${fmtClock(r.depart)}${r.next_day ? ' (بعد منتصف الليل)' : ''}</div>`
        )
        .join('');
      const extras = (c.extras || [])
        .map(
          (e) => `<div class="run extra"><b>${esc(e.label || 'رحلة استثنائية')}</b> · ${fmtDate(e.service_date + 'T00:00')}<br>
            التواجد ${fmtTime(e.checkin_at)} · الانطلاق ${fmtTime(e.departs_at)}${e.departs_at.slice(0, 10) !== e.service_date ? ' (بعد منتصف الليل)' : ''}</div>`
        )
        .join('');
      const empty = !runs && !extras ? '<div class="soon">لا توجد رحلات معلنة حالياً.</div>' : '';
      const note = c.note ? `<div class="alert">${esc(c.note)}</div>` : '';
      return `
      <article class="carrier">
        <h3>${esc(c.name)}</h3>
        <div class="dest">${c.cities.map((ci) => `<button type="button" data-to="${ci.id}">${esc(ci.name)}</button>`).join('')}</div>
        ${note}
        ${runs}
        ${extras}
        ${empty}
        <div class="cprice">${money(c.price)} جديدة <span class="muted">/ للمقعد</span></div>
      </article>`;
    })
    .join('');
}

function renderSaved() {
  const list = store.get();
  const box = $('#saved');
  box.hidden = !list.length;
  if (!list.length) return;
  box.innerHTML = `<span class="muted">حجوزاتك الأخيرة:</span>` +
    list.map((b) => `<button class="chip" data-code="${esc(b.code)}" data-phone="${esc(b.phone)}">${esc(b.code)}</button>`).join('');
}

// ---------- البحث ----------
function showFormError(msg) {
  const el = $('#form-error');
  el.textContent = msg || '';
  el.hidden = !msg;
}

async function search({ scroll = true } = {}) {
  const to = Number($('#to').value), date = $('#date').value;
  if (!date) return showFormError('اختر تاريخ السفر');
  showFormError('');
  state.searchCity = to;

  const section = $('#results');
  section.hidden = false;
  const toName = state.cities.find((c) => c.id === to)?.name;
  $('#results-title').textContent = `${ORIGIN} ← ${toName}`;
  $('#results-sub').textContent = `${fmtDate(`${date}T00:00`)} · الانطلاق من ${STATION}`;
  renderDays(date);
  $('#trip-list').innerHTML = '<div class="skeleton"></div><div class="skeleton"></div>';
  if (scroll) section.scrollIntoView({ behavior: 'smooth', block: 'start' });

  try {
    state.trips = await api(`/api/trips?to=${to}&date=${date}`);
    renderTrips();
  } catch (e) {
    $('#trip-list').innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

function renderDays(selected) {
  const html = [];
  const base = new Date();
  for (let i = 0; i < 10; i++) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i);
    const key = dateKey(d);
    html.push(`<button class="day" role="tab" data-date="${key}" aria-selected="${key === selected}">
      <small>${i === 0 ? 'اليوم' : d.toLocaleDateString(LOCALE, { weekday: 'short' })}</small>
      <b>${d.toLocaleDateString(LOCALE, { day: 'numeric', month: 'short' })}</b></button>`);
  }
  $('#days').innerHTML = html.join('');
}

function renderTrips() {
  const sort = $('#sort').value;
  const list = [...state.trips].sort((a, b) =>
    sort === 'price' ? a.price - b.price || a.departs_at.localeCompare(b.departs_at)
    : sort === 'seats' ? b.seats_left - a.seats_left
    : a.departs_at.localeCompare(b.departs_at)
  );
  if (!list.length) {
    $('#trip-list').innerHTML = '<div class="empty">لا توجد رحلات إلى هذه الوجهة في هذا اليوم. جرّب يوماً آخر من الشريط أعلاه، أو راجع مواعيد الشركات في قسم «الشركات الناقلة».</div>';
    return;
  }
  $('#trip-list').innerHTML = list
    .map((t) => {
      const full = t.seats_left === 0;
      return `
      <article class="trip">
        <div>
          <span class="badge">${esc(t.carrier_name)}</span> ${t.is_extra ? '<span class="badge extra">رحلة استثنائية</span>' : ''} <span class="muted">${esc(t.label && !(t.is_extra && t.label === 'رحلة استثنائية') ? t.label : '')}</span>
          <div class="times" style="margin-top:.4rem">
            <div><small>التواجد</small><b>${fmtTime(t.checkin_at)}</b></div>
            <div><small>الانطلاق${esc(dayNote(t, 'departs_at'))}</small><b>${fmtTime(t.departs_at)}</b></div>
          </div>
          <div class="dests">الوجهات: ${t.cities.map((c) => esc(c.name)).join(' · ')}</div>
        </div>
        <div class="meta">
          <span class="left ${t.seats_left <= 5 ? 'low' : ''}">${full ? 'مكتملة' : `${num(t.seats_left)} مقعد متاح`}</span>
        </div>
        <div class="buy">
          <div class="price">${money(t.price)} <small>/ للمقعد</small></div>
          <button class="btn-primary" data-trip="${t.id}" ${full ? 'disabled' : ''}>${full ? 'لا توجد مقاعد' : 'احجز الآن'}</button>
        </div>
      </article>`;
    })
    .join('');
}

// ---------- الحجز (عدد المقاعد) ----------
async function openTrip(id) {
  try {
    state.trip = await api(`/api/trips/${id}`);
  } catch (e) {
    return toast(e.message);
  }
  state.qty = 1;
  renderTripDialog();
  const dlg = $('#trip-dialog');
  if (!dlg.open) dlg.showModal();
}

function renderTripDialog() {
  const t = state.trip;
  const pre = t.cities.some((c) => c.id === state.searchCity) ? state.searchCity : t.cities[0].id;
  $('#trip-body').innerHTML = `
    <div class="dlg-head">
      <h3>${esc(t.carrier_name)} · من ${ORIGIN}</h3>
      <p>${fmtDate(t.service_date + 'T00:00')} · التواجد ${fmtTime(t.checkin_at)} · الانطلاق ${fmtTime(t.departs_at)}${esc(dayNote(t, 'departs_at'))}</p>
      <p>${STATION}</p>
    </div>
    <form class="panel" id="book-form" autocomplete="on" novalidate>
      <label class="field"><span>الوجهة</span>
        <select id="b-city" class="plain">${t.cities.map((c) => `<option value="${c.id}" ${c.id === pre ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
      </label>
      <div class="field"><span>عدد المقاعد</span>
        <div class="stepper">
          <button type="button" class="step" data-step="-1" aria-label="أنقص عدد المقاعد">−</button>
          <output id="qty" aria-live="polite">${num(state.qty)}</output>
          <button type="button" class="step" data-step="1" aria-label="زِد عدد المقاعد">+</button>
        </div>
        <span class="hint">${t.seats_left > 0 ? `المتاح ${num(t.seats_left)} مقعد · حتى ٦ مقاعد في الحجز الواحد` : 'اكتملت هذه الرحلة'}</span>
      </div>
      <div class="summary">
        <div class="row"><span>عدد المقاعد</span><b id="sum-qty">${num(state.qty)}</b></div>
        <div class="row"><span>سعر المقعد</span><span>${money(t.price)}</span></div>
        <div class="row total"><span>الإجمالي</span><span id="sum-total">${money(t.price)}</span></div>
      </div>
      <label class="field"><span>الاسم الكامل</span><input id="b-name" name="name" required maxlength="60" autocomplete="name"></label>
      <label class="field"><span>رقم الهاتف</span><input id="b-phone" name="tel" type="tel" inputmode="tel" dir="ltr" required placeholder="09xxxxxxxx" autocomplete="tel"></label>
      <p class="error" id="b-error" role="alert" hidden></p>
      <button class="btn-primary" id="b-submit" type="submit">تأكيد الحجز</button>
      <p class="alert">يرجى التواجد في الكراج في موعد التواجد المحدد قبل الانطلاق. الدفع عند الصعود إلى الحافلة.</p>
    </form>`;
  updateSummary();
}

function updateSummary() {
  const t = state.trip;
  const max = Math.min(6, t.seats_left);
  state.qty = Math.max(1, Math.min(state.qty, Math.max(max, 1)));
  $('#qty').textContent = num(state.qty);
  $('.step[data-step="-1"]').disabled = state.qty <= 1;
  $('.step[data-step="1"]').disabled = state.qty >= max;
  const total = money(t.price * state.qty);
  $('#sum-total').textContent = total;
  $('#sum-qty').textContent = num(state.qty);
  const btn = $('#b-submit');
  btn.disabled = max < 1;
  btn.textContent = max < 1 ? 'اكتملت الرحلة' : `تأكيد الحجز · ${total}`;
}

async function submitBooking(e) {
  e.preventDefault();
  const err = $('#b-error');
  err.hidden = true;
  const btn = $('#b-submit');
  btn.disabled = true;
  btn.textContent = 'جارٍ الحجز…';
  try {
    const b = await api('/api/bookings', {
      tripId: state.trip.id,
      cityId: Number($('#b-city').value),
      qty: state.qty,
      name: $('#b-name').value,
      phone: $('#b-phone').value,
    });
    store.add(b.code, b.phone);
    renderSaved();
    $('#trip-dialog').close();
    showTicket(b);
    toast('تم تأكيد حجزك بنجاح 🎉');
    if (!$('#results').hidden) search({ scroll: false }); // تحديث عدد المقاعد
  } catch (ex) {
    if (ex.status === 409) {
      // حجز غيرك مقاعد قبلك: نحدّث العدد المتاح ونحتفظ بما كتبته
      const name = $('#b-name').value, phone = $('#b-phone').value, city = $('#b-city').value;
      state.trip = await api(`/api/trips/${state.trip.id}`).catch(() => state.trip);
      renderTripDialog();
      $('#b-name').value = name;
      $('#b-phone').value = phone;
      $('#b-city').value = city;
      if (!$('#results').hidden) search({ scroll: false });
    } else {
      updateSummary();
    }
    $('#b-error').textContent = ex.message;
    $('#b-error').hidden = false;
  }
}

// ---------- التذكرة ----------
// رسالة واتساب جاهزة تُرسل من هاتف الزبون إلى رقمك
function waLink(b) {
  const t = b.trip;
  const text = [
    'حجز جديد من دروب',
    `رمز الحجز: ${b.code}`,
    `الاسم: ${b.name}`,
    `الهاتف: ${b.phone}`,
    `الوجهة: ${b.city_name}`,
    `الشركة: ${t.carrier_name}`,
    `التاريخ: ${fmtDate(t.service_date + 'T00:00')}`,
    `التواجد في الكراج: ${fmtTime(t.checkin_at)}`,
    `الانطلاق: ${fmtTime(t.departs_at)}`,
    `عدد المقاعد: ${b.qty}`,
    `الإجمالي: ${money(b.total)}`,
  ].join('\n');
  return `https://wa.me/${WA_NUMBER}?text=${encodeURIComponent(text)}`;
}

function showTicket(b) {
  const t = b.trip;
  const cancelled = b.status === 'cancelled';
  $('#ticket-body').innerHTML = `
    <div class="ticket">
      <div class="ticket-top">
        <span class="brand">دروب</span>
        <span class="status ${cancelled ? 'cancelled' : ''}">${cancelled ? 'ملغاة' : 'مؤكَّدة'}</span>
      </div>
      <div class="ticket-route">
        <div><b>${ORIGIN}</b><small>${esc(STATION)}</small></div>
        <span class="arrow">←</span>
        <div><b>${esc(b.city_name)}</b><small>${esc(t.carrier_name)}</small></div>
      </div>
      <div class="ticket-info">
        <div><small>التاريخ</small><b>${fmtDate(t.service_date + 'T00:00')}</b></div>
        <div><small>التواجد في الكراج</small><b>${fmtTime(t.checkin_at)}</b></div>
        <div><small>الانطلاق${esc(dayNote(t, 'departs_at'))}</small><b>${fmtTime(t.departs_at)}</b></div>
        <div><small>المسافر</small><b>${esc(b.name)}</b></div>
        <div><small>عدد المقاعد</small><b>${num(b.qty)}</b></div>
        <div><small>الإجمالي</small><b>${money(b.total)}</b></div>
        <div><small>الدفع</small><b>عند الصعود</b></div>
      </div>
      <div class="perf"></div>
      <div class="ticket-code">
        <div><small class="muted">رمز الحجز</small><div class="code">${esc(b.code)}</div></div>
        <div class="barcode" aria-hidden="true"></div>
      </div>
    </div>
    <div class="ticket-actions">
      <button class="btn-primary" id="t-print">طباعة / حفظ PDF</button>
      <a class="btn-wa" target="_blank" rel="noopener" href="${waLink(b)}">أرسل التذكرة إلى دروب (واتساب)</a>
      ${cancelled ? '' : `<button class="btn-danger" id="t-cancel" data-code="${esc(b.code)}" data-phone="${esc(b.phone)}">إلغاء الحجز</button>`}
    </div>`;
  const dlg = $('#ticket-dialog');
  if (!dlg.open) dlg.showModal();
}

async function cancelBooking(code, phone) {
  if (!confirm('هل أنت متأكد من إلغاء هذا الحجز؟ ستعود المقاعد للبيع فوراً.')) return;
  try {
    const b = await api('/api/bookings/cancel', { code, phone });
    showTicket(b);
    toast('تم إلغاء الحجز');
    if (!$('#results').hidden) search({ scroll: false });
  } catch (e) {
    toast(e.message);
  }
}

async function lookup(code, phone) {
  const err = $('#lk-error');
  err.hidden = true;
  try {
    const b = await api('/api/bookings/lookup', { code, phone });
    store.add(b.code, b.phone);
    renderSaved();
    showTicket(b);
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  }
}

// ---------- الأحداث ----------
document.addEventListener('click', (e) => {
  const el = e.target;
  const step = el.closest('.step');
  if (step && !step.disabled) {
    state.qty += Number(step.dataset.step);
    return updateSummary();
  }
  const tripBtn = el.closest('[data-trip]');
  if (tripBtn) return openTrip(tripBtn.dataset.trip);

  const day = el.closest('.day');
  if (day) { $('#date').value = day.dataset.date; return search({ scroll: false }); }

  const dest = el.closest('.dest button');
  if (dest) {
    $('#to').value = dest.dataset.to;
    return search();
  }
  const chip = el.closest('.chip');
  if (chip) return lookup(chip.dataset.code, chip.dataset.phone);

  if (el.id === 't-print') return window.print();
  if (el.id === 't-cancel') return cancelBooking(el.dataset.code, el.dataset.phone);

  // إغلاق النافذة بالنقر على الخلفية
  if (el instanceof HTMLDialogElement) el.close();
});

$('#search').addEventListener('submit', (e) => { e.preventDefault(); search(); });
$('#sort').addEventListener('change', renderTrips);
$('#lookup-form').addEventListener('submit', (e) => {
  e.preventDefault();
  lookup($('#lk-code').value.trim().toUpperCase(), $('#lk-phone').value);
});
document.addEventListener('submit', (e) => { if (e.target.id === 'book-form') submitBooking(e); });

init().catch(() => toast('تعذّر تحميل البيانات، تحقق من الاتصال وأعد المحاولة'));
