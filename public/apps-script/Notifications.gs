// Invincible YOU – notification emails (People: leave applications and decisions) and the leave calendar.
// Paste into a new Apps Script project while signed in as notifications@invincibleyou.world,
// then Deploy > New deployment > Web app: Execute as "Me", Who has access "Anyone". Paste the /exec link
// into People > Email settings. Emails go out from this account, with the person's name as the sender
// name and their address as Reply-To.
const KEY = '__KEY__';

function doPost(e) {
  let b;
  try { b = JSON.parse(e.postData.contents); } catch (err) { return out_({ error: 'Bad request' }); }
  if (b.key !== KEY) return out_({ error: 'Wrong key: copy the script again from People > Email settings' });
  if (b.action === 'ping') return out_({ ok: true, account: Session.getEffectiveUser().getEmail() });
  if (b.action === 'calendar') return out_(calendar_(b));
  if (b.action !== 'sendJobs') return out_({ error: 'Unknown action' });
  return out_({ results: (b.jobs || []).map(send_) });
}

function send_(job) {
  try {
    const options = { htmlBody: job.html, name: job.name || 'Invincible YOU' };
    if (job.replyTo) options.replyTo = job.replyTo;
    if (job.cc && job.cc.length) options.cc = job.cc.join(',');
    GmailApp.sendEmail([].concat(job.to).join(','), job.subject, 'Please view this email in an HTML-compatible client.', options);
    return { result: 'sent' };
  } catch (err) {
    return { result: 'failed', error: String(err.message || err) };
  }
}

// Approved leave as an all-day event, with the employee as a guest so it shows in their own calendar too.
// calendarId empty = this account's own calendar.
function calendar_(b) {
  try {
    const cal = b.calendarId ? CalendarApp.getCalendarById(b.calendarId) : CalendarApp.getDefaultCalendar();
    if (!cal) return { error: 'This account cannot open the calendar ' + b.calendarId + '. Share it with this account ("Make changes to events").' };
    if (b.op === 'delete') {
      const ev = cal.getEventById(b.eventId);
      if (ev) ev.deleteEvent();
      return { ok: true };
    }
    const day = (s) => Utilities.parseDate(s, cal.getTimeZone(), 'yyyy-MM-dd');
    const ev = cal.createAllDayEvent(b.title, day(b.start), day(b.endExclusive), { description: b.description || '', guests: b.guest || '', sendInvites: false });
    return { eventId: ev.getId() };
  } catch (err) {
    return { error: String(err.message || err) };
  }
}

function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

// Run once from the editor to grant Gmail and Calendar access before deploying (and again after updating).
function authorize() { GmailApp.getAliases(); CalendarApp.getDefaultCalendar(); }
