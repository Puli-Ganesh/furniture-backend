import pg from 'pg';

export function openDatabase(env = process.env) {
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
  const url = new URL(env.DATABASE_URL);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const certificate = env.DB_CA_BASE64 ? Buffer.from(env.DB_CA_BASE64, 'base64').toString('utf8') : undefined;
  if (!local && !certificate) throw new Error('DB_CA_BASE64 is required for remote PostgreSQL.');
  for (const key of ['sslmode','sslrootcert','sslcert','sslkey','ssl','uselibpqcompat']) url.searchParams.delete(key);
  const pool = new pg.Pool({
    connectionString: url.href,
    ssl: local && !certificate ? false : { ca: certificate, rejectUnauthorized: true },
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 10000,
    statement_timeout: 12000,
    lock_timeout: 4000,
    max: 3,
  });
  pool.on('error', (error) => console.error('PostgreSQL idle connection:', error.code ?? error.name));
  return {
    query: (...args) => pool.query(...args),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally { client.release(); }
    },
    close: () => pool.end(),
  };
}
