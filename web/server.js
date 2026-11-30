// Interface web de la passerelle. Node 18+, aucune dependance.
// Parle a l'API rc de rclone (127.0.0.1:5572) et ne l'expose jamais directement.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const PORT = Number(process.env.WEB_PORT || 8080);
const PASSWORD = process.env.WEB_PASSWORD;
const RC = process.env.RC_URL || 'http://127.0.0.1:5572';
const LOG_FILE = process.env.LOG_FILE || '/var/log/rclone-gateway.log';
const RESTORE_ROOT = process.env.RESTORE_ROOT || '/restore';
const STATE_FILE = process.env.STATE_FILE || '/var/lib/passerelle/daily.json';
const RESTORES_FILE = path.join(path.dirname(STATE_FILE), 'restores.json');
let restores = [];
try { restores = JSON.parse(fs.readFileSync(RESTORES_FILE, 'utf8')); } catch {}
function saveRestores() {
  try { fs.mkdirSync(path.dirname(RESTORES_FILE), { recursive: true }); fs.writeFileSync(RESTORES_FILE, JSON.stringify(restores)); } catch {}
}
const DAILY_LIMIT = 750e9; // quota d'envoi Google Drive par jour

if (!PASSWORD) { console.error('WEB_PASSWORD manquant'); process.exit(1); }

async function rc(cmd, body = {}) {
  const r = await fetch(`${RC}/${cmd}`, {
    signal: AbortSignal.timeout(60_000),
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).catch(() => { throw new Error('le service de chiffrement (rclone) ne repond pas'); });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || `rc ${cmd} ${r.status}`);
  return j;
}

// --- Compteur d'octets envoyes aujourd'hui (survit aux redemarrages de rclone) ---
// --- Octets envoyes sur les 24 dernieres heures (survit aux redemarrages de rclone) ---
// Google ne publie pas d'heure de remise a zero : la limite de 750 Go se comporte comme une
// fenetre glissante de 24 h. On compte donc par tranches d'une heure sur 24 h glissantes.
const HOUR = 3_600_000;
let uploadedSinceTick = 0;
let daily = { buckets: {}, lastBytes: 0 }; // buckets : { debutDeLHeure(ms): octets }
try { const d = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); if (d.buckets) daily = d; else daily.lastBytes = d.lastBytes || 0; } catch {}
function sent24h() {
  const from = Date.now() - 24 * HOUR;
  let sum = 0, oldest = null;
  for (const [h, v] of Object.entries(daily.buckets)) {
    if (+h + HOUR <= from) { delete daily.buckets[h]; continue; }
    sum += v; if (v > 0 && (oldest == null || +h < oldest)) oldest = +h;
  }
  return { sum, oldest };
}
async function sampleDaily() {
  try {
    const { bytes = 0 } = await rc('core/stats');
    // si rclone a redemarre, son compteur repart de zero
    const delta = bytes >= daily.lastBytes ? bytes - daily.lastBytes : bytes;
    const h = Math.floor(Date.now() / HOUR) * HOUR;
    daily.buckets[h] = (daily.buckets[h] || 0) + delta; daily.lastBytes = bytes;
    uploadedSinceTick += delta;
    sent24h();
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(daily));
  } catch {}
}
setInterval(sampleDaily, 30_000); sampleDaily();

