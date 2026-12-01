/* ============================================================
   whybit. — worker/index.js
   Static site + a tiny pre-order API.
   Every request that isn't /api/* is handed straight to the
   static assets, exactly as before.

   API
     GET  /api/preorder/status   → { open, kits }
     POST /api/preorder          → reserve (no stock limit — every order is reserved)
     GET  /api/preorder/export   → CSV of every reservation
                                   (header  Authorization: Bearer <ADMIN_KEY>)

   Bindings (wrangler.jsonc): DB (D1), ASSETS.  Secret: ADMIN_KEY.
   If DB isn't bound yet, the API answers { open:false } and the
   form on /preorder/ says "reservations open soon".
   ============================================================ */

// ---- what can be pre-ordered -------------------------------------------------
// price: rupees incl. everything you quote, or null = "price announced soon".
// The /preorder/ page reads names and prices from here, so this is the only
// place to change them.
// Connect isn't sold on its own — it's an add-on to the rover (the bundle).
const KITS = {
  'lun-e-rc-kit':     { name: 'lun-e rc',           price: 5555 },
  'lun-e-rc-connect': { name: 'lun-e rc + connect', price: 6666 },
};
const MAX_QTY = 2;
const kitList = () => Object.entries(KITS).map(([id, k]) => ({ id, name: k.name, price: k.price }));

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---- tell Harshith about every new pre-order ----------------------------------
// Two ways, use either or both — whichever is set up is used, the other is skipped:
//   email:    "send_email" binding NOTIFY in wrangler.jsonc (Cloudflare Email Service)
//   telegram: secrets TELEGRAM_TOKEN + TELEGRAM_CHAT_ID (a message on your phone)
// If neither is set up, nothing happens. A failed notification never breaks the order.
const NOTIFY_FROM = 'preorders@whybit.in';
const NOTIFY_TO = 'harshith@whybit.in';

async function notify(env, f, totals) {
  const k = KITS[f.kit];
  const price = typeof k.price === 'number' ? ` · ₹${(k.price * f.qty).toLocaleString('en-IN')}` : '';
  const subject = `new pre-order: ${k.name} × ${f.qty} — ${f.name} (${f.city})`;
  const text = [
    `${k.name} × ${f.qty}${price}`,
    '',
    `name:    ${f.name}`,
    `email:   ${f.email}`,
    `phone:   ${f.phone}`,
    `city:    ${f.city} ${f.pincode}`,
    f.notes ? `notes:   ${f.notes}` : null,
    '',
    totals ? `so far: ${totals.orders} pre-orders, ${totals.units} units` : null,
    'all of them: npx wrangler d1 execute whybit-preorders --remote --command "SELECT * FROM preorders"',
  ].filter((l) => l !== null).join('\n');

  const jobs = [];
  if (env.NOTIFY) {
    jobs.push(env.NOTIFY.send({ from: { email: NOTIFY_FROM, name: 'whybit pre-orders' }, to: NOTIFY_TO, replyTo: f.email, subject, text }));
  }
  if (env.TELEGRAM_TOKEN && env.TELEGRAM_CHAT_ID) {
    jobs.push(fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: subject + '\n\n' + text, disable_web_page_preview: true }),
    }).then((r) => { if (!r.ok) throw new Error('telegram ' + r.status); }));
  }
  const results = await Promise.allSettled(jobs);
  for (const r of results) if (r.status === 'rejected') console.error('pre-order notification failed:', r.reason && (r.reason.code || r.reason.message || r.reason));
}

const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

async function status(env) {
  return json({ open: !!env.DB, kits: kitList() });
}

