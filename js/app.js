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
// An approved device is held for 24 hours. Keep this in sync with expire_reservations() in the database.
const pickupDeadline = (approvedAt) => new Date(new Date(approvedAt).getTime() + 24 * 60 * 60 * 1000);
const msg = (el, text, ok = true) => {
  el.textContent = text;
  el.className = 'msg ' + (ok ? 'ok' : 'err');
};

// ---------- Auth & roles ----------
const accessMessages = {
  'sign-in': 'Please log in to continue.',
  session: 'We couldn’t verify your session. Please try again.',
  'profile-unavailable': 'We couldn’t load your account profile. Please try again or contact an administrator.',
  'profile-missing': 'Your account is missing a profile. Contact an administrator for help.',
  suspended: 'Your account is suspended. Contact an administrator for help.',
};

async function getAccess() {
  try {
    const { data, error } = await sb.auth.getUser();
    if (error?.name === 'AuthSessionMissingError') return { reason: 'sign-in' };
    if (error) return { reason: 'session' };
    if (!data?.user) return { reason: 'sign-in' };

    const { data: profile, error: profileError } = await sb.from('profiles')
      .select('*').eq('id', data.user.id).maybeSingle();
    if (profileError) return { reason: 'profile-unavailable' };
    if (!profile) return { reason: 'profile-missing' };
    if (profile.is_suspended) {
      await sb.auth.signOut().catch(() => {});
      return { reason: 'suspended' };
    }
    return { profile };
  } catch {
    return { reason: 'session' };
  }
}

// Blocks access to a page. Pass an array of allowed roles, or nothing for any logged-in user.
async function guard(allowedRoles) {
  const { profile, reason } = await getAccess();
  if (!profile) {
    location.replace(`index.html?access=${reason}`);
    return null;
  }
  if (allowedRoles && !allowedRoles.includes(profile.role)) {
    alert('You do not have access to this page.');
    location.replace('dashboard.html');
    return null;
  }
  if ($('#who')) $('#who').textContent = `${profile.full_name} · ${profile.role}`;
  // Hide nav links the user is not allowed to see
  document.querySelectorAll('[data-roles]').forEach((el) => {
    if (!el.dataset.roles.split(',').includes(profile.role)) el.remove();
  });
  return profile;
}

async function logout() {
  await sb.auth.signOut();
  location.href = 'index.html';
}
window.logout = logout;

// ---------- QR scanning (uses the phone or laptop camera) ----------
let scanner = null;

async function scanQR(onCode) {
  $('#scanner').hidden = false;
  scanner = new Html5Qrcode('reader');
  try {
    await scanner.start(
      { facingMode: 'environment' },
      { fps: 10, qrbox: 220 },
      async (text) => {
        await stopScanner();
        onCode(text);
      }
    );
  } catch (e) {
    await stopScanner();
    alert('Camera unavailable: ' + errText(e));
  }
}

async function stopScanner() {
  if (scanner) {
    try { await scanner.stop(); await scanner.clear(); } catch (e) { /* already stopped */ }
    scanner = null;
  }
  const box = $('#scanner');
  if (box) box.hidden = true;
}
window.stopScanner = stopScanner;

