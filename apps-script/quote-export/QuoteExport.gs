/**
 * OA – supplier quote export (READ-ONLY on Gmail)
 * ------------------------------------------------
 * Run once, inside the mailbox's own Google account. It finds supplier quotes from the last 12 months and copies
 *   • one row per quote email into "quote-emails-001.csv", "-002" … (dates, sender, subject, amounts seen, the email text), and
 *   • the attachments (PDF, Excel, Word, CSV, photos) into the same Drive folder,
 * so the prices can be pulled into a price table afterwards.
 *
 * It never sends, changes, labels or deletes email (gmail.readonly). In Drive it can only see the files it creates
 * itself (drive.file): nothing else in the account is readable to it.
 *
 * How (5 minutes):
 *  1. script.google.com → New project → name it "Quote export" → paste this whole file over Code.gs.
 *  2. Project Settings (gear) → tick "Show appsscript.json" → open appsscript.json → paste the manifest given with this file.
 *  3. Run start() → allow the permissions. It works in batches of about 5 minutes and starts the next batch itself
 *     until it is done (a big mailbox can take an hour or two). View → Executions shows progress; status() logs it.
 *  4. When the log says DONE, share the Drive folder "Supplier quotes export (…)" with the person who builds the table.
 *  To start over: run reset(), then start().
 */
const MONTHS = 12;
const OWN_DOMAIN = '';          // our email domain; blank = the domain of this mailbox
const EXTRA_QUERY = '';         // optional extra Gmail search, e.g. 'from:(galmfg.com OR wurtec.com)'
const MAX_ATTACH_MB = 15;
const BATCH_MINUTES = 4.5;      // Apps Script stops a run at 6 minutes
const WORDS = '(quote OR quotes OR quotation OR quoted OR pricing OR "price list" OR price OR prices OR estimate OR proforma OR ' +
              '"pro forma" OR "sales order" OR "order confirmation" OR filename:quote OR filename:quotation OR filename:estimate)';
const KEEP_TYPES = /pdf|spreadsheet|excel|csv|msword|wordprocessing|officedocument|image\/(png|jpe?g|heic)/i;
const HEAD = ['thread_id', 'message_id', 'we_asked_at', 'received_at', 'from_name', 'from_email', 'from_domain', 'to',
              'subject', 'amounts_seen', 'attachments', 'attachment_links', 'gmail_link', 'text'];

function start() {
  const p = PropertiesService.getScriptProperties();
  if (p.getProperty('state') === 'done') { Logger.log('Already DONE. Run reset() first to export again.'); return; }
  if (!p.getProperty('folderId')) {
    const me = Gmail.Users.getProfile('me').emailAddress.toLowerCase();
    const folder = Drive.Files.create({ name: 'Supplier quotes export (' + me + ', ' + new Date().toISOString().slice(0, 10) + ')',
                                        mimeType: 'application/vnd.google-apps.folder' });
    p.setProperties({ folderId: folder.id, part: '0', state: 'running', threads: '0', rows: '0', files: '0' });
  }
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'continueExport') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('continueExport').timeBased().everyMinutes(10).create();
  continueExport();
}

function continueExport() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;            // the previous batch is still running
  try { batch_(); } finally { lock.releaseLock(); }
}

function status() {
  const p = PropertiesService.getScriptProperties().getProperties();
  Logger.log((p.state === 'done' ? 'DONE. ' : 'Running. ') + p.threads + ' threads read, ' + p.rows + ' quote emails, ' + p.files + ' attachments saved. ' +
             'Folder: https://drive.google.com/drive/folders/' + p.folderId);
}

function reset() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  PropertiesService.getScriptProperties().deleteAllProperties();
  Logger.log('Reset. The old Drive folder is left as it is.');
}

function query_() {
  return 'newer_than:' + MONTHS + 'm ' + WORDS + ' -in:chats -category:promotions -category:social' + (EXTRA_QUERY ? ' ' + EXTRA_QUERY : '');
}

function batch_() {
  const p = PropertiesService.getScriptProperties();
  if (p.getProperty('state') === 'done') return;
  const t0 = Date.now();
  const me = Gmail.Users.getProfile('me').emailAddress.toLowerCase();
  const own = (OWN_DOMAIN || me.split('@')[1]).toLowerCase();
  const folderId = p.getProperty('folderId');
  let pageToken = p.getProperty('pageToken') || '';
  let skip = Number(p.getProperty('skip') || 0);
  let threads = Number(p.getProperty('threads') || 0), rows = Number(p.getProperty('rows') || 0), files = Number(p.getProperty('files') || 0);
  const out = [];
  const save = function (doneNow) {
    if (out.length) writePart_(p, folderId, out.splice(0));
    p.setProperties({ pageToken: pageToken, skip: String(skip), threads: String(threads), rows: String(rows), files: String(files),
                      state: doneNow ? 'done' : 'running' });
  };
  while (true) {
    const res = Gmail.Users.Threads.list('me', { q: query_(), maxResults: 50, pageToken: pageToken || undefined });
    const list = res.threads || [];
    for (let i = skip; i < list.length; i++) {
      if (Date.now() - t0 > BATCH_MINUTES * 60000) { skip = i; save(false); return; }
      try {
        const r = readThread_(list[i].id, me, own, folderId);
        rows += r.rows.length; files += r.files;
        r.rows.forEach(function (x) { out.push(x); });
      } catch (e) { Logger.log('Skipped thread ' + list[i].id + ': ' + e.message); }
      threads++;
      if (out.length >= 40) save(false);
    }
    skip = 0;
    if (!res.nextPageToken) break;
    pageToken = res.nextPageToken;
    save(false);
  }
  save(true);
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'continueExport') ScriptApp.deleteTrigger(t); });
  status();
}