// --- Ressources : CPU (systeme, rclone, samba), RAM, disque du cache, debit reseau ---
const os = require('os');
const TICK = 100; // USER_HZ sous Linux
const readNum = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
function cpuTotal() {
  const [, ...v] = readNum('/proc/stat').split('\n')[0].trim().split(/\s+/);
  const n = v.map(Number); return { idle: n[3] + (n[4] || 0), total: n.reduce((a, b) => a + b, 0) };
}
function procTicks(name) { // somme utime+stime et RSS des processus portant ce nom
  let t = 0, rss = 0;
  for (const pid of fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    const s = readNum(`/proc/${pid}/stat`); const i = s.lastIndexOf(')');
    if (i < 0 || s.slice(s.indexOf('(') + 1, i) !== name) continue;
    const f = s.slice(i + 2).split(' ');
    t += Number(f[11]) + Number(f[12]); rss += Number(f[21]) * 4096;
  }
  return { t, rss };
}
function netBytes() {
  let rx = 0, tx = 0;
  for (const l of readNum('/proc/net/dev').split('\n').slice(2)) {
    const [name, rest] = l.split(':'); if (!rest || name.trim() === 'lo') continue;
    const f = rest.trim().split(/\s+/).map(Number); rx += f[0]; tx += f[8];
  }
  return { rx, tx };
}
function memInfo() {
  const m = Object.fromEntries(readNum('/proc/meminfo').split('\n').filter(Boolean)
    .map((l) => { const [k, v] = l.split(':'); return [k, parseInt(v, 10) * 1024]; }));
  return { total: m.MemTotal, used: m.MemTotal - m.MemAvailable };
}
const history = []; let prev = null;
function sampleResources() {
  const now = Date.now(), cpu = cpuTotal(), rcl = procTicks('rclone'), smb = procTicks('smbd'), net = netBytes();
  if (prev) {
    const dt = (now - prev.now) / 1000, dTotal = cpu.total - prev.cpu.total || 1, ncpu = os.cpus().length;
    history.push({
      t: now,
      cpu: 100 * (1 - (cpu.idle - prev.cpu.idle) / dTotal),
      rclone: (100 * (rcl.t - prev.rcl.t)) / TICK / dt / ncpu, // rclone = chiffrement + envoi
      samba: (100 * (smb.t - prev.smb.t)) / TICK / dt / ncpu,
      rx: (net.rx - prev.net.rx) / dt, tx: (net.tx - prev.net.tx) / dt,
      rcloneRss: rcl.rss, sambaRss: smb.rss,
    });
    if (history.length > 180) history.shift(); // 6 minutes a 2 s
  }
  prev = { now, cpu, rcl, smb, net };
}
setInterval(sampleResources, 2000); sampleResources();
async function diskInfo(p) {
  try { const s = await fs.promises.statfs(p); return { total: s.blocks * s.bsize, free: s.bavail * s.bsize }; }
  catch { return null; }
}

// Espace Drive : appel a l'API Google, donc mis en cache (10 min) et jamais en parallele
let aboutCache = { at: 0, data: null, pending: null };
function driveAbout() {
  if (Date.now() - aboutCache.at < 10 * 60_000) return Promise.resolve(aboutCache.data);
  if (!aboutCache.pending) {
    const cur = require('./provider').current();
    if (!cur) return Promise.resolve(null);
    aboutCache.pending = rc('operations/about', { fs: `${cur.remote}:` })
      .then((d) => { aboutCache = { at: Date.now(), data: d, pending: null }; return d; })
      .catch(() => { aboutCache = { at: Date.now() - 9 * 60_000, data: aboutCache.data, pending: null }; return aboutCache.data; });
  }
  return aboutCache.pending;
}

const serviceActive = (name) => new Promise((res) =>
  execFile('systemctl', ['is-active', name], (_e, out) => res(String(out).trim() === 'active')));

function safeRel(p = '') {
  const n = path.posix.normalize('/' + String(p ?? '')).slice(1);
  if (n.split('/').includes('..')) throw new Error('chemin invalide');
  return n.replace(/\/$/, '');
}

function tail(file, lines) {
  try {
    const st = fs.statSync(file); const size = Math.min(st.size, 256 * 1024);
    const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, st.size - size); fs.closeSync(fd);
    return buf.toString('utf8').split('\n').slice(-lines).join('\n');
  } catch (e) { return `journal illisible : ${e.message}`; }
}

