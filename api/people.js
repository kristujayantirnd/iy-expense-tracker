// People: team directory, leave calendar, company holidays, onboarding / exit checklists, personal documents.
// GET               -> page state (what this person may see)
// GET ?doc=<id>     -> a document's file (its owner or an admin)
// POST {action,...} -> change something, answers with the new state
// Admin edits everything. Management sees everything but documents and logs its own leave.
// Employees see the directory, everyone's leave and the holidays, and manage their own leave and documents.
// The Finance Team has no access.
import { put, get, del } from '@vercel/blob';
import { sql, requireUser, ptAccess } from './_lib.js';

const MAX_DOC_BYTES = 2 * 1024 * 1024;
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
  const [people, leaves, holidays, checklists, documents, [ptLink]] = await Promise.all([
    db`select id, coalesce(nullif(name, ''), nullif(profile->>'name', ''), email) as name, email, role, active, team,
              reports_to as "reportsTo", work_email as "workEmail", coalesce(profile->>'phone', '') as phone,
              to_char(join_date, 'YYYY-MM-DD') as "joinDate", to_char(exit_date, 'YYYY-MM-DD') as "exitDate",
              case when ${staff} then exit_reason else '' end as "exitReason"
       from users where role <> 'finance' order by active desc, 2`,
    db`select l.id, l.user_id as "userId", l.kind, to_char(l.start_date, 'YYYY-MM-DD') as start, to_char(l.end_date, 'YYYY-MM-DD') as "end",
              l.note, l.created_by as "createdBy"
       from leaves l where l.end_date >= current_date - interval '13 months' order by l.start_date`,
    db`select to_char(day, 'YYYY-MM-DD') as day, name from holidays order by day`,
    db`select user_id as "userId", kind, items from hr_checklists where ${staff} or user_id = ${me.id}`,
    db`select d.id, d.user_id as "userId", d.title, d.content_type as "contentType", d.size,
              to_char(d.created_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as uploaded
       from hr_documents d where ${admin} or d.user_id = ${me.id} order by d.created_at desc`,
    db`select 1 from pt_owner_links where user_id = ${me.id} limit 1`,
  ]);
  return {
    me: { id: me.id, name: me.name || me.email, email: me.email, role: me.role, extraRoles: me.extra_roles, ptLinked: ptAccess(ptLink, me.extra_roles) },
    people, leaves, holidays, checklists, documents, kinds: KINDS,
  };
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
      await db`insert into leaves (user_id, kind, start_date, end_date, note, created_by)
               values (${uid}, ${b.kind}, ${start}, ${end}, ${text(b.note, 300)}, ${me.id})`;
      return;
    }
    case 'deleteLeave': {
      const rows = await db`delete from leaves where id = ${id(b.id)} and (${me.role === 'admin'} or user_id = ${me.id}) returning id`;
      if (!rows.length) throw new Bad('That entry was not found');
      return;
    }
    case 'addHoliday':
      adminOnly(me);
      await db`insert into holidays (day, name) values (${date(b.day)}, ${text(b.name, 80, true)})
               on conflict (day) do update set name = excluded.name`;
      return;
    case 'deleteHoliday':
      adminOnly(me);
      await db`delete from holidays where day = ${date(b.day)}`;
      return;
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
    case 'deleteChecklist':
      adminOnly(me);
      await db`delete from hr_checklists where user_id = ${id(b.userId)} and kind = ${b.kind === 'exit' ? 'exit' : 'onboarding'}`;
      return;
    case 'uploadDoc': {
      const uid = ownerOf(me, b.userId);
      const title = text(b.title, 120, true);
      const data = String(b.data || '');
      if (data.length > Math.ceil(MAX_DOC_BYTES / 3) * 4 + 4) throw new Bad('The file must be 2 MB or smaller');
      const buf = Buffer.from(data, 'base64');
      if (buf.length > MAX_DOC_BYTES) throw new Bad('The file must be 2 MB or smaller');
      const type = docType(buf);
      if (!type) throw new Bad('Upload a PDF, JPEG or PNG');
      const blob = await put(`hr-docs/${uid}/${Date.now()}.${type.split('/')[1]}`, buf, { access: 'private', contentType: type, addRandomSuffix: true });
      await db`insert into hr_documents (user_id, title, pathname, content_type, size, uploaded_by)
               values (${uid}, ${title}, ${blob.pathname}, ${type}, ${buf.length}, ${me.id})`;
      return;
    }
    case 'deleteDoc': {
      const [row] = await db`delete from hr_documents where id = ${id(b.id)} and (${me.role === 'admin'} or user_id = ${me.id}) returning pathname`;
      if (!row) throw new Bad('That document was not found');
      await del(row.pathname).catch(() => {}); // the record is gone either way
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

export default async function handler(req, res) {
  const me = await requireUser(req, res, ['admin', 'management', 'employee']);
  if (!me) return;
  const db = sql();
  try {
    if (req.method === 'GET' && req.query.doc) {
      const [row] = await db`select pathname, content_type, title from hr_documents
                             where id = ${id(req.query.doc)} and (${me.role === 'admin'} or user_id = ${me.id})`;
      if (!row) return res.status(404).json({ error: 'Document not found' });
      const file = await get(row.pathname, { access: 'private' });
      if (!file || file.statusCode !== 200) return res.status(410).json({ error: 'This file is no longer in storage' });
      res.setHeader('Content-Type', row.content_type);
      res.setHeader('Content-Disposition', `inline; filename="${row.title.replace(/[^\w .-]/g, '_')}"`);
      return res.status(200).send(Buffer.from(await new Response(file.stream).arrayBuffer()));
    }
    if (req.method === 'GET') return res.status(200).json(await readState(db, me));
    if (req.method === 'POST') {
      if (me.role === 'management' && !['addLeave', 'deleteLeave', 'uploadDoc', 'deleteDoc'].includes(req.body?.action)) {
        return res.status(403).json({ error: 'Only an admin can do this' });
      }
      await act(db, me, req.body || {});
      return res.status(200).json(await readState(db, me));
    }
    res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    if (e instanceof Bad) return res.status(400).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: 'Something went wrong, please try again' });
  }
}
