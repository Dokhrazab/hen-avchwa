// ============================================================
// Хэн авчваа: бүх хуудсанд нийтлэг ажиллах логик.
// Хуудас бүр <body data-page="..."> тохируулах ба энэ файл тохирох init функцийг ажиллуулна.
// ============================================================

const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
const page = document.body.dataset.page;

// ---------- Монгол орчуулга (өгөгдлийн сангийн утга өөрчлөгдөхгүй, зөвхөн харуулахад) ----------
const STATUS_MN = {
  AVAILABLE: 'Боломжтой',
  IN_USE: 'Ашиглагдаж буй',
  REPAIR: 'Засварт',
  PENDING: 'Хүлээгдэж буй',
  APPROVED: 'Батлагдсан',
  REJECTED: 'Татгалзсан',
  COMPLETED: 'Дууссан',
};
const ROLE_MN = { BORROWER: 'Зээлэгч', CUSTODIAN: 'Хариуцагч', ADMIN: 'Админ' };
const TYPE_MN = { HANDOVER: 'Гардуулсан', RETURN: 'Буцаасан' };
const st = (s) => STATUS_MN[s] || s;

// Өгөгдлийн сангаас ирэх англи алдааг монгол болгоно
const ERR_MN = [
  ['Staff only', 'Зөвхөн хариуцагч энэ үйлдлийг хийж чадна.'],
  ['Request is not pending', 'Энэ хүсэлт хүлээгдэж буй төлөвтэй биш байна.'],
  ['Request is not approved', 'Энэ хүсэлт батлагдаагүй байна.'],
  ['Request not found', 'Хүсэлт олдсонгүй.'],
  ['Device is no longer available', 'Төхөөрөмж одоо боломжгүй байна.'],
  ['Equipment not found', 'Төхөөрөмж олдсонгүй.'],
  ['This device is not checked out', 'Энэ төхөөрөмж зээлэгдээгүй байна.'],
  ['Purpose is required', 'Зорилгоо бичнэ үү.'],
  ['Days must be between 1 and 7', 'Хоногийн тоо 1-ээс 7 хооронд байх ёстой.'],
  ['suspended', 'Таны эрх хаагдсан байна.'],
  ['duplicate key', 'Энэ цуврал дугаар аль хэдийн бүртгэгдсэн байна.'],
  ['permission denied', 'Хандах эрх хүрэлцэхгүй байна.'],
  ['row-level security', 'Хандах эрх хүрэлцэхгүй байна.'],
  ['Email not confirmed', 'Имэйл баталгаажаагүй байна. Supabase дээр "Confirm email"-ийг унтраана уу.'],
  ['rate limit', 'Хэт олон оролдлого хийлээ. Түр хүлээгээд дахин оролдоно уу.'],
  ['Failed to fetch', 'Сүлжээний алдаа. Интернэт холболтоо шалгана уу.'],
];

// ---------- Туслах функцүүд ----------
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const pad = (n) => String(n).padStart(2, '0');
const fmt = (d) => {
  if (!d) return '—';
  const t = new Date(d);
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
};

const errText = (e) => {
  const m = e?.message || '';
  for (const [key, text] of ERR_MN) if (m.includes(key)) return text;
  return 'Алдаа гарлаа. Дахин оролдоно уу.';
};

const msg = (el, text, ok = true) => {
  el.textContent = text;
  el.className = 'msg ' + (ok ? 'ok' : 'err');
};

// ---------- Нэвтрэлт ба эрх ----------
async function getProfile() {
  const { data: { user }, error: userErr } = await sb.auth.getUser();
  if (userErr || !user) return null; // нэвтрээгүй: чимээгүй буцаана, guard нь нэвтрэх хуудас руу чиглүүлнэ
  const { data, error } = await sb.from('profiles')
    .select('*')
    .eq('id', user.id)
    .maybeSingle();
  if (error) {
    alert('Профайл уншихад алдаа гарлаа: ' + errText(error) + ' (код: ' + error.code + ')');
    return null;
  }
  if (!data) {
    alert('Энэ хэрэглэгчийн профайл олдсонгүй. Дахин нэвтэрнэ үү.');
    return null;
  }
  return data;
}

