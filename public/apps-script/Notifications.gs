// Invincible YOU – notification emails (People: leave applications and decisions), the leave calendar, other
// calendars shown on the People calendar, and people's document folders (each person shares their Drive folder with this account as Editor).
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
  if (b.action === 'drive') return out_(drive_(b));
  if (b.action === 'events') return out_(events_(b));
  if (b.action === 'busy') return out_(busy_(b));
  if (b.action === 'invites') return out_(invites_(b));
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
    if (b.op === 'move') {
      // A task's due date changed in the Project Tracker: same times, new date.
      const ev = cal.getEventById(b.eventId);
      if (!ev) return { error: 'event not found' };
      ev.setTime(new Date(b.start), new Date(b.end));
      return { ok: true };
    }
    if (b.op === 'createTimed') {
      // A slot blocked from People: the chosen people are guests, so it shows in their calendars.
      const ev = cal.createEvent(b.title, new Date(b.start), new Date(b.end), { description: b.description || '', guests: b.guests || '', sendInvites: Boolean(b.sendInvites) });
      return { eventId: ev.getId() };
    }
    const day = (s) => Utilities.parseDate(s, cal.getTimeZone(), 'yyyy-MM-dd');
    const ev = cal.createAllDayEvent(b.title, day(b.start), day(b.endExclusive), { description: b.description || '', guests: b.guest || '', sendInvites: false });
    return { eventId: ev.getId() };
  } catch (err) {
    return { error: String(err.message || err) };
  }
}

// Opens a calendar this account can read; another person's calendar is added to this account's list (hidden)
// the first time, because getCalendarById only finds calendars already in the list.
function openCal_(id) {
  let cal = CalendarApp.getCalendarById(id);
  if (!cal) cal = CalendarApp.subscribeToCalendar(id, { hidden: true, selected: false });
  if (!cal) throw new Error('no access');
  return cal;
}

// Busy times of people's calendars between from (inclusive) and to (exclusive) dates, for Block a slot: exact start and
// end (ISO), or the dates of an all-day event (end exclusive).
function busy_(b) {
  const tz = 'Asia/Kolkata';
  const allDayTz = Session.getScriptTimeZone();
  const from = Utilities.parseDate(b.from, tz, 'yyyy-MM-dd');
  const to = Utilities.parseDate(b.to, tz, 'yyyy-MM-dd');
  return { calendars: (b.calendars || []).map(function (id) {
    try {
      return { events: openCal_(id).getEvents(from, to).slice(0, 1000).map(function (e) {
        const vis = e.getVisibility();
        const base = { title: e.getTitle() || 'Busy', private: vis === CalendarApp.Visibility.PRIVATE || vis === CalendarApp.Visibility.CONFIDENTIAL };
        if (e.isAllDayEvent()) {
          base.allDay = true;
          base.startDate = Utilities.formatDate(e.getAllDayStartDate(), allDayTz, 'yyyy-MM-dd');
          base.endDate = Utilities.formatDate(e.getAllDayEndDate(), allDayTz, 'yyyy-MM-dd');
        } else {
          base.start = e.getStartTime().toISOString();
          base.end = e.getEndTime().toISOString();
        }
        return base;
      }) };
    } catch (err) {
      return { error: 'no access (' + String(err.message || err) + ')' };
    }
  }) };
}

// Invitations from outside the organisation in people's calendars (from inclusive, to exclusive dates): events whose
// creators are all outside b.domain, with that person's own answer (INVITED = not answered yet).
function invites_(b) {
  const tz = 'Asia/Kolkata';
  const allDayTz = Session.getScriptTimeZone();
  const from = Utilities.parseDate(b.from, tz, 'yyyy-MM-dd');
  const to = Utilities.parseDate(b.to, tz, 'yyyy-MM-dd');
  const inside = (email) => String(email || '').toLowerCase().endsWith('@' + b.domain);
  return { calendars: (b.calendars || []).map(function (id) {
    try {
      const events = openCal_(id).getEvents(from, to).filter(function (e) {
        const creators = e.getCreators();
        return creators.length && !creators.some(inside);
      }).slice(0, 200).map(function (e) {
        const guest = e.getGuestByEmail(id);
        const vis = e.getVisibility();
        const allDay = e.isAllDayEvent();
        return { id: e.getId(), title: e.getTitle() || '(no title)', creator: e.getCreators()[0], location: e.getLocation() || '',
          status: guest ? String(guest.getGuestStatus()) : '', private: vis === CalendarApp.Visibility.PRIVATE || vis === CalendarApp.Visibility.CONFIDENTIAL,
          allDay: allDay,
          start: allDay ? Utilities.formatDate(e.getAllDayStartDate(), allDayTz, 'yyyy-MM-dd') : e.getStartTime().toISOString(),
          end: allDay ? Utilities.formatDate(e.getAllDayEndDate(), allDayTz, 'yyyy-MM-dd') : e.getEndTime().toISOString() };
      });
      return { events: events };
    } catch (err) {
      return { error: 'no access (' + String(err.message || err) + ')' };
    }
  }) };
}

