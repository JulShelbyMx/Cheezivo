'use strict';
// Lecteur HTML5 personnalisable. Configuration : data-cfg (valeurs par défaut de la vidéo) + paramètres d'URL (?autoplay=1&muted=1&loop=1&controls=0&t=30&color=ff0000&speed=1.25&sub=fr&fit=cover&poster=0).
(() => {
  const cfg = JSON.parse(document.body.dataset.cfg || '{}'); const q = new URLSearchParams(location.search);
  const flag = (k, d) => (q.has(k) ? !['0', 'false', 'no'].includes(q.get(k)) : !!d);
  const o = { autoplay: flag('autoplay', cfg.player?.autoplay), muted: flag('muted', cfg.player?.muted), loop: flag('loop', cfg.player?.loop), controls: flag('controls', cfg.player?.controls ?? true), start: Math.max(0, parseFloat(q.get('t') ?? q.get('start') ?? '0') || 0),
    color: /^[0-9a-f]{3,8}$/i.test(q.get('color') ?? '') ? q.get('color') : (cfg.player?.color ?? 'f5b301'), speed: Math.min(4, Math.max(0.25, parseFloat(q.get('speed') ?? '1') || 1)), sub: q.get('sub') ?? '', fit: q.get('fit') === 'cover' ? 'cover' : 'contain', poster: flag('poster', true), resume: flag('resume', true), hls: flag('hls', false), hlsjs: flag('hlsjs', false) };
  const root = document.getElementById('pl'); root.style.setProperty('--pc', `#${o.color}`); if (o.fit === 'cover') root.classList.add('cover'); if (!o.controls) root.classList.add('nocontrols');
  const mk = (tag, cls, txt, attrs = {}) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
  const v = mk('video', '', null, { playsinline: '', preload: 'metadata', 'aria-label': cfg.title || 'video' }); v.setAttribute('controlslist', 'nodownload'); v.disablePictureInPicture = false; if (o.poster && cfg.poster) v.poster = cfg.poster; v.muted = o.muted; v.loop = o.loop;
  // HLS (en complément du MP4 progressif) : demandé par ?hls=1 et disponible pour cette vidéo. Safari/iOS : natif ; autres : hls.js (même origine). Repli automatique sur le MP4.
  let hlsObj = null; const useHls = !!(o.hls && cfg.hls);
  if (useHls && !o.hlsjs && v.canPlayType('application/vnd.apple.mpegurl')) v.src = cfg.hls;
  else if (useHls) { v.src = cfg.src; const sc = document.createElement('script'); sc.src = '/vendor/hls.min.js'; sc.onload = () => { if (window.Hls?.isSupported()) { v.removeAttribute('src'); hlsObj = new window.Hls({ maxBufferLength: 30 }); hlsObj.on(window.Hls.Events.ERROR, (_e, d) => { if (d.fatal) { hlsObj.destroy(); hlsObj = null; v.src = cfg.src; } }); hlsObj.loadSource(cfg.hls); hlsObj.attachMedia(v); wireHlsSubtitleEvents(); } }; document.head.append(sc); }
  else v.src = cfg.src;
  for (const s of cfg.subs ?? []) { const t = mk('track', '', null, { kind: 'subtitles', src: s.src, srclang: s.lang === 'und' ? 'en' : s.lang, label: s.label }); if (o.sub ? s.lang === o.sub : false) t.default = true; v.append(t); }
  const big = mk('button', 'big', null, { 'aria-label': 'Play' }); big.append(mk('span', '', '▶')); const spin = mk('div', 'spin hidden'); const bar = mk('div', 'bar'); root.append(v, big, spin, bar);
  const seek = mk('div', 'seek', null, { role: 'slider', tabindex: '0', 'aria-label': 'Seek' }); const tr = mk('i', 'tr'), bf = mk('i', 'bf'), pg = mk('i', 'pg'), kn = mk('i', 'kn'); seek.append(tr, bf, pg, kn);
  const row = mk('div', 'row'); const play = mk('button', 'b', '▶', { 'aria-label': 'Play/Pause' }); const mute = mk('button', 'b', '🔊', { 'aria-label': 'Mute' }); const vol = mk('input', '', null, { type: 'range', min: '0', max: '1', step: '0.05', value: '1', 'aria-label': 'Volume' }); const tm = mk('span', 'tm', '0:00 / 0:00');
  const back = mk('button', 'b seek-back', '−5', { 'aria-label': 'Reculer de 5 secondes' });
  const forward = mk('button', 'b seek-forward', '+5', { 'aria-label': 'Avancer de 5 secondes' });
  const spd = mk('button', 'b', '1×', { 'aria-label': 'Speed' }); const cc = mk('button', 'b', 'CC', { 'aria-label': 'Subtitles' }); const pip = mk('button', 'b', '⧉', { 'aria-label': 'Picture in picture' }); const subStyleBtn = mk('button', 'b', 'Aa', { 'aria-label': 'Réglages des sous-titres' }); const fs = mk('button', 'b', '⛶', { 'aria-label': 'Fullscreen' });
  const canPip = !!document.pictureInPictureEnabled || !!v.webkitSupportsPresentationMode?.('picture-in-picture');
  row.append(play, back, forward, mute, vol, tm, mk('span', 'sp'), spd, ...((cfg.subs ?? []).length ? [cc, subStyleBtn] : [subStyleBtn]), ...(canPip ? [pip] : []), fs); bar.append(seek, row);
  const fmt = (s) => { s = Math.max(0, Math.floor(s || 0)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(x).padStart(2, '0')}`; };
  const dur = () => (isFinite(v.duration) && v.duration > 0 ? v.duration : (cfg.duration || 0));
  const upd = () => { const d = dur(); const p = d ? v.currentTime / d : 0; pg.style.width = kn.style.left = `${p * 100}%`; pg.style.width = `${p * 100}%`; kn.style.left = `${p * 100}%`; tm.textContent = `${fmt(v.currentTime)} / ${fmt(d)}`; seek.setAttribute('aria-valuenow', String(Math.round(v.currentTime))); seek.setAttribute('aria-valuemax', String(Math.round(d)));
    try { const b = v.buffered; let e = 0; for (let i = 0; i < b.length; i++) if (b.start(i) <= v.currentTime + 0.5) e = Math.max(e, b.end(i)); bf.style.width = `${d ? e / d * 100 : 0}%`; } catch { /* ok */ } };
  const toggle = () => { if (v.paused) v.play().catch(() => {}); else v.pause(); };
  const seekBy = (seconds) => {
    const next = Math.max(0, v.currentTime + seconds);
    v.currentTime = Number.isFinite(v.duration) ? Math.min(next, Math.max(0, v.duration - 0.1)) : next;
  };
  const seekFx = mk('div', 'seek-fx');
  root.append(seekFx);
  let seekFxTimer = null;
  back.addEventListener('click', () => seekBy(-5));
  forward.addEventListener('click', () => seekBy(5));
  big.addEventListener('click', toggle); play.addEventListener('click', toggle);
  let lastTouchTap = 0, touchTapTimer = null, ignoreTouchClickUntil = 0;
  v.addEventListener('pointerup', (e) => {
    if (e.pointerType !== 'touch') return;
    const now = Date.now();
    ignoreTouchClickUntil = now + 450;
    if (now - lastTouchTap < 320) {
      clearTimeout(touchTapTimer);
      touchTapTimer = null;
      lastTouchTap = 0;
      const left = e.clientX < v.getBoundingClientRect().left + v.getBoundingClientRect().width / 2;
      const delta = left ? -5 : 5;
      seekBy(delta);
      seekFx.textContent = delta < 0 ? '−5 s' : '+5 s';
      seekFx.className = `seek-fx ${left ? 'left' : 'right'} show`;
      clearTimeout(seekFxTimer);
      seekFxTimer = setTimeout(() => seekFx.classList.remove('show'), 650);
    } else {
      lastTouchTap = now;
      touchTapTimer = setTimeout(() => {
        toggle();
        touchTapTimer = null;
      }, 320);
    }
  });
  v.addEventListener('click', () => {
    if (Date.now() >= ignoreTouchClickUntil) toggle();
  });
  v.addEventListener('play', () => { root.classList.add('playing'); play.textContent = '❚❚'; }); v.addEventListener('pause', () => { root.classList.remove('playing'); play.textContent = '▶'; root.classList.remove('idle'); });
  for (const ev of ['timeupdate', 'progress', 'durationchange', 'loadedmetadata']) v.addEventListener(ev, upd); v.addEventListener('waiting', () => spin.classList.remove('hidden')); for (const ev of ['playing', 'canplay', 'seeked']) v.addEventListener(ev, () => spin.classList.add('hidden'));
  v.addEventListener('error', () => { const m = mk('div', 'msg'); m.append(mk('div', '', cfg.errorText || 'Vidéo indisponible.')); root.append(m); big.classList.add('hidden'); });
  v.addEventListener('ended', () => { if (!o.loop) root.classList.remove('playing'); });
  const seekTo = (x) => { const r = seek.getBoundingClientRect(); const p = Math.min(1, Math.max(0, (x - r.left) / r.width)); if (dur()) v.currentTime = p * dur(); upd(); };
  let drag = false; seek.addEventListener('pointerdown', (e) => { drag = true; seek.setPointerCapture(e.pointerId); seekTo(e.clientX); }); seek.addEventListener('pointermove', (e) => { if (drag) seekTo(e.clientX); }); seek.addEventListener('pointerup', () => { drag = false; });
  seek.addEventListener('keydown', (e) => { if (e.key === 'ArrowRight') { seekBy(5); e.preventDefault(); } if (e.key === 'ArrowLeft') { seekBy(-5); e.preventDefault(); } });
  vol.addEventListener('input', () => { v.volume = Number(vol.value); v.muted = v.volume === 0; }); const sync = () => { mute.textContent = v.muted || v.volume === 0 ? '🔇' : '🔊'; vol.value = v.muted ? '0' : String(v.volume); }; v.addEventListener('volumechange', sync); mute.addEventListener('click', () => { v.muted = !v.muted; if (!v.muted && v.volume === 0) v.volume = 0.5; }); sync();
  let menu = null; const closeMenu = () => { menu?.remove(); menu = null; }; const openMenu = (items, cur) => { const had = menu; closeMenu(); if (had && had.dataset.k === items.key) return; menu = mk('div', 'menu'); menu.dataset.k = items.key; for (const it of items.list) { const b = mk('button', it.v === cur ? 'on' : '', it.l); b.addEventListener('click', () => { it.fn(); closeMenu(); }); menu.append(b); } root.append(menu); };
  const setSpeed = (s) => { v.playbackRate = s; spd.textContent = `${s}×`; }; setSpeed(o.speed);
  spd.addEventListener('click', () => openMenu({ key: 'spd', list: [0.5, 0.75, 1, 1.25, 1.5, 2].map(s => ({ v: s, l: `${s}×`, fn: () => setSpeed(s) })) }, v.playbackRate));
  const subtitleStyle = document.createElement('style');
  document.head.append(subtitleStyle);
  let subPrefs = {};
  try { subPrefs = JSON.parse(localStorage.getItem('cz-subtitle-style') || '{}'); } catch {}
  const useSavedPrefs = subPrefs.version === 4;
  const subState = {
    size: useSavedPrefs && [0.9, 1, 1.15, 1.3, 1.5].includes(subPrefs.size) ? subPrefs.size : 1.15,
    color: useSavedPrefs && ['#ffffff', '#ffff00', '#00ffff'].includes(subPrefs.color) ? subPrefs.color : '#ffffff',
    bg: useSavedPrefs && [0, 0.25, 0.5, 0.75].includes(subPrefs.bg) ? subPrefs.bg : 0,
    lift: useSavedPrefs && [0, 1, 2, 3].includes(subPrefs.lift) ? subPrefs.lift : 3
  };
  const applySubtitleStyle = () => {
    subtitleStyle.textContent = `.pl video::cue {
      color: ${subState.color} !important;
      font-size: ${subState.size}em !important;
      background-color: rgba(0,0,0,${subState.bg}) !important;
      font-weight: 600;
      text-shadow: -1px -1px 2px #000, 1px 1px 2px #000, 0 2px 4px #000;
    }`;
    try { localStorage.setItem('cz-subtitle-style', JSON.stringify({ ...subState, version: 4 })); } catch {}
  };
  applySubtitleStyle();

  // Positionnement des sous-titres : conserver la position initiale de chaque cue.
  const cueOriginals = new WeakMap();

  const adjustSubtitleCue = (cue, fromHls = false) => {
    if (!cue || !('line' in cue)) return;
    if (!cueOriginals.has(cue)) {
      cueOriginals.set(cue, { line: cue.line, snap: cue.snapToLines });
    }
    const original = cueOriginals.get(cue);

    // Déplacer aussi les cues numériques des pistes WebVTT classiques.
    if (typeof original.line === 'number') {
      cue.line = original.line - subState.lift;
    } else if (original.line === 'auto') {
      // Pour les pistes WebVTT standard, utiliser une position en pourcentage.
      cue.snapToLines = false;
      cue.line = Math.max(0, 100 - subState.lift * 4);
    }
  };

  const tracks = () => [...v.textTracks];

  const applyNativeSubtitlePosition = () => {
    for (const track of tracks()) {
      if (track.mode === 'disabled' || !track.cues) continue;
      for (const cue of track.cues) adjustSubtitleCue(cue, false);
    }
  };
  v.addEventListener('timeupdate', applyNativeSubtitlePosition);
  for (const track of tracks()) {
    track.addEventListener('cuechange', applyNativeSubtitlePosition);
  }

  const wireHlsSubtitleEvents = () => {
    if (!hlsObj || !window.Hls?.Events) return;
    const events = window.Hls.Events;
    if (events.CUES_PARSED) {
      hlsObj.on(events.CUES_PARSED, (_event, data) => {
        if (data?.cues) {
          for (const cue of data.cues) adjustSubtitleCue(cue, true);
        }
      });
    }
  };

  const setSub = (i) => {
    tracks().forEach((t, k) => { t.mode = k === i ? 'showing' : 'disabled'; });
    cc.classList.toggle('on', i >= 0);
    applyNativeSubtitlePosition();
  };
  cc.addEventListener('click', () => { const cur = tracks().findIndex(t => t.mode === 'showing'); openMenu({ key: 'cc', list: [{ v: -1, l: cfg.offText || 'Off', fn: () => setSub(-1) }, ...(cfg.subs ?? []).map((s, i) => ({ v: i, l: s.label, fn: () => setSub(i) }))] }, cur); });
  subStyleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    root.classList.remove('idle');
    openMenu({
    key: 'substyle',
    list: [
      ...[0, 1, 2, 3].map(x => ({
        v: `lift-${x}`, l: x === 0 ? 'Hauteur standard' : `Hauteur : +${x} ligne${x > 1 ? 's' : ''}`,
        fn: () => {
          subState.lift = x;
          applySubtitleStyle();
          applyNativeSubtitlePosition();
        }
      })),
      ...[0.9, 1, 1.15, 1.3, 1.5].map(x => ({
        v: `size-${x}`, l: `Taille ${Math.round(x * 100)} %`,
        fn: () => { subState.size = x; applySubtitleStyle(); }
      })),
      ...[{v:'#ffffff',l:'Blanc'},{v:'#ffff00',l:'Jaune'},{v:'#00ffff',l:'Cyan'}].map(x => ({
        v: `color-${x.v}`, l: `Couleur : ${x.l}`,
        fn: () => { subState.color = x.v; applySubtitleStyle(); }
      })),
      ...[{v:0,l:'Fond transparent'},{v:0.25,l:'Fond léger'},{v:0.5,l:'Fond moyen'},{v:0.75,l:'Fond sombre'}].map(x => ({
        v: `bg-${x.v}`, l: x.l,
        fn: () => { subState.bg = x.v; applySubtitleStyle(); }
      }))
    ]
  }, null);
  });

  if (o.sub) { const i = (cfg.subs ?? []).findIndex(s => s.lang === o.sub); if (i >= 0) v.addEventListener('loadedmetadata', () => setSub(i), { once: true }); }
  let pipComposite = null;
  let pipCleanup = null;

  const startSubtitlePiP = async () => {
    const selected = tracks().find(t => t.mode === 'showing');
    const capture = v.captureStream || v.mozCaptureStream;
    if (!selected || !capture || !HTMLCanvasElement.prototype.captureStream ||
        !v.videoWidth || !v.videoHeight || !document.pictureInPictureEnabled) return false;

    let source;
    let canvasStream;
    let frame;
    let videoFrame;
    let active = true;
    let output;
    let oldMode = selected.mode;
    let syncing = false;

    try {
      const canvas = document.createElement('canvas');
      canvas.width = v.videoWidth;
      canvas.height = v.videoHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) return false;

      source = capture.call(v);
      canvasStream = canvas.captureStream(30);
      const audio = source.getAudioTracks();
      const stream = new MediaStream([
        ...canvasStream.getVideoTracks(),
        ...audio
      ]);

      output = document.createElement('video');
      output.playsInline = true;
      output.muted = false;
      output.srcObject = stream;
      output.style.cssText = 'position:fixed;width:2px;height:2px;left:-10px;bottom:0;opacity:0.01;pointer-events:none';
      document.body.append(output);

      const draw = () => {
        if (!active || !output) return;
        const w = canvas.width, h = canvas.height;
        try {
          ctx.drawImage(v, 0, 0, w, h);
          const cues = selected.activeCues;
          if (cues?.length) {
            const size = Math.max(16, h * 0.05 * subState.size);
            const lineH = size * 1.25;
            const maxW = w * 0.88;
            ctx.font = `600 ${size}px Arial, sans-serif`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'bottom';
            ctx.lineJoin = 'round';
            ctx.strokeStyle = '#000';
            ctx.lineWidth = Math.max(3, size * 0.16);
            ctx.fillStyle = subState.color;
            const lines = [];
            for (const cue of cues) {
              const raw = cue.getCueAsHTML?.().textContent || cue.text || '';
              for (const part of raw.split(/\n/)) {
                let current = '';
                for (const word of part.split(/\s+/)) {
                  const test = current ? current + ' ' + word : word;
                  if (current && ctx.measureText(test).width > maxW) {
                    lines.push(current);
                    current = word;
                  } else current = test;
                }
                if (current) lines.push(current);
              }
            }
            const bottom = h * 0.04 * subState.lift;
            lines.slice(-4).forEach((line, i, arr) => {
              const y = h - bottom - (arr.length - 1 - i) * lineH;
              if (subState.bg > 0) {
                const tw = Math.min(maxW, ctx.measureText(line).width + size * 0.8);
                ctx.fillStyle = `rgba(0,0,0,${subState.bg})`;
                ctx.fillRect((w - tw) / 2, y - lineH * 0.95, tw, lineH * 1.1);
                ctx.fillStyle = subState.color;
              }
              ctx.strokeText(line, w / 2, y, maxW);
              ctx.fillText(line, w / 2, y, maxW);
            });
          }
        } catch {}
        if (typeof v.requestVideoFrameCallback === 'function') {
          videoFrame = v.requestVideoFrameCallback(draw);
        } else {
          frame = requestAnimationFrame(draw);
        }
      };

      selected.mode = 'hidden';
      draw();

      const cleanup = () => {
        active = false;
        if (frame) cancelAnimationFrame(frame);
        if (videoFrame && v.cancelVideoFrameCallback) {
          v.cancelVideoFrameCallback(videoFrame);
        }
        selected.mode = oldMode;
        for (const t of [...(canvasStream?.getTracks() ?? []), ...(source?.getTracks() ?? [])]) {
          try { t.stop(); } catch {}
        }
        try { output.pause(); output.srcObject = null; output.remove(); } catch {}
        if (pipComposite === output) pipComposite = null;
        if (pipCleanup === cleanup) pipCleanup = null;
      };

      output.addEventListener('leavepictureinpicture', cleanup, { once: true });
      output.addEventListener('play', () => {
        if (!syncing && v.paused) { syncing = true; v.play().catch(() => {}); syncing = false; }
      });

      v.addEventListener('play', () => { if (document.pictureInPictureElement === output) output.play().catch(() => {}); });

      await output.play();
      await output.requestPictureInPicture();
      pipComposite = output;
      pipCleanup = cleanup;
      return true;
    } catch (e) {
      try { if (document.pictureInPictureElement === output) await document.exitPictureInPicture(); } catch {}
      active = false;
      if (frame) cancelAnimationFrame(frame);
      if (videoFrame && v.cancelVideoFrameCallback) {
        v.cancelVideoFrameCallback(videoFrame);
      }
      if (selected.mode === 'hidden') selected.mode = oldMode;
      for (const t of [...(canvasStream?.getTracks() ?? []), ...(source?.getTracks() ?? [])]) {
        try { t.stop(); } catch {}
      }
      try { output?.remove(); } catch {}
      return false;
    }
  };

  pip.addEventListener("click", async () => {
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        return;
      }
      if (document.pictureInPictureEnabled && v.requestPictureInPicture) {
        await v.requestPictureInPicture();
      }
    } catch (error) {
      console.warn("PiP indisponible :", error);
    }
  });
  const full = () => { if (document.fullscreenElement || document.webkitFullscreenElement) (document.exitFullscreen ?? document.webkitExitFullscreen).call(document); else if (root.requestFullscreen) root.requestFullscreen().catch(() => {}); else if (v.webkitEnterFullscreen) v.webkitEnterFullscreen(); }; fs.addEventListener('click', full);
  let idleT; const wake = () => { root.classList.remove('idle'); clearTimeout(idleT); idleT = setTimeout(() => root.classList.add('idle'), 2800); }; for (const ev of ['pointermove', 'pointerdown', 'keydown', 'touchstart']) root.addEventListener(ev, wake); wake();
  root.tabIndex = 0; document.addEventListener('keydown', (e) => { if (e.target instanceof HTMLInputElement || e.ctrlKey || e.metaKey || e.altKey) return; const k = e.key.toLowerCase(); const m = { ' ': toggle, k: toggle, f: full, m: () => { v.muted = !v.muted; }, c: () => cc.click(), arrowright: () => seekBy(5), arrowleft: () => seekBy(-5), l: () => { v.currentTime += 10; }, j: () => { v.currentTime -= 10; }, arrowup: () => { v.volume = Math.min(1, v.volume + 0.1); }, arrowdown: () => { v.volume = Math.max(0, v.volume - 0.1); } }[k]; if (m) { e.preventDefault(); m(); } else if (/^[0-9]$/.test(k) && dur()) v.currentTime = dur() * Number(k) / 10; });
  document.addEventListener('click', (e) => { if (menu && !menu.contains(e.target) && e.target !== spd && e.target !== cc && e.target !== subStyleBtn) closeMenu(); });
  // reprise de lecture (facultative) + position de départ
  const key = `czpos:${cfg.id}`;
  let start = o.start;
  let historyCsrf = '';
  let historyLoaded = false;
  let lastHistorySave = 0;

  const historyAuth = fetch('/api/session', { credentials: 'same-origin', cache: 'no-store' })
    .then(r => r.ok ? r.json() : null)
    .then(async s => {
      if (!s?.authenticated || !s.csrf) return null;
      historyCsrf = s.csrf;
      const r = await fetch('/api/video-history', { credentials: 'same-origin', cache: 'no-store' });
      if (!r.ok) return { item: null };
      const h = await r.json();
      return { item: (h.history ?? []).find(x => x.id === cfg.id) ?? null };
    }).catch(() => null);

  const restoreProgress = async () => {
    let pos = Number(start) || 0;
    if (!o.start && o.resume) {
      const auth = await historyAuth;
      if (auth?.item?.completed) {
        pos = 0;
        try { localStorage.removeItem(key); } catch {}
      } else if (auth?.item) {
        pos = Number(auth.item.position) || 0;
      } else {
        try { pos = parseFloat(localStorage.getItem(key)) || 0; } catch {}
      }
    }
    if (pos > 0 && Number.isFinite(pos)) {
      try { v.currentTime = Math.min(pos, Math.max(0, dur() - 1)); } catch {}
    }
    historyLoaded = true;
  };

  v.addEventListener('loadedmetadata', restoreProgress, { once: true });

  const saveProgress = (force = false, keepalive = false) => {
    if (!o.resume || !historyLoaded || !Number.isFinite(v.currentTime)) return;
    const now = Date.now();
    if (!force && now - lastHistorySave < 10000) return;
    lastHistorySave = now;
    const position = Math.max(0, v.currentTime);
    try { localStorage.setItem(key, String(position)); } catch {}
    if (!historyCsrf) return;
    fetch(`/api/video-history/${encodeURIComponent(cfg.id)}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': historyCsrf },
      body: JSON.stringify({ position, duration: dur() }),
      keepalive
    }).catch(() => {});
  };

  if (o.resume) {
    v.addEventListener('timeupdate', () => saveProgress());
    v.addEventListener('pause', () => saveProgress(true));
    v.addEventListener('ended', () => saveProgress(true));
    window.addEventListener('pagehide', () => saveProgress(true, true));
    setInterval(() => saveProgress(), 10000);
  }
  if (o.autoplay) { v.muted = true; sync(); v.play().catch(() => {}); if (!o.muted) { /* les navigateurs n'autorisent l'autoplay que muet */ } }
  window.CZPlayer = { video: v, root, options: o, get hls() { return !!hlsObj || (useHls && v.currentSrc.endsWith('.m3u8')); } };
})();
