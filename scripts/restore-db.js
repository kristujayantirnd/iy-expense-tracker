// Replaces the data (in the backup's parent-first table order) of every table in a backup with the backup's rows, in one transaction.
// Tables that exist now but not in the backup are left alone. Run the schema of the same
// version first (git checkout <tag> && npm run setup-db) if columns were dropped since.
// Usage: npm run restore-db -- <backup.json> --yes
//    or: npm run restore-db -- <backup.json> --dry-run   (does it all, then rolls back)
import { readFileSync } from 'node:fs';
import { neon } from '@neondatabase/serverless';

const [file, yes] = process.argv.slice(2);
const dry = yes === '--dry-run';
if (!file || (yes !== '--yes' && !dry)) throw new Error('Usage: npm run restore-db -- <backup.json> --yes  (overwrites live data)');
const dump = JSON.parse(readFileSync(file, 'utf8'));
const db = neon(process.env.DATABASE_URL);
const q = (n) => `"${n.replace(/"/g, '""')}"`;
const names = Object.keys(dump.tables);
const stmts = [db.query(`truncate ${names.map((t) => `public.${q(t)}`).join(', ')} cascade`)];
for (const t of names) {
  const { cols, rows } = dump.tables[t];
  if (!rows.length) continue;
  const c = cols.map(q).join(', ');
  stmts.push(db.query(`insert into public.${q(t)} (${c}) select ${c} from json_populate_recordset(null::public.${q(t)}, $1::json)`, [JSON.stringify(rows)]));
}
for (const [s, { last_value, is_called }] of Object.entries(dump.sequences))
  stmts.push(db.query(`select setval('public.${q(s)}', $1, $2)`, [last_value, is_called]));
if (dry) {
  stmts.push(db.query('select 1/0')); // forces a rollback; reaching it means every statement above worked
  try { await db.transaction(stmts); } catch (e) {
    if (!/division by zero/.test(e.message)) throw e;
    console.log(`Dry run OK: all ${names.length} tables would restore from ${dump.takenAt}. Nothing changed.`);
  }
  process.exit(0);
}
await db.transaction(stmts);
console.log(`Restored ${names.length} tables from ${dump.takenAt}.`);
