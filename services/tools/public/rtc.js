// Envoi direct entre appareils (WebRTC) : les fichiers passent directement d'un appareil à l'autre ; Oracle ne relaie que la « poignée de main » (quelques ko).
(() => {
  const { el, T, api, toast, human } = window.CZ;
  const CH = 16 * 1024, HIGH = 4 * 1024 * 1024, LOW = 1024 * 1024, MAX_MEM = 500 * 1024 * 1024, HASH_MAX = 128 * 1024 * 1024, CONNECT_MS = 25000;
  let me = null, es = null, ice = [], peers = [], root = null; const xfers = new Map();   // tid → { pc, dc, ... }
  const hex = (buf) => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
  const myName = () => { try { return localStorage.getItem('cz_device') || 'Appareil'; } catch { return 'Appareil'; } };
  const auto = () => { try { return localStorage.getItem('cz_rtc_auto') === '1'; } catch { return false; } };
  const sig = (to, type, data, tid) => api('/api/rtc/signal', { method: 'POST', body: { peer: me, to, type, data, tid } }).catch(() => {});
  const waitOpen = (dc, ms) => new Promise((res, rej) => { if (dc.readyState === 'open') return res(); const t = setTimeout(() => rej(new Error('timeout')), ms); dc.addEventListener('open', () => { clearTimeout(t); res(); }, { once: true }); dc.addEventListener('close', () => rej(new Error('closed')), { once: true }); });

  // ── suivi visuel ──
  const rows = new Map();
  const paint = (tid, patch) => {
    const x = Object.assign(rows.get(tid) ?? { tid, label: '', pct: 0, state: '' }, patch); rows.set(tid, x); const box = root?.querySelector('#rtcList'); if (!box) return;
    let r = box.querySelector(`[data-tid="${tid}"]`); if (!r) { r = el('div', { class: 'row', 'data-tid': tid }, el('span', { class: 'grow' }), el('progress', { max: 100, value: 0 }), el('span', { class: 'muted small st' }), el('button', { class: 'btn small danger', text: T('Annuler'), onclick: () => cancel(tid) })); box.prepend(r); }
    r.firstChild.textContent = x.label; r.querySelector('progress').value = x.pct; r.querySelector('.st').textContent = x.state; if (x.final) r.querySelector('button').remove?.();
  };
  const finish = (tid, state, ok) => { paint(tid, { state, pct: ok ? 100 : rows.get(tid)?.pct ?? 0, final: true }); const x = xfers.get(tid); if (x) { try { x.dc?.close(); x.pc?.close(); } catch { /* ok */ } xfers.delete(tid); } };
  const cancel = (tid) => { const x = xfers.get(tid); if (x?.dc?.readyState === 'open') { try { x.dc.send(JSON.stringify({ t: 'cancel' })); } catch { /* ok */ } } if (x?.peer) sig(x.peer, 'bye', null, tid); finish(tid, T('Annulé'), false); };

  const newPc = (tid, peer) => {
    const pc = new RTCPeerConnection({ iceServers: ice }); const x = { pc, peer, queue: [], remote: false }; xfers.set(tid, x);
    pc.onicecandidate = (e) => { if (e.candidate) sig(peer, 'ice', e.candidate.toJSON(), tid); };
    pc.onconnectionstatechange = () => { if (['failed', 'closed'].includes(pc.connectionState) && xfers.has(tid) && !xfers.get(tid).done) finish(tid, T('Connexion interrompue'), false); };
    return x;
  };
  const addIce = async (x, c) => { if (x.remote) { try { await x.pc.addIceCandidate(c); } catch { /* candidat périmé */ } } else x.queue.push(c); };
  const flushIce = async (x) => { x.remote = true; for (const c of x.queue.splice(0)) { try { await x.pc.addIceCandidate(c); } catch { /* ok */ } } };

  // ── ENVOI ──
  async function sendFile(peerId, file) {
    const tid = Math.random().toString(36).slice(2, 12); const peerName = peers.find(p => p.id === peerId)?.name ?? '?'; paint(tid, { label: `⬆ ${file.name} → ${peerName}`, state: T('Connexion…'), pct: 0 });
    const x = newPc(tid, peerId); const dc = x.dc = x.pc.createDataChannel('f', { ordered: true }); dc.binaryType = 'arraybuffer'; dc.bufferedAmountLowThreshold = LOW;
    const inbox = []; let waiter = null; dc.onmessage = (e) => { if (typeof e.data !== 'string') return; try { const m = JSON.parse(e.data); if (waiter) { const w = waiter; waiter = null; w(m); } else inbox.push(m); } catch { /* ok */ } };
    const next = (ms, dflt) => new Promise(res => { if (inbox.length) return res(inbox.shift()); const t = setTimeout(() => { waiter = null; res(dflt); }, ms); waiter = (m) => { clearTimeout(t); res(m); }; });
    try {
      const offer = await x.pc.createOffer(); await x.pc.setLocalDescription(offer); await sig(peerId, 'offer', { sdp: x.pc.localDescription.sdp, type: 'offer' }, tid);
      await waitOpen(dc, CONNECT_MS);
      let sha = null; if (file.size <= HASH_MAX) { paint(tid, { state: T('Empreinte…') }); sha = hex(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())); }
      dc.send(JSON.stringify({ t: 'meta', name: file.name, size: file.size, type: file.type, sha })); paint(tid, { state: T('En attente d\'acceptation…') });
      const r = await next(120000, { t: 'reject', why: 'timeout' }); if (r.t !== 'accept') return finish(tid, r.why === 'size' ? T('Refusé : fichier trop gros pour cet appareil') : T('Refusé'), false);
      let off = 0; const t0 = Date.now(); while (off < file.size) {
        if (dc.readyState !== 'open') throw new Error('closed');
        if (dc.bufferedAmount > HIGH) await new Promise(res => { dc.onbufferedamountlow = () => { dc.onbufferedamountlow = null; res(); }; });
        const buf = await file.slice(off, off + 256 * 1024).arrayBuffer(); for (let i = 0; i < buf.byteLength; i += CH) dc.send(buf.slice(i, Math.min(i + CH, buf.byteLength))); off += buf.byteLength;
        paint(tid, { pct: Math.round(off / file.size * 100), state: `${human(off / Math.max(1, (Date.now() - t0) / 1000))}/s` });
      }
      dc.send(JSON.stringify({ t: 'end' })); const done = await next(60000, { t: 'done', ok: false });
      x.done = true; finish(tid, done?.ok ? (sha ? T('Envoyé ✓ (empreinte vérifiée)') : T('Envoyé ✓')) : T('Échec à la réception'), !!done?.ok);
    } catch (e) { if (xfers.has(tid)) finish(tid, e.message === 'timeout' ? T('Connexion directe impossible (réseaux différents ? voir l\'aide ci-dessous)') : T('Connexion interrompue'), false); }
  }

  // ── RÉCEPTION ──
  async function onOffer(m) {
    const tid = m.tid; const x = newPc(tid, m.from); paint(tid, { label: `⬇ ${m.name}`, state: T('Connexion…'), pct: 0 });
    x.pc.ondatachannel = (ev) => { const dc = x.dc = ev.channel; dc.binaryType = 'arraybuffer'; let meta = null, parts = [], got = 0, t0 = 0;
      dc.onmessage = async (e) => {
        if (typeof e.data === 'string') { let j; try { j = JSON.parse(e.data); } catch { return; }
          if (j.t === 'cancel') return finish(tid, T('Annulé par l\'expéditeur'), false);
          if (j.t === 'meta') { meta = j; paint(tid, { label: `⬇ ${j.name} (${human(j.size)}) ← ${m.name}` }); if (j.size > MAX_MEM) { dc.send(JSON.stringify({ t: 'reject', why: 'size' })); return finish(tid, T('Refusé : trop gros (500 Mo max)'), false); }
            const ok = auto() || await ask(m.name, j); if (!ok) { dc.send(JSON.stringify({ t: 'reject' })); return finish(tid, T('Refusé'), false); } t0 = Date.now(); paint(tid, { state: T('Réception…') }); dc.send(JSON.stringify({ t: 'accept' })); return; }
          if (j.t === 'end') { let ok = got === meta.size; if (ok && meta.sha) { const blob = new Blob(parts); ok = hex(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())) === meta.sha; }
            if (ok) { const url = URL.createObjectURL(new Blob(parts, { type: meta.type || 'application/octet-stream' })); const a = el('a', { href: url, download: meta.name.replace(/[\\/]/g, '_') }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000); }
            try { dc.send(JSON.stringify({ t: 'done', ok })); } catch { /* ok */ } x.done = true; return finish(tid, ok ? T('Reçu ✓ (enregistré dans tes téléchargements)') : T('Reçu incomplet ou corrompu'), ok); }
          return; }
        parts.push(e.data); got += e.data.byteLength; if (meta) paint(tid, { pct: Math.round(got / Math.max(1, meta.size) * 100), state: `${human(got / Math.max(1, (Date.now() - t0) / 1000))}/s` });
      }; };
    await x.pc.setRemoteDescription(m.data); await flushIce(x); const ans = await x.pc.createAnswer(); await x.pc.setLocalDescription(ans); await sig(m.from, 'answer', { sdp: x.pc.localDescription.sdp, type: 'answer' }, tid);
    setTimeout(() => { const y = xfers.get(tid); if (y && !y.dc) finish(tid, T('Connexion directe impossible (réseaux différents ? voir l\'aide ci-dessous)'), false); }, CONNECT_MS + 5000);
  }
  const ask = (from, meta) => new Promise(res => { const m = window.CZ.modal(el('h3', { text: T('Fichier entrant') }), el('p', { text: `${from} ${T('veut t\'envoyer')} « ${meta.name} » (${human(meta.size)}).` }), el('div', { class: 'actions' }, el('button', { class: 'btn primary', id: 'rtcYes', text: T('Accepter'), onclick: () => { window.CZ.closeModal(); res(true); } }), el('button', { class: 'btn', text: T('Refuser'), onclick: () => { window.CZ.closeModal(); res(false); } }))); });

  async function onSignal(m) {
    if (m.type === 'offer') return onOffer(m);
    const x = xfers.get(m.tid); if (!x) return;
    if (m.type === 'answer') { await x.pc.setRemoteDescription(m.data); return flushIce(x); }
    if (m.type === 'ice') return addIce(x, m.data);
    if (m.type === 'bye') return finish(m.tid, T('Annulé par l\'autre appareil'), false);
  }

  // ── connexion au service de signalisation ──
  async function join() {
    if (me) return; const r = await api('/api/rtc/join', { method: 'POST', body: { name: myName() } }); me = r.peer; ice = r.iceServers ?? [];
    es = new EventSource(`/api/rtc/stream?peer=${me}`); es.addEventListener('peers', (e) => { peers = JSON.parse(e.data).peers; drawPeers(); }); es.addEventListener('signal', (e) => onSignal(JSON.parse(e.data)).catch(() => {}));
  }
  function leave() { try { es?.close(); } catch { /* ok */ } es = null; if (me) { navigator.sendBeacon?.('/api/rtc/leave', new Blob()); } me = null; peers = []; }
  function drawPeers() {
    const box = root?.querySelector('#rtcPeers'); if (!box) return;
    box.replaceChildren(...(peers.length ? peers.map(p => { const inp = el('input', { type: 'file', multiple: true, hidden: true, onchange: (e) => { for (const f of e.target.files) sendFile(p.id, f); e.target.value = ''; } });
      return el('div', { class: 'row rtc-peer', 'data-name': p.name }, el('span', { class: 'grow', text: `📱 ${p.name}` }), inp, el('button', { class: 'btn small primary', text: T('Envoyer des fichiers'), onclick: () => inp.click() })); })
      : [el('p', { class: 'muted', text: T('Aucun autre appareil connecté. Ouvre Cheezivo Tools sur l\'autre appareil (même compte) et va dans cet onglet.') })]));
  }

  async function render(r) {
    root = r; const a = el('input', { type: 'checkbox', id: 'rtcAuto', checked: auto(), onchange: (e) => { try { localStorage.setItem('cz_rtc_auto', e.target.checked ? '1' : '0'); } catch { /* ok */ } } });
    r.replaceChildren(el('h2', { text: T('Envoi direct entre appareils') }),
      el('p', { class: 'muted small', text: T('Les fichiers vont directement d\'un appareil à l\'autre (chiffré) : ils ne passent ni par Oracle ni par l\'ASUS. Seuls tes appareils connectés à ce compte apparaissent.') }),
      el('div', { class: 'card' }, el('div', { id: 'rtcPeers' }), el('label', { class: 'row small' }, a, el('span', { text: T('Accepter automatiquement les fichiers entrants') }))),
      el('div', { class: 'card', id: 'rtcList' }),
      el('details', { class: 'card small muted' }, el('summary', { text: T('Aide et limites') }), el('p', { text: T('Fonctionne directement sur un même réseau local. Entre deux réseaux différents, il faut un serveur STUN (et parfois TURN) configuré par l\'administrateur : sinon la connexion échoue et rien n\'est envoyé. Les deux appareils voient l\'adresse IP de l\'autre. Réception en mémoire : 500 Mo maximum par fichier.') })));
    drawPeers(); try { await join(); } catch (e) { toast(e.message); }
    for (const x of rows.values()) paint(x.tid, {});
  }
  window.addEventListener('pagehide', leave);
  window.CZ.registerTab({ id: 'direct', name: 'Envoi direct', render });
})();