/** One thread → a row per email from outside our domain that looks like a quote; its attachments saved to Drive. */
function readThread_(threadId, me, own, folderId) {
  const th = Gmail.Users.Threads.get('me', threadId, { format: 'full' });
  const msgs = (th.messages || []).slice().sort(function (a, b) { return Number(a.internalDate) - Number(b.internalDate); });
  let askedAt = '';
  const rows = [];
  let files = 0;
  msgs.forEach(function (m) {
    const h = headers_(m);
    const from = addr_(h.from);
    const when = new Date(Number(m.internalDate));
    if (from.email === me || from.domain === own) { if (!askedAt) askedAt = iso_(when); return; }   // ours: the date we asked
    const parts = { text: '', html: '', att: [] };
    walk_(m.payload, parts);
    const text = (parts.text || stripHtml_(parts.html)).replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
    const quoteLike = parts.att.some(function (a) { return KEEP_TYPES.test(a.mimeType) && !/^image\//.test(a.mimeType); }) ||
                      /\$\s?\d|\d+\.\d{2}\b|\b(usd|cad)\b|unit price|per unit|lead time/i.test(text);
    if (!quoteLike) return;
    const names = [], links = [];
    parts.att.forEach(function (a) {
      names.push(a.filename);
      const small = /^image\//.test(a.mimeType) && a.size < 30000;               // logos and signature pictures
      if (!KEEP_TYPES.test(a.mimeType) || small || a.size > MAX_ATTACH_MB * 1048576 || !a.attachmentId) return;
      const data = Gmail.Users.Messages.Attachments.get('me', m.id, a.attachmentId).data;
      const blob = Utilities.newBlob(bytes_(data), a.mimeType, a.filename);
      const name = iso_(when).slice(0, 10) + '_' + (from.domain || 'unknown') + '_' + a.filename;
      const f = Drive.Files.create({ name: name, parents: [folderId] }, blob);
      links.push('https://drive.google.com/file/d/' + f.id + '/view');
      files++;
    });
    rows.push([threadId, m.id, askedAt, iso_(when), from.name, from.email, from.domain, h.to || '', h.subject || '',
               (text.match(/\$\s?\d[\d,]*(\.\d{2})?/g) || []).slice(0, 30).join(' '), names.join(' | '), links.join(' | '),
               'https://mail.google.com/mail/u/' + me + '/#all/' + threadId, text.slice(0, 6000)]);
  });
  return { rows: rows, files: files };
}

function headers_(m) {
  const out = {};
  ((m.payload && m.payload.headers) || []).forEach(function (x) { out[String(x.name).toLowerCase()] = x.value; });
  return out;
}
function addr_(s) {
  const email = ((/[\w.+'\-]+@[\w.\-]+\.[a-z]{2,}/i.exec(String(s || '')) || [''])[0]).toLowerCase();
  const name = String(s || '').replace(/<[^>]*>/, '').replace(/["']/g, '').replace(email, '').trim();
  return { email: email, name: name, domain: email.split('@')[1] || '' };
}
function walk_(part, out) {
  if (!part) return;
  if (part.filename) {
    out.att.push({ filename: part.filename, mimeType: part.mimeType || '', size: Number((part.body && part.body.size) || 0),
                   attachmentId: part.body && part.body.attachmentId });
  } else if (part.body && part.body.data && (part.mimeType === 'text/plain' || part.mimeType === 'text/html')) {
    let text = '';
    try { text = Utilities.newBlob(bytes_(part.body.data)).getDataAsString('UTF-8'); } catch (e) { text = ''; }
    if (part.mimeType === 'text/plain' && !out.text) out.text = text;
    else if (part.mimeType === 'text/html' && !out.html) out.html = text;
  }
  (part.parts || []).forEach(function (q) { walk_(q, out); });
}
/** The Gmail service may give bytes or web-safe base64 text; handle both. */
function bytes_(data) {
  if (typeof data !== 'string') return data;
  let s = data.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Utilities.base64Decode(s);
}
function stripHtml_(html) {
  return String(html || '').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '\t').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&#39;|&rsquo;/g, "'").replace(/[ \t]{2,}/g, ' ');
}
function iso_(d) { return Utilities.formatDate(d, Session.getScriptTimeZone(), "yyyy-MM-dd'T'HH:mm"); }
function csvLine_(cells) {
  return cells.map(function (c) { const s = String(c === undefined || c === null ? '' : c); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(',');
}
/** Each batch of rows goes into its own numbered CSV (with the header), so nothing has to be read back. */
function writePart_(p, folderId, rows) {
  const n = Number(p.getProperty('part') || 0) + 1;
  const name = 'quote-emails-' + ('00' + n).slice(-3) + '.csv';
  Drive.Files.create({ name: name, parents: [folderId], mimeType: 'text/csv' },
                     Utilities.newBlob([HEAD].concat(rows).map(csvLine_).join('\n') + '\n', 'text/csv', name));
  p.setProperty('part', String(n));
}
