// Dumps every public table (rows as JSON, plus sequence values) into one file.
// Usage: npm run backup-db -- <out.json>
import { writeFileSync } from 'node:fs';
import { neon } from '@neondatabase/serverless';

const out = process.argv[2];
if (!out) throw new Error('Usage: npm run backup-db -- <out.json>');
const db = neon(process.env.DATABASE_URL);
const all = (await db`select tablename from pg_tables where schemaname = 'public' order by tablename`).map((r) => r.tablename);
// Parents before children, so restore can insert in this order (the FKs aren't deferrable).
const deps = await db`select c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent
  from pg_constraint c join pg_namespace n on n.oid = c.connamespace
  where c.contype = 'f' and n.nspname = 'public' and c.conrelid <> c.confrelid`;
const bare = (n) => n.replace(/^public\./, '').replace(/^"|"$/g, '');
const tables = [];
const visit = (t, seen = new Set()) => {
  if (tables.includes(t) || seen.has(t)) return;
  seen.add(t);
  for (const d of deps) if (bare(d.child) === t) visit(bare(d.parent), seen);
  tables.push(t);
};
all.forEach((t) => visit(t));
const dump = { takenAt: new Date().toISOString(), tables: {}, sequences: {} };
for (const t of tables) {
  const cols = (await db`select column_name from information_schema.columns where table_schema = 'public' and table_name = ${t} order by ordinal_position`).map((r) => r.column_name);
  // json_agg server-side keeps bytea/timestamps in a form json_populate_recordset reads back exactly.
  const [{ rows }] = await db.query(`select coalesce(json_agg(t), '[]') as rows from public."${t}" t`);
  dump.tables[t] = { cols, rows };
}
for (const { s } of await db`select sequencename as s from pg_sequences where schemaname = 'public'`) {
  const [r] = await db.query(`select last_value, is_called from public."${s}"`);
  dump.sequences[s] = r;
}
writeFileSync(out, JSON.stringify(dump));
console.log(`Backed up ${tables.length} tables, ${Object.values(dump.tables).reduce((n, t) => n + t.rows.length, 0)} rows -> ${out}`);
