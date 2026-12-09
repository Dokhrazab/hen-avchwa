// ============================================================
// Хэн авчваа: shared logic for every page.
// Each page sets <body data-page="..."> and this file runs the matching init function.
// ============================================================

const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
const page = document.body.dataset.page;

// ---------- Helpers ----------
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (d) => (d ? new Date(d).toLocaleString() : '—');
const errText = (e) => e?.message || 'Something went wrong';

const msg = (el, text, ok = true) => {
  el.textContent = text;
  el.className = 'msg ' + (ok ? 'ok' : 'err');
};

// ---------- Auth & roles ----------
async function getProfile() {
  const { data: { user }, error: userErr } = await sb.auth.getUser();
  if (userErr || !user) {
    alert('AUTH ERROR: ' + (userErr?.message || 'No user session'));
    return null;
  }
  const { data, error } = await sb.from('profiles')
    .select('*')
    .eq('id', user.id)
    .maybeSingle();
  if (error) {
    alert('PROFILE ERROR: ' + error.message + ' | code: ' + error.code);
    return null;
  }
  if (!data) {
    alert('NO PROFILE ROW for user id: ' + user.id + ' email: ' + user.email);
    return null;
  }
  return data;
}

// Blocks access to a page. Pass an array of allowed roles, or nothing for any logged-in user.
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
    alert('You do not have access to this page.');
    location.href = 'dashboard.html';
    return null;
  }
  if ($('#who')) $('#who').textContent = `${p.full_name} · ${p.role}`;
  // Hide nav links the user is not allowed to see
  document.querySelectorAll('[data-roles]').forEach((el) => {
    if (!el.dataset.roles.split(',').includes(p.role)) el.remove();
  });
  return p;
}

async function logout() {
  await sb.auth.signOut();
  location.href = 'index.html';
}
window.logout = logout;

// ============================================================
// PAGE: login (index.html)
// Demo auth: username (any text) + any password.
// email = sanitized username + "@demo.local", password = DEMO_PASSWORD constant.
// ============================================================
async function initLogin() {
  const { data: { user } } = await sb.auth.getUser();
  if (user) {
    const { data } = await sb.from('profiles').select('id').eq('id', user.id).maybeSingle();
    if (data) return (location.href = 'dashboard.html');
  }

  $('#auth-form').onsubmit = async (e) => {
    e.preventDefault();
    const username = $('#username').value.trim();
    const msgEl = $('#msg');

    if (!username) {
      return msg(msgEl, 'Please enter a username.', false);
    }

    // Sanitize username into a safe local-part for the email
    const local = username.toLowerCase().replace(/[^a-z0-9-]/g, '');
    if (!local) {
      return msg(msgEl, 'Username must contain letters, digits, or dashes.', false);
    }
    const email = local + '@demo.local';

    // Try signing in first; if the user doesn't exist, create them then sign in.
    let { error } = await sb.auth.signInWithPassword({ email, password: DEMO_PASSWORD });

    if (error && error.message.includes('Invalid login')) {
      const { error: signUpError } = await sb.auth.signUp({
        email,
        password: DEMO_PASSWORD,
        options: { data: { full_name: username } },
      });
      if (signUpError) return msg(msgEl, signUpError.message, false);
      // Try sign in again after sign up
      const retry = await sb.auth.signInWithPassword({ email, password: DEMO_PASSWORD });
      if (retry.error) return msg(msgEl, retry.error.message, false);
    } else if (error) {
      return msg(msgEl, error.message, false);
    }

    return (location.href = 'dashboard.html');
  };
}

// ============================================================
// PAGE: equipment browser (dashboard.html)  FR-04, FR-05
// ============================================================
async function initDashboard() {
  if (!(await guard())) return;

  const search = $('#search');
  const filter = $('#filter');
  search.oninput = load;
  filter.onchange = load;

  // Clicking "Request" opens the request dialog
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
    submitBtn.textContent = 'Sending...';

    const { data, error } = await sb.rpc('create_borrow_request', {
      p_equipment_id: Number($('#req-form').dataset.eq),
      p_purpose: $('#req-purpose').value.trim(),
      p_days: Number($('#req-days').value),
    });
    $('#req-dialog').close();
    submitBtn.disabled = false;
    submitBtn.textContent = 'Send request';
    if (error) return alert(errText(error));
    $('#req-purpose').value = '';
    alert(data === 'PENDING'
      ? 'Request sent! Track it under "My requests".'
      : 'Sorry, this item is not available. The request was automatically rejected.');
    load();
  };

  // Live updates when equipment status changes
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

    // Show who currently holds each device
    const holderIds = [...new Set(data.map((e) => e.current_holder).filter(Boolean))];
    const names = {};
    if (holderIds.length) {
      const { data: people } = await sb.from('public_profiles').select('id, full_name').in('id', holderIds);
      (people || []).forEach((p) => (names[p.id] = p.full_name));
    }

    $('#list').innerHTML = data.length ? data.map((e) => `
      <article class="card">
        <h3>${esc(e.name)}</h3>
        <p class="muted">${esc(e.category)} · SN ${esc(e.serial_no)}</p>
        <span class="badge ${e.status.toLowerCase()}">${esc(e.status)}</span>
        ${e.status === 'IN_USE'
          ? `<p>With ${esc(names[e.current_holder] || 'someone')} · due ${fmt(e.due_date)}</p>` : ''}
        ${e.status === 'AVAILABLE'
          ? `<p><button class="req-btn" data-id="${e.id}" data-name="${esc(e.name)}">Request</button></p>` : ''}
        ${e.status === 'REPAIR'
          ? `<p class="muted">Under repair — not available for request.</p>` : ''}
      </article>`).join('') : '<p>No equipment found.</p>';
  }
}