// Хуудасны хандалтыг хаана. Зөвшөөрөгдсөн эрхүүдийн жагсаалт өгнө, эсвэл юу ч өгөхгүй бол нэвтэрсэн бүгд орно.
async function guard(allowedRoles) {
  const p = await getProfile();
  if (!p) {
    location.href = 'index.html';
    return null;
  }
  if (p.is_suspended) {
    await sb.auth.signOut();
    location.href = 'index.html';
    return null;
  }
  if (allowedRoles && !allowedRoles.includes(p.role)) {
    alert('Танд энэ хуудсанд хандах эрх байхгүй байна.');
    location.href = 'dashboard.html';
    return null;
  }
  if ($('#who')) $('#who').textContent = `${p.full_name} · ${ROLE_MN[p.role] || p.role}`;
  // Хэрэглэгчид харагдах ёсгүй цэсийн холбоосыг нууна
  document.querySelectorAll('[data-roles]').forEach((el) => {
    if (!el.dataset.roles.split(',').includes(p.role)) el.remove();
  });
  // Хариуцагч / админд "Төхөөрөмж" болон "Миний хүсэлтүүд" холбоосыг нууна
  if (['CUSTODIAN', 'ADMIN'].includes(p.role)) {
    document.querySelectorAll('nav a[href="dashboard.html"], nav a[href="my-requests.html"]')
      .forEach((el) => el.remove());
    document.querySelectorAll('.brand').forEach((el) => (el.href = 'custodian.html'));
  }
  return p;
}

async function logout() {
  await sb.auth.signOut();
  location.href = 'index.html';
}
window.logout = logout;

// ============================================================
// ХУУДАС: нэвтрэх (index.html)
// Демо нэвтрэлт: хэрэглэгчийн нэр (дурын текст) + дурын нууц үг.
// имэйл = цэвэрлэсэн нэр + "@demo.local", нууц үг = DEMO_PASSWORD тогтмол.
// ============================================================
async function initLogin() {
  const { data: { user } } = await sb.auth.getUser();
  if (user) {
    const { data } = await sb.from('profiles').select('id, role').eq('id', user.id).maybeSingle();
    if (data) {
      // Хариуцагч өөрийн самбар руу, зээлэгч төхөөрөмжийн жагсаалт руу
      return (location.href = ['CUSTODIAN', 'ADMIN'].includes(data.role) ? 'custodian.html' : 'dashboard.html');
    }
  }

  $('#auth-form').onsubmit = async (e) => {
    e.preventDefault();
    const username = $('#username').value.trim();
    const msgEl = $('#msg');
    const submitBtn = $('#submit');

    if (!username) {
      return msg(msgEl, 'Хэрэглэгчийн нэрээ оруулна уу.', false);
    }

    // Хэрэглэгчийн нэрийг имэйлийн аюулгүй хэсэг болгон цэвэрлэнэ
    const local = username.toLowerCase().replace(/[^a-z0-9-]/g, '');
    if (!local) {
      return msg(msgEl, 'Хэрэглэгчийн нэр латин үсэг, тоо эсвэл зураас агуулсан байх ёстой.', false);
    }
    const email = local + '@demo.local';

    submitBtn.disabled = true;

    // Эхлээд нэвтэрч үзнэ. Хэрэглэгч байхгүй бол үүсгээд дахин нэвтэрнэ.
    let { error } = await sb.auth.signInWithPassword({ email, password: DEMO_PASSWORD });

    if (error && (error.code === 'invalid_credentials' || error.message.includes('Invalid login'))) {
      const { error: signUpError } = await sb.auth.signUp({
        email,
        password: DEMO_PASSWORD,
        options: { data: { full_name: username } },
      });
      if (signUpError) {
        submitBtn.disabled = false;
        return msg(msgEl, errText(signUpError), false);
      }
      // Бүртгүүлсний дараа дахин нэвтэрнэ
      const retry = await sb.auth.signInWithPassword({ email, password: DEMO_PASSWORD });
      if (retry.error) {
        submitBtn.disabled = false;
        return msg(msgEl, errText(retry.error), false);
      }
    } else if (error) {
      submitBtn.disabled = false;
      return msg(msgEl, errText(error), false);
    }

    // Нэвтэрсний дараа эрхээр нь зөв хуудас руу явуулна
    const { data: { user: u } } = await sb.auth.getUser();
    const { data: prof } = await sb.from('profiles').select('role').eq('id', u.id).maybeSingle();
    return (location.href = ['CUSTODIAN', 'ADMIN'].includes(prof?.role) ? 'custodian.html' : 'dashboard.html');
  };
}

