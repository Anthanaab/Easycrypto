// Fournisseur cloud sous le chiffrement : Google Drive (par defaut), OneDrive, Dropbox, pCloud,
// Backblaze B2 ou stockage compatible S3. Lu depuis rclone.conf, aucune autre source de verite :
// le remote "secret" (crypt) pointe vers "<remote>:<racine>".
'use strict';
const fs = require('fs');

const CONF = process.env.RCLONE_CONF || '/etc/passerelle/rclone.conf';
const CRYPT_DIR = process.env.CRYPT_DIR || 'unas-backup';

const PROVIDERS = {
  drive:    { label: 'Google Drive', oauth: true, dailyLimit: 750e9, history: true },
  onedrive: { label: 'OneDrive', oauth: true },
  dropbox:  { label: 'Dropbox', oauth: true },
  pcloud:   { label: 'pCloud', oauth: true },
  protondrive: { label: 'Proton Drive (beta)', login: true },
  b2:       { label: 'Backblaze B2', bucket: true },
  s3:       { label: 'Stockage S3', bucket: true },
};

function sections() {
  let txt = '';
  try { txt = fs.readFileSync(CONF, 'utf8'); } catch { return {}; }
  const out = {};
  for (const part of txt.split(/^\[/m).slice(1)) {
    const name = part.slice(0, part.indexOf(']'));
    out[name] = Object.fromEntries(part.split('\n').slice(1).map((l) => l.match(/^\s*([\w-]+)\s*=\s*(.*)$/)).filter(Boolean).map((x) => [x[1], x[2].trim()]));
  }
  return out;
}

// Remote de stockage actuel : celui vise par "secret", sinon "cloud", sinon l'ancien "gdrive"
function current() {
  const s = sections();
  let remote = null, root = CRYPT_DIR;
  if (s.secret?.remote) { const i = s.secret.remote.indexOf(':'); remote = s.secret.remote.slice(0, i); root = s.secret.remote.slice(i + 1); }
  else if (s.cloud) remote = 'cloud';
  else if (s.gdrive) remote = 'gdrive';
  if (!remote || !s[remote]) return null;
  const type = s[remote].type;
  const p = PROVIDERS[type] || { label: type };
  return { remote, root, type, label: p.label, dailyLimit: p.dailyLimit || 0, history: !!p.history,
    ownClient: type === 'drive' ? !!s[remote].client_id : true };
}

module.exports = { PROVIDERS, current, sections, CRYPT_DIR };
