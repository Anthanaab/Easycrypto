// Surveillance (chaque minute) et test de restauration hebdomadaire.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const settings = require('./settings');
const alerts = require('./alerts');

const CONF = process.env.RCLONE_CONF || '/etc/passerelle/rclone.conf';
const RCLONE = process.env.RCLONE_BIN || 'rclone';
const STATE = process.env.MONITOR_STATE || '/var/lib/passerelle/monitor.json';
const DAY = 86_400_000;

let st = { lastNasSession: 0, lastUpload: 0, alerted: {}, tests: [], testRunning: false };
try { st = { ...st, ...JSON.parse(fs.readFileSync(STATE, 'utf8')), testRunning: false }; } catch {}
const save = () => { try { fs.mkdirSync(path.dirname(STATE), { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(st)); } catch {} };

const sh = (cmd, args) => new Promise((res) => execFile(cmd, args, { timeout: 30_000 }, (e, o) => res(e ? null : String(o))));

// Une alerte par sujet, puis silence pendant `everyMs` (ou jusqu'au retour a la normale)
async function raise(key, title, msg, everyMs = 6 * 3_600_000) {
  const last = st.alerted[key] || 0;
  if (Date.now() - last < everyMs) return;
  st.alerted[key] = Date.now(); save();
  await alerts.send(settings.load().alerts, title, msg);
}
function clear(key) { if (st.alerted[key]) { delete st.alerted[key]; save(); } }

let downSince = null;
async function tick({ rc, serviceActive, isConfigured, uploadedDelta }) {
  if (!(await isConfigured())) return;
  const cfg = settings.load();
  const now = Date.now();

  // 1. Services
  const up = (await serviceActive('rclone-gateway')) && (await serviceActive('smbd'));
  if (up) { downSince = null; clear('down'); }
  else {
    downSince ??= now;
    if (now - downSince > 3 * 60_000) await raise('down', 'Passerelle arretee', 'Le chiffrement ou le partage SMB ne tourne plus depuis plus de 3 minutes : les sauvegardes du NAS echouent.');
  }

  // 2. Envois en erreur
  const vfs = await rc('vfs/stats').catch(() => null);
  const errored = vfs?.diskCache?.erroredFiles || 0;
  if (errored > 0) await raise('errors', 'Envois en echec', `${errored} fichier(s) n'arrivent pas a partir vers Google Drive. Regarde le journal de la passerelle.`);
  else clear('errors');

  // 3. Activite : session SMB du NAS ou envoi vers Drive
  const sessions = await sh('smbstatus', ['-b']);
  if (sessions && /\sunas\s/.test(sessions)) st.lastNasSession = now;
  if (uploadedDelta() > 1e6) st.lastUpload = now;
  const last = Math.max(st.lastNasSession, st.lastUpload);
  const days = Number(cfg.alerts.noBackupDays) || 0;
  if (days > 0 && last && now - last > days * DAY) {
    await raise('nobackup', 'Aucune sauvegarde recue', `Le NAS ne s'est pas connecte a la passerelle depuis ${Math.floor((now - last) / DAY)} jour(s). Verifie la tache de sauvegarde sur l'UNAS.`, DAY);
  } else if (last && now - last <= days * DAY) clear('nobackup');
  if (!last) { st.lastNasSession = now; } // premier demarrage : on commence a compter
  save();

  // 4. Test de restauration planifie
  const t = cfg.restoreTest;
  const d = new Date();
  const lastTest = st.tests[0]?.at || 0;
  if (t.enabled && d.getDay() === Number(t.weekday) && d.getHours() === Number(t.hour) && now - lastTest > 20 * 3_600_000) {
    runRestoreTest().catch(() => {});
  }
}

// --- Test de restauration : quelques fichiers au hasard, telecharges et dechiffres en entier ---
// rclone crypt authentifie chaque bloc de 64 Ko (Poly1305) : un fichier altere sur Drive
// fait echouer la lecture. Une lecture complete, a la bonne taille, prouve qu'il est intact.
function rclone(args) {
  return new Promise((res, rej) => execFile(RCLONE, ['--config', CONF, ...args], { timeout: 120_000, maxBuffer: 64e6 },
    (e, o, er) => (e ? rej(new Error((er || e.message).trim().split('\n').pop())) : res(o))));
}
async function randomFile(maxSize) {
  let dir = '';
  for (let depth = 0; depth < 12; depth++) {
    const items = JSON.parse(await rclone(['lsjson', `secret:${dir}`, '--no-modtime', '--no-mimetype']));
    const files = items.filter((i) => !i.IsDir && i.Size > 0 && i.Size <= maxSize);
    const dirs = items.filter((i) => i.IsDir);
    // on descend parfois meme s'il y a des fichiers, pour couvrir toute l'arborescence
    if (files.length && (!dirs.length || Math.random() < 0.4)) {
      const f = files[crypto.randomInt(files.length)]; return { path: (dir ? `${dir}/` : '') + f.Name, size: f.Size };
    }
    if (!dirs.length) return null;
    dir = (dir ? `${dir}/` : '') + dirs[crypto.randomInt(dirs.length)].Name;
  }
  return null;
}
function verifyFile(f) {
  return new Promise((resolve) => {
    const t0 = Date.now(); const h = crypto.createHash('sha256'); let n = 0, err = '';
    const p = spawn(RCLONE, ['--config', CONF, 'cat', `secret:${f.path}`]);
    p.stdout.on('data', (d) => { n += d.length; h.update(d); });
    p.stderr.on('data', (d) => { err += d; });
    const kill = setTimeout(() => p.kill(), 30 * 60_000);
    p.on('close', (code) => {
      clearTimeout(kill);
      const ok = code === 0 && n === f.size;
      resolve({ ...f, ok, ms: Date.now() - t0, sha256: ok ? h.digest('hex').slice(0, 16) : undefined,
        error: ok ? undefined : (err.trim().split('\n').pop() || '').replace(/^\d{4}\/\S+ \S+ [A-Z]+\s*:\s*/, '') || `taille lue ${n} au lieu de ${f.size}` });
    });
  });
}
async function runRestoreTest() {
  if (st.testRunning) throw new Error('un test est deja en cours');
  st.testRunning = true;
  const cfg = settings.load().restoreTest;
  const res = { at: Date.now(), files: [], ok: true };
  try {
    const want = Math.min(Math.max(Number(cfg.files) || 5, 1), 20);
    const seen = new Set();
    for (let tries = 0; res.files.length < want && tries < want * 6; tries++) {
      const f = await randomFile(512e6);
      if (!f) continue;
      if (seen.has(f.path)) continue; seen.add(f.path);
      res.files.push(await verifyFile(f));
    }
    if (!res.files.length) { res.ok = false; res.error = 'aucun fichier trouve sur le Drive chiffre'; }
    res.ok = res.ok && res.files.every((f) => f.ok);
  } catch (e) { res.ok = false; res.error = e.message; }
  st.testRunning = false;
  st.tests.unshift(res); st.tests.splice(10); save();
  if (!res.ok) {
    const bad = res.files.filter((f) => !f.ok).map((f) => `${f.path} : ${f.error}`).join('\n');
    await raise('restoretest', 'Test de restauration en echec', res.error || bad, 0);
  } else clear('restoretest');
  return res;
}

function status() {
  return { lastNasSession: st.lastNasSession || null, lastUpload: st.lastUpload || null, tests: st.tests, testRunning: st.testRunning };
}

module.exports = { tick, runRestoreTest, status };