// ============================================================
// ХУУДАС: төхөөрөмжийн жагсаалт (dashboard.html)  FR-04, FR-05
// Зөвхөн зээлэгчид зориулсан. Хариуцагчийг өөрийн самбар руу чиглүүлнэ.
// ============================================================
async function initDashboard() {
  const me = await guard();
  if (!me) return;
  const isStaff = ['CUSTODIAN', 'ADMIN'].includes(me.role);
  if (isStaff) return location.replace('custodian.html');

  const search = $('#search');
  const filter = $('#filter');
  search.oninput = load;
  filter.onchange = load;

  // "Хүсэлт илгээх" товч дарахад хүсэлтийн цонх нээгдэнэ
  $('#list').onclick = (ev) => {
    const b = ev.target.closest('.req-btn');
    if (!b) return;
    $('#req-form').dataset.eq = b.dataset.id;
    $('#req-title').textContent = b.dataset.name;
    $('#req-dialog').showModal();
  };

  $('#req-form').onsubmit = async (e) => {
    const submitBtn = $('#req-form').querySelector('button[type="submit"]');
    e.preventDefault();
    submitBtn.disabled = true;
    submitBtn.textContent = 'Илгээж байна...';

    const { data, error } = await sb.rpc('create_borrow_request', {
      p_equipment_id: Number($('#req-form').dataset.eq),
      p_purpose: $('#req-purpose').value.trim(),
      p_days: Number($('#req-days').value),
    });
    $('#req-dialog').close();
    submitBtn.disabled = false;
    submitBtn.textContent = 'Хүсэлт илгээх';
    if (error) return alert(errText(error));
    $('#req-purpose').value = '';
    alert(data === 'PENDING'
      ? 'Хүсэлт илгээгдлээ! "Миний хүсэлтүүд" хэсгээс явцыг нь харна уу.'
      : 'Уучлаарай, энэ төхөөрөмж боломжгүй байна. Хүсэлт автоматаар татгалзагдлаа.');
    load();
  };

  // Төхөөрөмжийн төлөв өөрчлөгдөхөд шууд шинэчилнэ
  sb.channel('equipment-live')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'equipment' }, load)
    .subscribe();

  await load();

  async function load() {
    const q = search.value.trim().replace(/[,()]/g, '');
    let query = sb.from('equipment').select('*').order('name');
    if (q) query = query.or(`name.ilike.%${q}%,category.ilike.%${q}%`);
    if (filter.value) query = query.eq('status', filter.value);

    const { data, error } = await query;
    if (error) return msg($('#msg'), errText(error), false);

    // Төхөөрөмжийг одоо хэн эзэмшиж байгааг харуулна
    const holderIds = [...new Set(data.map((e) => e.current_holder).filter(Boolean))];
    const names = {};
    if (holderIds.length) {
      const { data: people } = await sb.from('public_profiles').select('id, full_name').in('id', holderIds);
      (people || []).forEach((p) => (names[p.id] = p.full_name));
    }

    $('#list').innerHTML = data.length ? data.map((e) => `
      <article class="card">
        <h3>${esc(e.name)}</h3>
        <p class="muted">${esc(e.category)} · Цуврал ${esc(e.serial_no)}</p>
        <span class="badge ${e.status.toLowerCase()}">${esc(st(e.status))}</span>
        ${e.status === 'IN_USE'
          ? `<p>Эзэмшигч: ${esc(names[e.current_holder] || 'тодорхойгүй')} · буцаах хугацаа ${fmt(e.due_date)}</p>` : ''}
        ${e.status === 'AVAILABLE'
          ? `<p><button class="req-btn" data-id="${e.id}" data-name="${esc(e.name)}">Хүсэлт илгээх</button></p>` : ''}
        ${e.status === 'REPAIR'
          ? `<p class="muted">Засварт байгаа тул хүсэлт илгээх боломжгүй.</p>` : ''}
      </article>`).join('') : '<p>Төхөөрөмж олдсонгүй.</p>';
  }
}

// ============================================================
// ХУУДАС: миний хүсэлтүүд (my-requests.html)
// Зөвхөн зээлэгчид зориулсан. Хариуцагчийг өөрийн самбар руу чиглүүлнэ.
// ============================================================
async function initMyRequests() {
  const me = await guard();
  if (!me) return;
  if (['CUSTODIAN', 'ADMIN'].includes(me.role)) return location.replace('custodian.html');

  async function loadRequests() {
    const { data } = await sb.from('borrow_requests')
      .select('*, equipment(name)')
      .eq('borrower_id', me.id)
      .order('created_at', { ascending: false });

    $('#requests').innerHTML = (data || []).map((r) => `
      <article class="card">
        <h3>${esc(r.equipment?.name)}</h3>
        <p class="muted">${esc(r.purpose)} · ${r.days} хоног · илгээсэн ${fmt(r.created_at)}</p>
        <span class="badge ${r.status.toLowerCase()}">${esc(st(r.status))}</span>
        ${r.due_date ? `<p>Буцаах хугацаа: ${fmt(r.due_date)}</p>` : ''}
      </article>`).join('') || '<p>Одоогоор хүсэлт байхгүй байна.</p>';
  }

  sb.channel('my-requests')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'borrow_requests' }, loadRequests)
    .subscribe();

  await loadRequests();
}

