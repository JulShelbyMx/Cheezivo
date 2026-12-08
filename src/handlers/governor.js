// src/handlers/governor.js
// ─────────────────────────────────────────────────────────────────────────────
// Répartition des ressources entre l'enregistrement de live et les téléchargements
// (/alertes download, /youtube download). Remplace l'ancien verrou « un seul
// téléchargement à la fois ».
//
// RÈGLES (par ordre de priorité)
//   1. Un enregistrement de live Twitch est TOUJOURS prioritaire. Il n'est jamais
//      freiné : dès qu'un live est enregistré, l'ensemble des téléchargements est
//      ralenti (DOWNLOAD_RECORD_FACTOR, 40 % du débit par défaut) et leur priorité
//      CPU est abaissée au minimum. Dès que le live se termine, ils reprennent à
//      pleine vitesse. Ça marche dans les deux sens (record qui démarre pendant un
//      téléchargement, ou téléchargement lancé pendant un record).
//   2. Entre téléchargements simultanés, le débit est réparti :
//        • Twitch VOD vs YouTube : celui qui a le fichier le plus gros est
//          prioritaire (plus la différence est grande, plus l'écart de débit l'est)
//        • Twitch VOD vs Twitch VOD : partage égal, sauf si l'une est nettement plus
//          volumineuse (rapport ≥ DOWNLOAD_SIMILAR_RATIO, 2 par défaut)
//        • YouTube vs YouTube : par niveau de priorité
//            1 = vidéos de playlist · 2 = vidéos (et lives terminés) · 3 = shorts · 4 = miniatures
//   3. Quand il y a plus de téléchargements que de créneaux (DOWNLOAD_MAX_CONCURRENT),
//      les suivants attendent ; le niveau de priorité décide de l'ordre (avec un
//      vieillissement : un job qui attend depuis longtemps remonte).
//
// COMMENT C'EST APPLIQUÉ
//   Sans droits root on ne peut pas régler le réseau par processus, alors on
//   « donne la parole » à chaque téléchargement par un seau de jetons : chaque
//   processus a un débit autorisé (octets écrits par seconde, mesurés sur le disque) ;
//   s'il le dépasse, il est mis en pause (SIGSTOP) quelques centaines de ms, puis
//   repris (SIGCONT). Le débit moyen colle au débit autorisé, sans redémarrer ni
//   perdre le moindre octet. Le partage est « work-conserving » : la part non
//   utilisée par un téléchargement lent est redonnée aux autres.
// ─────────────────────────────────────────────────────────────────────────────

import { spawn } from 'child_process';
import { activeRecordingCount as realRecordingCount } from './recorder.js';

let activeRecordingCount = realRecordingCount;
/** Réservé aux tests : remplace la source du nombre de lives enregistrés. */
export function setRecordingProbe(fn) { activeRecordingCount = fn ?? realRecordingCount; }

const MB = 1024 * 1024;

const envNum = (key, def) => {
  const v = parseFloat(process.env[key]);
  return Number.isFinite(v) && v > 0 ? v : def;
};

export const govConfig = () => ({
  totalBps: Math.max(5, envNum('DOWNLOAD_TOTAL_MB_S', 40)) * MB,
  recordFactor: Math.min(1, Math.max(0.05, envNum('DOWNLOAD_RECORD_FACTOR', 0.4))),
  maxConcurrent: Math.max(1, Math.min(4, Math.floor(envNum('DOWNLOAD_MAX_CONCURRENT', 2)))),
  similar: Math.max(1, envNum('DOWNLOAD_SIMILAR_RATIO', 2)),
  minBps: Math.max(0.25, envNum('DOWNLOAD_MIN_MB_S', 1.5)) * MB,
});

/** Part de débit laissée aux téléchargements quand `n` lives sont enregistrés. */
export function recordingFactor(n, base = govConfig().recordFactor) {
  if (n <= 0) return 1;
  return Math.max(0.1, base * Math.pow(0.8, n - 1));
}

