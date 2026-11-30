// Assistant de premier demarrage : Google Drive, cles de chiffrement, compte SMB, services.
'use strict';
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const CONF = process.env.RCLONE_CONF || '/etc/passerelle/rclone.conf';
const RCLONE = process.env.RCLONE_BIN || 'rclone';
const CRYPT_DIR = process.env.CRYPT_DIR || 'unas-backup';
const AUTH_ORIGIN = 'http://127.0.0.1:53682';

function run(cmd, args, input) {
  return new Promise((resolve, reject) => {
    const p = execFile(cmd, args, { timeout: 120_000 }, (err, stdout, stderr) =>
      err ? reject(new Error((stderr || err.message).trim().split('\n').slice(-3).join(' '))) : resolve(stdout));
    if (input != null) p.stdin.end(input);
  });
}
const rclone = (...args) => run(RCLONE, ['--config', CONF, ...args]);

function ownClientId() {
  try {
    const c = fs.readFileSync(CONF, 'utf8'); const sec = c.split(/^\[/m).find((x) => x.startsWith('gdrive]'));
    return /^client_id\s*=\s*\S+/m.test(sec || '');
  } catch { return false; }
}
function confSections() {
  try { return [...fs.readFileSync(CONF, 'utf8').matchAll(/^\[([^\]]+)\]/gm)].map((m) => m[1]); } catch { return []; }
}
const active = (svc) => run('systemctl', ['is-active', svc]).then((o) => o.trim() === 'active', () => false);
const smbUserExists = () => run('pdbedit', ['-L']).then((o) => /^unas:/m.test(o), () => false);

function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a.address);
}

// --- Connexion Google Drive ---
// rclone authorize ecoute sur 127.0.0.1:53682 DANS le conteneur. Le navigateur de l'utilisateur
// est renvoye vers son propre 127.0.0.1 apres le consentement Google : la page ne s'affiche pas,
// mais l'adresse contient le code. L'utilisateur colle cette adresse, et on la rejoue ici.
let auth = null; // { proc, out, googleUrl, token, error }
function killAuth() { if (auth?.proc && auth.proc.exitCode == null) auth.proc.kill(); auth = null; }