const routes = {
  'GET /api/status': async () => {
    const [vfs, stats, about, rcloneUp, smbUp] = await Promise.all([
      rc('vfs/stats').catch(() => null),
      rc('core/stats').catch(() => null),
      driveAbout(),
      serviceActive('rclone-gateway'), serviceActive('smbd'),
    ]);
    return {
      services: { rclone: rcloneUp, samba: smbUp },
      cache: vfs?.diskCache ?? null,
      transfers: stats ? { speed: stats.speed, transferring: stats.transferring ?? [], errors: stats.errors, lastError: stats.lastError } : null,
      provider: (() => { const c = require('./provider').current(); return c && { label: c.label, type: c.type, history: c.history }; })(),
      daily: (() => { const { sum, oldest } = sent24h(); const DAILY_LIMIT = require('./provider').current()?.dailyLimit || 0;
        // la plus ancienne tranche sort de la fenetre 24 h apres son debut
        return { sent: sum, limit: DAILY_LIMIT, nextRelease: oldest != null ? oldest + 25 * HOUR : null }; })(),
      drive: about,
    };
  },
  'GET /api/resources': async () => ({
    cores: os.cpus().length,
    mem: memInfo(),
    cacheDisk: await diskInfo(process.env.CACHE_DIR || '/cache'),
    history,
  }),
  'GET /api/logs': async () => ({ text: tail(LOG_FILE, 300) }),
  'GET /api/list': async (q) => {
    const path0 = safeRel(q.get('path'));
    const src = resolveSource(q.get('source'), path0);
    if (src.datesFs) { // racine des archives : un dossier par synchronisation, nomme par sa date
      const { list } = await rc('operations/list', { fs: src.datesFs, remote: '', opt: { dirsOnly: true } });
      return { path: '', items: list.map((d) => ({ Name: `Archives du ${d.Name.replace(/^(\d{4})-(\d\d)-(\d\d)-(\d\d)-(\d\d)$/, '$3/$2/$1 $4h$5')}`, Path: d.Name, Size: -1, ModTime: d.ModTime, IsDir: true })) };
    }
    const prefix = src.prefix ? `${src.prefix}/` : '';
    const { list } = await rc('operations/list', { fs: src.fs, remote: src.remote });
    return { path: path0, items: list.map(({ Name, Path, Size, ModTime, IsDir }) => ({ Name, Path: prefix + Path, Size, ModTime, IsDir })) };
  },
  'POST /api/restore': async (_q, body) => {
    const src0 = safeRel(body.path);
    const rs = body.trashed ? { fs: driveHistory.trashFs(), remote: src0 } : resolveSource(body.source, src0);
    if (rs.datesFs) throw new Error('choisis une date d\'archive');
    const src = rs.remote;
    const dst = safeRel(body.dest || (rs.prefix ? `archives-${rs.prefix}/${src}` : src));
    const toNas = body.target === 'nas';
    const root = toNas ? nasFs() : RESTORE_ROOT;
    const label = toNas ? nasLabel() : RESTORE_ROOT;
    const join = (a, b) => (b ? `${a.replace(/\/$/, '')}/${b}` : a);
    // srcFs peut viser la corbeille Drive (fichiers supprimes) pour l'historique
    const srcRoot = rs.fs;
    const job = body.isDir
      ? await rc('sync/copy', { srcFs: `${srcRoot}${src}`, dstFs: join(root, dst), _async: true })
      : await rc('operations/copyfile', { srcFs: srcRoot, srcRemote: src, dstFs: root, dstRemote: dst, _async: true });
    const rid = String(body.source || '').split('@')[0];
    const srcLabel = body.source && body.source !== 'primary' ? ` [${rs.prefix ? `archives ${rs.prefix} de` : 'copie'} ${replicas.list().find((r) => r.id === rid)?.label || rid}]` : '';
    restores.unshift({ jobid: job.jobid, path: (src || '/') + srcLabel, dest: join(label, dst), start: Date.now() });
    restores.splice(30); saveRestores();
    return { jobid: job.jobid };
  },
  // Uniquement les restaurations lancees depuis l'interface : rclone cree aussi un "job"
  // interne pour chaque appel de supervision, qu'il ne faut pas afficher.
  'GET /api/jobs': async () => {
    const jobs = await Promise.all(restores.map(async (r) => {
      if (r.finished || r.local) return { ...r };
      const st = await rc('job/status', { jobid: r.jobid }).catch(() => null);
      if (st) { r.finished = st.finished; r.success = st.success; r.error = st.error; }
      else if (!r.finished) { r.finished = true; r.success = false; r.error = 'interrompue (rclone a redemarre)'; }
      return { ...r };
    }));
    saveRestores();
    return { jobs };
  },
};

