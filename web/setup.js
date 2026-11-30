// Assistant de premier demarrage : stockage cloud, cles de chiffrement, compte SMB, services.
'use strict';
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const CONF = process.env.RCLONE_CONF || '/etc/passerelle/rclone.conf';
const RCLONE = process.env.RCLONE_BIN || 'rclone';
const CRYPT_DIR = process.env.CRYPT_DIR || 'unas-backup';
const AUTH_ORIGIN = 'http://127.0.0.1:53682';
const provider = require('./provider');
const { PROVIDERS } = provider;

function run(cmd, args, input) {
  return new Promise((resolve, reject) => {
    const p = execFile(cmd, args, { timeout: 120_000 }, (err, stdout, stderr) =>
      err ? reject(new Error((stderr || err.message).trim().split('\n').slice(-3).join(' ')
        .replace(/\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d(\.\d+)? [A-Z]+\s*:?\s*/g, '').slice(0, 400))) : resolve(stdout));
    if (input != null) p.stdin.end(input);
  });
}
const rclone = (...args) => run(RCLONE, ['--config', CONF, ...args]);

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

// Changer de fournisseur alors que les cles existent : la sauvegarde repart de zero chez le nouveau
function checkSwitch(type, confirmSwitch, role) {
  if (role === 'replica') return;
  const cur = provider.current();
  if (cur && confSections().includes('secret') && cur.type !== type && !confirmSwitch) {
    throw new Error(`changer de ${cur.label} vers ${PROVIDERS[type].label} repart d'une sauvegarde vide : coche la case de confirmation`);
  }
}
// Nom du remote : on garde l'ancien "gdrive" pour une reconnexion Google, sinon "cloud"
function targetName(type) {
  const cur = provider.current();
  return cur && cur.type === type ? cur.remote : 'cloud';
}

