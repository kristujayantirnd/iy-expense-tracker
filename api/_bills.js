// Bill PDFs for reimbursement line items: uploaded to private Vercel Blob, or a public Google Drive link.
// An uploaded JPEG is turned into a one-page PDF first, so every stored bill (and the invoice PDF saved to Drive) is a PDF.
import { put, get, del } from '@vercel/blob';
import { PDFDocument } from 'pdf-lib';

export const MAX_BILL_BYTES = 2 * 1024 * 1024;
const MAX_DRIVE_BYTES = 10 * 1024 * 1024;
const isPdf = (buf) => buf.length > 4 && buf.subarray(0, 5).toString('latin1') === '%PDF-';
const isJpeg = (buf) => buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;

// A JPEG on an A4 page (landscape for a wide photo), scaled to fit inside a small margin.
export async function jpegToPdf(buf) {
  const doc = await PDFDocument.create();
  const img = await doc.embedJpg(buf);
  const wide = img.width > img.height;
  const [W, H, m] = wide ? [841.89, 595.28, 18] : [595.28, 841.89, 18];
  const k = Math.min((W - 2 * m) / img.width, (H - 2 * m) / img.height);
  const page = doc.addPage([W, H]);
  page.drawImage(img, { x: (W - img.width * k) / 2, y: (H - img.height * k) / 2, width: img.width * k, height: img.height * k });
  return Buffer.from(await doc.save());
}

export async function storeBill(db, userId, buf) {
  if (buf.length > MAX_BILL_BYTES) throw new Error('The PDF or JPEG must be 2 MB or smaller');
  if (isJpeg(buf)) {
    try { buf = await jpegToPdf(buf); } catch { throw new Error("Can't read that JPEG. Try saving it again, or upload a PDF"); }
  }
  if (!isPdf(buf)) throw new Error('The file is not a PDF or JPEG');
  const blob = await put(`bills/${userId}/${Date.now()}.pdf`, buf, { access: 'private', contentType: 'application/pdf', addRandomSuffix: true });
  const [row] = await db`insert into bills (user_id, pathname, size) values (${userId}, ${blob.pathname}, ${buf.length}) returning id`;
  return row.id;
}

// Uploaded bill bytes, or null if cleared from storage.
export async function loadUpload(db, id) {
  const [row] = await db`select pathname from bills where id = ${id} and deleted_at is null`;
  if (!row) return null;
  const res = await get(row.pathname, { access: 'private' });
  if (!res || res.statusCode !== 200) return null;
  return Buffer.from(await new Response(res.stream).arrayBuffer());
}

// Accepts drive.google.com/file/d/<id>/..., ...open?id=<id>, ...uc?id=<id>, or a bare id.
export function driveFileId(input) {
  const s = String(input || '').trim();
  const m = s.match(/\/d\/([\w-]{20,})/) || s.match(/[?&]id=([\w-]{20,})/) || s.match(/^([\w-]{20,})$/);
  if (!m) throw new Error('That is not a Google Drive file link');
  if (/^https?:/.test(s) && !/^https:\/\/(drive|docs)\.google\.com\//.test(s)) throw new Error('That is not a Google Drive file link');
  return m[1];
}

// Fetch is built from the id only (never the pasted URL), so nothing but Google Drive is ever requested.
export async function loadDrive(fileId) {
  const res = await fetch(`https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`, { redirect: 'follow' });
  if (!res.ok) throw new Error('Google Drive could not find that file');
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_DRIVE_BYTES) throw new Error('The Drive PDF must be 10 MB or smaller');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_DRIVE_BYTES) throw new Error('The Drive PDF must be 10 MB or smaller');
  if (!isPdf(buf)) throw new Error("Can't read that Drive file. Share it as 'Anyone with the link can view' and make sure it is a PDF");
  return buf;
}

// Deletes uploaded bills older than `months` from Blob storage; the bills row stays as a record.
export async function clearOldBills(db, months) {
  const rows = await db`select id, pathname from bills where deleted_at is null and created_at < now() - make_interval(months => ${months})`;
  return deleteBills(db, rows);
}

// Removes the files from Blob storage; the bills row stays (deleted_at set) as a record.
async function deleteBills(db, rows) {
  if (rows.length) {
    await del(rows.map((r) => r.pathname));
    await db`update bills set deleted_at = now() where id = any(${rows.map((r) => r.id)})`;
  }
  return rows.length;
}

// Uploaded bills of a cancelled invoice, except any still attached to another invoice that isn't cancelled.
export async function clearInvoiceBills(db, invoiceId) {
  const rows = await db`
    select distinct b.id, b.pathname from invoices i, jsonb_array_elements(i.items) it
    join bills b on b.id = (it->'bill'->>'upload')::int
    where i.id = ${invoiceId} and b.deleted_at is null
      and not exists (select 1 from invoices o, jsonb_array_elements(o.items) oit
                      where o.id <> i.id and o.status <> 'cancelled' and (oit->'bill'->>'upload')::int = b.id)`;
  return deleteBills(db, rows);
}
