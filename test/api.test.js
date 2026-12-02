// End-to-end tests of the API handlers against a real (in-memory) Postgres.
//   npm test
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { useTestDb } from '../api/_lib/db.js';
import { useFakeS3 } from '../api/_lib/s3.js';
import { cleanSetting, useFakeEmail } from '../api/_lib/email.js';
import { cookies, route } from '../api/_lib/http.js';
import { sslConfig } from '../api/_lib/db.js';
import http from 'node:http';

import start from '../api/start.js';
import application from '../api/application.js';
import submit from '../api/submit.js';
import resume from '../api/resume.js';
import logout from '../api/auth/logout.js';
import link from '../api/auth/link.js';
import verify from '../api/auth/verify.js';

process.env.APP_URL = 'https://apply.example.com';

let pg;
const objects = new Map();
const sent = [];
let putHook = null; // lets a test act in the middle of an upload

before(async () => {
  pg = new PGlite();
  await pg.exec(await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'));
  // Run it twice to prove it's safe to re-run.
  await pg.exec(await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'));
  useTestDb(pg);
  useFakeEmail({ send: async (to, m) => { sent.push({ to, ...m }); } });
  useFakeS3({
    putObject: async (key, body) => { objects.set(key, body.length); if (putHook) await putHook(); },
    deleteObject: async (key) => { objects.delete(key); },
  });
});

// A tiny browser: keeps the session cookie between calls.
function browser() {
  let cookie = '';
  return async function call(handler, method, body, extraHeaders = {}) {
    const req = { method, headers: { host: 'apply.example.com', origin: 'https://apply.example.com', cookie, ...extraHeaders }, body };
    const headers = {};
    let resolve;
    const done = new Promise((r) => { resolve = r; });
    const res = {
      statusCode: 200, writableEnded: false,
      setHeader(k, v) { headers[k.toLowerCase()] = v; },
      end(data) { this.writableEnded = true; resolve(data); },
    };
    await handler(req, res);
    const data = await done;
    const sc = headers['set-cookie'];
    if (sc) cookie = /Max-Age=0/.test(sc) ? '' : sc.split(';')[0];
    return { status: res.statusCode, body: JSON.parse(data), headers };
  };
}

const contact = (email) => ({ email, firstName: 'Ada', lastName: 'Lovelace', phone: '+1 555 0100' });

const sendFile = (call, name, size) =>
  call(resume, 'POST', Buffer.alloc(size, 1), { 'x-file-name': encodeURIComponent(name), 'content-length': String(size) });
const uploadResume = (call, size = 2048) => sendFile(call, 'cv.pdf', size);

test('full happy path: draft, autosave, resume, submit', async () => {
  const call = browser();
  const s = await call(start, 'POST', contact('Ada@Example.com'));
  assert.equal(s.status, 200);
  assert.equal(s.body.status, 'ok');
  assert.equal(s.body.application.email, 'ada@example.com');
  assert.equal(s.body.application.status, 'draft');
  assert.equal(s.body.application.answers.first_name, 'Ada');
  assert.match(s.headers['set-cookie'], /HttpOnly/);
  assert.match(s.headers['set-cookie'], /Secure/);

  const p = await call(application, 'PATCH', { answers: { source: 'Reddit', work_auth: 'Other', work_auth_other: 'H-1B' } });
  assert.equal(p.status, 200);

  // Not complete yet.
  const early = await call(submit, 'POST', {});
  assert.equal(early.status, 422);
  assert.match(early.body.message, /resume/);

  const r = await uploadResume(call);
  assert.equal(r.status, 200);
  assert.equal(r.body.resume.fileName, 'cv.pdf');

  await call(application, 'PATCH', { answers: { agreed_samples_required: 'true', read_sample_steps: 'true' } });
  const done = await call(submit, 'POST', {});
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.application.status, 'submitted');

  // Submitted applications can't be edited, and submitting again is harmless.
  assert.equal((await call(application, 'PATCH', { answers: { source: 'Discord' } })).status, 409);
  assert.equal((await call(submit, 'POST', {})).status, 200);

  const { rows } = await pg.query(`select * from red_team.application_overview where email = 'ada@example.com'`);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].work_auth_other, 'H-1B');
  assert.equal(rows[0].resume_file_name, 'cv.pdf');
  assert.equal(rows[0].status, 'submitted');
});

