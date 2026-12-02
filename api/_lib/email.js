// Sends the "continue your application" email through Amazon SES.
//   SES_FROM    verified sender, e.g. "July AI <hiring@gojuly.ai>"   (required)
//   SES_REGION  defaults to us-east-1 (where gojuly.ai is verified)
//   Credentials: SES_ACCESS_KEY_ID / SES_SECRET_ACCESS_KEY, else the S3_* pair
//               (that IAM user also needs ses:SendEmail).
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { HttpError } from './http.js';

export const LINK_MINUTES = 15;

let client = null;
let fake = null; // tests

function ses() {
  if (!client) {
    client = new SESv2Client({
      region: process.env.SES_REGION || 'us-east-1',
      credentials: {
        accessKeyId: process.env.SES_ACCESS_KEY_ID || process.env.S3_ACCESS_KEY_ID,
        secretAccessKey: process.env.SES_SECRET_ACCESS_KEY || process.env.S3_SECRET_ACCESS_KEY,
      },
    });
  }
  return client;
}

export function emailConfigured() {
  return Boolean(fake || process.env.SES_FROM);
}

export function linkEmail(url) {
  const text =
    `Here's your link to continue your AI Red Team application:\n\n${url}\n\n` +
    `It works once and expires in ${LINK_MINUTES} minutes. If you didn't ask for it, you can ignore this email.\n\nJuly AI`;
  const html =
    `<p>Here's your link to continue your AI Red Team application:</p>` +
    `<p><a href="${url}">Continue your application</a></p>` +
    `<p style="color:#555">It works once and expires in ${LINK_MINUTES} minutes. If you didn't ask for it, you can ignore this email.</p>` +
    `<p>July AI</p>`;
  return { subject: 'Continue your AI Red Team application', text, html };
}

export async function sendEmail(to, { subject, text, html }) {
  if (fake) return fake.send(to, { subject, text, html });
  if (!process.env.SES_FROM) throw new HttpError(503, 'email_not_configured');
  await ses().send(new SendEmailCommand({
    FromEmailAddress: process.env.SES_FROM,
    Destination: { ToAddresses: [to] },
    Content: {
      Simple: {
        Subject: { Data: subject, Charset: 'UTF-8' },
        Body: { Text: { Data: text, Charset: 'UTF-8' }, Html: { Data: html, Charset: 'UTF-8' } },
      },
    },
  }));
}

export function useFakeEmail(f) {
  fake = f;
}