// Poids par niveau YouTube : 1 = vidéos de playlist … 4 = miniatures
export const LEVEL_WEIGHT = { 1: 8, 2: 4, 3: 2, 4: 1 };

// ─── Calcul des parts (pur, testable) ────────────────────────────────────────

const log2 = (x) => Math.log(x) / Math.LN2;

/** Poids de taille : 1 si "pareil", puis croît avec le rapport de taille. */
function sizeWeights(ests, similar) {
  const min = Math.max(1, Math.min(...ests));
  return ests.map(e => {
    const r = Math.max(1, e) / min;
    return r < similar ? 1 : 1 + 2 * log2(r / similar);
  });
}

/**
 * @param {{id:any, kind:'twitch-vod'|'youtube', level:number, est:number}[]} consumers
 * @returns {Map<any, number>} part de chaque consommateur (somme = 1)
 */
export function computeShares(consumers, { similar = 2 } = {}) {
  const out = new Map();
  if (!consumers.length) return out;

  const twitch = consumers.filter(c => c.kind === 'twitch-vod');
  const yt = consumers.filter(c => c.kind === 'youtube');

  // 1. Part de chaque groupe : le plus gros fichier du groupe fait foi
  let twitchShare = 1; let ytShare = 0;
  if (twitch.length && yt.length) {
    const tMax = Math.max(1, ...twitch.map(c => c.est));
    const yMax = Math.max(1, ...yt.map(c => c.est));
    const r = Math.max(tMax, yMax) / Math.min(tMax, yMax);
    const wBig = 1 + 2 * log2(r);                  // r = 1 → égalité parfaite
    let big = wBig / (wBig + 1);
    big = Math.min(0.9, big);
    if (tMax >= yMax) { twitchShare = big; ytShare = 1 - big; } else { ytShare = big; twitchShare = 1 - big; }
  } else if (yt.length) {
    twitchShare = 0; ytShare = 1;
  }

  // 2. Dans le groupe Twitch : égalité sauf écart de taille important
  if (twitch.length) {
    const w = sizeWeights(twitch.map(c => c.est), similar);
    const sum = w.reduce((a, b) => a + b, 0);
    twitch.forEach((c, i) => out.set(c.id, twitchShare * (w[i] / sum)));
  }
  // 3. Dans le groupe YouTube : par niveau de priorité
  if (yt.length) {
    const w = yt.map(c => LEVEL_WEIGHT[c.level] ?? LEVEL_WEIGHT[2]);
    const sum = w.reduce((a, b) => a + b, 0);
    yt.forEach((c, i) => out.set(c.id, ytShare * (w[i] / sum)));
  }
  return out;
}

/**
 * Répartit `capacity` (octets/s) selon les parts, en redistribuant ce que les
 * téléchargements lents n'utilisent pas (max-min fairness pondérée).
 * `demand` = débit dont le consommateur a réellement besoin (Infinity si inconnu).
 */
export function allocateRates(items, capacity, minBps) {
  const alloc = new Map();
  let remaining = capacity;
  let active = items.slice();
  for (let guard = 0; guard < 10 && active.length; guard++) {
    const total = active.reduce((s, c) => s + c.share, 0) || 1;
    const satisfied = active.filter(c => c.demand < remaining * (c.share / total));
    if (!satisfied.length) {
      active.forEach(c => alloc.set(c.id, remaining * (c.share / total)));
      active = [];
      break;
    }
    for (const c of satisfied) { alloc.set(c.id, c.demand); remaining -= c.demand; }
    active = active.filter(c => !satisfied.includes(c));
  }
  for (const [id, v] of alloc) alloc.set(id, Math.max(minBps, v));
  return alloc;
}

// ─── Contrôle des processus ──────────────────────────────────────────────────

/** Envoie un signal au groupe de processus, puis SIGCONT : un processus en pause ne reçoit pas SIGTERM tant qu'il n'est pas relancé. */
export function killGroup(proc, sig = 'SIGTERM') {
  if (!proc?.pid) return;
  const send = (s) => { try { process.kill(-proc.pid, s); return true; } catch { return false; } };
  if (!send(sig)) { try { proc.kill(sig); } catch { /* déjà mort */ } }
  send('SIGCONT');
}