test('one application per email; same browser picks up where it left off', async () => {
  const first = browser();
  await first(start, 'POST', contact('grace@example.com'));
  await first(application, 'PATCH', { answers: { source: 'LinkedIn' } });

  // Same browser: the session reopens the draft, and question 1 can be saved again.
  const again = await first(start, 'POST', contact('Grace@example.com'));
  assert.equal(again.status, 200);
  assert.equal(again.body.application.answers.source, 'LinkedIn');
  assert.equal((await first(application, 'GET')).body.application.answers.source, 'LinkedIn');

  // Another browser with the same email: refused, nothing shown or overwritten.
  const other = browser();
  const s = await other(start, 'POST', { ...contact('GRACE@example.com'), firstName: 'Mallory' });
  assert.equal(s.status, 409);
  assert.equal(s.body.error, 'already_applied');
  assert.equal(s.body.application, undefined);
  assert.equal(s.headers['set-cookie'], undefined);
  assert.equal((await other(application, 'GET')).status, 401);
  const { rows } = await pg.query(`select o.first_name, (select count(*)::int from red_team.applications where email = 'grace@example.com') as n
                                     from red_team.application_overview o where o.email = 'grace@example.com'`);
  assert.equal(rows[0].n, 1);
  assert.equal(rows[0].first_name, 'Ada');
});

test('logout ends the session', async () => {
  const call = browser();
  await call(start, 'POST', contact('ken@example.com'));
  assert.equal((await call(application, 'GET')).status, 200);
  await call(logout, 'POST', {});
  assert.equal((await call(application, 'GET')).status, 401);
});

test('rejects bad input, other sites, and bots', async () => {
  const call = browser();
  assert.equal((await call(start, 'POST', { email: 'not-an-email', firstName: 'a', lastName: 'b' })).status, 400);
  assert.equal((await call(start, 'POST', { email: 'x@example.com', firstName: '', lastName: 'b' })).status, 400);
  assert.equal((await call(start, 'POST', contact('evil@example.com'), { origin: 'https://evil.example' })).status, 403);

  const bot = await call(start, 'POST', { ...contact('bot@example.com'), company_website: 'spam' });
  assert.equal(bot.status, 409);
  const { rows } = await pg.query(`select count(*)::int as n from red_team.applications where email = 'bot@example.com'`);
  assert.equal(rows[0].n, 0);

  await call(start, 'POST', contact('val@example.com'));
  assert.equal((await call(application, 'PATCH', { answers: { source: 'Myspace' } })).status, 400);
  assert.equal((await call(application, 'PATCH', { answers: { is_admin: 'true' } })).status, 400);
  assert.equal((await sendFile(call, 'cv.exe', 10)).status, 400);
  assert.equal((await sendFile(call, 'cv.pdf', 5 * 1024 * 1024)).status, 413);
  assert.equal((await sendFile(call, 'cv.pdf', 0)).status, 400);
  // Signed-out browsers can't upload.
  assert.equal((await sendFile(browser(), 'cv.pdf', 10)).status, 401);
});

test('uploading a new resume replaces the old one', async () => {
  const call = browser();
  await call(start, 'POST', contact('re@example.com'));
  await sendFile(call, 'a.pdf', 10);
  const firstKey = [...objects.keys()].pop();
  await sendFile(call, 'b.docx', 20);
  const g = await call(application, 'GET');
  assert.equal(g.body.application.resume.fileName, 'b.docx');
  assert.equal(objects.has(firstKey), false);
  const { rows } = await pg.query(`select count(*)::int as n from red_team.documents d join red_team.applications a on a.id = d.application_id where a.email = 're@example.com'`);
  assert.equal(rows[0].n, 1);
});


// ---------- review fixes ----------

test('a malformed cookie does not break requests', async () => {
  assert.deepEqual(cookies({ headers: { cookie: 'a=%E0%A4%A; b=ok' } }), { a: '%E0%A4%A', b: 'ok' });
  const call = browser();
  const r = await call(application, 'GET', undefined, { cookie: 'foo=%E0%A4%A' });
  assert.equal(r.status, 401); // signed out, not a 500
  assert.equal((await call(logout, 'POST', {}, { cookie: 'foo=%E0%A4%A' })).status, 200);
});

