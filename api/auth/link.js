// POST /api/auth/link { email } -> emails a one-time link to reopen the application, if one exists.
// Always answers the same way, so it can't be used to check who has applied.
import { tx } from '../_lib/db.js';
import { route, HttpError, siteUrl } from '../_lib/http.js';
import { normalizeEmail } from '../_lib/questions.js';
import { hashToken, newToken } from '../_lib/session.js';
import { emailConfigured, LINK_MINUTES, linkEmail, sendEmail } from '../_lib/email.js';

// At most this many links per application per hour, so nobody can mail-bomb an applicant.
const MAX_LINKS_PER_HOUR = 3;

export default route({
  async POST(req, res, body) {
    const email = normalizeEmail(body.email);
    if (!email) throw new HttpError(400, 'invalid_email');
    if (!emailConfigured()) throw new HttpError(503, 'email_not_configured');

    const token = newToken();
    const issued = await tx(async (db) => {
      const { rows } = await db.query('select id from red_team.applications where email = $1 for update', [email]);
      if (!rows[0]) return false;
      const recent = await db.query(
        `select count(*)::int as n from red_team.login_tokens
          where application_id = $1 and created_at > now() - interval '1 hour'`,
        [rows[0].id],
      );
      if (recent.rows[0].n >= MAX_LINKS_PER_HOUR) return false;
      await db.query(
        `insert into red_team.login_tokens (token_hash, application_id, expires_at)
         values ($1, $2, now() + make_interval(mins => $3))`,
        [hashToken(token), rows[0].id, LINK_MINUTES],
      );
      return true;
    });

    if (issued) {
      // The token goes in the query string of the site's own address (never taken from request headers).
      const url = `${siteUrl()}/?resume=${encodeURIComponent(token)}#application`;
      try {
        await sendEmail(email, linkEmail(url));
      } catch (err) {
        // Don't tell the caller; an error here would reveal that the email has an application.
        console.error('Could not send sign-in link', err);
      }
    }
    return { status: 'check_email' };
  },
});
