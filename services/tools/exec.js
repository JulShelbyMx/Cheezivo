// services/tools/exec.js — lance un programme externe SANS shell : délai max, annulation, groupe de processus, priorité basse.
import { spawn, spawnSync } from 'node:child_process';

const found = new Map();
/** Le programme est-il installé ? (mis en cache) */
export function have(bin) {
  if (!found.has(bin)) { const r = spawnSync('sh', ['-c', `command -v ${bin.replace(/[^\w.+-]/g, '')}`], { stdio: 'pipe' }); found.set(bin, r.status === 0); }
  return found.get(bin);
}
const niceOk = () => have('nice');
const killGroup = (p, sig = 'SIGTERM') => { try { process.kill(-p.pid, sig); } catch { try { p.kill(sig); } catch { /* fini */ } } };

/**
 * @returns {Promise<{code:number, stdout:string, stderr:string, timedOut:boolean, cancelled:boolean}>}
 * Ne rejette jamais : l'appelant décide quoi faire d'un code ≠ 0.
 */
export function run(cmd, args, { cwd, timeoutMs = 30 * 60_000, signal, env, onStdoutLine, onStderrLine, maxOut = 200_000, nice = true } = {}) {
  return new Promise((resolve) => {
    const useNice = nice && niceOk(); const c = useNice ? 'nice' : cmd; const a = useNice ? ['-n', '10', cmd, ...args] : args;
    let p; try { p = spawn(c, a, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true }); } catch (e) { return resolve({ code: -1, stdout: '', stderr: String(e.message), timedOut: false, cancelled: false }); }
    let stdout = '', stderr = '', timedOut = false, cancelled = false, bo = '', be = '';
    const stop = () => { killGroup(p); setTimeout(() => killGroup(p, 'SIGKILL'), 4000).unref(); };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    const onAbort = () => { cancelled = true; stop(); }; if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    const lines = (buf, d, cb) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { cb?.(buf.slice(0, i)); buf = buf.slice(i + 1); } return buf; };
    p.stdout.on('data', d => { if (stdout.length < maxOut) stdout += d; bo = lines(bo, d, onStdoutLine); });
    p.stderr.on('data', d => { stderr = (stderr + d).slice(-maxOut); be = lines(be, d, onStderrLine); });
    const done = (code) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve({ code, stdout, stderr, timedOut, cancelled }); };
    p.on('error', (e) => { stderr += `\n${e.message}`; done(-1); });
    p.on('close', (code) => done(code ?? -1));
  });
}