const submitted = async (email) => {
  const call = browser();
  await call(start, 'POST', contact(email));
  await call(application, 'PATCH', { answers: { source: 'Reddit', work_auth: 'Yes, I am a U.S. citizen', agreed_samples_required: 'true', read_sample_steps: 'true' } });
  await uploadResume(call);
  assert.equal((await call(submit, 'POST', {})).status, 200);
  return call;
};

test('nothing can change an application once it is submitted', async () => {
  const call = await submitted('done@example.com');
  assert.equal((await call(application, 'PATCH', { answers: { source: 'Discord' } })).status, 409);
  assert.equal((await uploadResume(call)).status, 409);
  assert.equal((await call(resume, 'DELETE')).status, 409);
  assert.equal((await call(start, 'POST', { ...contact('done@example.com'), firstName: 'Changed' })).status, 200);
  const { rows } = await pg.query(`select first_name, source from red_team.application_overview where email = 'done@example.com'`);
  assert.equal(rows[0].first_name, 'Ada');
  assert.equal(rows[0].source, 'Reddit');
});

test('a submit that lands mid-upload wins: the upload is rejected and its file removed', async () => {
  const call = browser();
  await call(start, 'POST', contact('race@example.com'));
  await uploadResume(call);
  const before = [...objects.keys()];
  putHook = async () => {
    await pg.query(`update red_team.applications set status = 'submitted', submitted_at = now() where email = 'race@example.com'`);
  };
  const r = await sendFile(call, 'new.pdf', 50);
  putHook = null;
  assert.equal(r.status, 409);
  assert.deepEqual([...objects.keys()].sort(), before.sort()); // no orphan
  const { rows } = await pg.query(`select resume_file_name from red_team.application_overview where email = 'race@example.com'`);
  assert.equal(rows[0].resume_file_name, 'cv.pdf'); // the submitted application kept its resume
});

test('a resume can be removed from a draft', async () => {
  const call = browser();
  await call(start, 'POST', contact('rm@example.com'));
  await uploadResume(call);
  const key = [...objects.keys()].pop();
  assert.equal((await call(resume, 'DELETE')).status, 200);
  assert.equal(objects.has(key), false);
  assert.equal((await call(application, 'GET')).body.application.resume, null);
  assert.equal((await call(resume, 'DELETE')).status, 200); // harmless twice
  assert.equal((await browser()(resume, 'DELETE')).status, 401);
});

