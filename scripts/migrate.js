import { readFile } from 'node:fs/promises';
import { openDatabase } from '../src/db.js';

const db = openDatabase();
try {
  await db.query(await readFile(new URL('../db/001_schema.sql', import.meta.url), 'utf8'));
  const { rows } = await db.query("SELECT count(*)::int AS total FROM information_schema.tables WHERE table_schema = 'furniture_ops'");
  console.log('SR Furniture schema ready. Tables:', rows[0].total);
} finally { await db.close(); }
