import { closeDb, getDb } from './index.js';

async function main() {
  const db = await getDb();
  const res = await db.query('SELECT version, applied_at FROM schema_migrations ORDER BY version ASC');
  console.log(`Database dialect: ${db.dialect}`);
  console.log(`Applied migrations (${res.rows.length}):`);
  for (const row of res.rows) {
    console.log(`  - ${row.version} (${row.applied_at})`);
  }
  await closeDb();
}

main().catch((err) => {
  console.error('Migration error:', err.message);
  process.exitCode = 1;
});
