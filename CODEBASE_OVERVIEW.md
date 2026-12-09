# CODEBASE OVERVIEW — "Хэн авчваа" (hen-avchwa)

> Purpose: Lab-equipment lending system for students and staff at a Mongolian school.
> Name meaning: "Хэн авчваа" ≈ "Who took it / Who borrowed it" (Mongolian).
> Repo: `/Users/user/Downloads/hen-avchwa` (git branch `main`, last commit `82d804c`)
> Status: Small, single-repo, client + database. No build step, no node_modules, no backend server.

---

## 1. What it does (plain English)

Students and staff can borrow lab equipment from a school equipment room.

| Actor | Can do |
|-------|--------|
| Any visitor | Open the app, log in / sign up with a `@student.edu.mn` school email |
| Borrower (student/staff) | Browse available equipment, search/filter by name/category/status, submit a borrow request (1–7 days), view my requests/notifications, scan a device QR to receive it, cancel pending/approved requests |
| Custodian / Admin | Register new equipment (name, category, serial, status) and auto-generate/print a QR sticker, approve/reject pending borrow requests, scan returned devices via QR, mark equipment repaired, view all equipment |
| Admin only | Manage users/roles (BORROWER / CUSTODIAN / ADMIN), suspend accounts, view dashboard stats |

Core lifecycle: **request → approve → reserve → scan QR to receive (IN_USE) → use → scan QR to return (AVAILABLE or REPAIR) → trust score adjusts.**

## 2. Tech stack

| Layer | Choice | Details |
|-------|--------|---------|
| Frontend | Vanilla HTML/CSS/JS | 5 HTML pages, one shared `js/app.js`, one `css/style.css`. No framework, no bundler. |
| Backend / BaaS | Supabase (PostgreSQL + Auth + Realtime) | Client talks directly to Supabase via `@supabase/supabase-js@2` (UMD CDN). All business logic lives in Postgres functions + RLS policies. |
| Database | Postgres (Supabase) | Schema in `supabase/schema.sql`. Tables: profiles, equipment, equipment_qr, borrow_requests, transactions, notifications + view `public_profiles`. |
| Auth | Supabase Auth (email/password) | Sign-up trigger auto-creates a `profiles` row. Only `@student.edu.mn` can register (DB trigger + client check). |
| QR | html5-qrcode + qrcode-generator (CDN) | Camera scanner for receive/return; QR image generation for new equipment. |
| Realtime | Supabase `postgres_changes` channels | Live refresh of equipment list, pending requests, my requests, notifications. |

## 3. File tree (everything that matters)

```
hen-avchwa/
├── index.html                  # Login / sign-up page (body data-page="login")
├── dashboard.html              # Equipment browser (data-page="dashboard")
├── my-requests.html            # My requests + notifications + QR receive (data-page="my-requests")
├── custodian.html              # Custodian panel: register, approve, return scan, equipment list (data-page="custodian")
├── admin.html                  # Admin panel: stats + users/roles/suspension (data-page="admin")
├── css/style.css               # Single shared stylesheet (CSS variables, cards, badges, dialog, QR scanner box)
├── js/config.js                # Supabase URL + anon key + SCHOOL_EMAIL_DOMAIN (EDIT THIS before deploying)
├── js/app.js                   # ALL shared frontend logic (~510 lines). Page router by data-page.
├── supabase/schema.sql         # Full DB schema: tables, view, triggers, RPC functions, RLS policies
└── SETUP_INSTRUCTIONS.pdf      # Setup guide (not read as text here)
```

`js/app.js` is the central file: it initializes the Supabase client, reads `document.body.dataset.page`, and dispatches to one of `initLogin`, `initDashboard`, `initMyRequests`, `initCustodian`, `initAdmin`.

## 4. Database schema (from `supabase/schema.sql`)

### Tables

| Table | Key columns | Notes |
|-------|-------------|-------|
| `profiles` | id (uuid → auth.users), email, full_name, student_code (unique), role (ADMIN/CUSTODIAN/BORROWER, default BORROWER), trust_score (0–100, default 100), is_suspended, created_at | One row per auth user. Auto-created by `handle_new_user()` trigger on sign-up. |
| `equipment` | id (bigserial), name, category, serial_no (unique), status (AVAILABLE/IN_USE/REPAIR, default AVAILABLE), current_holder (→ profiles.id), due_date, created_at | The device registry. |
| `equipment_qr` | equipment_id (PK → equipment), qr_code (unique) | Separate table so borrowers cannot read QR codes from the public equipment list. Staff-only RLS. |
| `borrow_requests` | id, equipment_id, borrower_id, purpose, days (1–7), status (PENDING/APPROVED/REJECTED/COMPLETED), due_date, created_at | The lending request workflow. |
| `transactions` | id, equipment_id, borrower_id, request_id, type (HANDOVER/RETURN), condition_note, created_at | Append-only history. No client insert/update/delete policies → immutable (NFR-04). |
| `notifications` | id, user_id, message, is_read (default false), created_at | User notifications; clients can only read/mark-read their own. |

