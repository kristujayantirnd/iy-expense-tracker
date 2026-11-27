// Invoice submission reminders: employees who haven't submitted this month's salary invoice, or have an invoice
// returned to them (rejected) that is still waiting to be fixed, get an email on the first reminder day (25th) and a
// follow-up on the follow-up days (29th, 30th; the last day of a shorter month). Settings, Reminders configures it.
import { fill } from './_mailqueue.js';

const KEY = 'invoiceReminders';
export const DEFAULTS = {
  enabled: false,
  firstDay: 25,
  followDays: [29, 30],
  skip: [], // user ids never reminded
  subject: 'Reminder: please submit your {{Month}} invoices by {{DueDate}}',
  body: `Hi {{Name}},

This is a reminder to submit your invoices for {{Month}} on the Invincible YOU dashboard by {{DueDate}}.

Still pending:
{{Pending}}

Submit them here: {{Link}}

If you have submitted them in the last few minutes, please ignore this email.

Thank you,
Invincible YOU`,
  followSubject: 'Pending: your {{Month}} invoices',
  followBody: `Hi {{Name}},

We still haven't received the following for {{Month}}:
{{Pending}}

Please submit them today so they can be processed this month: {{Link}}

Thank you,
Invincible YOU`,
};

const day = (v, d) => { const n = Number(v); return Number.isInteger(n) && n >= 1 && n <= 31 ? n : d; };
export async function reminderCfg(db) {
  const [r] = await db`select value from settings where key = ${KEY}`;
  let v = {};
  try { v = JSON.parse(r?.value || '{}'); } catch {}
  return { ...DEFAULTS, ...v };
}
export async function saveReminderCfg(db, b, Bad) {
  const t = (s, max) => String(s ?? '').replace(/\r/g, '').slice(0, max);
  const cfg = {
    enabled: Boolean(b.enabled),
    firstDay: day(b.firstDay, 25),
    followDays: [...new Set((Array.isArray(b.followDays) ? b.followDays : []).map((x) => day(x, 0)).filter(Boolean))].sort((a, z) => a - z).slice(0, 5),
    skip: (Array.isArray(b.skip) ? b.skip : []).map(Number).filter(Number.isInteger),
    subject: t(b.subject, 200), body: t(b.body, 5000), followSubject: t(b.followSubject, 200), followBody: t(b.followBody, 5000),
  };
  if (!cfg.subject.trim() || !cfg.body.trim() || !cfg.followSubject.trim() || !cfg.followBody.trim()) throw new Bad('Fill in both subjects and both emails');
  if (cfg.followDays.some((d) => d <= cfg.firstDay)) throw new Bad('Follow-up days must come after the first reminder day');
  await db`insert into settings (key, value) values (${KEY}, ${JSON.stringify(cfg)}) on conflict (key) do update set value = excluded.value`;
}

const monthName = (m) => new Date(m + '-01T00:00:00Z').toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const lastDay = (m) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).getUTCDate();
const ordinal = (n) => n + (n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th');

// Who still owes what for month YYYY-MM: active people with a salary, working that month.
export async function defaulters(db, month, cfg) {
  const start = `${month}-01`;
  const end = `${month}-${String(lastDay(month)).padStart(2, '0')}`;
  const rows = await db`
    select u.id, u.name, u.email, u.work_email,
      exists (select 1 from invoices i where i.user_id = u.id and i.kind = 'salary' and i.status in ('pending', 'approved')
              and i.invoice_date between ${start} and ${end}) as salary_in,
      (select coalesce(json_agg(json_build_object('kind', i.kind, 'date', to_char(i.invoice_date, 'YYYY-MM-DD'), 'note', i.note) order by i.invoice_date), '[]')
         from invoices i where i.user_id = u.id and i.status = 'rejected') as returned,
      (select json_agg(json_build_object('at', l.sent_at, 'manual', l.manual, 'ok', l.ok, 'error', l.error) order by l.sent_at desc)
         from invoice_reminder_log l where l.user_id = u.id and l.month = ${month}) as log
    from users u
    where u.active and u.role <> 'finance' and u.salary > 0
      and (u.join_date is null or u.join_date <= ${end}) and (u.exit_date is null or u.exit_date >= ${start})
    order by u.name`;
  return rows.map((u) => {
    const pending = [];
    if (!u.salary_in) pending.push(`Salary invoice for ${monthName(month)}`);
    for (const r of u.returned) pending.push(`${r.kind === 'salary' ? 'Salary' : 'Reimbursement'} invoice returned to you for changes${r.note ? ` (${r.note})` : ''}: fix it and submit again`);
    return { id: u.id, name: u.name || u.email, email: u.work_email || u.email, pending, skipped: cfg.skip.includes(u.id), log: u.log || [] };
  });
}

const linkify = (h) => h.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>');
const asHtml = (template, values) => `<div style="font-family:Arial,sans-serif;font-size:14px;color:#1a1a1a">${linkify(fill(
  String(template).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])).replace(/\n/g, '<br>'), values))}</div>`;
export function reminderMail(cfg, month, p, follow, origin) {
  const values = { Name: p.name.split(' ')[0], Month: monthName(month), DueDate: `${ordinal(Math.min(cfg.firstDay, lastDay(month)))} ${monthName(month)}`,
    Pending: p.pending.map((x) => `• ${x}`).join('\n'), Link: `${origin}/payouts.html` };
  const plain = (s) => Object.keys(values).reduce((t, k) => t.split(`{{${k}}}`).join(values[k]), s);
  return { to: [p.email], name: 'Invincible YOU', subject: plain(follow ? cfg.followSubject : cfg.subject), html: asHtml(follow ? cfg.followBody : cfg.body, values) };
}

// Which reminder (if any) is due on an India-time date: 'first', 'follow' or ''. Days past a short month's end
// fall on its last day.
export function dueToday(cfg, isoDate) {
  const m = isoDate.slice(0, 7);
  const d = +isoDate.slice(8, 10);
  const on = (x) => Math.min(x, lastDay(m)) === d;
  if (on(cfg.firstDay)) return 'first';
  return cfg.followDays.some(on) ? 'follow' : '';
}

// Sends to these people (all pending, not skipped, when ids is null). A daily run records itself so a repeated
// run the same day doesn't email twice. send(jobs) -> results [{ result, error }].
export async function sendReminders(db, { month, follow, ids, manual, by, today, origin, send }) {
  const cfg = await reminderCfg(db);
  const list = (await defaulters(db, month, cfg)).filter((p) => p.pending.length && (ids ? ids.includes(p.id) : !p.skipped));
  const out = [];
  for (const p of list) {
    const [claim] = await db`insert into invoice_reminder_log (user_id, month, day, manual, sent_by)
      values (${p.id}, ${month}, ${today}, ${manual}, ${by}) on conflict do nothing returning id`;
    if (claim) out.push({ p, logId: claim.id });
  }
  if (!out.length) return { sent: 0, failed: [] };
  let results;
  try { results = await send(out.map(({ p }) => ({ kind: 'mail', ...reminderMail(cfg, month, p, follow, origin) }))); }
  catch (e) { results = out.map(() => ({ result: 'failed', error: e.message })); }
  const failed = [];
  for (const [i, { p, logId }] of out.entries()) {
    const r = results?.[i];
    const ok = r?.result === 'sent';
    if (!ok) failed.push(`${p.name}: ${r?.error || 'no answer from the mail script'}`);
    await db`update invoice_reminder_log set ok = ${ok}, error = ${ok ? '' : String(r?.error || 'no answer').slice(0, 300)} where id = ${logId}`;
  }
  return { sent: out.length - failed.length, failed };
}