async function driveStart({ provider: type = 'drive', clientId = '', clientSecret = '', confirmSwitch = false, role = 'primary' } = {}) {
  if (!PROVIDERS[type]?.oauth) throw new Error('fournisseur inconnu');
  checkSwitch(type, confirmSwitch, role);
  clientId = String(clientId).trim(); clientSecret = String(clientSecret).trim();
  if (type === 'drive' && clientId && !/^[\w-]+\.apps\.googleusercontent\.com$/.test(clientId)) throw new Error("l'ID client doit se terminer par .apps.googleusercontent.com");
  if (clientId && !clientSecret) throw new Error('il manque le code secret du client');
  killAuth();
  const args = ['authorize', type, ...(clientId ? [clientId, clientSecret] : []), '--auth-no-open-browser'];
  const proc = spawn(RCLONE, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  auth = { proc, out: '', type, clientId, clientSecret, confirmSwitch, role };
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
  const loginUrl = r.headers.get('location');
  if (!loginUrl || !loginUrl.startsWith('https://')) throw new Error('lien de connexion introuvable');
  auth.loginUrl = loginUrl;
  return { googleUrl: loginUrl };
}

// Parametres propres a chaque fournisseur, a ajouter a la creation du remote
async function extraParams(type, token, body) {
  if (type === 'drive') return ['scope=drive'];
  if (type === 'onedrive') {
    const t = JSON.parse(token);
    const r = await fetch('https://graph.microsoft.com/v1.0/me/drive', { headers: { Authorization: `Bearer ${t.access_token}` } });
    const j = await r.json();
    if (!r.ok) throw new Error(`OneDrive : ${j.error?.message || r.status}`);
    return [`drive_id=${j.id}`, `drive_type=${j.driveType}`];
  }
  if (type === 'pcloud') return [`hostname=${body.pcloudRegion === 'us' ? 'api.pcloud.com' : 'eapi.pcloud.com'}`];
  return [];
}

// Copie secondaire : nouveau remote "copieN", enregistre dans les reglages, sans toucher au principal
async function saveReplica(type, params, root, verify) {
  const replicas = require('./replicas');
  if (!provider.current()) throw new Error("configure d'abord le fournisseur principal");
  const name = replicas.nextId();
  await rclone('config', 'create', name, type, ...params, '--non-interactive', '--obscure');
  fs.chmodSync(CONF, 0o600);
  try { if (verify) await verify(name); await rclone('mkdir', `${name}:${root}`); }
  catch (e) { await rclone('config', 'delete', name).catch(() => {}); throw e; }
  replicas.add({ id: name, type, root, label: PROVIDERS[type].label, enabled: true, created: Date.now() });
  return { ok: true, replica: name };
}

async function saveRemote(type, params, confirmSwitch, root, verify, role) {
  if (role === 'replica') return saveReplica(type, params, root, verify);
  fs.mkdirSync(require('path').dirname(CONF), { recursive: true });
  const name = targetName(type);
  if (confSections().includes(name)) await rclone('config', 'delete', name);
  await rclone('config', 'create', name, type, ...params, '--non-interactive', '--obscure');
  fs.chmodSync(CONF, 0o600);
  if (verify) {
    try { await verify(name); }
    catch (e) { if (name === 'cloud' && provider.current()?.remote !== 'cloud') await rclone('config', 'delete', name).catch(() => {}); throw e; }
  }
  // Cles deja creees et changement de fournisseur confirme : le crypt pointe vers le nouveau stockage
  if (confSections().includes('secret')) {
    const target = `${name}:${root}`;
    if (provider.sections().secret.remote !== target) {
      if (!confirmSwitch) throw new Error('confirmation manquante pour changer de fournisseur');
      await rclone('config', 'update', 'secret', `remote=${target}`, '--non-interactive');
      await rclone('mkdir', 'secret:');
    }
  }
  // Debit : Google Drive limite a 750 Go/jour (bride a ~725 Go), les autres n'ont pas cette limite
  const envFile = process.env.GATEWAY_ENV || '/etc/passerelle/env';
  try {
    const env = fs.readFileSync(envFile, 'utf8');
    const bw = PROVIDERS[type].dailyLimit ? '8M' : '0';
    fs.writeFileSync(envFile, /^BWLIMIT=/m.test(env) ? env.replace(/^BWLIMIT=.*$/m, `BWLIMIT=${bw}`) : `${env}BWLIMIT=${bw}\n`);
  } catch {}
  const about = await rclone('about', `${name}:`, '--json').then(JSON.parse, () => null);
  if (await active('rclone-gateway')) {
    await run('systemctl', ['restart', 'rclone-gateway']);
    if (await smbUserExists()) await run('systemctl', ['start', 'smbd']).catch(() => {});
  }
  return { ok: true, about };
}

async function driveFinish(body) {
  if (!auth) throw new Error('relance la connexion : la session a expire');
  let u;
  try { u = new URL(String(body.url).trim()); } catch { throw new Error("ce n'est pas une adresse valide"); }
  // selon le fournisseur, le retour se fait sur 127.0.0.1 ou sur localhost (meme port)
  if (!['http://127.0.0.1:53682', 'http://localhost:53682'].includes(u.origin)) throw new Error('colle l\'adresse qui commence par http://127.0.0.1:53682/ ou http://localhost:53682/');
  if (u.searchParams.get('error')) throw new Error(`connexion refusee : ${u.searchParams.get('error')}`);
  if (!u.searchParams.get('code')) throw new Error("l'adresse ne contient pas de code d'autorisation");
  await fetch(`${AUTH_ORIGIN}${u.pathname}${u.search}`).catch(() => {});
  for (let i = 0; i < 100 && !auth.token; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const m = auth.out.match(/--->\s*([\s\S]*?)\s*<---End paste/); if (m) auth.token = m[1].trim();
  }
  const { token, type, clientId, clientSecret, confirmSwitch, role } = auth; killAuth();
  if (!token) throw new Error('jeton non recu, recommence la connexion');
  JSON.parse(token); // doit etre du JSON valide
  const client = clientId ? [`client_id=${clientId}`, `client_secret=${clientSecret}`] : [];
  const params = [...(await extraParams(type, token, body)), ...client, `token=${token}`];
  return saveRemote(type, params, confirmSwitch, provider.CRYPT_DIR, null, role);
}

// Fournisseurs a cles d'acces (pas de navigateur) : Backblaze B2 et S3
async function keysConnect(b) {
  const type = b.provider;
  if (type === 'protondrive') return protonConnect(b);
  if (!PROVIDERS[type]?.bucket) throw new Error('fournisseur inconnu');
  checkSwitch(type, b.confirmSwitch, b.role);
  const bucket = String(b.bucket || '').trim();
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/i.test(bucket)) throw new Error('nom de bucket invalide');
  let params;
  if (type === 'b2') {
    if (!b.keyId || !b.key) throw new Error("il faut l'ID et la cle d'application B2");
    params = [`account=${b.keyId.trim()}`, `key=${b.key.trim()}`, 'hard_delete=false'];
  } else {
    if (!b.accessKey || !b.secretKey) throw new Error("il faut la cle d'acces et la cle secrete");
    params = [`provider=${b.s3provider || 'Other'}`, `access_key_id=${b.accessKey.trim()}`, `secret_access_key=${b.secretKey.trim()}`];
    if (b.endpoint) params.push(`endpoint=${b.endpoint.trim()}`);
    if (b.region) params.push(`region=${b.region.trim()}`);
  }
  // On teste les cles avant d'ecrire quoi que ce soit dans la config
  const test = `:${type},${params.map((p) => { const i = p.indexOf('='); return `${p.slice(0, i)}="${p.slice(i + 1).replace(/"/g, '""')}"`; }).join(',')}:${bucket}`;
  await run(RCLONE, ['--config', '/dev/null', 'lsf', '--max-depth', '1', test]).catch(async (e) => {
    if (/not found|NoSuchBucket|does not exist/i.test(e.message)) await run(RCLONE, ['--config', '/dev/null', 'mkdir', test]);
    // ne jamais renvoyer la chaine de connexion (elle contient les cles)
    const m = e.message, i = m.lastIndexOf('": ');
    let msg = i >= 0 ? m.slice(i + 3) : m;
    for (const v of [b.key, b.secretKey]) if (v) msg = msg.split(String(v).trim()).join('***');
    throw new Error(`connexion impossible : ${msg}`);
  });
  return saveRemote(type, params, b.confirmSwitch, `${bucket}/${provider.CRYPT_DIR}`, null, b.role);
}