function signalGroup(proc, sig) {
  if (!proc?.pid) return;
  try { process.kill(-proc.pid, sig); } catch { /* terminé */ }
}

function renice(proc, level = 19) {
  if (!proc?.pid) return;
  try {
    const p = spawn('renice', ['-n', String(level), '-g', String(proc.pid)], { stdio: 'ignore' });
    p.on('error', () => {});
  } catch { /* pas critique */ }
}

// ─── Créneaux (slots) ────────────────────────────────────────────────────────

const running = new Set();
const waiting = [];
let seq = 0;
let timer = null;
let lastRecCount = 0;
let lastAllocAt = 0;
let lastTickAt = 0;

/**
 * Demande un créneau de téléchargement. `promise` se résout avec le slot dès
 * qu'une place est libre (ou avec null si annulé en attendant).
 * @param {{kind:'twitch-vod'|'youtube', level?:number, estBytes?:number, label?:string}} o
 */
export function acquire({ kind, level = 2, estBytes = 0, label = '' }) {
  const slot = {
    id: ++seq, kind, level, est: Math.max(0, estBytes), label,
    proc: null, measure: null, lastBytes: 0, written: 0, tokens: 0,
    rate: 0, cap: Infinity, stopped: false, startedAt: 0,

    attach(proc, measure) {
      this.proc = proc; this.measure = measure; this.lastBytes = safeMeasure(measure);
      this.tokens = 0; this.stopped = false;
      if (activeRecordingCount() > 0) renice(proc);
      proc.once('close', () => { if (this.proc === proc) { this.proc = null; this.measure = null; this.stopped = false; } });
      ensureTimer();
    },
    setEstimate(n) { this.est = Math.max(0, n); },
    release() {
      if (!running.delete(this)) return;
      if (this.proc && this.stopped) signalGroup(this.proc, 'SIGCONT');
      this.proc = null; this.measure = null;
      pump();
    },
  };

  let resolveFn;
  const promise = new Promise((res) => { resolveFn = res; });
  const entry = { slot, resolve: resolveFn, since: Date.now() };
  waiting.push(entry);
  pump();

  return {
    promise,
    slot,
    cancel() {
      const i = waiting.indexOf(entry);
      if (i >= 0) { waiting.splice(i, 1); resolveFn(null); return true; }
      return false;
    },
  };
}

function pump() {
  const { maxConcurrent } = govConfig();
  while (running.size < maxConcurrent && waiting.length) {
    const now = Date.now();
    // priorité = niveau, avec vieillissement (−1 niveau par 15 min d'attente)
    waiting.sort((a, b) => {
      const sa = a.slot.level - Math.floor((now - a.since) / 900_000);
      const sb = b.slot.level - Math.floor((now - b.since) / 900_000);
      return (sa - sb) || (a.slot.id - b.slot.id);
    });
    const entry = waiting.shift();
    entry.slot.startedAt = now;
    running.add(entry.slot);
    entry.resolve(entry.slot);
  }
}

/** Octets que les AUTRES téléchargements en cours vont encore écrire (pour ne pas dépasser le quota à plusieurs). */
export function reservedBytesExcept(slot) {
  let total = 0;
  for (const s of running) {
    if (s === slot) continue;
    total += Math.max(0, s.est - s.lastBytes);
  }
  return total;
}

function safeMeasure(fn) {
  try { return Math.max(0, Number(fn?.()) || 0); } catch { return 0; }
}

// ─── Boucle de régulation ────────────────────────────────────────────────────

const TICK_MS = 250;

function ensureTimer() {
  if (timer) return;
  lastTickAt = Date.now();
  timer = setInterval(tick, TICK_MS);
  timer.unref?.();
}

function stopTimerIfIdle() {
  if (timer && !running.size) { clearInterval(timer); timer = null; }
}