async function reserve(request, env, ctx) {
  if (!env.DB) return json({ ok: false, error: 'reservations open soon' }, 503);
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'send the form as json' }, 400); }

  // honeypot: real people never fill the hidden "company" field
  if (clean(body.company, 100)) return json({ ok: true, status: 'reserved' });

  const f = {
    name: clean(body.name, 80),
    email: clean(body.email, 120).toLowerCase(),
    phone: clean(body.phone, 20),
    city: clean(body.city, 60),
    pincode: clean(body.pincode, 6),
    kit: clean(body.kit, 40) || 'lun-e-rc-kit',
    qty: Math.round(Number(body.qty) || 1),
    notes: clean(body.notes, 500),
  };
  const errors = {};
  if (f.name.length < 2) errors.name = 'add your name';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(f.email)) errors.email = 'that email doesn\'t look right';
  if (!/^\+?[0-9 ]{10,15}$/.test(f.phone)) errors.phone = 'a 10-digit phone number, please';
  if (f.city.length < 2) errors.city = 'add your city';
  if (!/^[1-9][0-9]{5}$/.test(f.pincode)) errors.pincode = 'a 6-digit pin code';
  if (!Object.prototype.hasOwnProperty.call(KITS, f.kit)) errors.kit = 'pick what you want';
  if (f.qty < 1 || f.qty > MAX_QTY) errors.qty = `1 or ${MAX_QTY}`;
  if (Object.keys(errors).length) return json({ ok: false, error: 'check the highlighted fields', fields: errors }, 422);

  const ipHash = await sha256((request.headers.get('cf-connecting-ip') || '') + (env.ADMIN_KEY || 'whybit'));
  const recent = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM preorders WHERE ip_hash = ? AND created_at > datetime('now','-1 hour')"
  ).bind(ipHash).first();
  if (recent && Number(recent.n) >= 5) return json({ ok: false, error: 'too many tries — give it an hour' }, 429);

  const existing = await env.DB.prepare('SELECT id, status FROM preorders WHERE email = ?').bind(f.email).first();
  if (existing) return json({ ok: true, already: true, status: existing.status });

  const st = 'reserved';
  await env.DB.prepare(
    'INSERT INTO preorders (name,email,phone,city,pincode,kit,qty,notes,status,ip_hash) VALUES (?,?,?,?,?,?,?,?,?,?)'
  ).bind(f.name, f.email, f.phone, f.city, f.pincode, f.kit, f.qty, f.notes, st, ipHash).run();

  // notify in the background — the visitor gets their answer straight away
  ctx.waitUntil((async () => {
    let totals = null;
    try {
      totals = await env.DB.prepare("SELECT COUNT(*) AS orders, COALESCE(SUM(qty),0) AS units FROM preorders WHERE status != 'cancelled'").first();
    } catch (e) { /* the count is only a nice-to-have */ }
    await notify(env, f, totals);
  })());

  return json({ ok: true, status: st });
}

async function exportCsv(request, env) {
  const auth = request.headers.get('authorization') || '';
  if (!env.ADMIN_KEY || auth !== `Bearer ${env.ADMIN_KEY}`) return json({ error: 'not allowed' }, 401);
  if (!env.DB) return json({ error: 'database not bound' }, 503);
  const { results } = await env.DB.prepare(
    'SELECT id,created_at,name,email,phone,city,pincode,kit,qty,status,notes FROM preorders ORDER BY id'
  ).all();
  const cols = ['id', 'created_at', 'name', 'email', 'phone', 'city', 'pincode', 'kit', 'qty', 'status', 'notes'];
  // quote every cell; neutralise leading = + - @ so a spreadsheet never runs a submitted value as a formula
  const esc = (v) => { let t = String(v ?? ''); if (/^[=+\-@]/.test(t)) t = "'" + t; return `"${t.replace(/"/g, '""')}"`; };
  const csv = [cols.join(','), ...results.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
  return new Response(csv, {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="whybit-preorders.csv"', 'cache-control': 'no-store' },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        if (url.pathname === '/api/preorder/status' && request.method === 'GET') return await status(env);
        if (url.pathname === '/api/preorder' && request.method === 'POST') return await reserve(request, env, ctx);
        if (url.pathname === '/api/preorder/export' && request.method === 'GET') return await exportCsv(request, env);
        return json({ error: 'not found' }, 404);
      } catch (e) {
        return json({ ok: false, error: 'something broke on our side — try again in a minute' }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
