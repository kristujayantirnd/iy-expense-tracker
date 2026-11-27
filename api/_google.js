// Google Calendar as a person in the organisation, through a service account with domain-wide delegation
// (scope calendar.events only). The key is the GOOGLE_SA_KEY environment variable: the key file's JSON, or it
// base64-encoded. Used to answer calendar invitations from People, Block a slot, Invitations.
import { createSign } from 'node:crypto';

export const CAL_SCOPE = 'https://www.googleapis.com/auth/calendar.events';

function saKey() {
  const raw = (process.env.GOOGLE_SA_KEY || '').trim();
  if (!raw) return null;
  try {
    const k = JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
    return k.client_email && k.private_key ? k : null;
  } catch {
    return null;
  }
}
// Why GOOGLE_SA_KEY can't be used, without revealing it (Settings, Email: Test)
export function saKeyProblem() {
  const raw = (process.env.GOOGLE_SA_KEY || '').trim();
  if (!raw) return 'GOOGLE_SA_KEY is not set yet';
  if (saKey()) return '';
  let k = null;
  try { k = JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8')); } catch {}
  if (!k) return `GOOGLE_SA_KEY is set (${raw.length} characters, starting "${raw[0]}") but isn't the key file's text: paste the whole JSON file, from { to }`;
  return `GOOGLE_SA_KEY is JSON but not a service account key (it has ${Object.keys(k).slice(0, 6).join(', ') || 'no fields'}): use Keys, Add key, JSON on the service account`;
}
export const saInfo = () => { const k = saKey(); return k ? { clientId: k.client_id, email: k.client_email } : null; };

const tokens = new Map(); // `${person}|${scope}` -> { token, exp }, kept while this server instance runs
export async function googleToken(subject, scope = CAL_SCOPE) {
  const key = saKey();
  if (!key) throw new Error('Answering from the dashboard is not set up yet (Settings, Email)');
  const k = `${subject}|${scope}`;
  const hit = tokens.get(k);
  if (hit && hit.exp > Date.now() + 60e3) return hit.token;
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iss: key.client_email, sub: subject, scope, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
  const sig = createSign('RSA-SHA256').update(unsigned).sign(key.private_key, 'base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) {
    const why = d.error_description || d.error || `HTTP ${res.status}`;
    throw new Error(/unauthorized_client|Client is unauthorized/i.test(why)
      ? 'Google refused: add the service account\'s client ID under Domain-wide delegation with the calendar.events scope (Settings, Email)'
      : `Google sign-in failed: ${why}`);
  }
  tokens.set(k, { token: d.access_token, exp: Date.now() + d.expires_in * 1000 });
  return d.access_token;
}

async function gcal(person, path, { method = 'GET', body } = {}) {
  const token = await googleToken(person);
  const res = await fetch(`https://www.googleapis.com/calendar/v3/${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google Calendar: ${d.error?.message || `HTTP ${res.status}`}`);
  return d;
}

// Can the service account act for this person? (Settings, Email: Test)
export async function testAccess(person) {
  await gcal(person, `calendars/primary/events?maxResults=1&timeMin=${encodeURIComponent(new Date().toISOString())}`);
}

// Sets this person's answer (accepted, tentative, declined) on their own copy of an invitation, found by its iCalendar
// id (the id Apps Script gives) near its start, and lets the organiser know, as if they had answered in Google Calendar.
// A repeating event: only the occurrence at that start is answered.
export async function answerInvitation(person, icalUid, start, allDay, response, comment = '') {
  if (!['accepted', 'tentative', 'declined'].includes(response)) throw new Error('Pick Accept, Maybe or Decline');
  const t = Date.parse(start);
  const window = allDay ? [t - 864e5, t + 2 * 864e5] : [t - 6e4, t + 6e4];
  const find = async (timed) => {
    const q = new URLSearchParams({ iCalUID: icalUid, singleEvents: 'true', maxResults: '20', showDeleted: 'false' });
    if (timed) { q.set('timeMin', new Date(window[0]).toISOString()); q.set('timeMax', new Date(window[1]).toISOString()); }
    return (await gcal(person, `calendars/primary/events?${q}`)).items || [];
  };
  const items = Number.isFinite(t) ? await find(true) : [];
  const ev = items[0] || (await find(false))[0];
  if (!ev) throw new Error('That invitation is no longer in their calendar');
  const attendees = ev.attendees || [];
  const me = attendees.find((a) => a.self) || attendees.find((a) => String(a.email).toLowerCase() === person.toLowerCase());
  if (!me) throw new Error('They are not a guest of that event');
  me.responseStatus = response;
  if (comment) me.comment = comment;
  await gcal(person, `calendars/primary/events/${encodeURIComponent(ev.id)}?sendUpdates=all`, { method: 'PATCH', body: { attendees } });
}