// ============================================================
// PAGE: login (index.html)
// ============================================================
async function initLogin() {
  const submit = $('#submit');
  let mode = 'login';
  $('#toggle').onclick = () => {
    mode = mode === 'login' ? 'signup' : 'login';
    document.querySelectorAll('.signup-only').forEach((el) => (el.hidden = mode === 'login'));
    submit.textContent = mode === 'login' ? 'Log in' : 'Create account';
    $('#toggle').textContent = mode === 'login' ? 'No account? Sign up' : 'Have an account? Log in';
  };

  $('#auth-form').onsubmit = async (e) => {
    e.preventDefault();
    if (submit.disabled) return;
    const email = $('#email').value.trim().toLowerCase();
    const password = $('#password').value;

    if (!email.endsWith(SCHOOL_EMAIL_DOMAIN)) {
      return msg($('#msg'), `Please use your school email (${SCHOOL_EMAIL_DOMAIN}).`, false);
    }

    submit.disabled = true;
    try {
      if (mode === 'login') {
        const { error } = await sb.auth.signInWithPassword({ email, password });
        if (error) return msg($('#msg'), error.message, false);
        await continueToDashboard(true);
        return;
      }

      const { data, error } = await sb.auth.signUp({
        email,
        password,
        options: {
          data: {
            full_name: $('#full_name').value.trim(),
            student_code: $('#student_code').value.trim(),
          },
        },
      });
      if (error) return msg($('#msg'), error.message, false);
      if (data.session) {
        await continueToDashboard(true);
        return;
      }
      msg($('#msg'), 'Account created. Check your email to confirm, then log in.');
    } catch {
      msg($('#msg'), 'Couldn’t complete the request. Please try again.', false);
    } finally {
      submit.disabled = false;
    }
  };

  const redirectReason = new URLSearchParams(location.search).get('access');
  if (Object.hasOwn(accessMessages, redirectReason)) {
    msg($('#msg'), accessMessages[redirectReason], false);
    return;
  }

  submit.disabled = true;
  try {
    await continueToDashboard(false);
  } finally {
    submit.disabled = false;
  }

  async function continueToDashboard(showSignInMessage) {
    const { profile, reason } = await getAccess();
    if (profile) {
      location.replace('dashboard.html');
    } else if (showSignInMessage || reason !== 'sign-in') {
      msg($('#msg'), accessMessages[reason], false);
    }
  }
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
    e.preventDefault();
    const { data, error } = await sb.rpc('create_borrow_request', {
      p_equipment_id: Number($('#req-form').dataset.eq),
      p_purpose: $('#req-purpose').value.trim(),
      p_days: Number($('#req-days').value),
    });
    $('#req-dialog').close();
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

    // Show who currently holds each device (FR-04)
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
        ${e.status === 'RESERVED'
          ? `<p>Reserved for ${esc(names[e.current_holder] || 'someone')} · waiting for pickup</p>` : ''}
        ${e.status === 'AVAILABLE'
          ? `<p><button class="req-btn" data-id="${e.id}" data-name="${esc(e.name)}">Request</button></p>` : ''}
      </article>`).join('') : '<p>No equipment found.</p>';
  }
}

// ============================================================
// PAGE: my requests & notifications (my-requests.html)  FR-05, FR-08, NFR-08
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
        ${r.status === 'APPROVED' && r.approved_at
          ? `<p>Reserved for you. Pick it up before ${fmt(pickupDeadline(r.approved_at))}.</p>` : ''}
        ${r.status === 'APPROVED'
          ? `<p><button class="receive-btn" data-id="${r.id}">Scan QR to receive</button></p>` : ''}
        ${r.status === 'PENDING' || r.status === 'APPROVED'
          ? `<p><button class="danger cancel-btn" data-id="${r.id}">Cancel request</button></p>` : ''}
      </article>`).join('') || '<p>No requests yet.</p>';
  }

  async function loadNotes() {
    const { data } = await sb.from('notifications').select('*')
      .eq('user_id', me.id).order('created_at', { ascending: false }).limit(20);
    $('#notes').innerHTML = (data || []).map((n) =>
      `<li class="${n.is_read ? '' : 'unread'}">${esc(n.message)} <small>${fmt(n.created_at)}</small></li>`
    ).join('') || '<li>No notifications.</li>';
    await sb.from('notifications').update({ is_read: true })
      .eq('user_id', me.id).eq('is_read', false);
  }

  $('#requests').onclick = async (ev) => {
    const c = ev.target.closest('.cancel-btn');
    if (c) {
      if (!confirm('Cancel this request?')) return;
      const { error } = await sb.rpc('cancel_request', { p_request_id: Number(c.dataset.id) });
      if (error) alert(errText(error));
      return loadRequests();
    }
    const b = ev.target.closest('.receive-btn');
    if (!b) return;
    scanQR(async (code) => {
      const { error } = await sb.rpc('confirm_handover', {
        p_request_id: Number(b.dataset.id),
        p_qr: code,
      });
      alert(error ? errText(error) : 'Device received! Please return it by the due date.');
      loadRequests();
    });
  };

  sb.channel('my-requests')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'borrow_requests' }, loadRequests)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'notifications' }, loadNotes)
    .subscribe();

  await loadRequests();
  await loadNotes();
}