### View
- `public_profiles` (id, full_name) — readable by all authenticated users; used to show who holds a device without exposing emails/roles.

### Helper functions
- `my_role()` — returns logged-in user's role, or null if suspended. Used heavily in RLS and RPC security checks.
- `handle_new_user()` — trigger on `auth.users` insert; creates `profiles` row, enforces `@student.edu.mn` email.

### RPC business logic (called from frontend via `sb.rpc(...)`)

| RPC | Caller | What it does |
|-----|--------|--------------|
| `create_borrow_request(equipment_id, purpose, days)` | Borrower | Locks equipment row; if AVAILABLE → creates PENDING request + notifies staff; if not available → auto-REJECTS + notifies borrower. Returns 'PENDING' or 'REJECTED'. |
| `decide_request(request_id, approve)` | Custodian/Admin | Approves or rejects a PENDING request; notifies borrower. |
| `confirm_handover(request_id, qr)` | Borrower | Borrower scans the device's QR. Row-locks equipment; verifies QR matches requested device and status is AVAILABLE; flips equipment to IN_USE, sets current_holder + due_date, marks request COMPLETED, inserts HANDOVER transaction. |
| `process_return(qr, note, damaged)` | Custodian/Admin | Custodian scans return QR. Verifies device is IN_USE; computes late/damaged penalties; adjusts borrower `trust_score` (+5 default, −10 late, −15 damaged); sets status AVAILABLE or REPAIR; clears holder/due_date; inserts RETURN transaction + notification. Returns new status. |
| `send_due_reminders()` | Scheduler only (revoked from public/anon/authenticated) | Inserts 24-hour-due reminders for IN_USE devices. Intended to run on a schedule/cron (see PDF). |

### Row Level Security (RLS)
Enabled on all 6 tables. Summary:
- `profiles`: select own row or staff; update only ADMIN.
- `equipment`: select all authenticated; insert/update only CUSTODIAN/ADMIN.
- `equipment_qr`: staff only (select + insert).
- `borrow_requests`: select own or staff; update only staff.
- `transactions`: read own or staff; no client write policies (immutable history).
- `notifications`: read own; mark own read.
- Anonymous (logged-out) execute is revoked on all 4 RPC functions.

## 5. Page-by-page frontend flow

### `index.html` — Login / sign-up
- Validates email ends with `@student.edu.mn`.
- Login: `sb.auth.signInWithPassword`. On success → dashboard.
- Sign-up: `sb.auth.signUp` with `full_name` + `student_code` in user metadata; the DB trigger creates the profile. If no session (email confirmation required) → tells user to confirm email first.

### `dashboard.html` — Equipment browser (any logged-in user)
- Search by name/category, filter by status (AVAILABLE/RESERVED/IN_USE/REPAIR).
- Shows holder name and due date for IN_USE/RESERVED items.
- "Request" button opens a `<dialog>` → calls `create_borrow_request` RPC.
- Subscribes to `equipment` table changes for live updates.

### `my-requests.html` — My requests + notifications (any logged-in user)
- Lists the user's `borrow_requests` with status, days, due date.
- APPROVED requests show "Scan QR to receive" → `confirm_handover` RPC via camera.
- PENDING/APPROVED show "Cancel request" → `cancel_request` RPC (note: `cancel_request` is referenced in frontend but **not defined** in `schema.sql` — see gaps below).
- Notifications marked read on load. Subscribes to `borrow_requests` + `notifications` changes.

### `custodian.html` — Custodian panel (CUSTODIAN or ADMIN)
- Register equipment → inserts `equipment` + `equipment_qr`, generates QR image (qrcode lib).
- Pending requests: Approve/Reject → `decide_request`.
- Approved/waiting-for-pickup: Cancel reservation → `cancel_request` (same gap).
- All equipment list with QR images; REPAIR items have "Mark repaired" → sets status AVAILABLE.
- "Scan returned device" → `process_return` QR scan with damaged/note prompts.
- Subscribes to `borrow_requests` + `equipment` changes.