// ============================================================
// PAGE: my requests (my-requests.html)
// ============================================================
async function initMyRequests() {
  const me = await guard();
  if (!me) return;

  async function loadRequests() {
    const { data } = await sb.from('borrow_requests')
      .select('*, equipment(name)')
      .eq('borrower_id', me.id)
      .order('created_at', { ascending: false });

    $('#requests').innerHTML = (data || []).map((r) => `
      <article class="card">
        <h3>${esc(r.equipment?.name)}</h3>
        <p class="muted">${esc(r.purpose)} · ${r.days} day(s) · requested ${fmt(r.created_at)}</p>
        <span class="badge ${r.status.toLowerCase()}">${r.status}</span>
        ${r.due_date ? `<p>Return by ${fmt(r.due_date)}</p>` : ''}
      </article>`).join('') || '<p>No requests yet.</p>';
  }

  sb.channel('my-requests')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'borrow_requests' }, loadRequests)
    .subscribe();

  await loadRequests();
}

// ============================================================
// PAGE: custodian panel (custodian.html)
// ============================================================
async function initCustodian() {
  const me = await guard(['CUSTODIAN']);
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
  btn.textContent = 'Registering...';

  const { data: eq, error } = await sb.from('equipment').insert({
    name: $('#eq-name').value.trim(),
    category: $('#eq-category').value.trim(),
    serial_no: $('#eq-serial').value.trim(),
    status: $('#eq-status').value,
  }).select().single();
  btn.disabled = false;
  btn.textContent = 'Register';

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
      <p>${esc(r.borrower?.full_name)} · Purpose: ${esc(r.purpose)} · ${r.days} day(s)</p>
      <button data-id="${r.id}" data-approve="true">Approve</button>
      <button class="danger" data-id="${r.id}" data-approve="false">Reject</button>
    </article>`).join('') : '<p>No pending requests.</p>';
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

// Approved requests: custodian hands over the device (no QR).
async function loadApproved() {
  const { data, error } = await sb.from('borrow_requests')
    .select('*, equipment(name), borrower:profiles!borrower_id(full_name)')
    .eq('status', 'APPROVED')
    .order('approved_at');
  if (error) return alert(errText(error));

  $('#approved').innerHTML = data.length ? data.map((r) => `
    <article class="card">
      <h3>${esc(r.equipment?.name)}</h3>
      <p>Approved for ${esc(r.borrower?.full_name)} · ${r.days} day(s)</p>
      <button data-id="${r.id}" data-handover="true">Гардуулах (Hand over)</button>
    </article>`).join('') : '<p>Nothing waiting for handover.</p>';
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
    `<option value="${e.id}">${esc(e.name)} · SN ${esc(e.serial_no)}</option>`
  ).join('') || '<option value="">No devices checked out</option>';
}

async function loadEquipment() {
  const { data } = await sb.from('equipment')
    .select('*')
    .order('created_at', { ascending: false });

  $('#equipment').innerHTML = (data || []).map((e) => {
    let actions = '';
    if (e.status === 'IN_USE') {
      actions = `<button data-id="${e.id}" data-return="true">Хүлээн авах (Receive return)</button>`;
    } else if (e.status === 'REPAIR') {
      actions = `<button data-id="${e.id}" data-fixed="true">Mark repaired</button>`;
    }
    return `
      <article class="card">
        <h3>${esc(e.name)}</h3>
        <p class="muted">${esc(e.category)} · SN ${esc(e.serial_no)}</p>
        <span class="badge ${e.status.toLowerCase()}">${esc(e.status)}</span>
        ${e.status === 'IN_USE' ? `<p>With holder · due ${fmt(e.due_date)}</p>` : ''}
        ${actions ? `<p>${actions}</p>` : ''}
      </article>`;
  }).join('') || '<p>No equipment registered yet.</p>';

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
    const { error } = await sb.from('equipment').update({ status: 'AVAILABLE' }).eq('id', b.dataset.fixed);
    b.disabled = false;
    if (error) alert(errText(error));
    loadEquipment();
  }
}

async function processReturn(e) {
  e.preventDefault();
  const btn = e.target.querySelector('button[type="submit"]');
  btn.disabled = true;
  btn.textContent = 'Recording...';

  const equipmentId = Number($('#ret-eq').value);
  const note = $('#ret-note').value.trim();
  const damaged = $('#ret-damaged').checked;

  const { error } = await sb.rpc('process_return', {
    p_equipment_id: equipmentId,
    p_note: note,
    p_damaged: damaged,
  });
  btn.disabled = false;
  btn.textContent = 'Receive return';

  if (error) return alert(errText(error));
  alert('Return recorded.');
  e.target.reset();
  loadEquipment();
  loadPending();
  loadApproved();
  await loadReturnOptions();
}

// ============================================================
// PAGE: history (history.html)
// ============================================================
async function initHistory() {
  const me = await guard();
  if (!me) return;

  const isStaff = me.role === 'CUSTODIAN';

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
        <td>${esc(t.type)}</td>
        <td>${esc(t.condition_note || '')}</td>
      </tr>`).join('') || '<tr><td colspan="5">No transactions yet.</td></tr>';
  }

  sb.channel('history')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'transactions' }, load)
    .subscribe();

  await load();
}

// ---------- Start the page ----------
const pages = {
  login: initLogin,
  dashboard: initDashboard,
  'my-requests': initMyRequests,
  custodian: initCustodian,
  history: initHistory,
};
if (pages[page]) pages[page]();