// ============================================================
// PAGE: custodian panel (custodian.html)  FR-03, FR-07, FR-10
// ============================================================
async function initCustodian() {
  const me = await guard(['CUSTODIAN', 'ADMIN']);
  if (!me) return;

  $('#reg-form').onsubmit = registerEquipment;
  $('#pending').onclick = onDecision;
  $('#approved').onclick = onCancelReservation;
  $('#equipment').onclick = onMarkRepaired;
  $('#scan-return').onclick = scanReturn;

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
}

async function registerEquipment(e) {
  e.preventDefault();
  const { data: eq, error } = await sb.from('equipment').insert({
    name: $('#eq-name').value.trim(),
    category: $('#eq-category').value.trim(),
    serial_no: $('#eq-serial').value.trim(),
    status: $('#eq-status').value,
  }).select().single();
  if (error) return alert(errText(error));

  const code = 'HA-' + crypto.randomUUID();
  const { error: qrErr } = await sb.from('equipment_qr').insert({ equipment_id: eq.id, qr_code: code });
  if (qrErr) return alert(errText(qrErr));

  const qr = qrcode(0, 'M');
  qr.addData(code);
  qr.make();
  $('#qr-out').innerHTML = `<h3>QR for ${esc(eq.name)}</h3>${qr.createImgTag(5)}
    <p class="muted">Print this and stick it on the device.</p>`;
  e.target.reset();
  loadEquipment();
}

async function loadPending() {
  const { data, error } = await sb.from('borrow_requests')
    .select('*, equipment(name), borrower:profiles!borrower_id(full_name, trust_score)')
    .eq('status', 'PENDING')
    .order('created_at');
  if (error) return alert(errText(error));

  $('#pending').innerHTML = data.length ? data.map((r) => `
    <article class="card">
      <h3>${esc(r.equipment?.name)}</h3>
      <p>${esc(r.borrower?.full_name)} · trust score <b>${r.borrower?.trust_score}</b>/100</p>
      <p class="muted">Purpose: ${esc(r.purpose)} · ${r.days} day(s)</p>
      <button data-id="${r.id}" data-approve="true">Approve</button>
      <button class="danger" data-id="${r.id}" data-approve="false">Reject</button>
    </article>`).join('') : '<p>No pending requests.</p>';
}

async function onDecision(ev) {
  const b = ev.target.closest('button[data-id]');
  if (!b) return;
  const { error } = await sb.rpc('decide_request', {
    p_request_id: Number(b.dataset.id),
    p_approve: b.dataset.approve === 'true',
  });
  if (error) alert(errText(error));
  loadPending();
  loadApproved();
  loadEquipment();
}

// Approved requests: the device is RESERVED and waiting for the borrower to scan its QR code.
async function loadApproved() {
  const { data, error } = await sb.from('borrow_requests')
    .select('*, equipment(name), borrower:profiles!borrower_id(full_name)')
    .eq('status', 'APPROVED')
    .order('approved_at');
  if (error) return alert(errText(error));

  $('#approved').innerHTML = data.length ? data.map((r) => `
    <article class="card">
      <h3>${esc(r.equipment?.name)}</h3>
      <p>Reserved for ${esc(r.borrower?.full_name)}</p>
      <p class="muted">${r.approved_at ? `Pick up before ${fmt(pickupDeadline(r.approved_at))}` : ''}</p>
      <button class="danger" data-cancel="${r.id}">Cancel reservation</button>
    </article>`).join('') : '<p>Nothing is waiting for pickup.</p>';
}

async function onCancelReservation(ev) {
  const b = ev.target.closest('button[data-cancel]');
  if (!b) return;
  if (!confirm('Cancel this reservation and release the device?')) return;
  const { error } = await sb.rpc('cancel_request', { p_request_id: Number(b.dataset.cancel) });
  if (error) alert(errText(error));
  loadApproved();
  loadEquipment();
}

