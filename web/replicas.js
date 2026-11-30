// Copies secondaires : la sauvegarde chiffree du fournisseur principal est recopiee telle quelle
// (memes octets chiffres, memes cles) vers d'autres fournisseurs, une fois par jour.
// Les fichiers supprimes ou remplaces chez le principal sont deplaces dans un dossier d'archives
// date chez la copie (--backup-dir) et gardes N jours : protection contre un ransomware.
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const settings = require('./settings');
const provider = require('./provider');
const alerts = require('./alerts');

const CONF = process.env.RCLONE_CONF || '/etc/passerelle/rclone.conf';
const RCLONE = process.env.RCLONE_BIN || 'rclone';
const STATE = process.env.REPLICA_STATE || '/var/lib/passerelle/replicas.json';
const DAY = 86_400_000;

let st = {}; // id -> { lastRun: {at, ok, error, ms}, running, progress }
try { st = JSON.parse(fs.readFileSync(STATE, 'utf8')); for (const k in st) { st[k].running = false; st[k].progress = ''; } } catch {}
const save = () => { try { fs.mkdirSync(path.dirname(STATE), { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(st)); } catch {} };
const procs = {};

const list = () => settings.load().replicas || [];
function add(r) { const s = settings.load(); s.replicas = [...(s.replicas || []).filter((x) => x.id !== r.id), r]; settings.save(s); }
function nextId() {
  const used = new Set([...list().map((r) => r.id), ...Object.keys(provider.sections())]);
  for (let i = 1; ; i++) if (!used.has(`copie${i}`)) return `copie${i}`;
}
const archiveRoot = (r) => `${r.root}-archives`;

function rclone(args, timeout = 600_000) {
  return new Promise((res, rej) => execFile(RCLONE, ['--config', CONF, ...args], { timeout, maxBuffer: 64e6 },
    (e, o, er) => (e ? rej(new Error((er || e.message).trim().split('\n').pop().replace(/^\d{4}\/\S+ \S+ [A-Z]+\s*:?\s*/, ''))) : res(o))));
}

async function run(id) {
  const r = list().find((x) => x.id === id);
  if (!r) throw new Error('copie inconnue');
  const p = provider.current();
  if (!p) throw new Error('fournisseur principal non configure');
  st[id] ??= {};
  if (st[id].running) throw new Error('synchronisation deja en cours');
  const stamp = new Date().toLocaleString('sv').slice(0, 16).replace(/[ :]/g, '-'); // AAAA-MM-JJ-HH-MM, heure locale
  const args = ['--config', CONF, 'sync', `${p.remote}:${p.root}`, `${r.id}:${r.root}`,
    '--backup-dir', `${r.id}:${archiveRoot(r)}/${stamp}`,
    '--transfers', r.type === 'protondrive' ? '2' : '4', '--checkers', '8',
    '--stats', '15s', '--stats-one-line', '--stats-log-level', 'NOTICE', '--log-level', 'NOTICE'];
  const t0 = Date.now();
  st[id] = { ...st[id], running: true, progress: 'demarrage…', startedAt: t0 }; save();
  const proc = spawn(RCLONE, args); procs[id] = proc;
  let tail = '';
  const onData = (d) => {
    tail = (tail + d).slice(-4000);
    const lines = String(d).trim().split('\n').filter(Boolean);
    const last = lines.pop();
    if (last) st[id].progress = last.replace(/^\d{4}\/\S+ \S+ [A-Z]+\s*:?\s*/, '').slice(0, 200);
  };
  proc.stdout.on('data', onData); proc.stderr.on('data', onData);
  return new Promise((resolve) => proc.on('close', async (code) => {
    delete procs[id];
    const ok = code === 0;
    const errLine = ok ? undefined : (tail.trim().split('\n').reverse().find((l) => /ERROR|Failed|CRITICAL/.test(l)) || `code ${code}`)
      .replace(/^\d{4}\/\S+ \S+ [A-Z]+\s*:?\s*/, '').slice(0, 300);
    st[id] = { ...st[id], running: false, progress: '', lastRun: { at: t0, ok, error: errLine, ms: Date.now() - t0 } }; save();
    if (ok) await prune(r).catch((e) => console.error('archives :', e.message));
    else await alerts.send(settings.load().alerts, `Copie ${r.label} en echec`, `La synchronisation vers ${r.label} a echoue : ${errLine}`);
    resolve(st[id].lastRun);
  }));
}

// Supprime les archives plus vieilles que la duree de conservation
async function prune(r) {
  const days = Number(settings.load().replicaOpts?.retentionDays) || 30;
  const dirs = (await rclone(['lsf', '--dirs-only', `${r.id}:${archiveRoot(r)}`]).catch(() => '')).split('\n').filter(Boolean);
  for (const d of dirs) {
    const m = d.match(/^(\d{4})-(\d\d)-(\d\d)/); if (!m) continue;
    if (Date.now() - new Date(+m[1], +m[2] - 1, +m[3]).getTime() > days * DAY) {
      await rclone(['purge', `${r.id}:${archiveRoot(r)}/${d.replace(/\/$/, '')}`]);
    }
  }
}

async function remove(id) {
  if (procs[id]) procs[id].kill();
  const s = settings.load(); s.replicas = (s.replicas || []).filter((x) => x.id !== id); settings.save(s);
  delete st[id]; save();
  await rclone(['config', 'delete', id]).catch(() => {});
  return { ok: true };
}

function status() {
  return { opts: settings.load().replicaOpts, replicas: list().map((r) => ({ ...r, ...(st[r.id] || {}) })) };
}

// Planification : chaque copie active se synchronise une fois par jour a l'heure choisie
function tick() {
  const hour = Number(settings.load().replicaOpts?.hour ?? 2);
  if (new Date().getHours() !== hour) return;
  for (const r of list()) {
    if (r.enabled === false || st[r.id]?.running) continue;
    if (Date.now() - (st[r.id]?.lastRun?.at || 0) < 20 * 3_600_000) continue;
    run(r.id).catch(() => {});
  }
}

module.exports = { list, add, nextId, run, remove, status, tick, archiveRoot };