// Events of the organisation calendars between from (inclusive) and to (exclusive), yyyy-MM-dd, for the People
// calendar (organisation calendars, and each person's own calendar by their email address). A calendar shared as
// free/busy only gives events without titles; they show as "Busy". Private events are flagged so the app hides them.
function events_(b) {
  const tz = 'Asia/Kolkata';
  const day = (d) => Utilities.formatDate(d, tz, 'yyyy-MM-dd');
  const allDayTz = Session.getScriptTimeZone(); // all-day dates are midnights in the script's own time zone
  const from = Utilities.parseDate(b.from, tz, 'yyyy-MM-dd');
  const to = Utilities.parseDate(b.to, tz, 'yyyy-MM-dd');
  return { calendars: (b.calendars || []).map(function (id) {
    try {
      // getCalendarById only finds calendars already in this account's list, so another person's calendar is
      // added once (hidden, unselected); that only works if sharing lets this account read it.
      let cal;
      try { cal = openCal_(id); } catch (err) { return { error: 'no access (' + String(err.message || err) + ')' }; }
      return { events: cal.getEvents(from, to).slice(0, 500).map(function (e) {
        const allDay = e.isAllDayEvent();
        const end = allDay ? new Date(e.getAllDayEndDate().getTime() - 864e5) : new Date(e.getEndTime().getTime() - 1);
        const d = (x) => Utilities.formatDate(x, allDay ? allDayTz : tz, 'yyyy-MM-dd');
        const vis = e.getVisibility();
        return { title: e.getTitle() || 'Busy', private: vis === CalendarApp.Visibility.PRIVATE || vis === CalendarApp.Visibility.CONFIDENTIAL,
          start: d(allDay ? e.getAllDayStartDate() : e.getStartTime()), end: d(end),
          time: allDay ? '' : Utilities.formatDate(e.getStartTime(), tz, 'HH:mm') };
      }) };
    } catch (err) {
      return { error: String(err.message || err) };
    }
  }) };
}

// A person's documents folder: check access, list, upload, or move one of its files to the trash.
function drive_(b) {
  let folder;
  try { folder = DriveApp.getFolderById(b.folderId); folder.getName(); }
  catch (err) { return { error: 'Cannot open that Drive folder. Share it with ' + Session.getEffectiveUser().getEmail() + ' as Editor.' }; }
  try {
    if (b.op === 'check') {
      const P = DriveApp.Permission;
      if ([P.OWNER, P.EDIT, P.ORGANIZER, P.FILE_ORGANIZER].indexOf(folder.getAccess(Session.getEffectiveUser())) === -1) {
        return { error: 'The folder is shared as view only. Give ' + Session.getEffectiveUser().getEmail() + ' Editor access.' };
      }
      return { name: folder.getName() };
    }
    if (b.op === 'list') {
      const files = [];
      const it = folder.getFiles();
      while (it.hasNext() && files.length < 500) {
        const f = it.next();
        files.push({ id: f.getId(), name: f.getName(), url: f.getUrl(), size: f.getSize(), updated: Utilities.formatDate(f.getLastUpdated(), 'Asia/Kolkata', 'yyyy-MM-dd') });
      }
      files.sort((x, y) => y.updated.localeCompare(x.updated) || x.name.localeCompare(y.name));
      return { folder: { name: folder.getName(), url: folder.getUrl() }, files: files };
    }
    if (b.op === 'upload') {
      const f = folder.createFile(Utilities.newBlob(Utilities.base64Decode(b.data), b.mime, b.name));
      return { id: f.getId(), url: f.getUrl() };
    }
    if (b.op === 'delete') {
      const f = DriveApp.getFileById(b.fileId);
      let inFolder = false;
      const parents = f.getParents();
      while (parents.hasNext()) if (parents.next().getId() === folder.getId()) inFolder = true;
      if (!inFolder) return { error: 'That file is not in this documents folder' };
      f.setTrashed(true);
      return { ok: true };
    }
    return { error: 'Unknown Drive operation' };
  } catch (err) {
    return { error: String(err.message || err) };
  }
}

function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

// Run once from the editor to grant Gmail, Calendar and Drive access before deploying (and again after updating).
function authorize() { GmailApp.getAliases(); CalendarApp.getDefaultCalendar(); DriveApp.getRootFolder(); }
