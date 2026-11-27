// People: team directory, leave calendar, company holidays, onboarding / exit checklists, personal documents.
// GET               -> page state (what this person may see)
// GET ?docs=<user>&in=<folder id> -> the folders and files in that person's Google Drive documents folder, or a
//                       folder inside it (their own, or an admin); the preset folders are created on first look
// GET ?reminders=YYYY-MM -> (admin) invoice reminder settings and who still owes invoices that month
// GET ?cron=reminders -> the daily invoice reminder run (Vercel Cron, CRON_SECRET)
// GET ?events=YYYY-MM -> that month's events of the organisation calendars (Settings, Leave), via the notifications script
// GET ?busy=1&users=1,2&date=YYYY-MM-DD -> those people's busy times that day (calendar events and approved leave)
// GET ?invites=1     -> invitations from outside the organisation in the next 60 days (admin: everyone's; others: their
//                       own), with how many still need attention (not answered in Google Calendar, not dismissed here)
// GET ?ptprojects=1  -> Project Tracker projects and tasks this person may put a slot on
// GET ?freeslot=1&users=..&date=..&start=HH:MM&end=HH:MM&dayStart=HH:MM&dayEnd=HH:MM -> the next slots of that length
//      when all of them are free, from that date and time, on working days within the hours given
// POST {action,...} -> change something, answers with the new state
// Admin edits everything. Management sees everything but documents and applies for its own leave.
// Leave: a person's own application is pending until a leave approver (extra role) or an admin decides; only
// approved leave is on the calendar. Approvers get an email per application, the person one per decision.
// Employees see the directory, everyone's leave and the holidays, and manage their own leave and documents.
// The Finance Team has no access.
import { sql, requireUser, ptAccess, notifyToken } from './_lib.js';
import { script } from './client-invoices.js';
import { PT_URL } from './project-tracker.js';
import { saInfo, saKeyProblem, answerInvitation, testAccess, eventDetails, editEvent } from './_google.js';
import { reminderCfg, saveReminderCfg, defaulters, sendReminders, dueToday, reminderMail } from './_reminders.js';
import { istNow } from './_mailqueue.js';

const MAX_DOC_BYTES = 10 * 1024 * 1024;
const MAIL_FROM = 'notifications@invincibleyou.world';
// Most working days a person may take of each leave type per financial year (April to March); none = no limit.
// The admin changes them in Settings, Leave. Privilege leave starts at 2 weeks.
const DEFAULT_ALLOWANCES = { leave: 10 };
const KINDS = ['leave', 'sick', 'travel', 'wfe', 'unavailable'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const CHECKLISTS = {
  onboarding: ['Offer letter sent', 'Signed offer letter received', 'Laptop issued', 'Google Workspace account created', 'ClickUp access given',
    'Invincible YOU login created', 'Project Tracker owner linked', 'Buddy assigned', 'Profile, bank details and PAN filled in', 'Salary set up for payroll'],
  exit: ['Resignation / exit letter on file', 'Last working day confirmed', 'Work handed over', 'Laptop returned', 'Google Workspace data transferred',
    'ClickUp access removed', 'Project Tracker owner unlinked', 'Final salary invoice settled', 'Invincible YOU login deactivated'],
};

class Bad extends Error {}
const text = (v, max, required) => {
  const s = String(v ?? '').trim();
  if (required && !s) throw new Bad('Required field is empty');
  if (s.length > max) throw new Bad('Text is too long');
  return s;
};
const date = (v, required = true) => {
  const s = String(v ?? '').trim();
  if (!s && !required) return null;
  if (!DATE.test(s) || Number.isNaN(Date.parse(s))) throw new Bad('Pick a valid date');
  return s;
};
const id = (v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Bad('Invalid id');
  return n;
};
// PDF, JPEG or PNG by their first bytes; the browser's claimed type isn't trusted.
export function docType(buf) {
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return null;
}

async function readState(db, me) {
  const admin = me.role === 'admin';
  const staff = admin || me.role === 'management';
  const [people, leaves, holidays, checklists, [ptLink], [prefs]] = await Promise.all([
    db`select id, coalesce(nullif(name, ''), nullif(profile->>'name', ''), email) as name, email, role, active, team,
              reports_to as "reportsTo", work_email as "workEmail", coalesce(profile->>'phone', '') as phone,
              to_char(join_date, 'YYYY-MM-DD') as "joinDate", to_char(exit_date, 'YYYY-MM-DD') as "exitDate",
              case when ${staff} then exit_reason else '' end as "exitReason",
              case when ${admin} or id = ${me.id} then docs_folder else '' end as "docsFolder"
       from users where role <> 'finance' order by active desc, 2`,
    db`select l.id, l.user_id as "userId", l.kind, to_char(l.start_date, 'YYYY-MM-DD') as start, to_char(l.end_date, 'YYYY-MM-DD') as "end",
              l.note, l.created_by as "createdBy", l.status, l.decision_note as "decisionNote",
              (select coalesce(nullif(d.name, ''), d.email) from users d where d.id = l.decided_by) as "decidedBy",
              to_char(l.decided_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as "decidedOn",
              to_char(l.created_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as "appliedOn"
       from leaves l
       where l.end_date >= current_date - interval '13 months'
         and (l.status = 'approved' or l.user_id = ${me.id} or ${approver(me)})
       order by l.start_date`,
    db`select to_char(day, 'YYYY-MM-DD') as day, name, calendar_event_id <> '' as synced from holidays order by day`,
    db`select user_id as "userId", kind, items from hr_checklists where ${staff} or user_id = ${me.id}`,
    db`select 1 from pt_owner_links where user_id = ${me.id} limit 1`,
    db`select calendar_prefs from users where id = ${me.id}`,
  ]);
  return {
    me: { id: me.id, name: me.name || me.email, email: me.email, role: me.role, extraRoles: me.extra_roles, ptLinked: ptAccess(ptLink, me.extra_roles), approver: approver(me), calendarPrefs: prefs?.calendar_prefs ?? null },
    people, leaves, holidays, checklists, kinds: KINDS, allowances: await allowances(db), docPresets: await docPresets(db),
    orgCalendars: (await orgCalendars(db)).map(({ label, color }) => ({ label, color })), personalCalendars: (await personalCalendars(db)).enabled,
    notify: admin ? { script: await notifyUrl(db), key: notifyToken(), calendar: await calendarCfg(db), calendars: await orgCalendars(db), personal: await personalCalendars(db), google: saInfo() } : undefined,
  };
}

export const approver = (u) => u.role === 'admin' || (u.extra_roles || []).includes('leave_approver');
const nameOf = (u) => u.name || u.profile?.name || u.email;
const fmt = (d) => new Date(d + 'T00:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const html = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LABEL = { leave: 'Leave (PL)', sick: 'Sick leave', travel: 'Travel', wfe: 'Work from elsewhere', unavailable: 'Unavailable' };

// Emails through the Receivables Google Sheet script (the app's mail sender). Never throws: the leave is saved
// either way, and the answer says if the email didn't go.
const SCRIPT_URL = /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/;
const notifyUrl = async (db) => (await db`select value from settings where key = 'notifyScript'`)[0]?.value || '';

// The notifications@ mail script (People > Email settings).
async function notifyScript(url, payload) {
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ key: notifyToken(), ...payload }), redirect: 'follow' });
  } catch {
    throw new Error('could not reach the notifications script');
  }
  const reply = await res.json().catch(() => ({ error: `the notifications script answered with HTTP ${res.status}; check it is deployed with access "Anyone"` }));
  if (reply.error) throw new Error(reply.error);
  return reply;
}

