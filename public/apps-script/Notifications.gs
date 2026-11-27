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
        return { id: e.getId(), at: allDay ? d(e.getAllDayStartDate()) : e.getStartTime().toISOString(), title: e.getTitle() || 'Busy', private: vis === CalendarApp.Visibility.PRIVATE || vis === CalendarApp.Visibility.CONFIDENTIAL,
          start: d(allDay ? e.getAllDayStartDate() : e.getStartTime()), end: d(end),
          time: allDay ? '' : Utilities.formatDate(e.getStartTime(), tz, 'HH:mm') };
      }) };
    } catch (err) {
      return { error: String(err.message || err) };
    }
  }) };
}

// A person's documents folder (b.folderId) and the folders inside it: check access, list, create a folder, upload,
// move a file between its folders, or move a file to the trash. Nothing outside that folder is ever touched.
function drive_(b) {
  let root;
  try { root = DriveApp.getFolderById(b.folderId); root.getName(); }
  catch (err) { return { error: 'Cannot open that Drive folder. Share it with ' + Session.getEffectiveUser().getEmail() + ' as Editor.' }; }
  // The folder (root or one inside it) that this request is about
  const folderIn = function (id) {
    if (!id || id === root.getId()) return root;
    const f = DriveApp.getFolderById(id);
    if (!inside_(f, root.getId())) throw new Error('That folder is not in this documents folder');
    return f;
  };
  const child = function (parent, name, create) {
    const it = parent.getFoldersByName(name);
    if (it.hasNext()) return { folder: it.next(), existed: true };
    return create ? { folder: parent.createFolder(name), existed: false } : null;
  };
  try {
    if (b.op === 'check') {
      const P = DriveApp.Permission;
      if ([P.OWNER, P.EDIT, P.ORGANIZER, P.FILE_ORGANIZER].indexOf(root.getAccess(Session.getEffectiveUser())) === -1) {
        return { error: 'The folder is shared as view only. Give ' + Session.getEffectiveUser().getEmail() + ' Editor access.' };
      }
      return { name: root.getName() };
    }
    if (b.op === 'list') {
      (b.ensure || []).forEach(function (n) { child(root, n, true); }); // preset folders
      const folder = folderIn(b['in']);
      const path = [];
      for (let f = folder, n = 0; f && n < 12; n++) {
        path.unshift({ id: f.getId(), name: f.getId() === root.getId() ? 'My documents' : f.getName() });
        if (f.getId() === root.getId()) break;
        const ps = f.getParents();
        f = ps.hasNext() ? ps.next() : null;
      }
      const folders = [];
      const fi = folder.getFolders();
      while (fi.hasNext() && folders.length < 200) { const f = fi.next(); folders.push({ id: f.getId(), name: f.getName(), url: f.getUrl() }); }
      folders.sort(function (x, y) { return x.name.localeCompare(y.name); });
      const files = [];
      const it = folder.getFiles();
      while (it.hasNext() && files.length < 500) {
        const f = it.next();
        files.push({ id: f.getId(), name: f.getName(), url: f.getUrl(), size: f.getSize(), updated: Utilities.formatDate(f.getLastUpdated(), 'Asia/Kolkata', 'yyyy-MM-dd') });
      }
      files.sort(function (x, y) { return y.updated.localeCompare(x.updated) || x.name.localeCompare(y.name); });
      return { folder: { id: folder.getId(), name: path[path.length - 1].name, url: folder.getUrl() }, path: path, folders: folders, files: files, tree: tree_(root) };
    }
    if (b.op === 'mkdir') {
      const r = child(folderIn(b['in']), b.name, true);
      return { id: r.folder.getId(), name: r.folder.getName(), existed: r.existed };
    }
    if (b.op === 'upload') {
      const target = b.preset ? child(root, b.preset, true).folder : folderIn(b['in']);
      const f = target.createFile(Utilities.newBlob(Utilities.base64Decode(b.data), b.mime, b.name));
      return { id: f.getId(), url: f.getUrl(), folder: target.getId() === root.getId() ? 'My documents' : target.getName() };
    }
    if (b.op === 'move') {
      const f = DriveApp.getFileById(b.fileId);
      if (!inside_(f, root.getId())) return { error: 'That file is not in this documents folder' };
      const to = folderIn(b.to);
      f.moveTo(to);
      return { to: to.getId() === root.getId() ? 'My documents' : to.getName() };
    }
    if (b.op === 'delete') {
      const f = DriveApp.getFileById(b.fileId);
      if (!inside_(f, root.getId())) return { error: 'That file is not in this documents folder' };
      f.setTrashed(true);
      return { ok: true };
    }
    return { error: 'Unknown Drive operation' };
  } catch (err) {
    return { error: String(err.message || err) };
  }
}

// Is this file or folder somewhere inside the folder rootId (up to 10 levels down)?
function inside_(item, rootId) {
  let level = [item];
  for (let depth = 0; depth < 10 && level.length; depth++) {
    const next = [];
    for (let i = 0; i < level.length; i++) {
      let ps;
      try { ps = level[i].getParents(); } catch (e) { continue; }
      while (ps.hasNext()) { const p = ps.next(); if (p.getId() === rootId) return true; next.push(p); }
    }
    level = next;
  }
  return false;
}

// Every folder inside the documents folder (for "Move to" and the upload folder picker), 4 levels, 300 at most.
function tree_(root) {
  const out = [{ id: root.getId(), path: 'My documents' }];
  const walk = function (f, path, depth) {
    if (depth > 4 || out.length >= 300) return;
    const subs = [];
    const it = f.getFolders();
    while (it.hasNext()) subs.push(it.next());
    subs.sort(function (x, y) { return x.getName().localeCompare(y.getName()); });
    subs.forEach(function (s) { if (out.length < 300) { out.push({ id: s.getId(), path: path + ' / ' + s.getName() }); walk(s, path + ' / ' + s.getName(), depth + 1); } });
  };
  walk(root, 'My documents', 1);
  return out;
}

function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

// Run once from the editor to grant Gmail, Calendar and Drive access before deploying (and again after updating).
// It makes and deletes a test folder, so Google asks for full Drive access (needed to save documents and make folders).
function authorize() {
  GmailApp.getAliases();
  CalendarApp.getDefaultCalendar();
  DriveApp.createFolder('IY dashboard access check').setTrashed(true);
  Logger.log('All set for ' + Session.getEffectiveUser().getEmail() + '. Now Deploy > Manage deployments > Edit > Version: New version > Deploy.');
}