Object.assign(routes, require('./setup'));

// --- Reglages, alertes, NAS, test de restauration ---
const settings = require('./settings');
const alerts = require('./alerts');
const monitor = require('./monitor');
const driveHistory = require('./history');
const replicas = require('./replicas');
// Source d'une restauration : le principal ("secret:") ou une copie dechiffree a la volee avec les memes cles
// "copieN@archives" : archives datees de la copie (fichiers supprimes ou remplaces chez le principal)
function resolveSource(source, p) {
  if (!source || source === 'primary') return { fs: 'secret:', remote: p };
  const [id, kind] = String(source).split('@');
  const r = replicas.list().find((x) => x.id === id);
  if (!r) throw new Error('copie inconnue');
  if (kind !== 'archives') return { fs: driveHistory.cryptOn(`${r.id}:${r.root}`), remote: p };
  const arch = `${r.id}:${replicas.archiveRoot(r)}`;
  if (!p) return { datesFs: arch };
  const [date, ...rest] = p.split('/');
  if (!/^\d{4}-\d\d-\d\d-\d\d-\d\d$/.test(date)) throw new Error('archive inconnue');
  return { fs: driveHistory.cryptOn(`${arch}/${date}`), remote: rest.join('/'), prefix: date };
}
const RCLONE_BIN = process.env.RCLONE_BIN || 'rclone';
const q = (v) => `"${String(v).replace(/"/g, '""')}"`; // valeur entre guillemets pour une chaine de connexion rclone
function nasFs(n = settings.load().nas) {
  if (!n.host || !n.share) throw new Error("configure d'abord le partage du NAS dans les reglages");
  const base = `:smb,host=${q(n.host)}${n.user ? `,user=${q(n.user)}` : ''}${n.pass ? `,pass=${q(n.pass)}` : ''}:`;
  return base + [n.share, safeRel(n.dir || '')].filter(Boolean).join('/');
}
function nasLabel(n = settings.load().nas) { return `\\\\${n.host}\\${n.share}${n.dir ? `\\${n.dir.replace(/\//g, '\\')}` : ''}`; }
const obscure = (v) => require('child_process').execFileSync(RCLONE_BIN, ['obscure', v]).toString().trim();

Object.assign(routes, {
  'GET /api/settings': async () => settings.publicView(),
  'POST /api/settings': async (_q, body) => {
    settings.update(body, (k, v) => (k === 'nas.pass' && v ? obscure(v) : v));
    return settings.publicView();
  },
  'POST /api/alerts/test': async () => alerts.send(settings.load().alerts, 'Test', "Ceci est une alerte de test envoyee depuis l'interface de la passerelle."),
  'POST /api/nas/test': async () => {
    const fsStr = nasFs();
    await rc('operations/mkdir', { fs: fsStr, remote: '' });
    const { list } = await rc('operations/list', { fs: fsStr, remote: '' });
    return { ok: true, entries: list.length, label: nasLabel() };
  },
  'GET /api/monitor': async () => monitor.status(),
  'GET /api/replicas': async () => replicas.status(),
  'POST /api/replicas/run': async (_q, b) => { replicas.run(String(b.id)).catch(() => {}); return { started: true }; },
  'POST /api/replicas/remove': async (_q, b) => replicas.remove(String(b.id)),
  'POST /api/replicas/folders': async (_q, b) => replicas.setFolders(String(b.id), b.folders),
  'POST /api/replicas/toggle': async (_q, b) => {
    const s = settings.load(); const r = (s.replicas || []).find((x) => x.id === b.id);
    if (!r) throw new Error('copie inconnue'); r.enabled = !!b.enabled; settings.save(s); return { ok: true };
  },
  'GET /api/trash/list': async (qs) => {
    const remote = safeRel(qs.get('path'));
    const { list } = await rc('operations/list', { fs: driveHistory.trashFs(), remote });
    return { path: remote, items: list.map(({ Name, Path, Size, ModTime, IsDir }) => ({ Name, Path, Size, ModTime, IsDir })) };
  },
  'GET /api/versions': async (qs) => ({ versions: await driveHistory.versions(safeRel(qs.get('path'))) }),
  'POST /api/versions/restore': async (_q, body) => {
    const p = safeRel(body.path);
    const toNas = body.target === 'nas';
    const destFs = toNas ? nasFs() : RESTORE_ROOT;
    const r = { jobid: `v${Date.now()}`, local: true, path: `${p} (version du ${new Date(body.time).toLocaleString('fr-FR')})`,
      dest: toNas ? nasLabel() : RESTORE_ROOT, start: Date.now(), finished: false };
    restores.unshift(r); restores.splice(30); saveRestores();
    driveHistory.restoreVersion(p, String(body.rev), destFs)
      .then((o) => { r.success = true; r.dest += ` (${path.posix.basename(o.target)})`; })
      .catch((e) => { r.success = false; r.error = e.message; })
      .finally(() => { r.finished = true; r.local = false; saveRestores(); });
    return { started: true };
  },
  'POST /api/restoretest': async () => { monitor.runRestoreTest().catch(() => {}); return { started: true }; },
});

const setupState = routes['GET /api/setup/state'];
setInterval(() => { try { replicas.tick(); } catch (e) { console.error('copies :', e.message); } }, 60_000);
setInterval(() => monitor.tick({
  rc, serviceActive,
  isConfigured: async () => { const s = await setupState().catch(() => null); return !!(s && s.crypt && s.smb); },
  uploadedDelta: () => { const d = uploadedSinceTick; uploadedSinceTick = 0; return d; },
}).catch((e) => console.error('surveillance :', e.message)), 60_000);

function authorized(req) {
  const h = req.headers.authorization || '';
  const [, b64] = h.split(' ');
  const pass = b64 ? Buffer.from(b64, 'base64').toString().split(':').slice(1).join(':') : '';
  const a = Buffer.from(pass), b = Buffer.from(PASSWORD);
  return a.length === b.length && require('crypto').timingSafeEqual(a, b);
}

async function handle(req, res) {
  if (!authorized(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="passerelle"' }); return res.end();
  }
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
  }
  const handler = routes[`${req.method} ${url.pathname}`];
  if (!handler) { res.writeHead(404); return res.end(); }
  try {
    let body = {};
    if (req.method === 'POST') {
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1e5) throw new Error('trop gros'); }
      body = JSON.parse(raw || '{}');
    }
    const out = await handler(url.searchParams, body);
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out));
  } catch (e) {
    res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: e.message }));
  }
}

// HTTPS si un certificat est present (genere par install.sh), sinon HTTP simple.
// Le port HTTP renvoie alors vers HTTPS pour que les anciens liens fonctionnent.
const TLS_DIR = process.env.TLS_DIR || '/etc/passerelle/tls';
const HTTPS_PORT = Number(process.env.WEB_HTTPS_PORT || 8443);
let tls = null;
try { tls = { key: fs.readFileSync(path.join(TLS_DIR, 'key.pem')), cert: fs.readFileSync(path.join(TLS_DIR, 'cert.pem')) }; } catch {}
if (tls) {
  require('https').createServer(tls, handle).listen(HTTPS_PORT, () => console.log(`interface sur https :${HTTPS_PORT}`));
  http.createServer((req, res) => {
    const host = (req.headers.host || 'localhost').replace(/:\d+$/, '');
    res.writeHead(301, { location: `https://${host}:${HTTPS_PORT}${req.url}` }); res.end();
  }).listen(PORT);
} else {
  http.createServer(handle).listen(PORT, () => console.log(`interface sur :${PORT}`));
}