async function driveStart({ clientId = '', clientSecret = '' } = {}) {
  clientId = String(clientId).trim(); clientSecret = String(clientSecret).trim();
  if (clientId && !/^[\w-]+\.apps\.googleusercontent\.com$/.test(clientId)) throw new Error("l'ID client doit se terminer par .apps.googleusercontent.com");
  if (clientId && !clientSecret) throw new Error('il manque le code secret du client');
  killAuth();
  const args = ['authorize', 'drive', ...(clientId ? [clientId, clientSecret] : []), '--auth-no-open-browser'];
  const proc = spawn(RCLONE, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  auth = { proc, out: '', clientId, clientSecret };
  const onData = (d) => { auth && (auth.out += d); };
  proc.stdout.on('data', onData); proc.stderr.on('data', onData);
  proc.on('exit', () => { if (auth && !auth.token) {
    const m = auth.out.match(/--->\s*([\s\S]*?)\s*<---End paste/); if (m) auth.token = m[1].trim(); } });
  setTimeout(() => { if (auth?.proc === proc && !auth.token) killAuth(); }, 15 * 60_000);

  let local;
  for (let i = 0; i < 50 && !local; i++) {
    await new Promise((r) => setTimeout(r, 200));
    local = auth?.out.match(/http:\/\/127\.0\.0\.1:53682\/auth\?state=[\w-]+/)?.[0];
  }
  if (!local) { const o = auth?.out; killAuth(); throw new Error(`rclone authorize n'a pas demarre : ${o || 'aucune sortie'}`); }
  const r = await fetch(local, { redirect: 'manual' });
  const googleUrl = r.headers.get('location');
  if (!googleUrl || !googleUrl.startsWith('https://accounts.google.com/')) throw new Error('lien Google introuvable');
  auth.googleUrl = googleUrl;
  return { googleUrl };
}

async function driveFinish(pasted) {
  if (!auth) throw new Error('relance la connexion Google : la session a expire');
  let u;
  try { u = new URL(String(pasted).trim()); } catch { throw new Error("ce n'est pas une adresse valide"); }
  if (u.origin !== AUTH_ORIGIN) throw new Error('colle l\'adresse qui commence par http://127.0.0.1:53682/');
  if (u.searchParams.get('error')) throw new Error(`Google a refuse : ${u.searchParams.get('error')}`);
  if (!u.searchParams.get('code')) throw new Error("l'adresse ne contient pas de code d'autorisation");
  await fetch(`${AUTH_ORIGIN}${u.pathname}${u.search}`).catch(() => {});
  for (let i = 0; i < 100 && !auth.token; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const m = auth.out.match(/--->\s*([\s\S]*?)\s*<---End paste/); if (m) auth.token = m[1].trim();
  }
  const { token, clientId, clientSecret } = auth; killAuth();
  if (!token) throw new Error('jeton non recu, recommence la connexion');
  JSON.parse(token); // doit etre du JSON valide
  fs.mkdirSync(require('path').dirname(CONF), { recursive: true });
  if (confSections().includes('gdrive')) await rclone('config', 'delete', 'gdrive');
  const client = clientId ? [`client_id=${clientId}`, `client_secret=${clientSecret}`] : [];
  await rclone('config', 'create', 'gdrive', 'drive', 'scope=drive', ...client, `token=${token}`, '--non-interactive');
  fs.chmodSync(CONF, 0o600);
  const about = JSON.parse(await rclone('about', 'gdrive:', '--json'));
  // Passerelle deja en route : on recharge le montage pour qu'il prenne le nouveau client
  if (await active('rclone-gateway')) {
    await run('systemctl', ['restart', 'rclone-gateway']);
    if (await smbUserExists()) await run('systemctl', ['start', 'smbd']).catch(() => {});
  }
  return { ok: true, about };
}

// --- Cles de chiffrement ---
const newSecret = () => crypto.randomBytes(24).toString('base64url'); // 32 caracteres, 192 bits

async function cryptCreate({ mode, password, password2 }) {
  if (!confSections().includes('gdrive')) throw new Error("connecte d'abord Google Drive");
  if (confSections().includes('secret')) throw new Error('les cles existent deja. Pour les remplacer, supprime le remote "secret" a la main : tu perdrais l\'acces aux sauvegardes existantes.');
  let p1 = password, p2 = password2;
  if (mode === 'generate') { p1 = newSecret(); p2 = newSecret(); }
  else if (!p1 || !p2 || p1.length < 12 || p2.length < 12) throw new Error('les deux mots de passe doivent faire au moins 12 caracteres');
  await rclone('config', 'create', 'secret', 'crypt', `remote=gdrive:${CRYPT_DIR}`,
    'filename_encryption=standard', 'directory_name_encryption=true',
    `password=${p1}`, `password2=${p2}`, '--obscure', '--non-interactive');
  fs.chmodSync(CONF, 0o600);
  await rclone('mkdir', 'secret:');
  // En mode "cles existantes", on verifie qu'elles dechiffrent bien les noms deja presents
  if (mode !== 'generate') {
    const raw = await rclone('lsf', `gdrive:${CRYPT_DIR}`, '--max-depth', '1').catch(() => '');
    const clear = await rclone('lsf', 'secret:', '--max-depth', '1').catch(() => '');
    const n = raw.split('\n').filter(Boolean).length, m = clear.split('\n').filter(Boolean).length;
    if (n > 0 && m === 0) {
      await rclone('config', 'delete', 'secret');
      throw new Error('ces mots de passe ne dechiffrent pas les fichiers deja presents sur Drive');
    }
  }
  return mode === 'generate' ? { password: p1, password2: p2 } : { ok: true };
}

// --- Compte SMB ---
async function smbUser({ password }) {
  if (!password || password.length < 10) throw new Error('mot de passe SMB : 10 caracteres minimum');
  await run('smbpasswd', ['-s', '-a', 'unas'], `${password}\n${password}\n`);
  await run('smbpasswd', ['-e', 'unas']);
  return { ok: true };
}

// --- Demarrage ---
async function startServices() {
  if (!confSections().includes('secret')) throw new Error('cles de chiffrement manquantes');
  if (!(await smbUserExists())) throw new Error('compte SMB manquant');
  await run('systemctl', ['enable', '--now', 'rclone-gateway']);
  for (let i = 0; i < 30; i++) {
    if (await run('mountpoint', ['-q', '/mnt/gateway']).then(() => true, () => false)) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!(await active('rclone-gateway'))) throw new Error('le montage chiffre ne demarre pas, regarde le journal');
  await run('systemctl', ['enable', '--now', 'smbd']);
  return { ok: true, share: lanAddresses().map((ip) => `\\\\${ip}\\backup`), user: 'unas' };
}

async function state() {
  const s = confSections();
  return {
    drive: s.includes('gdrive'),
    ownClient: ownClientId(),
    crypt: s.includes('secret'),
    smb: await smbUserExists(),
    running: (await active('rclone-gateway')) && (await active('smbd')),
    addresses: lanAddresses(),
    cryptDir: CRYPT_DIR,
  };
}

module.exports = {
  'GET /api/setup/state': () => state(),
  'POST /api/setup/drive/start': (_q, b) => driveStart(b),
  'POST /api/setup/drive/finish': (_q, b) => driveFinish(b.url),
  'POST /api/setup/crypt': (_q, b) => cryptCreate(b),
  'POST /api/setup/smb': (_q, b) => smbUser(b),
  'POST /api/setup/start': () => startServices(),
};