async function loadEquipment() {
  const { data } = await sb.from('equipment')
    .select('*, equipment_qr(qr_code)')
    .order('created_at', { ascending: false });

  $('#equipment').innerHTML = (data || []).map((e) => {
    const row = Array.isArray(e.equipment_qr) ? e.equipment_qr[0] : e.equipment_qr;
    let qrImg = '';
    if (row?.qr_code) {
      const q = qrcode(0, 'M');
      q.addData(row.qr_code);
      q.make();
      qrImg = q.createImgTag(3);
    }
    return `
      <article class="card">
        <h3>${esc(e.name)}</h3>
        <p class="muted">${esc(e.category)} · SN ${esc(e.serial_no)}</p>
        <span class="badge ${e.status.toLowerCase()}">${esc(e.status)}</span>
        ${e.status === 'REPAIR' ? `<p><button data-fixed="${e.id}">Mark repaired</button></p>` : ''}
        <div class="qr">${qrImg}</div>
      </article>`;
  }).join('') || '<p>No equipment registered yet.</p>';
}

async function onMarkRepaired(ev) {
  const b = ev.target.closest('[data-fixed]');
  if (!b) return;
  const { error } = await sb.from('equipment').update({ status: 'AVAILABLE' }).eq('id', b.dataset.fixed);
  if (error) alert(errText(error));
}

function scanReturn() {
  scanQR(async (code) => {
    const damaged = confirm('Is the device damaged or missing accessories?\nOK = yes, Cancel = no');
    const note = prompt('Condition note (optional):') || '';
    const { data, error } = await sb.rpc('process_return', {
      p_qr: code,
      p_note: note,
      p_damaged: damaged,
    });
    alert(error ? errText(error) : `Return recorded. New device status: ${data}`);
    loadEquipment();
    loadPending();
  });
}

// ============================================================
// PAGE: admin (admin.html)  FR-02, FR-14
// ============================================================
async function initAdmin() {
  if (!(await guard(['ADMIN']))) return;

  const count = async (builder) => {
    const { count } = await builder;
    return count ?? 0;
  };
  const [total, inUse, pending, users] = await Promise.all([
    count(sb.from('equipment').select('*', { count: 'exact', head: true })),
    count(sb.from('equipment').select('*', { count: 'exact', head: true }).eq('status', 'IN_USE')),
    count(sb.from('borrow_requests').select('*', { count: 'exact', head: true }).eq('status', 'PENDING')),
    count(sb.from('profiles').select('*', { count: 'exact', head: true })),
  ]);
  $('#stats').innerHTML = `
    <div class="stat">${total}<span>Equipment items</span></div>
    <div class="stat">${inUse}<span>Currently borrowed</span></div>
    <div class="stat">${pending}<span>Pending requests</span></div>
    <div class="stat">${users}<span>Registered users</span></div>`;

  async function loadUsers() {
    const { data } = await sb.from('profiles').select('*').order('full_name');
    $('#users').innerHTML = (data || []).map((p) => `
      <tr data-id="${p.id}">
        <td>${esc(p.full_name)}<br><small>${esc(p.email)}</small></td>
        <td>${esc(p.student_code || '—')}</td>
        <td>
          <select class="role">
            ${['BORROWER', 'CUSTODIAN', 'ADMIN'].map((r) =>
              `<option ${r === p.role ? 'selected' : ''}>${r}</option>`).join('')}
          </select>
        </td>
        <td>${p.trust_score}</td>
        <td><label><input type="checkbox" class="susp" ${p.is_suspended ? 'checked' : ''}> suspended</label></td>
      </tr>`).join('');
  }

  $('#users').onchange = async (ev) => {
    const row = ev.target.closest('tr');
    if (!row) return;
    const { error } = await sb.from('profiles').update({
      role: row.querySelector('.role').value,
      is_suspended: row.querySelector('.susp').checked,
    }).eq('id', row.dataset.id);
    if (error) alert(errText(error));
    loadUsers();
  };

  await loadUsers();
}

// ---------- Start the page ----------
const pages = {
  login: initLogin,
  dashboard: initDashboard,
  'my-requests': initMyRequests,
  custodian: initCustodian,
  admin: initAdmin,
};
if (pages[page]) pages[page]();
