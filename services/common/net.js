// services/common/net.js — protection contre les liens vers le réseau interne (SSRF) avant de les passer à yt-dlp.
import dns from 'node:dns/promises';
import net from 'node:net';

export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    if (l === '::1' || l === '::' || l.startsWith('fe80') || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('ff')) return true;
    const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(l); return m ? isPrivateIp(m[1]) : false;
  }
  return true;
}

/** Valide un lien à télécharger : http(s) uniquement, pas d'identifiants, hôte public. Retourne l'URL normalisée ou lève Error('…'). */
export async function assertPublicUrl(raw, { lookup = dns.lookup } = {}) {
  let u; try { u = new URL(String(raw).trim()); } catch { try { u = new URL(`https://${String(raw).trim()}`); } catch { throw new Error('invalid_url'); } }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('invalid_url');
  if (u.username || u.password) throw new Error('invalid_url');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.ts.net')) throw new Error('private_url');
  if (net.isIP(host)) { if (isPrivateIp(host)) throw new Error('private_url'); return u.toString(); }
  let addrs; try { addrs = await lookup(host, { all: true }); } catch { throw new Error('unresolvable_url'); }
  if (!addrs.length || addrs.some(a => isPrivateIp(a.address))) throw new Error('private_url');
  return u.toString();
}