function tick() {
  const now = Date.now();
  const dt = Math.max(0.05, (now - lastTickAt) / 1000);
  lastTickAt = now;

  const live = [...running].filter(s => s.proc && s.measure);
  if (!live.length) { stopTimerIfIdle(); return; }

  const cfg = govConfig();
  let recCount = 0;
  try { recCount = activeRecordingCount(); } catch { /* recorder pas chargé */ }

  // Un live vient de démarrer : on abaisse aussi la priorité CPU des téléchargements en cours.
  if (recCount > 0 && lastRecCount === 0) live.forEach(s => renice(s.proc));
  lastRecCount = recCount;

  // Mesure des débits réels
  for (const s of live) {
    const bytes = safeMeasure(s.measure);
    const delta = Math.max(0, bytes - s.lastBytes);
    s.lastBytes = bytes;
    s.written = bytes;
    s.rate = s.rate * 0.7 + (delta / dt) * 0.3;
    s.stopFrac = (s.stopFrac ?? 0) * 0.9 + (s.stopped ? 1 : 0) * 0.1; // part du temps passée en pause : preuve qu'il est limité par son plafond
    s._delta = delta;
  }

  // Recalcul des débits autorisés (1×/s)
  if (now - lastAllocAt >= 1000) {
    lastAllocAt = now;
    const capacity = cfg.totalBps * recordingFactor(recCount, cfg.recordFactor);
    const shares = computeShares(live.map(s => ({ id: s.id, kind: s.kind, level: s.level, est: s.est || 200 * MB })), { similar: cfg.similar });
    const items = live.map(s => {
      // si le téléchargement n'atteint pas son plafond, son besoin réel est bas : on redistribue le reste
      const capped = !Number.isFinite(s.cap) || s.rate >= 0.8 * s.cap || s.rate === 0 || (s.stopFrac ?? 0) > 0.03;
      return { id: s.id, share: shares.get(s.id) ?? 1 / live.length, demand: capped ? Infinity : s.rate * 1.3 };
    });
    const alloc = allocateRates(items, capacity, cfg.minBps);
    for (const s of live) s.cap = alloc.get(s.id) ?? capacity;
  }

  // Seau de jetons : pause (SIGSTOP) si le débit autorisé est dépassé, reprise (SIGCONT) sinon
  for (const s of live) {
    if (!Number.isFinite(s.cap)) continue;
    s.tokens = Math.min(s.cap * 1.0, s.tokens - s._delta + s.cap * dt);
    if (!s.stopped && s.tokens < 0) {
      signalGroup(s.proc, 'SIGSTOP'); s.stopped = true;
    } else if (s.stopped && s.tokens >= s.cap * 0.25) {
      signalGroup(s.proc, 'SIGCONT'); s.stopped = false;
    }
  }
}

/** À appeler à l'arrêt du bot : ne laisse aucun processus en pause. */
export function resumeAll() {
  for (const s of running) {
    if (s.proc) signalGroup(s.proc, 'SIGCONT');
    s.stopped = false;
  }
}
process.on('exit', resumeAll);
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { resumeAll(); process.exit(0); });
}

// ─── Affichage ───────────────────────────────────────────────────────────────

export function governorSnapshot() {
  const cfg = govConfig();
  let rec = 0;
  try { rec = activeRecordingCount(); } catch { /* ignore */ }
  const factor = recordingFactor(rec, cfg.recordFactor);
  return {
    recording: rec,
    factor,
    capacityBps: cfg.totalBps * factor,
    maxConcurrent: cfg.maxConcurrent,
    running: [...running].map(s => ({ id: s.id, kind: s.kind, level: s.level, label: s.label, est: s.est, cap: s.cap, rate: s.rate, stopped: s.stopped })),
    waiting: waiting.map(e => ({ id: e.slot.id, kind: e.slot.kind, level: e.slot.level, label: e.slot.label })),
  };
}

/** Nombre de téléchargements en cours + en attente (toutes commandes confondues). */
export function activeJobCount() {
  return running.size + waiting.length;
}
export function freeSlots() {
  return Math.max(0, govConfig().maxConcurrent - running.size);
}
