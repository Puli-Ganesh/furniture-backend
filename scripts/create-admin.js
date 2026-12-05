import { openDatabase } from '../src/db.js';
import { hashPassword, password, username } from '../src/security.js';

const user = username.parse(process.env.ADMIN_USERNAME);
const pass = password.parse(process.env.ADMIN_PASSWORD);
const name = (process.env.ADMIN_NAME ?? 'Super Administrator').trim().slice(0, 100);
const db = openDatabase();
try {
  const result = await db.query(
    "INSERT INTO furniture_ops.staff(username, name, password_hash, role) VALUES($1,$2,$3,'admin') ON CONFLICT(username) DO NOTHING",
    [user, name, await hashPassword(pass)],
  );
  if (!result.rowCount) { console.error('This username already exists.'); process.exitCode = 1; }
  else console.log('Super admin created.');
} finally { await db.close(); }
