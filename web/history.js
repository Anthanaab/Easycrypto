// Historique cote Google Drive (anti-ransomware) :
// - fichiers supprimes : la corbeille Drive les garde 30 jours (rclone y envoie les suppressions) ;
// - fichiers ecrases : Drive garde les anciennes revisions 30 jours (100 au maximum).
// Le NAS n'a aucun acces a Drive : un ransomware sur l'UNAS ne peut pas effacer cet historique.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const CONF = process.env.RCLONE_CONF || '/etc/passerelle/rclone.conf';
const RCLONE = process.env.RCLONE_BIN || 'rclone';
const q = (v) => `"${String(v).replace(/"/g, '""')}"`;

function section(name) {
  const txt = fs.readFileSync(CONF, 'utf8');
  const m = txt.split(/^\[/m).find((x) => x.startsWith(`${name}]`));
  if (!m) throw new Error(`remote ${name} introuvable`);
  return Object.fromEntries(m.split('\n').slice(1).map((l) => l.match(/^\s*([\w-]+)\s*=\s*(.*)$/)).filter(Boolean).map((x) => [x[1], x[2].trim()]));
}
function rclone(args) {
  return new Promise((res, rej) => execFile(RCLONE, ['--config', CONF, ...args], { timeout: 600_000, maxBuffer: 64e6 },
    (e, o, er) => (e ? rej(new Error((er || e.message).trim().split('\n').pop())) : res(o))));
}

// Crypt "a la volee" pose sur la corbeille Drive, avec les memes cles que le remote secret
function cryptOn(remote) {
  const c = section('secret');
  return `:crypt,remote=${q(remote)},password=${q(c.password)},password2=${q(c.password2 || '')},`
    + `filename_encryption=${q(c.filename_encryption || 'standard')},directory_name_encryption=${q(c.directory_name_encryption || 'true')}:`;
}
function trashFs() {
  if (require('./provider').current()?.type !== 'drive') throw new Error('la corbeille n\'est disponible qu\'avec Google Drive');
  const c = section('secret'); // remote = gdrive:unas-backup
  const [rem, ...rest] = c.remote.split(':');
  return cryptOn(`${rem},trashed_only=true:${rest.join(':')}`);
}

// --- Jeton d'acces Google (pour l'API des revisions) ---
let tok = { value: null, exp: 0 };
async function accessToken() {
  if (tok.value && Date.now() < tok.exp - 60_000) return tok.value;
  const cur = require('./provider').current();
  if (!cur || cur.type !== 'drive') throw new Error('les anciennes versions ne sont disponibles qu\'avec Google Drive');
  const g = section(cur.remote);
  if (!g.client_id || !g.client_secret) throw new Error('les anciennes versions demandent ton propre client Google (etape 1 de la configuration)');
  const t = JSON.parse(g.token);
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: g.client_id, client_secret: g.client_secret, refresh_token: t.refresh_token, grant_type: 'refresh_token' }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`Google : ${j.error_description || j.error}`);
  tok = { value: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return tok.value;
}
async function gapi(url) {
  const r = await fetch(url, { headers: { Authorization: `Bearer ${await accessToken()}` } });
  if (!r.ok) throw new Error(`Drive ${r.status} : ${(await r.text()).slice(0, 200)}`);
  return r;
}

async function fileInfo(p) {
  const [j] = [JSON.parse(await rclone(['lsjson', '--stat', '--original', '--encrypted', `secret:${p}`]))];
  if (!j || j.IsDir) throw new Error('choisis un fichier');
  const id = j.OrigID || j.ID;
  if (!id) throw new Error("identifiant Drive introuvable pour ce fichier");
  return { id, encName: path.posix.basename(j.EncryptedPath || ''), name: j.Name };
}

async function versions(p) {
  const f = await fileInfo(p);
  const r = await gapi(`https://www.googleapis.com/drive/v3/files/${f.id}/revisions?fields=revisions(id,modifiedTime,size)&pageSize=200`);
  const { revisions = [] } = await r.json();
  // la taille Drive est celle du fichier chiffre : on retire l'en-tete et les etiquettes (32 + 16 par bloc de 64 Ko)
  const clear = (n) => { n = Number(n); const blocks = Math.ceil((n - 32) / (65536 + 16)); return Math.max(0, n - 32 - 16 * blocks); };
  return revisions.map((v, i) => ({ id: v.id, modifiedTime: v.modifiedTime, size: clear(v.size), current: i === revisions.length - 1 })).reverse();
}

// Restaure une ancienne revision : telechargement brut (chiffre), puis dechiffrement par rclone
async function restoreVersion(p, revId, destFs) {
  const f = await fileInfo(p);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ecv-'));
  try {
    const r = await gapi(`https://www.googleapis.com/drive/v3/files/${f.id}/revisions/${encodeURIComponent(revId)}?alt=media`);
    const out = fs.createWriteStream(path.join(tmp, f.encName));
    for await (const chunk of r.body) if (!out.write(chunk)) await new Promise((ok) => out.once('drain', ok));
    await new Promise((ok, ko) => out.end((e) => (e ? ko(e) : ok())));
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const ext = path.posix.extname(f.name);
    const target = `${p.slice(0, p.length - ext.length)}.version-${stamp}${ext}`;
    await rclone(['copyto', `${cryptOn(tmp)}${f.name}`, `${destFs.replace(/\/$/, '')}/${target}`]);
    return { ok: true, target };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

module.exports = { trashFs, versions, restoreVersion, cryptOn };
