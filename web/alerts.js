// Envoi des alertes : ntfy, Telegram, e-mail (SMTP via curl, deja installe).
'use strict';
const { execFile } = require('child_process');
const os = require('os');

async function ntfy(c, title, msg) {
  const u = new URL(c.url); // titre en parametre : les en-tetes HTTP n'acceptent pas les accents
  u.searchParams.set('title', `Easycrypto : ${title}`); u.searchParams.set('priority', 'high'); u.searchParams.set('tags', 'warning');
  const headers = c.token ? { Authorization: `Bearer ${c.token}` } : {};
  const r = await fetch(u, { method: 'POST', headers, body: msg, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`ntfy ${r.status}`);
}

async function telegram(c, title, msg) {
  const r = await fetch(`https://api.telegram.org/bot${c.token}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: c.chatId, text: `⚠️ ${title}\n${msg}` }), signal: AbortSignal.timeout(15_000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(`Telegram : ${j.description || r.status}`);
}

function email(c, title, msg) {
  const b64 = (t) => `=?UTF-8?B?${Buffer.from(t).toString('base64')}?=`;
  const body = [
    `From: Easycrypto <${c.from || c.user}>`, `To: <${c.to}>`, `Subject: ${b64(`[Easycrypto] ${title}`)}`,
    `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit', '', msg, '', `-- ${os.hostname()}`, '',
  ].join('\r\n');
  const scheme = c.security === 'ssl' ? 'smtps' : 'smtp';
  const args = ['--silent', '--show-error', '--max-time', '30', '--url', `${scheme}://${c.host}:${c.port}`,
    '--mail-from', c.from || c.user, '--mail-rcpt', c.to, '--upload-file', '-'];
  if (c.user) args.push('--user', `${c.user}:${c.pass}`);
  if (c.security === 'starttls') args.push('--ssl-reqd');
  return new Promise((resolve, reject) => {
    const p = execFile('curl', args, (err, _o, stderr) => (err ? reject(new Error(`e-mail : ${(stderr || err.message).trim()}`)) : resolve()));
    p.stdin.end(body);
  });
}

// Envoie sur tous les canaux configures. Renvoie le resultat par canal.
async function send(alerts, title, msg) {
  const tasks = [];
  if (alerts.ntfy?.url) tasks.push(['ntfy', ntfy(alerts.ntfy, title, msg)]);
  if (alerts.telegram?.token && alerts.telegram?.chatId) tasks.push(['telegram', telegram(alerts.telegram, title, msg)]);
  if (alerts.email?.host && alerts.email?.to) tasks.push(['email', email(alerts.email, title, msg)]);
  const out = {};
  for (const [name, p] of tasks) out[name] = await p.then(() => 'ok', (e) => e.message);
  if (!tasks.length) out.none = 'aucun canal configure';
  console.log(`[alerte] ${title} : ${msg} -> ${JSON.stringify(out)}`);
  return out;
}

module.exports = { send };
