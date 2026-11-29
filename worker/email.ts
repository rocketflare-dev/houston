export type Email = { to: string | string[]; subject: string; html: string; text: string }

/** Sends via Resend. Throws on non-2xx. */
export async function sendEmail(env: Env, msg: Email) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.EMAIL_FROM, ...msg }),
  })
  if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`)
}

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)

export function magicLinkEmail(link: string, invited = false): Omit<Email, 'to'> {
  const href = esc(link)
  const intro = invited ? 'You have been invited to houston. Use this link to sign in.' : 'Use this link to sign in to houston.'
  const html = `<!doctype html>
<html lang="en"><body style="margin:0;padding:24px;background:#f2fafe;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#17304a">
<table role="presentation" cellpadding="0" cellspacing="0" style="max-width:440px;background:#ffffff;border:1px solid #d3e6f2;border-radius:4px;padding:24px">
<tr><td style="font-size:16px;font-weight:600;padding-bottom:12px">houston</td></tr>
<tr><td style="font-size:14px;line-height:1.5;padding-bottom:20px">${esc(intro)}</td></tr>
<tr><td style="padding-bottom:20px"><a href="${href}" style="display:inline-block;background:#2e6fb0;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:8px 14px;border-radius:3px">Sign in</a></td></tr>
<tr><td style="font-size:12px;line-height:1.5;color:#4c6984;padding-bottom:12px">The link works once and expires in 15 minutes. If you didn't ask for it, ignore this email.</td></tr>
<tr><td style="font-size:12px;line-height:1.5;color:#52708a;word-break:break-all">${href}</td></tr>
</table></body></html>`
  return { subject: 'Sign in to houston', html, text: `${intro}\n\n${link}\n\nThe link works once and expires in 15 minutes.\n` }
}

/** The invite when magic links are off: no link that signs in, just where to go (Google sign-in). */
export function inviteEmail(loginUrl: string): Omit<Email, 'to'> {
  const href = esc(loginUrl)
  const intro = 'You have been invited to houston. Sign in with your Google work account.'
  const html = `<!doctype html>
<html lang="en"><body style="margin:0;padding:24px;background:#f2fafe;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#17304a">
<table role="presentation" cellpadding="0" cellspacing="0" style="max-width:440px;background:#ffffff;border:1px solid #d3e6f2;border-radius:4px;padding:24px">
<tr><td style="font-size:16px;font-weight:600;padding-bottom:12px">houston</td></tr>
<tr><td style="font-size:14px;line-height:1.5;padding-bottom:20px">${esc(intro)}</td></tr>
<tr><td style="padding-bottom:20px"><a href="${href}" style="display:inline-block;background:#2e6fb0;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:8px 14px;border-radius:3px">Open houston</a></td></tr>
<tr><td style="font-size:12px;line-height:1.5;color:#52708a;word-break:break-all">${href}</td></tr>
</table></body></html>`
  return { subject: 'You’re invited to houston', html, text: `${intro}\n\n${loginUrl}\n` }
}
