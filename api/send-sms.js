/**
 * myGang SMS send endpoint — batch-aware, AU-normalised, dual env-var support,
 * METERED (28 Oct 2026).
 *
 * Payload (either shape is accepted):
 *   { messages: [ {to, body}, ... ] }        ← current app
 *   { to, body }                             ← legacy single-message
 * Header x-mygang-slug: the contractor slug (the app sets it; used only for the meter).
 *
 * Response:
 *   { sent, failed, segments, results: [ {to, ok, sid?, segments?, error?, code?}, ... ] }
 *
 * Env vars (either naming scheme works):
 *   NEW:  TWILIO_SID        / TWILIO_TOKEN       / TWILIO_FROM
 *   OLD:  TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_PHONE_NUMBER
 *
 * METER: after the batch, one row goes to Supabase sms_usage (slug, kind, recipients,
 * sent, failed, segments). Segments come from Twilio's own num_segments on each
 * accepted message (what the bill is based on), with a GSM-7/UCS-2 estimate as the
 * fallback. The meter is fire-and-forget: it can never fail a send. The Supabase
 * anon key is the public one already shipped in the app; sms_usage only allows
 * inserts and reads under it.
 *
 * LOCK, stage 0 (3 Dec 2026). Server only; the app is unchanged.
 *  1. CAP. Before anything is sent, this site's texts in the last hour and the last
 *     24 hours are counted from sms_usage (by the new `site` column). Over the limit
 *     and NOTHING is sent: HTTP 429, with the same reply shape the app already reads
 *     (sent 0, failed n, one result per recipient carrying the reason) so the send
 *     sheet shows why. Defaults 200 an hour, 600 a day (fleet peak so far: 75 in an
 *     hour, 79 in a day). Override per Vercel project with SMS_HOURLY_CAP /
 *     SMS_DAILY_CAP. If the count cannot be read the send goes ahead: the cap must
 *     never be the reason a real text fails.
 *  2. WHO CALLED. Every batch is recorded with `via`: 'app' when the slug header
 *     belongs to this site and the browser says the page came from this site,
 *     otherwise 'unverified:<why>' (noslug / slug / noorigin / origin). Nothing is
 *     refused on this yet. When the log shows no unverified senders for two weeks,
 *     set SMS_REQUIRE_APP=1 on the project and unverified calls get a 403.
 *  This stops casual abuse and bounds the bill. It is not real auth: a determined
 *  caller can copy the headers. Real auth is the signed token in stage 4.
 */
const SUPABASE_URL = 'https://yhkcdycypwxzxxwaxnzj.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inloa2NkeWN5cHd4enh4d2F4bnpqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzYzMjgxMTgsImV4cCI6MjA5MTkwNDExOH0.q9u1O_uixHxDcb8bJgPJg-CaSSPU3XNZxfqYV6YnHWE';

function normaliseAU(raw) {
  if (!raw) return null;
  const cleaned = String(raw).replace(/[^\d+]/g, '');
  if (!cleaned) return null;
  if (cleaned.startsWith('+61') && cleaned.length === 12) return cleaned;
  if (cleaned.startsWith('61') && cleaned.length === 11) return '+' + cleaned;
  if (cleaned.startsWith('04') && cleaned.length === 10) return '+61' + cleaned.slice(1);
  if (cleaned.startsWith('4') && cleaned.length === 9) return '+61' + cleaned;
  return null;
}

/* Same rules the app shows before Send: GSM-7 153 chars/segment (160 if one), UCS-2 67 (70 if one). */
const GSM = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM_EXT = "^{}\\[~]|€";
function estimateSegments(s) {
  s = String(s || ''); if (!s) return 0;
  let gsm = true, n = 0;
  for (const c of s) { if (GSM.indexOf(c) >= 0) n += 1; else if (GSM_EXT.indexOf(c) >= 0) n += 2; else { gsm = false; break; } }
  if (gsm) return n <= 160 ? 1 : Math.ceil(n / 153);
  return s.length <= 70 ? 1 : Math.ceil(s.length / 67);
}
/* what sort of text this is, from the text itself - no app change needed */
function kindOf(body) {
  const b = String(body || '');
  if (/in myGang Team chat/.test(b)) return 'pointer';
  if (/^Update from /.test(b)) return 'broadcast';
  if (/you have been added to a job/i.test(b)) return 'job_card';
  if (/have your shearing locked in|Farmer - PIN/.test(b)) return 'farmer';
  if (/Your myGang PIN/.test(b)) return 'pin';
  return 'other';
}
const SB_HEADERS = { apikey: SUPABASE_ANON_KEY, Authorization: 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json' };
async function sbFetch(path, opts, ms) {
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), ms || 3000);
  try { return await fetch(SUPABASE_URL + '/rest/v1/' + path, Object.assign({ signal: ctrl.signal }, opts)); }
  finally { clearTimeout(t); }
}
async function meter(row) {
  try {
    if (!SUPABASE_ANON_KEY || SUPABASE_ANON_KEY.startsWith('__')) return;
    if (!row.contractor_slug) row.contractor_slug = '(none)';
    const post = (r) => sbFetch('sms_usage', { method: 'POST', headers: Object.assign({ Prefer: 'return=minimal' }, SB_HEADERS), body: JSON.stringify(r) });
    const res = await post(row).catch(() => null);
    /* site/via columns not there yet (code deployed before the migration): keep the meter alive without them */
    if (res && !res.ok && (row.site !== undefined || row.via !== undefined)) {
      const bare = Object.assign({}, row); delete bare.site; delete bare.via;
      await post(bare).catch(() => {});
    }
  } catch (_) { /* never fail a send over the meter */ }
}

