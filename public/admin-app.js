// لوحة إدارة دروب — جافاسكربت خالص بدون مكتبات
const $ = (sel, root = document) => root.querySelector(sel);
const LOCALE = 'ar-SY';
const DAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n) => Number(n).toLocaleString(LOCALE);
const money = (n) => `${num(n)} ل.س`;
const fmtTime = (s) => new Date(s).toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit' });
const fmtClock = (hhmm) => fmtTime(`2000-01-01T${hhmm}`);
const fmtDate = (d) => new Date(`${d}T00:00`).toLocaleDateString(LOCALE, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const daysText = (days) => (days.length === 7 ? 'يومياً' : days.map((d) => DAYS[d]).join('، '));
const v = (f, name) => f.elements.namedItem(name)?.value ?? '';

const state = { tab: 'trips', carriers: [], cities: [], trips: [], filter: '' };

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 4500);
}

async function api(url, method = 'GET', body) {
  const res = await fetch(`/api/admin${url}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && url !== '/login') {
    showLogin('انتهت الجلسة، سجّل الدخول من جديد');
    throw new Error(data.error || 'سجّل الدخول أولاً');
  }
  if (!res.ok) throw Object.assign(new Error(data.error || 'حدث خطأ، حاول مجدداً'), { status: res.status });
  return data;
}

// ---------- الدخول ----------
function showLogin(msg) {
  $('#top-actions').hidden = true;
  $('#dlg').open && $('#dlg').close();
  $('#app').innerHTML = `
    <section class="login">
      <h2>تسجيل دخول المدير</h2>
      <form id="login" class="card-form">
        <label class="field"><span>اسم المستخدم</span><input name="user" autocomplete="username" required></label>
        <label class="field"><span>كلمة المرور</span><input name="password" type="password" autocomplete="current-password" required></label>
        <p class="form-error dark" id="login-err" role="alert" ${msg ? '' : 'hidden'}>${esc(msg || '')}</p>
        <button class="btn-primary" type="submit">دخول</button>
      </form>
    </section>`;
}

async function loadAll() {
  const [c, trips] = await Promise.all([api('/carriers'), api('/trips')]);
  state.carriers = c.carriers;
  state.cities = c.cities;
  state.trips = trips;
}

async function refresh(msg) {
  await loadAll();
  renderApp();
  if (msg) toast(msg);
}

// ---------- العرض ----------
function renderApp() {
  $('#top-actions').hidden = false;
  const tabs = [['trips', 'الرحلات'], ['carriers', 'الشركات والمواعيد'], ['cities', 'الوجهات']];
  const view = { trips: tripsView, carriers: carriersView, cities: citiesView }[state.tab]();
  $('#app').innerHTML =
    `<div class="tabs" role="tablist">${tabs
      .map(([k, l]) => `<button class="tab ${state.tab === k ? 'on' : ''}" data-tab="${k}" role="tab" aria-selected="${state.tab === k}">${l}</button>`)
      .join('')}</div>` + view;
}

function tripsView() {
  const list = state.trips.filter((t) => !state.filter || String(t.carrier_id) === state.filter);
  const groups = new Map();
  for (const t of list) {
    if (!groups.has(t.service_date)) groups.set(t.service_date, []);
    groups.get(t.service_date).push(t);
  }
  const row = (t) => `
    <div class="arow ${t.status === 'cancelled' ? 'off' : ''}">
      <div class="when"><b>${fmtTime(t.departs_at)}</b>
        <small>تواجد ${fmtTime(t.checkin_at)}${t.departs_at.slice(0, 10) !== t.service_date ? ' · بعد منتصف الليل' : ''}</small></div>
      <div class="what"><b>${esc(t.carrier_name)}</b>
        ${t.run_id ? '' : '<span class="badge extra">استثنائية</span>'}
        ${t.status === 'cancelled' ? '<span class="badge cancelled">ملغاة</span>' : ''}
        <small>${esc(t.label || '')}</small></div>
      <div>${num(t.seats_taken)} / ${num(t.seats_total)} مقعد<small>${num(t.bookings)} حجز</small></div>
      <div><b>${money(t.price)}</b></div>
      <div class="acts">
        <button class="btn-secondary btn-sm" data-act="pax" data-id="${t.id}">الركاب</button>
        <button class="btn-secondary btn-sm" data-act="edit-trip" data-id="${t.id}">تعديل</button>
        ${t.status === 'cancelled'
          ? `<button class="btn-secondary btn-sm" data-act="restore-trip" data-id="${t.id}">تفعيل</button>`
          : `<button class="btn-danger btn-sm" data-act="cancel-trip" data-id="${t.id}">إلغاء</button>`}
      </div>
    </div>`;
  return `
    <div class="bar">
      <h2 class="grow">الرحلات القادمة</h2>
      <select id="f-carrier" aria-label="تصفية حسب الشركة">
        <option value="">كل الشركات</option>
        ${state.carriers.map((c) => `<option value="${c.id}" ${String(c.id) === state.filter ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
      </select>
      <button class="btn-primary btn-sm" data-act="new-trip">+ رحلة استثنائية</button>
    </div>
    ${[...groups].map(([d, ts]) => `<h3 class="day-h">${fmtDate(d)}</h3>${ts.map(row).join('')}`).join('') ||
      '<div class="empty">لا توجد رحلات قادمة.</div>'}`;
}

function carriersView() {
  const card = (c) => `
    <article class="acard ${c.active ? '' : 'off'}">
      <div class="ahead">
        <h3>${esc(c.name)}</h3>${c.active ? '' : '<span class="badge hidden">مخفية عن الموقع</span>'}
        <span class="grow"></span>
        <button class="btn-secondary btn-sm" data-act="edit-carrier" data-id="${c.id}">تعديل الشركة</button>
      </div>
      <p class="muted">${money(c.price)} للمقعد · ${num(c.seats)} مقعداً</p>
      <div class="chips">${c.city_ids.map((id) => `<span>${esc(state.cities.find((x) => x.id === id)?.name ?? '')}</span>`).join('') || '<span>لا وجهات</span>'}</div>
      ${c.note ? `<p class="alert">${esc(c.note)}</p>` : ''}
      <h4>المواعيد الثابتة الأسبوعية</h4>
      ${c.runs.length
        ? c.runs.map((r) => `
          <div class="runrow">
            <div class="grow"><b>${esc(r.label || 'رحلة')}</b> · ${daysText(r.days)}<br>
              <small>التواجد ${fmtClock(r.checkin)} · الانطلاق ${fmtClock(r.depart)}${r.next_day ? ' (بعد منتصف الليل)' : ''}</small></div>
            <button class="btn-secondary btn-sm" data-act="edit-run" data-id="${r.id}">تعديل</button>
            <button class="btn-danger btn-sm" data-act="del-run" data-id="${r.id}">حذف</button>
          </div>`).join('')
        : '<p class="muted">لا مواعيد ثابتة. أضف رحلاتها كرحلات استثنائية عند تحديدها.</p>'}
      <div class="row-btns">
        <button class="btn-secondary btn-sm" data-act="new-run" data-id="${c.id}">+ موعد ثابت</button>
        <button class="btn-primary btn-sm" data-act="extra-trip" data-id="${c.id}">+ رحلة استثنائية</button>
      </div>
    </article>`;
  return `
    <div class="bar"><h2 class="grow">الشركات الناقلة</h2>
      <button class="btn-primary btn-sm" data-act="new-carrier">+ شركة جديدة</button></div>
    ${state.carriers.map(card).join('')}`;
}

function citiesView() {
  return `
    <div class="bar"><h2 class="grow">الوجهات</h2></div>
    <form class="city-add" data-form="city">
      <input name="cityname" placeholder="اسم وجهة جديدة" maxlength="40" required>
      <button class="btn-primary btn-sm" type="submit">+ إضافة</button>
    </form>
    <p class="hint" style="margin-bottom:.8rem">بعد إضافة الوجهة اربطها بالشركة من «تعديل الشركة».</p>
    ${state.cities.map((c) => `
      <div class="city-row"><b class="grow">${esc(c.name)}</b>
        <button class="btn-secondary btn-sm" data-act="rename-city" data-id="${c.id}">إعادة تسمية</button>
        <button class="btn-danger btn-sm" data-act="del-city" data-id="${c.id}">حذف</button></div>`).join('')}`;
}

// ---------- النوافذ ----------
function openDlg(html) {
  $('#dlg-body').innerHTML = html;
  const d = $('#dlg');
  if (!d.open) d.showModal();
}
const closeDlg = () => $('#dlg').open && $('#dlg').close();

function openTripForm(t, carrierId) {
  const auto = !!t?.run_id;
  const nextDay = t ? t.departs_at.slice(0, 10) !== t.service_date : false;
  const carriers = state.carriers.filter((c) => c.active);
  openDlg(`
    <div class="dlg-head"><h3>${t ? 'تعديل الرحلة' : 'رحلة استثنائية جديدة'}</h3>
      <p>${t ? `${esc(t.carrier_name)} · ${fmtDate(t.service_date)}` : 'رحلة خارج المواعيد الثابتة، تظهر في الموقع بعلامة «استثنائية».'}</p></div>
    <form class="aform" data-form="trip" data-id="${t?.id ?? ''}">
      ${t ? '' : `<label class="field"><span>الشركة</span>
        <select name="carrier_id" required>${carriers.map((c) => `<option value="${c.id}" ${c.id === carrierId ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>`}
      ${auto
        ? `<input type="hidden" name="service_date" value="${t.service_date}">`
        : `<label class="field"><span>تاريخ الرحلة</span><input type="date" name="service_date" value="${t?.service_date ?? ymd(new Date())}" required></label>`}
      <div class="two">
        <label class="field"><span>وقت التواجد في الكراج</span><input type="time" name="checkin" value="${t ? t.checkin_at.slice(11) : ''}" required></label>
        <label class="field"><span>وقت الانطلاق</span><input type="time" name="depart" value="${t ? t.departs_at.slice(11) : ''}" required></label>
      </div>
      <label class="check"><input type="checkbox" name="next_day" ${nextDay ? 'checked' : ''}> الانطلاق بعد منتصف الليل (في اليوم التالي)</label>
      <div class="two">
        <label class="field"><span>سعر المقعد (ل.س)</span><input type="number" name="price" min="0" step="100" value="${t?.price ?? ''}" placeholder="${t ? '' : 'سعر الشركة'}" ${t ? 'required' : ''}></label>
        <label class="field"><span>عدد المقاعد (السعة)</span><input type="number" name="seats" min="1" max="80" value="${t?.seats_total ?? ''}" placeholder="${t ? '' : 'عدد مقاعد الشركة'}" ${t ? 'required' : ''}></label>
      </div>
      <label class="field"><span>وصف (اختياري)</span><input name="label" maxlength="40" value="${esc(t?.label ?? '')}" placeholder="مثال: رحلة إضافية بمناسبة العيد"></label>
      ${auto ? '<p class="hint">هذه الرحلة من موعد ثابت: التعديل هنا يخصها وحدها ولا يغيّر الموعد الثابت.</p>' : ''}
      <p class="error" role="alert" hidden></p>
      <button class="btn-primary" type="submit">حفظ</button>
    </form>`);
}

function openCarrierForm(c) {
  openDlg(`
    <div class="dlg-head"><h3>${c ? 'تعديل الشركة' : 'شركة جديدة'}</h3></div>
    <form class="aform" data-form="carrier" data-id="${c?.id ?? ''}">
      <label class="field"><span>اسم الشركة</span><input name="name" maxlength="40" value="${esc(c?.name ?? '')}" required></label>
      <div class="two">
        <label class="field"><span>سعر المقعد (ل.س جديدة)</span><input type="number" name="price" min="0" step="100" value="${c?.price ?? ''}" required></label>
        <label class="field"><span>عدد المقاعد (سعة الحافلة)</span><input type="number" name="seats" min="1" max="80" value="${c?.seats ?? 40}" required></label>
      </div>
      <div class="field"><span>الوجهات التي تسافر إليها</span>
        <div class="checks">${state.cities.map((ci) => `<label class="check"><input type="checkbox" name="city" value="${ci.id}" ${c?.city_ids.includes(ci.id) ? 'checked' : ''}> ${esc(ci.name)}</label>`).join('')}</div>
        <span class="hint">وجهة غير موجودة؟ أضفها من تبويب «الوجهات».</span></div>
      <label class="field"><span>ملاحظة تظهر للزوار (اختياري)</span><input name="note" maxlength="200" value="${esc(c?.note ?? '')}" placeholder="مثال: المواعيد غير ثابتة وتُعلن قبل كل رحلة"></label>
      <label class="check"><input type="checkbox" name="active" ${c?.active === false ? '' : 'checked'}> الشركة ظاهرة في الموقع</label>
      ${c ? '<p class="hint">تغيير السعر أو عدد المقاعد يسري على الرحلات القادمة من المواعيد الثابتة. الحجوزات القائمة تبقى بسعرها.</p>' : ''}
      <p class="error" role="alert" hidden></p>
      <button class="btn-primary" type="submit">حفظ</button>
    </form>`);
}

function openRunForm(carrierId, r) {
  const car = state.carriers.find((c) => c.id === carrierId);
  openDlg(`
    <div class="dlg-head"><h3>${r ? 'تعديل الموعد الثابت' : 'موعد ثابت جديد'}</h3><p>${esc(car?.name ?? '')}</p></div>
    <form class="aform" data-form="run" data-carrier="${carrierId}" data-id="${r?.id ?? ''}">
      <label class="field"><span>وصف (اختياري)</span><input name="label" maxlength="40" value="${esc(r?.label ?? '')}" placeholder="مثال: رحلة صباحية"></label>
      <div class="field"><span>أيام الأسبوع</span>
        <div class="checks">${DAYS.map((d, i) => `<label class="check"><input type="checkbox" name="day" value="${i}" ${r?.days.includes(i) ? 'checked' : ''}> ${d}</label>`).join('')}</div></div>
      <div class="two">
        <label class="field"><span>وقت التواجد</span><input type="time" name="checkin" value="${r?.checkin ?? ''}" required></label>
        <label class="field"><span>وقت الانطلاق</span><input type="time" name="depart" value="${r?.depart ?? ''}" required></label>
      </div>
      <label class="check"><input type="checkbox" name="next_day" ${r?.next_day ? 'checked' : ''}> الانطلاق بعد منتصف الليل (في اليوم التالي)</label>
      <p class="hint">يُولِّد الموقع رحلات الأسبوعين القادمين تلقائياً من هذا الموعد. الرحلات التي عليها حجوزات تبقى بموعدها القديم.</p>
      <p class="error" role="alert" hidden></p>
      <button class="btn-primary" type="submit">حفظ</button>
    </form>`);
}

async function openPassengers(tripId) {
  const t = state.trips.find((x) => x.id === tripId);
  const rows = await api(`/trips/${tripId}/bookings`);
  const live = rows.filter((b) => b.status === 'confirmed');
  openDlg(`
    <div class="dlg-head"><h3>ركاب الرحلة</h3>
      <p>${esc(t?.carrier_name ?? '')} · ${t ? `${fmtDate(t.service_date)} · ${fmtTime(t.departs_at)}` : ''} · ${num(live.length)} حجز مؤكد</p></div>
    ${rows.length ? `<table class="ptable"><thead><tr><th>الاسم والهاتف</th><th>عدد المقاعد</th><th>الوجهة</th><th>الرمز</th><th></th></tr></thead><tbody>
      ${rows.map((b) => `<tr class="${b.status === 'cancelled' ? 'x' : ''}">
        <td><b>${esc(b.name)}</b><br><a href="tel:${esc(b.phone)}">${esc(b.phone)}</a></td>
        <td>${num(b.qty)}</td>
        <td>${esc(b.city_name)}</td>
        <td class="code">${esc(b.code)}</td>
        <td>${b.status === 'confirmed' ? `<button class="btn-danger btn-sm" data-act="cancel-booking" data-id="${b.id}" data-trip="${tripId}">إلغاء</button>` : 'ملغى'}</td>
      </tr>`).join('')}</tbody></table>` : '<div class="empty">لا حجوزات على هذه الرحلة بعد.</div>'}`);
}

// ---------- الإجراءات ----------
const findRun = (id) => state.carriers.flatMap((c) => c.runs.map((r) => ({ ...r, carrier: c }))).find((r) => r.id === id);

const actions = {
  'new-trip': () => openTripForm(null, state.carriers.find((c) => c.active)?.id),
  'extra-trip': (id) => openTripForm(null, id),
  'edit-trip': (id) => openTripForm(state.trips.find((t) => t.id === id)),
  pax: (id) => openPassengers(id),
  async 'cancel-trip'(id) {
    const t = state.trips.find((x) => x.id === id);
    const msg = t.bookings
      ? `على هذه الرحلة ${num(t.bookings)} حجز. إلغاؤها سيلغي الحجوزات (تواصل مع الركاب هاتفياً). هل تريد المتابعة؟`
      : 'إلغاء هذه الرحلة وإخفاؤها من الموقع؟';
    if (!confirm(msg)) return;
    await api(`/trips/${id}/cancel`, 'POST');
    await refresh('تم إلغاء الرحلة');
  },
  async 'restore-trip'(id) {
    await api(`/trips/${id}/restore`, 'POST');
    await refresh('أُعيدت الرحلة إلى الموقع');
  },
  async 'cancel-booking'(id, el) {
    if (!confirm('إلغاء هذا الحجز وتحرير مقاعده؟')) return;
    await api(`/bookings/${id}/cancel`, 'POST');
    await loadAll();
    renderApp();
    await openPassengers(Number(el.dataset.trip));
    toast('تم إلغاء الحجز');
  },
  'new-carrier': () => openCarrierForm(null),
  'edit-carrier': (id) => openCarrierForm(state.carriers.find((c) => c.id === id)),
  'new-run': (id) => openRunForm(id, null),
  'edit-run': (id) => { const r = findRun(id); openRunForm(r.carrier.id, r); },
  async 'del-run'(id) {
    if (!confirm('حذف هذا الموعد الثابت؟ تُحذف رحلاته القادمة التي لا حجوزات عليها.')) return;
    const { kept } = await api(`/runs/${id}`, 'DELETE');
    await refresh(kept ? `تم الحذف. ${num(kept)} رحلة عليها حجوزات بقيت كرحلات مستقلة.` : 'تم حذف الموعد');
  },
  async 'rename-city'(id) {
    const cur = state.cities.find((c) => c.id === id);
    const name = prompt('الاسم الجديد للوجهة:', cur.name);
    if (!name || name.trim() === cur.name) return;
    await api(`/cities/${id}`, 'PUT', { name });
    await refresh('تم تغيير الاسم');
  },
  async 'del-city'(id) {
    if (!confirm('حذف هذه الوجهة؟')) return;
    await api(`/cities/${id}`, 'DELETE');
    await refresh('تم حذف الوجهة');
  },
};

const forms = {
  async trip(f) {
    const id = f.dataset.id;
    const body = {
      carrier_id: v(f, 'carrier_id'),
      service_date: v(f, 'service_date'),
      checkin: v(f, 'checkin'),
      depart: v(f, 'depart'),
      next_day: f.elements.namedItem('next_day').checked,
      price: v(f, 'price'),
      seats: v(f, 'seats'),
      label: v(f, 'label'),
    };
    await (id ? api(`/trips/${id}`, 'PUT', body) : api('/trips', 'POST', body));
    closeDlg();
    await refresh('تم حفظ الرحلة');
  },
  async carrier(f) {
    const id = f.dataset.id;
    const body = {
      name: v(f, 'name'),
      price: v(f, 'price'),
      seats: v(f, 'seats'),
      note: v(f, 'note'),
      active: f.elements.namedItem('active').checked,
      city_ids: [...f.querySelectorAll('input[name=city]:checked')].map((i) => Number(i.value)),
    };
    await (id ? api(`/carriers/${id}`, 'PUT', body) : api('/carriers', 'POST', body));
    closeDlg();
    await refresh('تم حفظ الشركة');
  },
  async run(f) {
    const id = f.dataset.id;
    const body = {
      label: v(f, 'label'),
      days: [...f.querySelectorAll('input[name=day]:checked')].map((i) => Number(i.value)),
      checkin: v(f, 'checkin'),
      depart: v(f, 'depart'),
      next_day: f.elements.namedItem('next_day').checked,
    };
    const res = await (id ? api(`/runs/${id}`, 'PUT', body) : api(`/carriers/${f.dataset.carrier}/runs`, 'POST', body));
    closeDlg();
    await refresh(res.kept ? `تم الحفظ. ${num(res.kept)} رحلة عليها حجوزات بقيت بمواعيدها القديمة، عدّلها من تبويب الرحلات.` : 'تم حفظ الموعد');
  },
  async city(f) {
    await api('/cities', 'POST', { name: v(f, 'cityname') });
    await refresh('تمت إضافة الوجهة');
  },
};

// ---------- الأحداث ----------
document.addEventListener('click', async (e) => {
  const tab = e.target.closest('[data-tab]');
  if (tab) { state.tab = tab.dataset.tab; return renderApp(); }
  if (e.target.id === 'logout') {
    await api('/logout', 'POST').catch(() => {});
    return showLogin();
  }
  if (e.target instanceof HTMLDialogElement) return e.target.close();
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  try {
    await actions[btn.dataset.act]?.(Number(btn.dataset.id), btn);
  } catch (ex) {
    toast(ex.message);
  }
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'f-carrier') { state.filter = e.target.value; renderApp(); }
});

document.addEventListener('submit', async (e) => {
  const f = e.target;
  if (f.id === 'login') {
    e.preventDefault();
    try {
      await api('/login', 'POST', { user: v(f, 'user'), password: v(f, 'password') });
      await loadAll();
      renderApp();
    } catch (ex) {
      const el = $('#login-err');
      el.textContent = ex.message;
      el.hidden = false;
    }
    return;
  }
  if (!f.dataset.form) return;
  e.preventDefault();
  const err = $('.error', f);
  if (err) err.hidden = true;
  const btn = $('button[type=submit]', f);
  if (btn) btn.disabled = true;
  try {
    await forms[f.dataset.form](f);
  } catch (ex) {
    if (err) { err.textContent = ex.message; err.hidden = false; } else toast(ex.message);
  } finally {
    if (btn) btn.disabled = false;
  }
});

(async function init() {
  try {
    const me = await api('/me');
    if (!me.authed) return showLogin();
    await loadAll();
    renderApp();
  } catch (e) {
    $('#app').innerHTML = `<p class="alert">${esc(e.message)}</p>`;
  }
})();
