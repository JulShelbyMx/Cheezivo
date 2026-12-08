// services/common/zipstream.js — ZIP (zip64, sans compression) généré à la volée, sans fichier temporaire.
// Sert à « tout télécharger en ZIP » : les fichiers sont lus depuis le stockage (ASUS ou local) et envoyés au navigateur au fil de l'eau,
// donc Oracle n'a besoin d'aucun espace disque pour cela. Pas de compression : les résultats (PDF, JPG, MP4, archives…) sont déjà compressés.
import zlib from 'node:zlib';

const T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = zlib.crc32 ?? ((buf, prev = 0) => { let c = ~prev >>> 0; for (let i = 0; i < buf.length; i++) c = T[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return ~c >>> 0; });
const dos = (d) => ({ time: ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xFFFF, date: ((Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF });
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };

/** Nom d'entrée sûr et unique (chemins relatifs, « / » comme séparateur, pas de « .. »). */
export function entryName(name, used) {
  let n = String(name).replace(/\\/g, '/').split('/').filter(s => s && s !== '.' && s !== '..').join('/').replace(/[\u0000-\u001f]/g, '_') || 'fichier';
  if (!used.has(n)) { used.add(n); return n; }
  const i = n.lastIndexOf('.'); const [b, e] = i > n.lastIndexOf('/') + 1 ? [n.slice(0, i), n.slice(i)] : [n, '']; let k = 1; while (used.has(`${b} (${k})${e}`)) k++; n = `${b} (${k})${e}`; used.add(n); return n;
}

/**
 * @param {Array<{name:string, mtime?:number, open:()=>AsyncIterable<Buffer>}>} entries
 * @returns {AsyncGenerator<Buffer>}
 */
export async function* zipStream(entries, { signal } = {}) {
  const used = new Set(); const central = []; let offset = 0n;
  for (const e of entries) {
    if (signal?.aborted) throw new Error('aborted');
    const name = Buffer.from(entryName(e.name, used), 'utf8'); const { time, date } = dos(new Date(e.mtime ?? Date.now())); const start = offset;
    const z64 = Buffer.concat([u16(1), u16(16), u64(0), u64(0)]);
    const lh = Buffer.concat([u32(0x04034b50), u16(45), u16(0x0808), u16(0), u16(time), u16(date), u32(0), u32(0xFFFFFFFF), u32(0xFFFFFFFF), u16(name.length), u16(z64.length), name, z64]);
    yield lh; offset += BigInt(lh.length);
    let crc = 0, size = 0n;
    for await (const chunk of e.open()) { if (signal?.aborted) throw new Error('aborted'); const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); crc = crc32(b, crc); size += BigInt(b.length); offset += BigInt(b.length); yield b; }
    const dd = Buffer.concat([u32(0x08074b50), u32(crc), u64(size), u64(size)]); yield dd; offset += BigInt(dd.length);
    central.push({ name, time, date, crc, size, start });
  }
  const cdStart = offset;
  for (const c of central) {
    const x = Buffer.concat([u16(1), u16(24), u64(c.size), u64(c.size), u64(c.start)]);
    const h = Buffer.concat([u32(0x02014b50), u16(45), u16(45), u16(0x0808), u16(0), u16(c.time), u16(c.date), u32(c.crc), u32(0xFFFFFFFF), u32(0xFFFFFFFF), u16(c.name.length), u16(x.length), u16(0), u16(0), u16(0), u32(0), u32(0xFFFFFFFF), c.name, x]);
    yield h; offset += BigInt(h.length);
  }
  const cdSize = offset - cdStart; const z64eocd = offset; const n = BigInt(central.length);
  yield Buffer.concat([u32(0x06064b50), u64(44), u16(45), u16(45), u32(0), u32(0), u64(n), u64(n), u64(cdSize), u64(cdStart),
    u32(0x07064b50), u32(0), u64(z64eocd), u32(1), u32(0x06054b50), u16(0), u16(0), u16(0xFFFF), u16(0xFFFF), u32(0xFFFFFFFF), u32(0xFFFFFFFF), u16(0)]);
}