### `admin.html` — Admin panel (ADMIN only)
- Stats cards: total equipment, currently borrowed, pending requests, registered users.
- Users table: name, email, student_code, role dropdown (BORROWER/CUSTODIAN/ADMIN), trust_score, suspended checkbox. Changes update `profiles` directly.

## 6. Authentication & authorization model

- **Auth:** Supabase Auth email/password. Session stored in browser (localStorage by default for the UMD client).
- **Roles:** Stored in `profiles.role`. Guard function in `app.js` checks role before rendering each page and removes nav links the user isn't allowed to see (`[data-roles]`).
- **Suspension:** `profiles.is_suspended` → signed out and redirected to login.
- **Client-side route guards:** `guard(allowedRoles)` in `app.js`. Admin page requires `['ADMIN']`; custodian requires `['CUSTODIAN','ADMIN']`; dashboard/requests require any logged-in user.
- **Server-side enforcement:** RLS policies + `my_role()` checks inside every RPC. Even if a client bypasses JS guards, the DB rejects unauthorized writes.

## 7. Configuration (`js/config.js`)

```js
const SUPABASE_URL = 'https://rwoidlbqnlymsmhwyocg.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_l7WZm8P2M_GdhaQwiO2XJA_SRkjrTk1';
const SCHOOL_EMAIL_DOMAIN = '@student.edu.mn';
```
- **⚠️ The anon key is already committed in the repo.** This is safe for Supabase (it's public by design), but if this project moves to production you may want to rotate keys / use env-based config.
- The user must run `supabase/schema.sql` in the Supabase SQL Editor to create the database (tables, triggers, RPCs, RLS).

## 8. Known gaps / inconsistencies worth flagging

1. **`cancel_request` RPC is missing from `schema.sql`.** `app.js` calls `sb.rpc('cancel_request', ...)` in two places (my-requests cancel, custodian cancel reservation), but the SQL file defines `create_borrow_request`, `decide_request`, `confirm_handover`, `process_return`, `send_due_reminders` — no `cancel_request`. This will fail at runtime.
2. **`RESERVED` status:** The dashboard filter and CSS badges reference `RESERVED`, but the `equipment.status` CHECK constraint only allows `AVAILABLE`, `IN_USE`, `REPAIR`. `RESERVED` never gets written to `equipment.status` — reservation state lives only in `borrow_requests.status = 'APPROVED'`. This is a naming mismatch, not necessarily a bug.
3. **`send_due_reminders()`** is revoked from all roles and meant for a scheduler/cron; no client calls it. Fine if you set up Supabase cron/pg_cron separately.
4. **Security:** The Supabase anon key is committed to git. Acceptable for Supabase client-side, but rotate before production if this repo is public.
5. **No build/test tooling:** No `package.json`, no test runner, no linting, no CI. Manual testing only.
6. **QR codes:** `equipment_qr` is a separate table precisely to hide QR codes from borrowers — good security pattern, but the custodian page renders QR images client-side from `equipment_qr`, which RLS allows for staff.

## 9. Suggested directions (if you ask another AI "what should I build next?")

Good candidates, in rough order:

- **Fix the `cancel_request` gap:** add the RPC to `schema.sql` (and revoke from `anon`), matching the existing `decide_request` style (staff-only, row locks, notifications).
- **Add equipment return deadline enforcement:** auto-expire reservations after 24h pickup deadline (the code references `expire_reservations()` in a comment but it's not in the schema).
- **Add Supabase cron / pg_cron** for `send_due_reminders()` and reservation expiry.
- **Add equipment edit/delete** for custodians (currently only register + mark repaired).
- **Add request history / transaction log view** for borrowers and staff.
- **Add email confirmation handling / password reset UI** (Supabase Auth handles this server-side, but the UI just says "check your email").
- **Move config out of the repo** (env vars / `.env`) if you make the repo public.
- **Add tests** (e.g., Playwright or vitest) since there is currently no automated testing.
- **Polish:** mobile QR scanner permissions, loading states, empty states, accessibility.

## 10. How to run / deploy

1. Create a Supabase project.
2. Run the entire `supabase/schema.sql` in the SQL Editor.
3. Copy Project URL + `anon` (public) key into `js/config.js`.
4. Open any `.html` file directly in a browser (or serve with `python3 -m http.server`, `vite`, etc. — no build needed).
5. Sign up with a `@student.edu.mn` email; a `profiles` row is auto-created as `BORROWER`. Manually promote a user to `CUSTODIAN`/`ADMIN` in the `profiles` table (or via the admin page once an ADMIN exists).

---

*This overview was generated by reading all source files in the repo on 2026-12-09. It reflects the current state of `main`.*