test('returning on a new browser: emailed one-time link', async () => {
  const first = browser();
  await first(start, 'POST', contact('lin@example.com'));
  await first(application, 'PATCH', { answers: { source: 'LinkedIn' } });

  // Unknown emails get the same answer and no email.
  const n = sent.length;
  const unknown = await browser()(link, 'POST', { email: 'nobody@example.com' });
  assert.equal(unknown.status, 200);
  assert.deepEqual(unknown.body, { status: 'check_email' });
  assert.equal(sent.length, n);
  assert.equal((await browser()(link, 'POST', { email: 'nope' })).status, 400);

  // Known email: same answer, one email, to that address only.
  const other = browser();
  const ok = await other(link, 'POST', { email: 'LIN@example.com' });
  assert.deepEqual(ok.body, unknown.body);
  assert.equal(sent.length, n + 1);
  const mail = sent.at(-1);
  assert.equal(mail.to, 'lin@example.com');
  const token = decodeURIComponent(/\?resume=([^#\s"]+)#application/.exec(mail.text)[1]);
  assert.match(mail.text, /^Here's your link[\s\S]*https:\/\/apply\.example\.com\/\?resume=/);

  // Only the hash is stored; a wrong token does nothing.
  const { rows } = await pg.query('select token_hash from red_team.login_tokens');
  assert.ok(rows.every((r) => r.token_hash !== token));
  assert.equal((await other(verify, 'POST', { token: 'wrong' })).status, 400);
  assert.equal((await other(application, 'GET')).status, 401);

  // The link signs this browser in to the draft, once.
  const v = await other(verify, 'POST', { token });
  assert.equal(v.status, 200);
  assert.match(v.headers['set-cookie'], /HttpOnly/);
  assert.equal(v.body.application.answers.source, 'LinkedIn');
  assert.equal((await other(application, 'GET')).status, 200);
  assert.equal((await browser()(verify, 'POST', { token })).status, 400);
});

test('sign-in links expire, and are rate limited per application', async () => {
  const first = browser();
  await first(start, 'POST', contact('exp@example.com'));
  const n = sent.length;
  await browser()(link, 'POST', { email: 'exp@example.com' });
  const token = decodeURIComponent(/\?resume=([^#\s"]+)#/.exec(sent.at(-1).text)[1]);
  await pg.query(`update red_team.login_tokens set expires_at = now() - interval '1 minute'`);
  assert.equal((await browser()(verify, 'POST', { token })).status, 400);

  for (let i = 0; i < 5; i++) assert.equal((await browser()(link, 'POST', { email: 'exp@example.com' })).status, 200);
  assert.equal(sent.length - n, 3); // capped at 3 an hour, same reply every time
});

test('a returning applicant can also reopen a submitted application', async () => {
  await submitted('sub@example.com');
  const other = browser();
  await other(link, 'POST', { email: 'sub@example.com' });
  const token = decodeURIComponent(/\?resume=([^#\s"]+)#/.exec(sent.at(-1).text)[1]);
  const v = await other(verify, 'POST', { token });
  assert.equal(v.body.application.status, 'submitted');
});

test('expired sessions are cleaned up when a new one starts', async () => {
  await pg.query(`insert into red_team.sessions (token_hash, application_id, expires_at)
                  select 'stale', id, now() - interval '1 day' from red_team.applications limit 1`);
  await browser()(start, 'POST', contact('fresh@example.com'));
  const { rows } = await pg.query(`select count(*)::int as n from red_team.sessions where token_hash = 'stale'`);
  assert.equal(rows[0].n, 0);
});

test('database TLS: verified when a CA is set, otherwise encrypted only', () => {
  assert.equal(sslConfig({ DATABASE_SSL: 'disable' }), false);
  assert.deepEqual(sslConfig({ DATABASE_CA: 'PEM' }), { ca: 'PEM', rejectUnauthorized: true });
  assert.deepEqual(sslConfig({}), { rejectUnauthorized: false });
});

test('an oversized upload over real HTTP gets the friendly 413, not a dropped connection', async () => {
  const call = browser();
  await call(start, 'POST', contact('big@example.com'));
  // Sign in through the link flow to get a session cookie for the raw HTTP request below.
  await call(link, 'POST', { email: 'big@example.com' });
  const token = decodeURIComponent(/\?resume=([^#\s"]+)#/.exec(sent.at(-1).text)[1]);
  const v = await browser()(verify, 'POST', { token });
  const sessionCookie = v.headers['set-cookie'].split(';')[0];

  const server = http.createServer((req, res) => resume(req, res));
  await new Promise((r) => server.listen(0, r));
  const { port } = server.address();
  try {
    const out = await new Promise((resolve, reject) => {
      const req = http.request({ port, method: 'POST', headers: {
        'content-type': 'application/octet-stream', 'x-file-name': 'cv.pdf', cookie: sessionCookie,
        host: 'apply.example.com', origin: 'https://apply.example.com', 'transfer-encoding': 'chunked',
      } }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d })); });
      req.on('error', reject);
      const chunk = Buffer.alloc(512 * 1024, 1);
      for (let i = 0; i < 12; i++) req.write(chunk); // 6 MB, no Content-Length
      req.end();
    });
    assert.equal(out.status, 413);
    assert.match(JSON.parse(out.body).message, /4 MB or smaller/);
  } finally {
    server.close();
  }
});

test('SES settings pasted with hidden characters are cleaned before use', () => {
  const from = 'July AI <hiring@gojuly.ai>';
  assert.equal(cleanSetting(from), from);
  assert.equal(cleanSetting(from + '\n'), from);
  assert.equal(cleanSetting('\r\n' + from + '\r\n'), from);
  assert.equal(cleanSetting('\u200b' + from + '\ufeff'), from);
  assert.equal(cleanSetting('\u00a0' + from + '\u00a0'), from);
  assert.equal(cleanSetting('us-east-1\n'), 'us-east-1');
  assert.equal(cleanSetting(undefined), '');
  assert.equal(cleanSetting('  \n '), '');
});
