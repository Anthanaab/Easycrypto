// Reglages modifiables depuis l'interface, stockes dans /etc/passerelle/settings.json (chmod 600).
'use strict';
const fs = require('fs');
const path = require('path');

const FILE = process.env.SETTINGS_FILE || '/etc/passerelle/settings.json';
const SECRET_KEYS = ['alerts.ntfy.token', 'alerts.telegram.token', 'alerts.email.pass', 'nas.pass'];
const MASK = '••••••••';

const DEFAULTS = {
  alerts: {
    noBackupDays: 3,
    ntfy: { url: '', token: '' },
    telegram: { token: '', chatId: '' },
    email: { host: '', port: 465, security: 'ssl', user: '', pass: '', from: '', to: '' },
  },
  nas: { host: '', share: '', user: '', pass: '', dir: 'Restauration-Easycrypto' },
  restoreTest: { enabled: true, weekday: 0, hour: 4, files: 5 },
  replicas: [],
  replicaOpts: { hour: 2, retentionDays: 30 },
};

const get = (o, k) => k.split('.').reduce((a, x) => (a == null ? a : a[x]), o);
const set = (o, k, v) => { const ks = k.split('.'); const last = ks.pop(); ks.reduce((a, x) => (a[x] ??= {}), o)[last] = v; };
function merge(base, over) {
  if (typeof base !== 'object' || base === null || Array.isArray(base)) return over ?? base;
  const out = { ...base };
  for (const k of Object.keys(over || {})) out[k] = k in base ? merge(base[k], over[k]) : over[k];
  return out;
}

function load() {
  try { return merge(DEFAULTS, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch { return merge(DEFAULTS, {}); }
}
function save(s) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.chmodSync(FILE, 0o600);
}
// Version envoyee au navigateur : les secrets sont masques
function publicView(s = load()) {
  const c = JSON.parse(JSON.stringify(s));
  for (const k of SECRET_KEYS) if (get(c, k)) set(c, k, MASK);
  return c;
}
// Enregistrement depuis le navigateur : un secret laisse masque garde l'ancienne valeur
function update(patch, transform = (k, v) => v) {
  const cur = load();
  const next = merge(cur, patch);
  for (const k of SECRET_KEYS) {
    const v = get(patch, k);
    if (v === MASK || v === undefined) set(next, k, get(cur, k));
    else set(next, k, transform(k, v));
  }
  save(next);
  return next;
}

module.exports = { load, save, update, publicView, MASK };