// ============================================================
// ХУУДАС: хариуцагчийн самбар (custodian.html)
// ============================================================
async function initCustodian() {
  const me = await guard(['CUSTODIAN', 'ADMIN']);
  if (!me) return;

  $('#reg-form').onsubmit = registerEquipment;
  $('#pending').onclick = onDecision;
  $('#approved').onclick = onHandover;
  $('#equipment').onclick = onEquipmentAction;
  $('#return-form').onsubmit = processReturn;

  sb.channel('custodian')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'borrow_requests' }, () => {
      loadPending();
      loadApproved();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'equipment' }, loadEquipment)
    .subscribe();

  await loadPending();
  await loadApproved();
  await loadEquipment();
  await loadReturnOptions();
}

async function registerEquipment(e) {
  e.preventDefault();
  const btn = e.target.querySelector('button[type="submit"]');
  btn.disabled = true;
  btn.textContent = 'Бүртгэж байна...';

  const { error } = await sb.from('equipment').insert({
    name: $('#eq-name').value.trim(),
    category: $('#eq-category').value.trim(),
    serial_no: $('#eq-serial').value.trim(),
    status: $('#eq-status').value,
  });
  btn.disabled = false;
  btn.textContent = 'Бүртгэх';

  if (error) return alert(errText(error));
  e.target.reset();
  loadEquipment();
}

async function loadPending() {
  const { data, error } = await sb.from('borrow_requests')
    .select('*, equipment(name), borrower:profiles!borrower_id(full_name)')
    .eq('status', 'PENDING')
    .order('created_at');
  if (error) return alert(errText(error));

  $('#pending').innerHTML = data.length ? data.map((r) => `
    <article class="card">
      <h3>${esc(r.equipment?.name)}</h3>
      <p>${esc(r.borrower?.full_name)} · Зорилго: ${esc(r.purpose)} · ${r.days} хоног</p>
      <button data-id="${r.id}" data-approve="true">Батлах</button>
      <button class="danger" data-id="${r.id}" data-approve="false">Татгалзах</button>
    </article>`).join('') : '<p>Хүлээгдэж буй хүсэлт байхгүй.</p>';
}

async function onDecision(ev) {
  const b = ev.target.closest('button[data-id]');
  if (!b) return;
  b.disabled = true;
  const { error } = await sb.rpc('decide_request', {
    p_request_id: Number(b.dataset.id),
    p_approve: b.dataset.approve === 'true',
  });
  b.disabled = false;
  if (error) alert(errText(error));
  loadPending();
  loadApproved();
  loadEquipment();
}

// Батлагдсан хүсэлтүүд: хариуцагч төхөөрөмжийг гардуулна (QR-гүй).
async function loadApproved() {
  const { data, error } = await sb.from('borrow_requests')
    .select('*, equipment(name), borrower:profiles!borrower_id(full_name)')
    .eq('status', 'APPROVED')
    .order('created_at'); // засвар: өмнө нь байхгүй "approved_at" баганаар эрэмбэлж байсан
  if (error) return alert(errText(error));

  $('#approved').innerHTML = data.length ? data.map((r) => `
    <article class="card">
      <h3>${esc(r.equipment?.name)}</h3>
      <p>${esc(r.borrower?.full_name)}-д батлагдсан · ${r.days} хоног</p>
      <button data-id="${r.id}" data-handover="true">Гардуулах</button>
    </article>`).join('') : '<p>Гардуулахыг хүлээж буй зүйл байхгүй.</p>';
}

async function onHandover(ev) {
  const b = ev.target.closest('button[data-id]');
  if (!b) return;
  b.disabled = true;
  const { error } = await sb.rpc('handover', { p_request_id: Number(b.dataset.id) });
  b.disabled = false;
  if (error) alert(errText(error));
  loadPending();
  loadApproved();
  loadEquipment();
}