/* ---- the lock ---- */
const capOf = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : d; };
/* which deployment this is. From Vercel's own env where it is exposed, else the host the request came in on. */
function siteOf(req) {
  const raw = process.env.VERCEL_GIT_REPO_SLUG || process.env.VERCEL_PROJECT_PRODUCTION_URL || req.headers['x-forwarded-host'] || req.headers.host || '';
  return String(raw).toLowerCase().replace(/^https?:\/\//, '').split('.')[0].replace(/[^a-z0-9]/g, '').slice(0, 60);
}
function viaOf(req, slug, site) {
  if (!slug) return 'unverified:noslug';
  if (!site || slug.toLowerCase().replace(/[^a-z0-9]/g, '') !== site) return 'unverified:slug';
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase();
  let from = '';
  try { const o = req.headers.origin || req.headers.referer || ''; if (o) from = new URL(o).host.toLowerCase(); } catch (_) {}
  if (!from) return 'unverified:noorigin';
  if (from !== host) return 'unverified:origin';
  return 'app';
}
/* texts this site has sent in the last 24h, oldest first. null = could not be read (the send then goes ahead). */
async function recentSends(site, now) {
  try {
    if (!site || !SUPABASE_ANON_KEY || SUPABASE_ANON_KEY.startsWith('__')) return null;
    const since = new Date(now - 24 * 3600 * 1000).toISOString();
    const res = await sbFetch('sms_usage?select=sent,sent_at&site=eq.' + encodeURIComponent(site) + '&sent_at=gte.' + encodeURIComponent(since) + '&sent=gt.0&order=sent_at.asc&limit=5000', { headers: SB_HEADERS }, 2500);
    if (!res || !res.ok) return null;
    const rows = await res.json();
    return Array.isArray(rows) ? rows : null;
  } catch (_) { return null; }
}
/* returns null when the batch may go, else { msg, usedHour, usedDay } */
function capCheck(rows, n, now, hourCap, dayCap) {
  if (n > hourCap) return { msg: 'Too many texts in one go (' + n + '). The limit is ' + hourCap + ' an hour. Nothing was sent. Send to fewer people at a time, or call Dale.', usedHour: 0, usedDay: 0 };
  if (!rows) return null;
  const hourAgo = now - 3600 * 1000;
  let usedDay = 0, usedHour = 0; const inHour = [];
  for (const r of rows) {
    const s = Number(r.sent) || 0, t = Date.parse(r.sent_at);
    usedDay += s;
    if (t > hourAgo) { usedHour += s; inHour.push({ t, s }); }
  }
  if (usedDay + n > dayCap) return { msg: 'SMS limit reached: ' + usedDay + ' texts sent from this site in the last 24 hours (limit ' + dayCap + '). Nothing was sent. Call Dale to lift it.', usedHour, usedDay };
  if (usedHour + n > hourCap) {
    let left = usedHour, mins = 60;
    for (const x of inHour) { left -= x.s; if (left + n <= hourCap) { mins = Math.max(1, Math.ceil((x.t + 3600 * 1000 - now) / 60000)); break; } }
    return { msg: 'SMS limit reached: ' + usedHour + ' texts sent from this site in the last hour (limit ' + hourCap + '). Nothing was sent. Try again in about ' + mins + ' minute' + (mins === 1 ? '' : 's') + ', or call Dale.', usedHour, usedDay };
  }
  return null;
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }

  const sid = process.env.TWILIO_SID || process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_TOKEN || process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM || process.env.TWILIO_PHONE_NUMBER;
  if (!sid || !token || !from) {
    const missing = [];
    if (!sid) missing.push('TWILIO_SID (or TWILIO_ACCOUNT_SID)');
    if (!token) missing.push('TWILIO_TOKEN (or TWILIO_AUTH_TOKEN)');
    if (!from) missing.push('TWILIO_FROM (or TWILIO_PHONE_NUMBER)');
    res.status(500).json({ error: 'Server not configured', detail: 'Missing env vars: ' + missing.join(', '), hint: 'Set these on the Vercel project (Settings - Environment Variables) and redeploy.' });
    return;
  }
  if (!sid.startsWith('AC')) { res.status(500).json({ error: 'Invalid TWILIO_SID', detail: 'Account SID must start with "AC". Got: ' + sid.slice(0, 4) + '...' }); return; }
  if (!from.startsWith('+')) { res.status(500).json({ error: 'Invalid TWILIO_FROM', detail: 'Sender number must be in E.164 format (starting with +). Got: ' + from.slice(0, 4) + '...' }); return; }

  let messages = [];
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    if (Array.isArray(body && body.messages)) messages = body.messages;
    else if (body && body.to && body.body) messages = [{ to: body.to, body: body.body }];
    else { res.status(400).json({ error: 'Invalid payload', detail: 'Expected {messages: [...]} or {to, body}', received: Object.keys(body || {}) }); return; }
  } catch (e) { res.status(400).json({ error: 'Invalid JSON body', detail: String(e.message || e) }); return; }
  if (messages.length === 0) { res.status(400).json({ error: 'No messages to send' }); return; }

  /* ---- the lock: who called, and is this site inside its limits ---- */
  const slug = String(req.headers['x-mygang-slug'] || (req.body && req.body.contractor_slug) || '').slice(0, 80);
  const site = siteOf(req);
  const via = viaOf(req, slug, site);
  const firstBody = String((messages[0] && messages[0].body) || '');
  const sample = firstBody.replace(/\s+/g, ' ').slice(0, 80);
  const refuse = async (status, kind, error, msg) => {
    console.warn('[send-sms] ' + kind + ' site=' + site + ' via=' + via + ' n=' + messages.length + ' ' + msg);
    await meter({ contractor_slug: slug, kind, recipients: messages.length, sent: 0, failed: messages.length, segments: 0, sample, site, via });
    res.status(status).json({ error, detail: msg, sent: 0, failed: messages.length, segments: 0,
      results: messages.map((m) => ({ to: m && m.to, ok: false, error: msg, code: kind })) });
  };
  if (process.env.SMS_REQUIRE_APP === '1' && via !== 'app') {
    await refuse(403, 'refused', 'Not allowed', 'This text was not sent: it did not come from the myGang app on this site. Reload the app and try again, or call Dale.');
    return;
  }
  const now = Date.now();
  const hourCap = capOf(process.env.SMS_HOURLY_CAP, 200), dayCap = capOf(process.env.SMS_DAILY_CAP, 600);
  const over = capCheck(messages.length > hourCap ? null : await recentSends(site, now), messages.length, now, hourCap, dayCap);
  if (over) { await refuse(429, 'capped', 'SMS limit reached', over.msg); return; }

  const auth = 'Basic ' + Buffer.from(sid + ':' + token).toString('base64');
  const url = 'https://api.twilio.com/2010-04-01/Accounts/' + sid + '/Messages.json';
  const results = [];
  let sent = 0, failed = 0, segments = 0;

  for (const m of messages) {
    const toNorm = normaliseAU(m && m.to);
    if (!toNorm) { failed++; results.push({ to: m && m.to, ok: false, error: 'Invalid AU mobile: ' + (m && m.to) }); continue; }
    if (!m.body || !String(m.body).trim()) { failed++; results.push({ to: toNorm, ok: false, error: 'Empty message body' }); continue; }
    const form = new URLSearchParams();
    form.append('To', toNorm); form.append('From', from); form.append('Body', String(m.body));
    try {
      const twilioRes = await fetch(url, { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString() });
      const data = await twilioRes.json().catch(function () { return {}; });
      if (twilioRes.ok) {
        const segs = Number(data.num_segments) || estimateSegments(m.body);
        sent++; segments += segs;
        results.push({ to: toNorm, ok: true, sid: data.sid, segments: segs });
      } else {
        failed++;
        results.push({ to: toNorm, ok: false, error: data.message || ('Twilio returned ' + twilioRes.status), code: data.code, twilioStatus: twilioRes.status });
      }
    } catch (err) {
      failed++;
      results.push({ to: toNorm, ok: false, error: 'Network/Twilio error: ' + String((err && err.message) || err) });
    }
  }

  /* the meter - one row per batch, after the sends, never blocking the reply */
  await meter({ contractor_slug: slug, kind: kindOf(firstBody), recipients: messages.length, sent, failed, segments, sample, site, via });

  res.status(200).json({ sent, failed, segments, results });
};

module.exports._test = { siteOf, viaOf, capCheck };
