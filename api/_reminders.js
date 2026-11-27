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

This is a gentle reminder to submit your invoices for {{Month}} on the Invincible YOU dashboard by {{DueDate}}.

{{Pending}}

{{Link}}

If you have submitted them in the last few minutes, please ignore this email.

Regards,
Invincible YOU`,
  followSubject: 'Pending: your {{Month}} invoices',
  followBody: `Hi {{Name}},

We still haven't received the following for {{Month}}. Please submit them today so they can be processed this month.

{{Pending}}

{{Link}}

Regards,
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

// The email, in the same frame as the Finance Team request email (Settings, Receivables): logo header, text, the pending
// items as a purple-headed table ({{Pending}} on its own line), a button to the Invoicing page ({{Link}} on its own line).
const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PURPLE = '#6a1b9a';
const dots = '<span style="width:12px;height:12px;border-radius:50%;background:#6a1b9a;display:inline-block;margin-right:6px"></span><span style="width:12px;height:12px;border-radius:50%;background:#999999;display:inline-block"></span>';
const rule = '<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td height="2" style="line-height:2px;font-size:0;background:#6a1b9a">&nbsp;</td></tr></table>';
function pendingTable(month, items) {
  const rows = items.map((x, i) => `<tr><td style="padding:12px 16px;${i < items.length - 1 ? 'border-bottom:1px solid #ece5f1;' : ''}font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;font-weight:bold;color:#222222">${escHtml(x)}</td></tr>`).join('');
  return `<table width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width:560px;border-collapse:collapse;background:#ffffff;border:1px solid #e2d9ea;margin:4px 0">
  <tr><td bgcolor="${PURPLE}" style="padding:12px 16px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.4;font-weight:bold;color:#ffffff;letter-spacing:0.3px">Pending for ${escHtml(month)}</td></tr>${rows}</table>`;
}
const button = (url) => `<table border="0" cellspacing="0" cellpadding="0" style="margin:8px 0"><tr><td bgcolor="${PURPLE}" style="border-radius:6px">
  <a href="${escHtml(url)}" target="_blank" style="display:inline-block;padding:12px 26px;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:6px">Submit your invoices</a></td></tr></table>`;
export function emailHtml(template, values, month, items) {
  const body = String(template).split('\n').map((line) => {
    const t = line.trim();
    if (t === '{{Pending}}') return pendingTable(month, items);
    if (t === '{{Link}}') return button(values.Link);
    if (!t) return '<div style="height:12px;line-height:12px;font-size:0">&nbsp;</div>';
    const html = fill(escHtml(line), values).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" style="color:#6a1b9a">$1</a>');
    return `<div style="font-size:14px;line-height:1.6;color:#333333">${html}</div>`;
  }).join('\n');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f6f6f6;font-family:Arial,Helvetica,sans-serif">
<table width="100%" border="0" cellspacing="0" cellpadding="0" bgcolor="#f6f6f6"><tr><td align="center">
<table width="600" border="0" cellspacing="0" cellpadding="0" style="background:#ffffff;border-radius:6px;overflow:hidden;max-width:100%">
  <tr><td bgcolor="#ffffff" style="padding:15px"><table width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse"><tr>
    <td valign="middle" style="white-space:nowrap;padding-right:8px">${dots}</td><td valign="middle" style="width:100%;padding-right:10px">${rule}</td>
    <td valign="middle" align="right"><img src="https://invincibleyou.world/_next/image?url=%2Flogo2.png&amp;w=3840&amp;q=75" alt="Invincible YOU" width="200" style="display:block"></td></tr></table></td></tr>
  <tr><td style="padding:30px;color:#333333;line-height:1.6">${body}</td></tr>
  <tr><td bgcolor="#ffffff" style="padding:15px"><table width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse"><tr>
    <td valign="middle" style="width:100%;padding-left:10px">${rule}</td><td valign="middle" style="white-space:nowrap;padding-left:8px">${dots}</td></tr></table></td></tr>
  <tr><td bgcolor="#f0f0f0" align="center" style="padding:15px;font-size:13px;color:#555555">&copy; ${new Date().getFullYear()} Invincible YOU. All rights reserved.</td></tr>
</table></td></tr></table></body></html>`;
}
export function reminderMail(cfg, month, p, follow, origin) {
  const values = { Name: p.name.split(' ')[0], Month: monthName(month), DueDate: `${ordinal(Math.min(cfg.firstDay, lastDay(month)))} ${monthName(month)}`,
    Pending: p.pending.join('; '), Link: `${origin}/payouts.html` };
  const plain = (s) => Object.keys(values).reduce((t, k) => t.split(`{{${k}}}`).join(values[k]), s);
  return { to: [p.email], name: 'Invincible YOU', subject: plain(follow ? cfg.followSubject : cfg.subject), html: emailHtml(follow ? cfg.followBody : cfg.body, values, values.Month, p.pending) };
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