// Proton Drive : identifiant + mot de passe (+ code 2FA a usage unique). rclone garde ensuite
// une session, le code 2FA n'est plus redemande. Le code etant a usage unique, on ne peut pas
// tester avant d'ecrire : on cree le remote, on teste, et on le retire en cas d'echec.
async function protonConnect(b) {
  checkSwitch('protondrive', b.confirmSwitch, b.role);
  if (!b.username || !b.password) throw new Error('il faut ton identifiant et ton mot de passe Proton');
  const params = [`username=${b.username.trim()}`, `password=${b.password}`];
  if (b.otp) params.push(`2fa=${String(b.otp).trim()}`);
  if (b.mailboxPassword) params.push(`mailbox_password=${b.mailboxPassword}`);
  const name = targetName('protondrive');
  try {
    if (b.role !== 'replica' && confSections().includes(name) && name === 'cloud' && provider.current()?.remote !== 'cloud') await rclone('config', 'delete', 'cloud');
    return await saveRemote('protondrive', params, b.confirmSwitch, provider.CRYPT_DIR, async (n) => {
      await rclone('mkdir', `${n}:${provider.CRYPT_DIR}`);
      await rclone('lsf', '--max-depth', '1', `${n}:`);
    }, b.role);
  } catch (e) {
    throw new Error(`connexion a Proton Drive impossible : ${e.message}. Si la 2FA est active, saisis un code tout frais.`);
  }
}

// --- Cles de chiffrement ---
const newSecret = () => crypto.randomBytes(24).toString('base64url'); // 32 caracteres, 192 bits

async function cryptCreate({ mode, password, password2 }) {
  const cur = provider.current();
  if (!cur) throw new Error("connecte d'abord ton stockage cloud");
  const base = `${cur.remote}:${cur.root}`;
  if (confSections().includes('secret')) throw new Error('les cles existent deja. Pour les remplacer, supprime le remote "secret" a la main : tu perdrais l\'acces aux sauvegardes existantes.');
  let p1 = password, p2 = password2;
  if (mode === 'generate') { p1 = newSecret(); p2 = newSecret(); }
  else if (!p1 || !p2 || p1.length < 12 || p2.length < 12) throw new Error('les deux mots de passe doivent faire au moins 12 caracteres');
  await rclone('config', 'create', 'secret', 'crypt', `remote=${base}`,
    'filename_encryption=standard', 'directory_name_encryption=true',
    `password=${p1}`, `password2=${p2}`, '--obscure', '--non-interactive');
  fs.chmodSync(CONF, 0o600);
  await rclone('mkdir', 'secret:');
  // En mode "cles existantes", on verifie qu'elles dechiffrent bien les noms deja presents
  if (mode !== 'generate') {
    const raw = await rclone('lsf', base, '--max-depth', '1').catch(() => '');
    const clear = await rclone('lsf', 'secret:', '--max-depth', '1').catch(() => '');
    const n = raw.split('\n').filter(Boolean).length, m = clear.split('\n').filter(Boolean).length;
    if (n > 0 && m === 0) {
      await rclone('config', 'delete', 'secret');
      throw new Error('ces mots de passe ne dechiffrent pas les fichiers deja presents dans le cloud');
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
  const cur = provider.current();
  return {
    drive: !!cur,
    provider: cur,
    providers: Object.fromEntries(Object.entries(PROVIDERS).map(([k, v]) => [k, v.label])),
    ownClient: cur ? cur.ownClient : false,
    crypt: s.includes('secret'),
    smb: await smbUserExists(),
    running: (await active('rclone-gateway')) && (await active('smbd')),
    addresses: lanAddresses(),
    cryptDir: cur ? cur.root : provider.CRYPT_DIR,
  };
}

module.exports = {
  'GET /api/setup/state': () => state(),
  'POST /api/setup/drive/start': (_q, b) => driveStart(b),
  'POST /api/setup/drive/finish': (_q, b) => driveFinish(b),
  'POST /api/setup/keys': (_q, b) => keysConnect(b),
  'POST /api/setup/crypt': (_q, b) => cryptCreate(b),
  'POST /api/setup/smb': (_q, b) => smbUser(b),
  'POST /api/setup/start': () => startServices(),
};
