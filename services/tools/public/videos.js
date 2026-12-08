'use strict';
// Onglet « Vidéos » : bibliothèque hébergée (Lecteur vidéo) + Lecteur torrent. Tout passe par textContent / createElement (CSP stricte).
(() => {
  const { api, el, T, human, toast, copy, modal, closeModal, state } = window.CZ;
  const dur = (s) => { s = Math.round(s || 0); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60); return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s % 60).padStart(2, '0')}`; };

  async function renderHistory(root) {
    let data;
    try {
      data = await api('/api/video-history');
    } catch {
      return;
    }

    const items = data.history ?? [];
    if (!items.length) return;

    const section = el('section', { class: 'history-section' },
      el('h3', { text: T('Historique de lecture') })
    );

    for (const item of items) {
      const duration = Number(item.duration) || 0;
      const position = Math.max(0, Number(item.position) || 0);
      const percent = duration ? Math.min(100, Math.round(position / duration * 100)) : 0;

      const info = el('div', { class: 'grow' },
        el('b', { text: item.title || T('Vidéo sans titre') }),
        el('div', { class: 'muted small', text:
          item.completed
            ? T('Terminé')
            : `${dur(position)} / ${dur(duration)} · ${percent}%`
        })
      );

      const resume = el('button', {
        class: 'btn primary',
        text: item.completed ? T('Revoir') : T('Reprendre'),
        onclick: () => { location.href = `/v/${encodeURIComponent(item.id)}`; }
      });

      const remove = el('button', {
        class: 'btn danger',
        text: '✕',
        title: T('Supprimer de l’historique'),
        onclick: async () => {
          try {
            await api(`/api/video-history/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
            await render(root);
          } catch (e) {
            toast(e.message);
          }
        }
      });

      section.append(el('div', { class: 'card tool' },
        el('div', { class: 'row' },
          item.poster ? el('img', {
            src: item.poster,
            alt: '',
            loading: 'lazy',
            class: 'qr'
          }) : null,
          info
        ),
        el('div', { class: 'actions' }, resume, remove)
      ));
    }

    root.append(section);
  }

  async function render(root) {
    let r; try { r = await api('/api/videos'); } catch (e) { root.replaceChildren(el('p', { class: 'err', text: e.message })); return; }
    const vt = state.tools.find(t => t.id === 'video-host'); const tt = state.tools.find(t => t.id === 'torrent-video');
    root.replaceChildren(el('h2', { text: T('Vidéos') }), el('div', { class: 'actions' }, vt?.available ? el('button', { class: 'btn primary', text: `🎬 ${T('Ajouter une vidéo')}`, onclick: () => window.CZ.openTool(vt) }) : null, tt ? el('button', { class: 'btn', text: `🧲 ${T('Lecteur torrent')}`, onclick: () => torrentDialog(tt) }) : null),
      el('div', { class: 'pgrid' }, r.videos.length ? r.videos.map(v => el('button', { class: 'card tool', onclick: () => manage(v.id) }, v.poster ? el('img', { src: `/media/${v.id}/poster.jpg`, alt: '', loading: 'lazy', class: 'qr', draggable: 'false' }) : el('div', { class: 'ic', text: '🎞️' }), el('b', { text: v.title }), el('span', { class: 'muted small', text: `${dur(v.duration)} · ${human(v.size)} · ${v.views} ${T('vues')}` }), el('span', { class: `pill ${v.visibility === 'public' ? 'ok' : ''}`, text: T(v.visibility === 'public' ? 'Public' : 'Privé') }))) : [el('p', { class: 'muted', text: T('Aucune vidéo hébergée.') })]));
    await renderHistory(root);
  }
  async function manage(id) {
    let v; try { v = (await api(`/api/videos/${id}`)).video; } catch (e) { return toast(e.message); }
    const title = el('input', { value: v.title, maxlength: 120 }); const vis = el('select', {}, el('option', { value: 'public', text: T('Public') }), el('option', { value: 'private', text: T('Privé') })); vis.value = v.visibility;
    const W = el('input', { type: 'number', value: 640, min: 100, max: 4000 }), H = el('input', { type: 'number', value: 360, min: 60, max: 4000 }), color = el('input', { type: 'color', value: `#${v.player.color || 'f5b301'}` }), start = el('input', { type: 'number', value: 0, min: 0 });
    const cb = (label, on) => { const i = el('input', { type: 'checkbox' }); i.checked = on; return [i, el('label', { class: 'row' }, i, T(label))]; };
    const [ap, apL] = cb('Lecture automatique (muette)', false), [mu, muL] = cb('Muet', false), [lp, lpL] = cb('Boucle', false), [ct, ctL] = cb('Contrôles', true);
    const code = el('textarea', { class: 'mono', readonly: '' }); const prev = el('iframe', { class: 'pv', allowfullscreen: '', allow: 'autoplay; fullscreen; picture-in-picture', title: v.title }); prev.style.border = '0'; prev.style.width = '100%'; prev.style.aspectRatio = '16 / 9';
    const gen = async () => { const body = { width: +W.value, height: +H.value, autoplay: ap.checked, muted: mu.checked || ap.checked, loop: lp.checked, controls: ct.checked, color: color.value, t: +start.value }; try { const r = await api(`/api/videos/${id}/embed`, { method: 'POST', body }); code.value = r.iframe; const m = /src="([^"]+)"/.exec(r.iframe); if (m) prev.src = new URL(m[1].replaceAll('&amp;', '&')).pathname + new URL(m[1].replaceAll('&amp;', '&')).search; } catch (e) { toast(e.message); } };
    for (const x of [W, H, color, start, ap, mu, lp, ct]) { x.addEventListener('change', gen); x.addEventListener('input', gen); } gen();
    const subs = el('div'); const drawSubs = (list) => subs.replaceChildren(...list.map(s => el('div', { class: 'row' }, el('span', { class: 'grow', text: `${s.label} (${s.lang})` }), el('button', { class: 'btn small danger', text: '🗑', onclick: async () => { const r = await api(`/api/videos/${id}/subtitles/${encodeURIComponent(s.file)}`, { method: 'DELETE' }); drawSubs(r.video.subs); } }))));
    drawSubs(v.subs); const lang = el('input', { placeholder: T('Langue (ex. fr)'), maxlength: 8 }); const sf = el('input', { type: 'file', accept: '.srt,.vtt,.ass,.ssa', onchange: async (e) => { const f = e.target.files[0]; if (!f) return; try { const text = await f.text(); const r = await api(`/api/videos/${id}/subtitles`, { method: 'POST', body: { text, name: f.name, lang: lang.value || 'und', label: lang.value || f.name } }); drawSubs(r.video.subs); toast(T('Enregistré')); location.hash = ''; } catch (er) { toast(er.message); } } });
    const urlRow = (label, u) => el('div', { class: 'row' }, el('b', { text: label }), el('span', { class: 'grow mono small', text: u }), el('button', { class: 'btn small', text: T('Copier'), onclick: () => copy(u) }));
    modal(el('h2', { text: v.title }), el('p', { class: 'muted small', text: `${dur(v.duration)} · ${v.width}×${v.height} · ${human(v.size)} · ${v.source.mode}${v.source.reasons.length ? ` (${v.source.reasons.join(' ; ')})` : ''}` }),
      el('label', {}, T('Titre'), title), el('label', {}, T('Accès'), vis), el('button', { class: 'btn', text: T('Enregistrer'), onclick: async () => { try { await api(`/api/videos/${id}`, { method: 'PATCH', body: { title: title.value, visibility: vis.value, player: { color: color.value, autoplay: ap.checked, muted: mu.checked, loop: lp.checked, controls: ct.checked } } }); toast(T('Enregistré')); } catch (e) { toast(e.message); } } }),
      urlRow(T('Page de lecture'), v.urls.page), urlRow('Embed', v.urls.embed), urlRow(T('Lien direct du fichier'), v.urls.direct), el('h3', { text: T('Aperçu du lecteur') }), prev,
      el('div', { class: 'actions' }, el('label', {}, T('Largeur'), W), el('label', {}, T('Hauteur'), H), el('label', {}, T('Couleur'), color), el('label', {}, T('Début (secondes)'), start)), apL, muL, lpL, ctL, el('h3', { text: T('Code iframe') }), code, el('button', { class: 'btn', text: T('Copier'), onclick: () => copy(code.value) }),
      el('h3', { text: T('Sous-titres') }), subs, el('div', { class: 'actions' }, lang, sf), el('p', {}, el('button', { class: 'btn danger', text: T('Supprimer la vidéo'), onclick: async () => { if (!confirm(`${T('Supprimer')} « ${v.title} » ?`)) return; await api(`/api/videos/${id}`, { method: 'DELETE' }); closeModal(); window.CZ.state.view === 'videos' && render(document.getElementById('view')); } })));
  }
  async function torrentDialog(tool) {
    const st = await api('/api/torrents/status').catch(() => ({ enabled: false })); if (!st.enabled || !tool.available) return modal(el('h2', { text: `🧲 ${T('Lecteur torrent')}` }), el('p', { text: T('Le lecteur torrent est désactivé sur ce serveur.') }), el('p', { class: 'muted small', text: 'TOOLS_TORRENT=1' }));
    const src = el('input', { placeholder: 'magnet:?xt=urn:btih:… / https://…/x.torrent / 40 hex', maxlength: 2000 }); let upId = null; const out = el('div'); const fileSel = { index: 0 };
    const tf = el('input', { type: 'file', accept: '.torrent', onchange: async (e) => { const f = e.target.files[0]; if (!f) return; try { upId = await window.CZ.uploadFile(f, () => {}); out.replaceChildren(el('p', { class: 'muted', text: f.name })); } catch (er) { toast(er.message); } } });
    const ack = el('input', { type: 'checkbox' }); const pub = el('select', {}, el('option', { value: 'private', text: T('Privé') }), el('option', { value: 'public', text: T('Public') })); const title = el('input', { maxlength: 120, placeholder: T('Titre') });
    const go = el('button', { class: 'btn primary', text: T('Lancer le téléchargement'), disabled: true, onclick: async () => { try { await api('/api/jobs', { method: 'POST', body: { tool: 'torrent-video', inputs: upId ? [{ upload: upId }] : [], options: { source: src.value, fileIndex: fileSel.index, ack: ack.checked, visibility: pub.value, title: title.value } } }); closeModal(); window.CZ.state.view = 'jobs'; document.querySelector('#nav .tab:nth-child(2)')?.click(); } catch (e) { toast(e.message); } } });
    const an = el('button', { class: 'btn', text: T('Analyser'), onclick: async () => { an.disabled = true; out.replaceChildren(el('p', { class: 'muted', text: '…' })); try { const r = await api('/api/torrents/inspect', { method: 'POST', body: upId ? { upload: upId } : { source: src.value } }); fileSel.index = r.best ?? 0; out.replaceChildren(el('b', { text: r.name }), el('p', { class: 'muted small', text: `${human(r.total)} — infohash ${r.infohash}${r.noTracker ? ' — sans tracker (DHT seul)' : ''}` }), ...r.files.map(f => el('label', { class: 'row' }, el('input', { type: 'radio', name: 'tf', disabled: !f.video, checked: f.index === r.best, onchange: () => { fileSel.index = f.index; } }), el('span', { class: 'grow small', text: f.path }), el('span', { class: 'muted small', text: human(f.size) }))), r.tooBig ? el('p', { class: 'err', text: `> ${human(r.maxBytes)}` }) : null); go.disabled = !ack.checked; } catch (e) { out.replaceChildren(el('p', { class: 'err', text: e.message })); } an.disabled = false; } });
    modal(el('h2', { text: `🧲 ${T('Lecteur torrent')}` }), el('p', { class: 'muted small', text: 'Contenus autorisés uniquement. Les pairs voient l\'IP publique du serveur Oracle. Pas de lecture avant la fin du téléchargement et de la préparation.' }), el('label', {}, T('Lien .torrent, magnet ou infohash'), src), el('label', {}, T('ou fichier .torrent'), tf), an, out, el('label', {}, T('Titre'), title), el('label', {}, T('Accès'), pub), el('label', { class: 'row' }, ack, T('Je confirme avoir le droit de télécharger et d\'héberger ce contenu')), el('div', { class: 'actions' }, go));
    ack.addEventListener('change', () => { go.disabled = !ack.checked || !out.firstChild; });
  }
  window.CZ.registerTab({ id: 'videos', name: 'Vidéos', render });
})();