async function loadReturnOptions() {
  const { data } = await sb.from('equipment')
    .select('id, name, serial_no, status')
    .eq('status', 'IN_USE')
    .order('name');
  const sel = $('#ret-eq');
  sel.innerHTML = (data || []).map((e) =>
    `<option value="${e.id}">${esc(e.name)} · Цуврал ${esc(e.serial_no)}</option>`
  ).join('') || '<option value="">Зээлэгдсэн төхөөрөмж байхгүй</option>';
}

async function loadEquipment() {
  const { data } = await sb.from('equipment')
    .select('*')
    .order('created_at', { ascending: false });

  $('#equipment').innerHTML = (data || []).map((e) => {
    let actions = '';
    if (e.status === 'IN_USE') {
      actions = `<button data-id="${e.id}" data-return="true">Хүлээн авах</button>`;
    } else if (e.status === 'REPAIR') {
      actions = `<button data-id="${e.id}" data-fixed="true">Засварласан</button>`;
    }
    return `
      <article class="card">
        <h3>${esc(e.name)}</h3>
        <p class="muted">${esc(e.category)} · Цуврал ${esc(e.serial_no)}</p>
        <span class="badge ${e.status.toLowerCase()}">${esc(st(e.status))}</span>
        ${e.status === 'IN_USE' ? `<p>Буцаах хугацаа: ${fmt(e.due_date)}</p>` : ''}
        ${actions ? `<p>${actions}</p>` : ''}
      </article>`;
  }).join('') || '<p>Төхөөрөмж бүртгэгдээгүй байна.</p>';

  await loadReturnOptions();
}

async function onEquipmentAction(ev) {
  const b = ev.target.closest('button[data-id]');
  if (!b) return;

  if (b.dataset.return) {
    b.disabled = true;
    const { error } = await sb.rpc('process_return', {
      p_equipment_id: Number(b.dataset.id),
      p_note: '',
      p_damaged: false,
    });
    b.disabled = false;
    if (error) alert(errText(error));
    loadEquipment();
    loadPending();
    loadApproved();
    return;
  }

  if (b.dataset.fixed) {
    b.disabled = true;
    // засвар: өмнө нь data-fixed ("true") утгыг id болгон ашиглаж байсан тул ажиллахгүй байв
    const { error } = await sb.from('equipment').update({ status: 'AVAILABLE' }).eq('id', Number(b.dataset.id));
    b.disabled = false;
    if (error) alert(errText(error));
    loadEquipment();
  }
}

async function processReturn(e) {
  e.preventDefault();
  const btn = e.target.querySelector('button[type="submit"]');
  btn.disabled = true;
  btn.textContent = 'Бүртгэж байна...';

  const equipmentId = Number($('#ret-eq').value);
  const note = $('#ret-note').value.trim();
  const damaged = $('#ret-damaged').checked;

  const { error } = await sb.rpc('process_return', {
    p_equipment_id: equipmentId,
    p_note: note,
    p_damaged: damaged,
  });
  btn.disabled = false;
  btn.textContent = 'Буцаалт хүлээн авах';

  if (error) return alert(errText(error));
  alert('Буцаалт бүртгэгдлээ.');
  e.target.reset();
  loadEquipment();
  loadPending();
  loadApproved();
  await loadReturnOptions();
}

// ============================================================
// ХУУДАС: түүх (history.html)
// ============================================================
async function initHistory() {
  const me = await guard();
  if (!me) return;

  const isStaff = ['CUSTODIAN', 'ADMIN'].includes(me.role);

  async function load() {
    let query = sb.from('transactions')
      .select('*, equipment(name), borrower:profiles!borrower_id(full_name)')
      .order('created_at', { ascending: false });
    if (!isStaff) {
      query = query.eq('borrower_id', me.id);
    }

    const { data, error } = await query;
    if (error) return msg($('#msg'), errText(error), false);

    $('#history').innerHTML = (data || []).map((t) => `
      <tr>
        <td>${fmt(t.created_at)}</td>
        <td>${esc(t.equipment?.name)}</td>
        <td>${esc(t.borrower?.full_name)}</td>
        <td>${esc(TYPE_MN[t.type] || t.type)}</td>
        <td>${esc(t.condition_note || '')}</td>
      </tr>`).join('') || '<tr><td colspan="5">Одоогоор түүх байхгүй байна.</td></tr>';
  }

  sb.channel('history')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'transactions' }, load)
    .subscribe();

  await load();
}

// ---------- Хуудсыг эхлүүлэх ----------
const pages = {
  login: initLogin,
  dashboard: initDashboard,
  'my-requests': initMyRequests,
  custodian: initCustodian,
  history: initHistory,
};
if (pages[page]) pages[page]();