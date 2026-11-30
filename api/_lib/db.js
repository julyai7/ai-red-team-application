import pg from 'pg';

let pool = null;

// TLS settings for the database connection.
//   DATABASE_SSL=disable      no TLS (local Postgres)
//   DATABASE_CA=<PEM>         verify the server certificate against this CA
//   neither                   encrypted, but the certificate is NOT verified. Heroku
//                             Postgres presents a certificate that public CAs don't
//                             sign, so this is the default; set DATABASE_CA to pin it.
let warned = false;
export function sslConfig(env = process.env) {
  if (env.DATABASE_SSL === 'disable') return false;
  if (env.DATABASE_CA) return { ca: env.DATABASE_CA.replace(/\\n/g, '\n'), rejectUnauthorized: true };
  if (!warned) {
    warned = true;
    console.warn('DATABASE_CA is not set: the Postgres certificate is not being verified.');
  }
  return { rejectUnauthorized: false };
}
let override = null; // tests swap in an in-memory Postgres

export function isConfigured() {
  return Boolean(override || process.env.DATABASE_URL);
}

function getPool() {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: sslConfig(),
      // Serverless functions run many small instances; keep each one's footprint tiny.
      max: 2,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 8_000,
    });
  }
  return pool;
}

export function query(text, params) {
  return (override || getPool()).query(text, params);
}

// Runs fn(db) inside a transaction; db.query has the same shape as query().
export async function tx(fn) {
  if (override) return override.transaction((t) => fn({ query: (q, p) => t.query(q, p) }));
  const client = await getPool().connect();
  try {
    await client.query('begin');
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export function useTestDb(db) {
  override = db;
}