// Sent by the notifications@ script when it is set up, else by the Receivables sheet script.
async function mail(db, job) {
  try {
    const url = await notifyUrl(db);
    const payload = { action: 'sendJobs', jobs: [{ kind: 'mail', from: MAIL_FROM, ...job }] };
    const [r] = (url ? await notifyScript(url, payload) : await script(db, payload)).results || [];
    if (r?.result !== 'sent') return `The email was not sent: ${r?.error === 'Unknown email kind' ? 'update the Google Sheet script first (Settings, Receivables)' : r?.error || 'no answer from the Google Sheet script'}`;
    return r.note ? `Email sent, but ${r.note}.` : '';
  } catch (e) {
    return `The email was not sent: ${e.message}`;
  }
}

// Several emails in one go (invoice reminders): one result per job, in order.
async function mailMany(db, jobs) {
  const url = await notifyUrl(db);
  const payload = { action: 'sendJobs', jobs: jobs.map((j) => ({ from: MAIL_FROM, ...j })) };
  return (url ? await notifyScript(url, payload) : await script(db, payload)).results || [];
}

// Folders every person's documents folder gets (Settings, Documents).
const DEFAULT_PRESETS = ['Identity', 'Bank & tax', 'Education', 'Employment', 'Payslips & invoices', 'Other'];
async function docPresets(db) {
  const [r] = await db`select value from settings where key = 'docPresets'`;
  try { return r ? JSON.parse(r.value) : DEFAULT_PRESETS; } catch { return DEFAULT_PRESETS; }
}
const folderName = (v) => text(v, 80, true).replace(/[\\/:*?"<>|]/g, '-');

function leaveHtml(who, l, extra, link) {
  const dates = l.start === l.end ? fmt(l.start) : `${fmt(l.start)} to ${fmt(l.end)}`;
  return `<div style="font-family:Arial,sans-serif;font-size:14px;color:#1a1a1a">${extra}
    <table style="border-collapse:collapse;margin:12px 0">
      <tr><td style="padding:4px 12px 4px 0;color:#6a7282">Employee</td><td style="padding:4px 0"><b>${html(who)}</b></td></tr>
      <tr><td style="padding:4px 12px 4px 0;color:#6a7282">Type</td><td style="padding:4px 0">${LABEL[l.kind]}</td></tr>
      <tr><td style="padding:4px 12px 4px 0;color:#6a7282">Dates</td><td style="padding:4px 0">${dates} (${l.days} working day${l.days === 1 ? '' : 's'})</td></tr>
      <tr><td style="padding:4px 12px 4px 0;color:#6a7282">Reason</td><td style="padding:4px 0">${html(l.note)}</td></tr>
    </table>
    <a href="${link}" style="display:inline-block;background:#680087;color:#fff;padding:8px 16px;border-radius:8px;text-decoration:none">Open in People</a></div>`;
}

// Working days in [start, end]: weekdays that aren't company holidays (same rule as the page).
async function workingDays(db, start, end) {
  const [r] = await db`select count(*)::int as n from generate_series(${start}::date, ${end}::date, '1 day') d
                       where extract(isodow from d) < 6 and not exists (select 1 from holidays h where h.day = d::date)`;
  return r.n;
}

const setting = async (db, key) => (await db`select value from settings where key = ${key}`)[0]?.value || '';
const putSetting = (db, key, value) => db`insert into settings (key, value) values (${key}, ${value}) on conflict (key) do update set value = excluded.value`;
export async function allowances(db) {
  const raw = await setting(db, 'leaveAllowances');
  return raw ? JSON.parse(raw) : DEFAULT_ALLOWANCES;
}
const calendarCfg = async (db) => { const raw = await setting(db, 'leaveCalendar'); return raw ? JSON.parse(raw) : { enabled: false, calendarId: '' }; };

const fyOf = (d) => { const [y, m] = d.split('-').map(Number); return m >= 4 ? y : y - 1; };
// Refuses leave that would take someone past the yearly maximum for its type, in each financial year it touches.
// Waiting and approved leave both count. 0 means that type can't be taken.
async function checkAllowance(db, uid, kind, start, end) {
  const limit = (await allowances(db))[kind];
  if (limit == null) return;
  for (let y = fyOf(start); y <= fyOf(end); y++) {
    const from = start > `${y}-04-01` ? start : `${y}-04-01`;
    const to = end < `${y + 1}-03-31` ? end : `${y + 1}-03-31`;
    const asked = await workingDays(db, from, to);
    const [{ used }] = await db`
      select coalesce(sum((select count(*) from generate_series(greatest(l.start_date, ${`${y}-04-01`}::date), least(l.end_date, ${`${y + 1}-03-31`}::date), '1 day') d
                           where extract(isodow from d) < 6 and not exists (select 1 from holidays h where h.day = d::date))), 0)::int as used
      from leaves l where l.user_id = ${uid} and l.kind = ${kind} and l.status <> 'rejected'
        and l.end_date >= ${`${y}-04-01`}::date and l.start_date <= ${`${y + 1}-03-31`}::date`;
    if (used + asked > limit) {
      if (limit === 0) throw new Bad(`${LABEL[kind]} can't be taken: its yearly maximum is 0 (Settings, Leave).`);
      throw new Bad(`${LABEL[kind]} is limited to ${limit} working day${limit === 1 ? '' : 's'} in FY ${y}–${String(y + 1).slice(2)}. `
        + `${used} ${used === 1 ? 'is' : 'are'} already taken or applied for, and this asks for ${asked}, so ${Math.max(0, limit - used)} can still be taken.`);
    }
  }
}

// Approved leave on Google Calendar: an all-day event on the leave calendar (notifications@ script) with the
// person as a guest, so it also shows in their own calendar. Returns a notice when it couldn't be done.
async function calendarAdd(db, leaveId) {
  const cfg = await calendarCfg(db);
  const url = await notifyUrl(db);
  if (!cfg.enabled || !url) return '';
  const [l] = await db`select l.kind, to_char(l.start_date, 'YYYY-MM-DD') as start, to_char(l.end_date + 1, 'YYYY-MM-DD') as "endExclusive", l.note,
                              u.email, coalesce(nullif(u.name, ''), u.profile->>'name', u.email) as name
                       from leaves l join users u on u.id = l.user_id where l.id = ${leaveId}`;
  try {
    const r = await notifyScript(url, { action: 'calendar', op: 'create', calendarId: cfg.calendarId, title: `${l.name}: ${LABEL[l.kind]}`,
      start: l.start, endExclusive: l.endExclusive, guest: l.email, description: l.note });
    await db`update leaves set calendar_event_id = ${r.eventId || ''} where id = ${leaveId}`;
    return '';
  } catch (e) {
    return `Not added to Google Calendar: ${e.message === 'Unknown action' ? 'update the notifications script (Settings, Email)' : e.message}`;
  }
}
async function calendarRemove(db, eventId) {
  const cfg = await calendarCfg(db);
  const url = await notifyUrl(db);
  if (!eventId || !url) return '';
  try { await notifyScript(url, { action: 'calendar', op: 'delete', calendarId: cfg.calendarId, eventId }); return ''; }
  catch (e) { return `The Google Calendar event could not be removed: ${e.message}`; }
}
const join = (...notes) => notes.filter(Boolean).join(' ');

// A company holiday on the same Google Calendar as approved leave, all-day, with everyone currently working as a
// guest so it shows in their own calendars (no invitation emails). Re-adding replaces the old event.
async function holidayAdd(db, day) {
  const cfg = await calendarCfg(db);
  const url = await notifyUrl(db);
  if (!cfg.enabled || !url) return '';
  const [h] = await db`select to_char(day, 'YYYY-MM-DD') as day, to_char(day + 1, 'YYYY-MM-DD') as "next", name, calendar_event_id from holidays where day = ${day}`;
  if (!h) return '';
  if (h.calendar_event_id) await calendarRemove(db, h.calendar_event_id);
  const guests = (await db`select coalesce(nullif(work_email, ''), email) as email from users
                           where active and role <> 'finance' and (exit_date is null or exit_date >= ${day})`).map((u) => u.email).join(',');
  try {
    const r = await notifyScript(url, { action: 'calendar', op: 'create', calendarId: cfg.calendarId, title: `Holiday: ${h.name}`,
      start: h.day, endExclusive: h.next, guest: guests, description: 'Invincible YOU company holiday' });
    await db`update holidays set calendar_event_id = ${r.eventId || ''} where day = ${day}`;
    return '';
  } catch (e) {
    await db`update holidays set calendar_event_id = '' where day = ${day}`;
    return `Not added to Google Calendar: ${e.message === 'Unknown action' ? 'update the notifications script (Settings, Email)' : e.message}`;
  }
}

// Other Google Calendars shown on the People calendar to everyone signed in: [{ id, label, color }].
// Events are read through the notifications script (each calendar shared with notifications@) and never stored;
// a month's answer is kept in this server instance's memory for 15 minutes so the page doesn't wait on Google.
const orgCalendars = async (db) => { const raw = await setting(db, 'orgCalendars'); return raw ? JSON.parse(raw) : []; };
const EVENT_TTL = 15 * 60 * 1000;
const eventCache = new Map();
// Everyone's own calendar (Settings, Leave): each active login's primary Google Calendar, read by its email address.
// titles false = every event shows as "Busy". Private and confidential events always show as "Busy".
const personalCalendars = async (db) => { const raw = await setting(db, 'personalCalendars'); return raw ? JSON.parse(raw) : { enabled: false, titles: true }; };
async function monthEvents(db, month) {
  const cals = await orgCalendars(db);
  const personal = await personalCalendars(db);
  const people = personal.enabled
    ? await db`select id, email, coalesce(nullif(name, ''), profile->>'name', email) as name from users where active and role <> 'finance' order by id` : [];
  const list = [...cals.map((c, i) => ({ id: c.id, org: i, label: c.label })), ...people.map((p) => ({ id: p.email, person: p.id, label: p.name }))];
  if (!list.length) return { events: [], errors: [] };
  const url = await notifyUrl(db);
  if (!url) return { events: [], errors: ['The notifications script is not set up (Settings, Email)'] };
  const key = `${month}|${personal.titles}|${JSON.stringify(list.map((c) => c.id))}`;
  const hit = eventCache.get(key);
  if (hit && Date.now() - hit.at < EVENT_TTL) return hit.data;
  await syncTaskDates(db);
  const [y, m] = month.split('-').map(Number);
  const to = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10); // first day of next month
  let data;
  try {
    const r = await notifyScript(url, { action: 'events', calendars: list.map((c) => c.id), from: `${month}-01`, to });
    const unread = [];
    const errors = [];
    const events = (r.calendars || []).flatMap((c, i) => {
      const src = list[i];
      if (c.error) { if (src.person) unread.push(`${src.label} (${c.error})`); else errors.push(`${src.label}: ${c.error}`); return []; }
      return (c.events || []).map((e) => ({
        ...(src.person ? { person: src.person } : { cal: src.org }),
        title: e.private || (src.person && !personal.titles) ? 'Busy' : e.title, start: e.start, end: e.end, time: e.time || '', id: e.id || '', at: e.at || '',
      }));
    });
    if (unread.length) errors.push(`Can't read the calendar of ${unread.join('; ')}. Check the notifications script is the latest version, that Workspace calendar sharing is "Share all information" (it can take up to 24 hours), or have them share it with notifications@invincibleyou.world`);
    data = { events, errors };
  } catch (e) {
    return { events: [], errors: [e.message === 'Unknown action' ? 'Update the notifications script (Settings, Email) to show other calendars' : e.message] };
  }
  if (!data.errors.length) eventCache.set(key, { at: Date.now(), data }); // a failed read is tried again next time, not kept for 15 minutes
  return data;
}

// One Google Calendar entry from the People calendar: src is p:<user id> (their own calendar, read as them) or
// org:<n> (an organisation calendar, read as notifications@). Private entries and hidden titles stay hidden from others.
async function calendarEntry(db, me, q) {
  if (!saInfo()) throw new Bad('Opening calendar entries needs the Google service account (Settings, Email)');
  const uid = text(q.uid, 300, true);
  const at = text(q.at, 40, true);
  const allDay = q.allDay === true || q.allDay === '1';
  const admin = me.role === 'admin';
  let actAs, calendarId, own = false, org = false;
  const m = String(q.src || '').match(/^(p|org):(\d+)$/);
  if (!m) throw new Bad('Unknown calendar');
  if (m[1] === 'p') {
    const [u] = await db`select id, email from users where id = ${Number(m[2])} and active`;
    if (!u) throw new Bad('Unknown person');
    if (u.id !== me.id && !admin && !(await personalCalendars(db)).titles) throw new Bad('Only free/busy is shared for people\'s calendars');
    [actAs, calendarId, own] = [u.email, 'primary', u.id === me.id];
  } else {
    const c = (await orgCalendars(db))[Number(m[2])];
    if (!c) throw new Bad('Unknown calendar');
    [actAs, calendarId, org] = [MAIL_FROM, c.id, true];
  }
  let d;
  try { d = await eventDetails(actAs, calendarId, uid, at, allDay); } catch (e) { throw new Bad(e.message); }
  if (d.private && !own) return { private: true, title: 'Busy', date: d.date, endDate: d.endDate, start: d.start, end: d.end, allDay: d.allDay, canEdit: false };
  const organiser = org ? d.organizer.self || d.organizer.email === calendarId : d.organizer.self;
  const may = org ? admin : own || admin;
  return { ...d, canEdit: may && organiser, why: !may ? '' : organiser ? '' : `Only the organiser (${d.organizer.name || d.organizer.email}) can change this event`, actAs, calendarId };
}

// BLOCK A SLOT: people's busy times (their Google Calendars plus approved leave), free-slot search, booking.
// Times are India time (+05:30).
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const at = (d, t) => Date.parse(`${d}T${t}:00+05:30`);
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const istTime = (ms) => new Date(ms + 5.5 * 36e5).toISOString().slice(11, 16);
const istDate = (ms) => new Date(ms + 5.5 * 36e5).toISOString().slice(0, 10);
function userIds(v) {
  const list = [...new Set(String(v ?? '').split(',').filter(Boolean).map(Number))];
  if (!list.length) throw new Bad('Pick at least one person');
  if (list.length > 30 || !list.every((n) => Number.isInteger(n) && n > 0)) throw new Bad('Pick up to 30 people');
  return list;
}
function time(v) { const s = String(v ?? ''); if (!TIME.test(s)) throw new Bad('Pick a valid time'); return s; }

async function busyFor(db, ids, from, days) {
  const url = await notifyUrl(db);
  if (!url) throw new Bad('This needs the notifications script: an admin sets it up in Settings, Email');
  const people = await db`select id, email, coalesce(nullif(name, ''), profile->>'name', email) as name from users
                          where id = any(${ids}) and active and role <> 'finance' order by id`;
  if (!people.length) throw new Bad('Pick at least one person');
  const to = addDays(from, days);
  const personal = await personalCalendars(db);
  let r;
  try { r = await notifyScript(url, { action: 'busy', calendars: people.map((p) => p.email), from, to }); }
  catch (e) { throw new Bad(e.message === 'Unknown action' ? 'Update the notifications script (Settings, Email) first' : e.message); }
  const busy = [];
  const unread = [];
  (r.calendars || []).forEach((c, i) => {
    const p = people[i];
    if (c.error) { unread.push(p.name); return; }
    for (const e of c.events || []) {
      const title = e.private || !personal.titles ? 'Busy' : e.title;
      if (e.allDay) busy.push({ user: p.id, title, allDay: true, start: at(e.startDate, '00:00'), end: at(e.endDate, '00:00') });
      else busy.push({ user: p.id, title, start: Date.parse(e.start), end: Date.parse(e.end) });
    }
  });
  const leave = await db`select user_id, kind, to_char(start_date, 'YYYY-MM-DD') as s, to_char(end_date + 1, 'YYYY-MM-DD') as e from leaves
                         where status = 'approved' and user_id = any(${people.map((p) => p.id)}) and end_date >= ${from}::date and start_date < ${to}::date`;
  for (const l of leave) busy.push({ user: l.user_id, title: `On leave (${LABEL[l.kind]})`, allDay: true, leave: true, start: at(l.s, '00:00'), end: at(l.e, '00:00') });
  const errors = unread.length ? [`Can't read the calendar of ${unread.join(', ')}; only their leave is checked.`] : [];
  return { people, busy, errors };
}
const overlaps = (busy, s0, e0) => busy.filter((b) => b.start < e0 && b.end > s0);
const show = (b) => ({ user: b.user, title: b.title, allDay: Boolean(b.allDay), leave: Boolean(b.leave), start: istTime(b.start), end: istTime(b.end),
  startDate: istDate(b.start), endDate: istDate(b.end - 1) });

// The next slots of the same length, from the chosen date and start time, on working days (weekdays that aren't
// company holidays) between dayStart and dayEnd, in 15-minute steps, over the next 14 days. Up to 5 suggestions.
async function freeSlots(db, q) {
  const ids = userIds(q.users);
  const date0 = date(q.date);
  const [start, end, dayStart, dayEnd] = [time(q.start), time(q.end), time(q.dayStart || '09:00'), time(q.dayEnd || '18:00')];
  const len = at(date0, end) - at(date0, start);
  if (len <= 0) throw new Bad('The end time must be after the start time');
  if (dayEnd <= dayStart) throw new Bad('The working hours must end after they start');
  const DAYS = 14;
  const { busy, errors } = await busyFor(db, ids, date0, DAYS);
  const holidays = new Set((await db`select to_char(day, 'YYYY-MM-DD') as d from holidays where day >= ${date0}::date and day < ${addDays(date0, DAYS)}::date`).map((h) => h.d));
  const slots = [];
  for (let i = 0; i < DAYS && slots.length < 5; i++) {
    const d = addDays(date0, i);
    const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (dow === 0 || dow === 6 || holidays.has(d)) continue;
    const from = Math.max(at(d, dayStart), i === 0 ? at(d, start) : 0);
    for (let t = from; t + len <= at(d, dayEnd) && slots.length < 5; t += 15 * 6e4) {
      const clash = overlaps(busy, t, t + len);
      if (!clash.length) { slots.push({ date: d, start: istTime(t), end: istTime(t + len) }); t += len - 15 * 6e4; } // next suggestion after this one
      else t = Math.max(t, Math.max(...clash.map((c) => c.end)) - 15 * 6e4); // jump past the clash
    }
  }
  return { slots, errors, days: DAYS };
}

// EXTERNAL INVITATIONS: events in people's calendars created by someone outside the organisation. One stays a
// notification until the invitee answers it in Google Calendar or the viewer dismisses it here (each viewer's own).
const ORG_DOMAIN = MAIL_FROM.split('@')[1];
const INVITE_TTL = 5 * 60 * 1000;
const inviteCache = new Map();
async function invitesFor(db, me) {
  const url = await notifyUrl(db);
  if (!url) return { invites: [], count: 0, errors: ['The notifications script is not set up (Settings, Email)'] };
  const admin = me.role === 'admin';
  const people = admin
    ? await db`select id, email, coalesce(nullif(name, ''), profile->>'name', email) as name from users where active and role <> 'finance' order by id`
    : [{ id: me.id, email: me.email, name: nameOf(me) }];
  const from = istDate(Date.now());
  const key = people.map((p) => p.email).join(',');
  let hit = inviteCache.get(key);
  if (!hit || Date.now() - hit.at > INVITE_TTL) {
    try {
      const r = await notifyScript(url, { action: 'invites', calendars: people.map((p) => p.email), from, to: addDays(from, 60), domain: ORG_DOMAIN });
      hit = { at: Date.now(), r };
      inviteCache.set(key, hit);
    } catch (e) {
      return { invites: [], count: 0, errors: [e.message === 'Unknown action' ? 'Update the notifications script (Settings, Email) to see invitations' : e.message] };
    }
  }
  const personal = await personalCalendars(db);
  const dismissed = new Set((await db`select event_key from invite_dismissals where user_id = ${me.id}`).map((x) => x.event_key));
  const invites = [];
  const unread = [];
  (hit.r.calendars || []).forEach((c, i) => {
    const p = people[i];
    if (c.error) { unread.push(p.name); return; }
    for (const e of c.events || []) {
      const own = p.id === me.id;
      const k = `${p.id}:${e.id}`;
      const pending = e.status === 'INVITED' && !dismissed.has(k);
      invites.push({ key: k, user: p.id, name: p.name, title: own || (personal.titles && !e.private) ? e.title : 'Invitation', creator: e.creator,
        location: own ? e.location : '', status: e.status, dismissed: dismissed.has(k), pending,
        allDay: e.allDay, at: e.start, date: e.allDay ? e.start : istDate(Date.parse(e.start)),
        start: e.allDay ? '' : istTime(Date.parse(e.start)), end: e.allDay ? '' : istTime(Date.parse(e.end)) });
    }
  });
  invites.sort((a, b) => b.pending - a.pending || `${a.date} ${a.start}`.localeCompare(`${b.date} ${b.start}`));
  // Answering from here: your own invitations, or anyone's for an admin (needs the service account, Settings, Email).
  return { invites, count: invites.filter((x) => x.pending).length, canAnswer: Boolean(saInfo()), errors: unread.length ? [`Can't read the calendar of ${unread.join(', ')}`] : [] };
}

// PROJECT TRACKER: a blocked slot can be put on a task (its due date becomes the slot's date). Server to server
// with the single sign-on key; the Project Tracker checks which projects the person may use.
async function ptPerson(db, me) {
  const owners = (await db`select owner_id from pt_owner_links where user_id = ${me.id}`).map((r) => r.owner_id);
  return { name: nameOf(me), role: (me.extra_roles || []).includes('pt_admin') ? 'admin' : me.role, ownerIds: owners };
}
async function pt(person, method, what, { query = '', body } = {}) {
  if (!process.env.PT_SSO_SECRET) throw new Bad('The Project Tracker link is not set up (PT_SSO_SECRET)');
  let res;
  try {
    res = await fetch(`${PT_URL}/api/auth?calendar=${what}${query}`, {
      method, headers: { 'x-sso-key': process.env.PT_SSO_SECRET, 'x-sso-person': Buffer.from(JSON.stringify(person)).toString('base64url'),
        ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
    });
  } catch { throw new Bad('Could not reach the Project Tracker'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Bad(`Project Tracker: ${data.error || `answered ${res.status}`}`);
  return data;
}
// A task's due date changed in the Project Tracker after its slot was blocked: its date wins, so the calendar event
// moves to it (same times). Checked when the calendar or Block a slot is opened; problems are only logged.
async function syncTaskDates(db) {
  try {
    const links = await db`select id, event_id, stage_id, to_char(event_date, 'YYYY-MM-DD') as d, start_time, end_time from calendar_task_links
                           where event_date >= current_date - 30`;
    const url = links.length && process.env.PT_SSO_SECRET ? await notifyUrl(db) : '';
    if (!url) return;
    const { dues } = await pt({ name: 'Invincible YOU', role: 'admin', ownerIds: [] }, 'GET', 'dues', { query: `&ids=${[...new Set(links.map((l) => l.stage_id))].join(',')}` });
    const due = Object.fromEntries(dues.map((x) => [x.id, x.due]));
    for (const l of links) {
      const d = due[l.stage_id];
      if (!d || d === l.d) continue;
      try {
        await notifyScript(url, { action: 'calendar', op: 'move', calendarId: '', eventId: l.event_id,
          start: new Date(at(d, l.start_time)).toISOString(), end: new Date(at(d, l.end_time)).toISOString() });
        await db`update calendar_task_links set event_date = ${d} where id = ${l.id}`;
      } catch (e) {
        if (/event not found/.test(e.message)) await db`delete from calendar_task_links where id = ${l.id}`; // deleted in Google Calendar
        else console.error('Task date sync:', e.message);
      }
    }
    if (links.length) eventCache.clear();
  } catch (e) {
    console.error('Task date sync:', e.message);
  }
}

// Personal documents: each person's own Google Drive folder, reached through the notifications@ script
// (the folder is shared with notifications@invincibleyou.world as Editor). Nothing of the files is stored here.
export function folderId(input) {
  const v = String(input || '').trim();
  const m = v.match(/\/folders\/([\w-]{20,})/) || v.match(/[?&]id=([\w-]{20,})/) || v.match(/^([\w-]{20,})$/);
  if (!m) throw new Bad('Paste the link of a Google Drive folder');
  return m[1];
}
async function drive(db, payload) {
  const url = await notifyUrl(db);
  if (!url) throw new Bad('Documents need the notifications script: an admin sets it up in Settings, Email');
  try {
    return await notifyScript(url, { action: 'drive', ...payload });
  } catch (e) {
    if (/permission to call DriveApp|auth\/drive/.test(e.message)) {
      throw new Bad('The notifications script has no permission to change Drive yet. As notifications@, open the script, copy in the latest code from Settings, Email, run "authorize" and allow everything (including Google Drive), then Deploy > Manage deployments > Edit > New version > Deploy');
    }
    throw new Bad(e.message === 'Unknown action' ? 'An admin needs to update the notifications script (Settings, Email) first' : e.message);
  }
}
async function folderOf(db, uid) {
  const [u] = await db`select docs_folder from users where id = ${uid}`;
  if (!u?.docs_folder) throw new Bad('Add the Google Drive folder for these documents first');
  return u.docs_folder;
}

// Only an admin may act for someone else.
const ownerOf = (me, userId) => (me.role === 'admin' && userId ? id(userId) : me.id);
const adminOnly = (me) => { if (me.role !== 'admin') throw new Bad('Only an admin can do this'); };

async function act(db, me, b) {
  switch (b.action) {
    case 'savePerson': {
      adminOnly(me);
      const uid = id(b.id);
      const reportsTo = b.reportsTo ? id(b.reportsTo) : null;
      if (reportsTo === uid) throw new Bad('Someone cannot report to themselves');
      const exitDate = date(b.exitDate, false);
      await db`update users set team = ${text(b.team, 80)}, reports_to = ${reportsTo}, work_email = ${text(b.workEmail, 120)},
                 join_date = ${date(b.joinDate, false)}, exit_date = ${exitDate}, exit_reason = ${text(b.exitReason, 300)}
               where id = ${uid} and role <> 'finance'`;
      // An exit date starts the exit checklist (kept if the date is later cleared).
      if (exitDate) await startChecklist(db, uid, 'exit');
      return;
    }
    case 'addLeave': {
      const start = date(b.start);
      const end = date(b.end || b.start);
      if (end < start) throw new Bad('The end date is before the start date');
      if (!KINDS.includes(b.kind)) throw new Bad('Pick a type of leave');
      const uid = ownerOf(me, b.userId);
      const self = uid === me.id;
      const note = text(b.note, 300, self);
      await checkAllowance(db, uid, b.kind, start, end);
      // Own leave is an application; an admin's entry for someone else is a record, approved as it is saved.
      const [row] = await db`insert into leaves (user_id, kind, start_date, end_date, note, created_by, status, decided_by, decided_at)
               values (${uid}, ${b.kind}, ${start}, ${end}, ${note}, ${me.id}, ${self ? 'pending' : 'approved'}, ${self ? null : me.id}, ${self ? null : new Date()})
               returning id`;
      if (!self) return calendarAdd(db, row.id);
      // Leave approvers, else admins. The applicant is left out unless they are the only one (e.g. an admin testing alone).
      const others = (rows) => (rows.some((r) => r.id !== me.id) ? rows.filter((r) => r.id !== me.id) : rows);
      let to = others(await db`select id, email from users where active and role <> 'finance' and 'leave_approver' = any(extra_roles)`);
      if (!to.length) to = others(await db`select id, email from users where active and role = 'admin'`);
      if (!to.length) return 'Applied. There is no leave approver to email: tick Leave approver on someone in Logins & Salaries.';
      const l = { kind: b.kind, start, end, note, days: await workingDays(db, start, end) };
      const who = nameOf(me);
      return mail(db, {
        to: to.map((r) => r.email), name: who, replyTo: me.email,
        subject: `Leave application: ${who}, ${l.start === l.end ? fmt(start) : `${fmt(start)} to ${fmt(end)}`}`,
        html: leaveHtml(who, l, `<p>${html(who)} has applied for leave and it is waiting for approval.</p>`, `${b.origin}/people.html?tab=approvals#leave-${row.id}`),
      });
    }
    case 'decideLeave': {
      if (!approver(me)) throw new Bad('Only a leave approver or an admin can do this');
      const approve = b.decision === 'approved';
      if (!approve && b.decision !== 'rejected') throw new Bad('Approve or reject');
      const decisionNote = text(b.note, 300);
      const [row] = await db`update leaves set status = ${b.decision}, decided_by = ${me.id}, decided_at = now(), decision_note = ${decisionNote}
               where id = ${id(b.id)} and status = 'pending' and (user_id <> ${me.id} or ${me.role === 'admin'})
               returning id, user_id, kind, to_char(start_date, 'YYYY-MM-DD') as start, to_char(end_date, 'YYYY-MM-DD') as "end", note`;
      if (!row) throw new Bad('That application was not found, was already decided, or is your own');
      const [who] = await db`select email, name, profile from users where id = ${row.user_id}`;
      const l = { ...row, days: await workingDays(db, row.start, row.end) };
      const by = nameOf(me);
      const cal = approve ? await calendarAdd(db, row.id) : '';
      return join(await mail(db, {
        to: [who.email], name: by, replyTo: me.email,
        subject: `Leave ${approve ? 'approved' : 'not approved'}: ${l.start === l.end ? fmt(l.start) : `${fmt(l.start)} to ${fmt(l.end)}`}`,
        html: leaveHtml(nameOf(who), l, `<p>${html(by)} has <b>${approve ? 'approved' : 'not approved'}</b> your leave application.${decisionNote ? ` Note: ${html(decisionNote)}` : ''}</p>`, `${b.origin}/people.html?tab=leave`),
      }), cal);
    }
    case 'deleteLeave': {
      // People withdraw their own applications and leave that hasn't started; admins delete anything.
      const rows = await db`delete from leaves where id = ${id(b.id)}
                            and (${me.role === 'admin'} or (user_id = ${me.id} and (status <> 'approved' or start_date > current_date))) returning calendar_event_id`;
      if (!rows.length) throw new Bad('That entry was not found, or it has already started (ask an admin)');
      return calendarRemove(db, rows[0].calendar_event_id);
    }
    case 'addHoliday':
      adminOnly(me);
      await db`insert into holidays (day, name) values (${date(b.day)}, ${text(b.name, 80, true)})
               on conflict (day) do update set name = excluded.name`;
      return holidayAdd(db, date(b.day));
    case 'deleteHoliday': {
      adminOnly(me);
      const [h] = await db`delete from holidays where day = ${date(b.day)} returning calendar_event_id`;
      return h ? calendarRemove(db, h.calendar_event_id) : '';
    }
    case 'syncHolidays': { // today's and later holidays not yet on Google Calendar
      adminOnly(me);
      const cfg = await calendarCfg(db);
      if (!cfg.enabled) throw new Bad('Turn on "Put approved leave on Google Calendar" in Settings, Leave first');
      const todo = await db`select to_char(day, 'YYYY-MM-DD') as day from holidays where calendar_event_id = '' and day >= (now() at time zone 'Asia/Kolkata')::date order by day`;
      let added = 0;
      for (const { day } of todo) {
        const problem = await holidayAdd(db, day);
        if (problem) return `${added} added, then stopped at ${fmt(day)}: ${problem}. Click again to carry on.`;
        added++;
      }
      return todo.length ? `${added} holiday${added === 1 ? '' : 's'} added to Google Calendar` : 'All upcoming holidays are already on Google Calendar';
    }
    case 'checklist': {
      adminOnly(me);
      const uid = id(b.userId);
      const kind = b.kind === 'exit' ? 'exit' : 'onboarding';
      if (b.op === 'start') return startChecklist(db, uid, kind);
      const [row] = await db`select items from hr_checklists where user_id = ${uid} and kind = ${kind}`;
      if (!row) throw new Bad('Start the checklist first');
      const items = row.items;
      const i = Number(b.index);
      if (b.op === 'add') items.push({ label: text(b.label, 120, true), done: false });
      else if (!items[i]) throw new Bad('That step was not found');
      else if (b.op === 'remove') items.splice(i, 1);
      else if (b.op === 'toggle') items[i] = items[i].done ? { label: items[i].label, done: false }
        : { ...items[i], done: true, doneAt: new Date().toISOString().slice(0, 10), doneBy: me.name || me.email };
      else throw new Bad('Unknown change');
      await db`update hr_checklists set items = ${JSON.stringify(items)}, updated_at = now() where user_id = ${uid} and kind = ${kind}`;
      return;
    }
    case 'notifySettings': {
      adminOnly(me);
      const url = text(b.url, 300);
      if (url && !SCRIPT_URL.test(url)) throw new Bad('The script link must look like https://script.google.com/macros/s/…/exec');
      let account = '';
      if (url) {
        try { account = (await notifyScript(url, { action: 'ping' })).account || ''; } catch (e) { throw new Bad(`That script did not answer: ${e.message}`); }
      }
      await db`insert into settings (key, value) values ('notifyScript', ${url}) on conflict (key) do update set value = excluded.value`;
      return url ? `Connected. Leave emails now go from ${account || 'the script account'}.` : 'Disconnected. Leave emails go through the Receivables sheet script.';
    }
    case 'leaveSettings': {
      adminOnly(me);
      const limits = {};
      for (const k of KINDS) {
        const v = b.allowances?.[k];
        if (v === '' || v == null) continue;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 366) throw new Bad('Each maximum must be a whole number of days (0 to 366), or empty for no limit');
        limits[k] = n;
      }
      await putSetting(db, 'leaveAllowances', JSON.stringify(limits));
      await putSetting(db, 'leaveCalendar', JSON.stringify({ enabled: Boolean(b.calendar?.enabled), calendarId: text(b.calendar?.calendarId, 200) }));
      if (b.personal) await putSetting(db, 'personalCalendars', JSON.stringify({ enabled: Boolean(b.personal.enabled), titles: b.personal.titles !== false }));
      if (Array.isArray(b.calendars)) {
        if (b.calendars.length > 10) throw new Bad('Add at most 10 other calendars');
        const cals = b.calendars.map((c) => ({ id: text(c.id, 200, true), label: text(c.label, 40, true), color: /^#[0-9a-f]{6}$/i.test(c.color) ? c.color : '#6a7282' }));
        await putSetting(db, 'orgCalendars', JSON.stringify(cals));
      }
      return;
    }
    case 'calendarPrefs': {
      // The calendars this person wants on the People calendar each time it opens.
      // Stored as the ones to hide, so calendars added later show until the person hides them.
      const hidden = Array.isArray(b.hidden) ? b.hidden : null;
      if (!hidden || hidden.length > 300 || !hidden.every((k) => typeof k === 'string' && k.length <= 80)) throw new Bad('Pick the calendars to show');
      await db`update users set calendar_prefs = ${JSON.stringify({ hidden: [...new Set(hidden)] })}::jsonb where id = ${me.id}`;
      return 'Saved. These calendars show each time you open the calendar.';
    }
    case 'blockSlot': {
      const ids = userIds((b.users || []).join(','));
      const title = text(b.title, 120, true);
      const details = text(b.details, 1000);
      const d = date(b.date);
      const [start, end] = [time(b.start), time(b.end)];
      const s0 = at(d, start), e0 = at(d, end);
      if (e0 <= s0) throw new Bad('The end time must be after the start time');
      // The Project Tracker choice is checked before anything is booked.
      const ptPick = b.pt ? { remarks: b.pt.remarks == null ? details : text(b.pt.remarks, 2000),
        ...(b.pt.newProject ? { newProject: { name: text(b.pt.newProject.name, 200), description: text(b.pt.newProject.description, 200) } } : { projectId: text(b.pt.projectId, 64) }),
        ...(b.pt.newTask ? { newTask: { name: text(b.pt.newTask.name, 200) } } : { stageId: Number(b.pt.stageId) }),
      } : null;
      if (ptPick && (ptPick.newProject ? !ptPick.newProject.name : !ptPick.projectId)) throw new Bad('Pick the Project Tracker project, or name the new one');
      if (ptPick && (ptPick.newTask ? !ptPick.newTask.name : !(Number.isInteger(ptPick.stageId) && ptPick.stageId > 0))) throw new Bad('Pick the Project Tracker task, or name the new one');
      const { people, busy } = await busyFor(db, ids, d, 1);
      const clash = overlaps(busy, s0, e0);
      const busyNames = [...new Set(clash.map((c) => people.find((p) => p.id === c.user)?.name))];
      if (clash.length && !b.override) throw new Bad(`${busyNames.join(', ')} ${busyNames.length === 1 ? 'is' : 'are'} busy then. Tick "Block anyway" to book over it.`);
      const r = await notifyScript(await notifyUrl(db), { action: 'calendar', op: 'createTimed', calendarId: '', title,
        start: new Date(s0).toISOString(), end: new Date(e0).toISOString(), guests: people.map((p) => p.email).join(','), sendInvites: b.invite !== false,
        description: `${details}${details ? '\n\n' : ''}Blocked by ${nameOf(me)} from the Invincible YOU dashboard.` }).catch((e) => { throw new Bad(e.message); });
      if (!r.eventId) throw new Bad('Google Calendar did not create the event');
      eventCache.clear(); // the calendar shows it on the next look
      let done = `Blocked "${title}" on ${fmt(d)}, ${start}–${end}, for ${people.map((p) => p.name).join(', ')}.${clash.length ? ` It overlaps with ${busyNames.join(', ')}'s other plans.` : ''}`;
      if (ptPick) {
        // On a Project Tracker task: its due date becomes the slot's date, the details go into its remarks.
        try {
          const owners = (await db`select owner_id from pt_owner_links where user_id = any(${people.map((p) => p.id)})`).map((x) => x.owner_id);
          const t = await pt(await ptPerson(db, me), 'POST', 'apply', { body: { ...ptPick, date: d, ownerIds: owners,
            log: `Calendar slot blocked: "${title}", ${fmt(d)} ${start}–${end}, with ${people.map((p) => p.name).join(', ')}` } });
          await db`insert into calendar_task_links (event_id, stage_id, project_id, event_date, start_time, end_time, created_by)
                   values (${r.eventId}, ${t.stageId}, ${t.projectId}, ${d}, ${start}, ${end}, ${me.id})`;
          done += ` Project Tracker: "${t.stageName}" in ${t.projectName} is now due ${fmt(d)}.`;
        } catch (e) {
          done += ` But the Project Tracker was not updated: ${e.message}`;
        }
      }
      return done;
    }
    case 'answerInvite': {
      // Accept / Maybe / Decline on the invitee's own calendar, as them. Admins may answer for anyone.
      const k = text(b.key, 300, true);
      const [uidText, ...rest] = k.split(':');
      const uid = id(uidText);
      if (uid !== me.id && me.role !== 'admin') throw new Bad('You can only answer your own invitations');
      const [who] = await db`select email, coalesce(nullif(name, ''), profile->>'name', email) as name from users where id = ${uid} and active`;
      if (!who) throw new Bad('That person was not found');
      const response = { yes: 'accepted', maybe: 'tentative', no: 'declined' }[b.response];
      try {
        await answerInvitation(who.email, rest.join(':'), text(b.at, 40), Boolean(b.allDay), response, text(b.comment, 500));
      } catch (e) { throw new Bad(e.message); }
      inviteCache.clear();
      const said = { accepted: 'Accepted', tentative: 'Answered maybe', declined: 'Declined' }[response];
      return `${said}${uid === me.id ? '' : ` for ${who.name}`}. The organiser has been told.`;
    }
    case 'googleTest': {
      adminOnly(me);
      if (!saInfo()) throw new Bad(saKeyProblem());
      try { await testAccess(me.email); } catch (e) { throw new Bad(e.message); }
      return `Working: the dashboard can answer invitations in ${me.email}'s calendar, and so in everyone's.`;
    }
    case 'dismissInvite': {
      const k = text(b.key, 300, true);
      if (b.undo) await db`delete from invite_dismissals where user_id = ${me.id} and event_key = ${k}`;
      else await db`insert into invite_dismissals (user_id, event_key) values (${me.id}, ${k}) on conflict do nothing`;
      return;
    }
    case 'deleteChecklist':
      adminOnly(me);
      await db`delete from hr_checklists where user_id = ${id(b.userId)} and kind = ${b.kind === 'exit' ? 'exit' : 'onboarding'}`;
      return;
    case 'docsFolder': {
      const uid = ownerOf(me, b.userId);
      const folder = b.folder ? folderId(b.folder) : '';
      let name = '';
      if (folder) name = (await drive(db, { op: 'check', folderId: folder })).name;
      await db`update users set docs_folder = ${folder} where id = ${uid}`;
      return folder ? `Saved. Documents go into the Drive folder "${name}".` : 'Folder removed.';
    }
    case 'docPresets': {
      adminOnly(me);
      const names = [...new Set((Array.isArray(b.names) ? b.names : []).map((n) => String(n ?? '').trim()).filter(Boolean).map(folderName))].slice(0, 30);
      await db`insert into settings (key, value) values ('docPresets', ${JSON.stringify(names)}) on conflict (key) do update set value = excluded.value`;
      return 'Preset folders saved. Each person gets them the next time their documents are opened.';
    }
    case 'docMkdir': {
      const folder = await folderOf(db, ownerOf(me, b.userId));
      const r = await drive(db, { op: 'mkdir', folderId: folder, in: b.in ? text(b.in, 200) : '', name: folderName(b.name) });
      return `Folder "${r.name}" ${r.existed ? 'already exists' : 'created'}`;
    }
    case 'docMove': {
      const folder = await folderOf(db, ownerOf(me, b.userId));
      const r = await drive(db, { op: 'move', folderId: folder, fileId: text(b.fileId, 200, true), to: b.to ? text(b.to, 200) : '' });
      return `Moved to ${r.to}`;
    }
    case 'editEntry': {
      const d = await calendarEntry(db, me, b);
      if (!d.canEdit) throw new Bad(d.why || 'You can only change entries in your own calendar');
      const allDay = Boolean(b.isAllDay);
      const ch = { title: text(b.title, 300, true), description: text(b.description, 8000), location: text(b.location, 300), allDay, date: date(b.date), endDate: date(b.endDate || b.date) };
      if (ch.endDate < ch.date) throw new Bad('The end is before the start');
      if (!allDay) {
        ch.start = time(b.start); ch.end = time(b.end);
        if (at(ch.endDate, ch.end) <= at(ch.date, ch.start)) throw new Bad('The end time must be after the start time');
      }
      try { await editEvent(d.actAs, d.calendarId, d.eventId, ch); } catch (e) { throw new Bad(e.message); }
      eventCache.clear(); // the calendar shows the change on the next look
      return `Changed in Google Calendar${d.guests.length > 1 ? '; the guests have been told' : ''}`;
    }
    case 'previewReminder': { // the email as typed (saved or not), for the first person pending that month (or a sample)
      adminOnly(me);
      const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(b.month) ? b.month : istNow().date.slice(0, 7);
      const cfg = { ...(await reminderCfg(db)), ...Object.fromEntries(['subject', 'body', 'followSubject', 'followBody'].map((k) => [k, String(b[k] ?? '')])), firstDay: Number(b.firstDay) || 25 };
      const p = (await defaulters(db, month, cfg)).find((x) => x.pending.length) || { name: 'Sample Person', email: 'their email', pending: ['Salary invoice for this month'] };
      return { preview: { to: p.email, ...reminderMail(cfg, month, p, Boolean(b.follow), b.origin) } };
    }
    case 'reminderSettings':
      adminOnly(me);
      await saveReminderCfg(db, b, Bad);
      return 'Reminder settings saved';
    case 'sendReminders': {
      adminOnly(me);
      const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(b.month) ? b.month : istNow().date.slice(0, 7);
      const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Number.isInteger);
      if (!ids.length) throw new Bad('Tick who to remind');
      const r = await sendReminders(db, { month, follow: Boolean(b.follow), ids, manual: true, by: me.id, today: istNow().date, origin: b.origin, send: (jobs) => mailMany(db, jobs) });
      if (!r.sent && !r.failed.length) return 'Nobody ticked has anything pending for that month';
      return `${r.sent} reminder${r.sent === 1 ? '' : 's'} sent${r.failed.length ? `. Not sent: ${r.failed.join('; ')}` : ''}`;
    }
    case 'uploadDoc': {
      const folder = await folderOf(db, ownerOf(me, b.userId));
      const title = text(b.title, 120, true).replace(/[\\/:*?"<>|]/g, '-');
      const data = String(b.data || '');
      if (data.length > Math.ceil(MAX_DOC_BYTES / 3) * 4 + 4) throw new Bad('The file must be 10 MB or smaller');
      const buf = Buffer.from(data, 'base64');
      if (buf.length > MAX_DOC_BYTES) throw new Bad('The file must be 10 MB or smaller');
      const type = docType(buf);
      if (!type) throw new Bad('Upload a PDF, JPEG or PNG');
      const ext = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' }[type];
      const r = await drive(db, { op: 'upload', folderId: folder, in: b.in ? text(b.in, 200) : '', preset: b.preset ? folderName(b.preset) : '', name: `${title}.${ext}`, mime: type, data });
      return { uploaded: { name: `${title}.${ext}`, url: r.url, folder: r.folder } };
    }
    case 'deleteDoc': {
      const folder = await folderOf(db, ownerOf(me, b.userId));
      await drive(db, { op: 'delete', folderId: folder, fileId: text(b.fileId, 200, true) });
      return;
    }
    default:
      throw new Bad('Unknown action');
  }
}

async function startChecklist(db, userId, kind) {
  const items = CHECKLISTS[kind].map((label) => ({ label, done: false }));
  await db`insert into hr_checklists (user_id, kind, items) values (${userId}, ${kind}, ${JSON.stringify(items)})
           on conflict (user_id, kind) do nothing`;
}

// The daily invoice reminder run (vercel.json crons, about 9 AM India time).
async function reminderRun(db, origin) {
  const cfg = await reminderCfg(db);
  const today = istNow().date;
  const due = cfg.enabled ? dueToday(cfg, today) : '';
  if (!due) return { due: 'none', today };
  return { due, today, ...(await sendReminders(db, { month: today.slice(0, 7), follow: due === 'follow', ids: null, manual: false, by: null, today, origin, send: (jobs) => mailMany(db, jobs) })) };
}

export default async function handler(req, res) {
  if (req.query?.cron) {
    if (!process.env.CRON_SECRET || req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: 'Not allowed' });
    try { return res.status(200).json(await reminderRun(sql(), `https://${req.headers['x-forwarded-host'] || req.headers.host}`)); }
    catch (e) { console.error(e); return res.status(500).json({ error: e.message }); }
  }
  const me = await requireUser(req, res, ['admin', 'management', 'employee']);
  if (!me) return;
  const db = sql();
  try {
    // The files in someone's folder (their own, or anyone's for an admin), read live from Drive.
    if (req.method === 'GET' && req.query.docs) {
      const folder = await folderOf(db, ownerOf(me, req.query.docs));
      const inside = req.query.in ? text(req.query.in, 200) : '';
      return res.status(200).json(await drive(db, { op: 'list', folderId: folder, in: inside, ensure: inside ? [] : await docPresets(db) }));
    }
    if (req.method === 'GET' && req.query.busy) {
      const d = date(req.query.date);
      const { people, busy, errors } = await busyFor(db, userIds(req.query.users), d, 1);
      const [s0, e0] = req.query.start ? [at(d, time(req.query.start)), at(d, time(req.query.end))] : [0, 0];
      return res.status(200).json({ people: people.map((p) => ({ id: p.id, name: p.name })), errors,
        busy: busy.sort((a, b) => a.start - b.start).map((x) => ({ ...show(x), clash: x.start < e0 && x.end > s0 })) });
    }
    if (req.method === 'GET' && req.query.reminders) {
      adminOnly(me);
      const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.reminders) ? req.query.reminders : istNow().date.slice(0, 7);
      const cfg = await reminderCfg(db);
      const people = await defaulters(db, month, cfg);
      const sample = people.find((p) => p.pending.length) || { name: 'Sample Person', email: '', pending: [`Salary invoice for this month`] };
      const origin = `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
      return res.status(200).json({ month, cfg, people, today: istNow().date, cron: Boolean(process.env.CRON_SECRET),
        preview: { first: reminderMail(cfg, month, sample, false, origin), follow: reminderMail(cfg, month, sample, true, origin) } });
    }
    if (req.method === 'GET' && req.query.entry) {
      const { actAs, calendarId, eventId, ...d } = await calendarEntry(db, me, req.query);
      return res.status(200).json(d);
    }
    if (req.method === 'GET' && req.query.invites) return res.status(200).json(await invitesFor(db, me));
    if (req.method === 'GET' && req.query.ptprojects) {
      await syncTaskDates(db);
      return res.status(200).json(await pt(await ptPerson(db, me), 'GET', 'projects'));
    }
    if (req.method === 'GET' && req.query.freeslot) return res.status(200).json(await freeSlots(db, req.query));
    if (req.method === 'GET' && req.query.events) {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.events)) throw new Bad('Pick a month');
      return res.status(200).json(await monthEvents(db, req.query.events));
    }
    if (req.method === 'GET') return res.status(200).json(await readState(db, me));
    if (req.method === 'POST') {
      if (me.role === 'management' && !['addLeave', 'deleteLeave', 'decideLeave', 'calendarPrefs', 'blockSlot', 'answerInvite', 'dismissInvite', 'docsFolder', 'uploadDoc', 'deleteDoc', 'docMkdir', 'docMove', 'editEntry'].includes(req.body?.action)) {
        return res.status(403).json({ error: 'Only an admin can do this' });
      }
      const origin = `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
      const notice = await act(db, me, { ...req.body, origin });
      const extra = notice && typeof notice === 'object' ? notice : { notice: notice || '' };
      return res.status(200).json({ ...(await readState(db, me)), notice: '', ...extra });
    }
    res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    if (e instanceof Bad) return res.status(400).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: 'Something went wrong, please try again' });
  }
}
