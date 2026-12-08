'use strict';
// Interface Cheezivo Tools — aucune donnée injectée en HTML : tout passe par textContent (pas de XSS), pas de style/script en ligne (CSP stricte).
const $ = (s, r = document) => r.querySelector(s);
const el = (tag, props = {}, ...kids) => { const e = document.createElement(tag); for (const [k, v] of Object.entries(props)) { if (v == null || v === false) continue; if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (k === 'value') e.value = v; else e.setAttribute(k, v === true ? '' : v); } for (const c of kids.flat()) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(String(c))); return e; };
const T = (s) => window.t(s);
const state = { csrf: '', tools: [], cats: [], cat: 'all', q: '', view: 'tools', polling: null, dir: '', status: null, extraTabs: [] };
const human = (n) => { n = Number(n) || 0; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return `${n.toFixed(i && n < 10 ? 1 : 0)} ${u[i]}`; };
const toast = (m) => { const t = $('#toast'); t.textContent = m; t.classList.remove('hidden'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 4500); };
const when = (ts) => new Date(ts).toLocaleString(getLang() === 'en' ? 'en-GB' : 'fr-FR');
const copy = async (text) => { try { await navigator.clipboard.writeText(text); toast(T('Copié')); } catch { const ta = el('textarea'); ta.value = text; document.body.append(ta); ta.select(); try { document.execCommand('copy'); toast(T('Copié')); } catch { toast(text); } ta.remove(); } };

async function api(path, { method = 'GET', body, raw } = {}) {
  const h = {}; if (method !== 'GET') h['X-CSRF-Token'] = state.csrf; if (body !== undefined && !raw) h['Content-Type'] = 'application/json';
  const r = await fetch(path, { method, headers: h, body: body !== undefined ? (raw ? body : JSON.stringify(body)) : undefined, credentials: 'same-origin' });
  const j = await r.json().catch(() => ({ ok: false, error: 'Invalid response' }));
  if (r.status === 401 && path !== '/api/login') { showLogin(); throw new Error(j.error); }
  if (!r.ok || j.ok === false) throw Object.assign(new Error(j.error || `Error ${r.status}`), { data: j });
  return j;
}
function showLogin() { $('#app').classList.add('hidden'); $('#login').classList.remove('hidden'); clearInterval(state.polling); applyStatic(); }
function applyStatic() { for (const n of document.querySelectorAll('[data-t]')) n.textContent = T(n.dataset.t); }
const VIEWS = ['tools', 'jobs', 'files', 'share', 'clip'];
const VIEW_NAMES = { tools: 'Outils', jobs: 'Tâches', files: 'Fichiers', share: 'Partage', clip: 'Presse-papiers', settings: 'Réglages' };
function renderNav() { const nav = $('#nav'); nav.replaceChildren(...[...VIEWS, ...state.extraTabs.map(x => x.id), 'settings'].map(v => el('button', { class: `tab${state.view === v ? ' on' : ''}`, onclick: () => setView(v) }, T(VIEW_NAMES[v] ?? state.extraTabs.find(x => x.id === v)?.name ?? v), v === 'jobs' && state.status?.jobs ? el('span', { class: 'badge', text: state.status.jobs }) : null))); }
async function boot() {
  const s = await fetch('/api/session', { credentials: 'same-origin' }).then(r => r.json()).catch(() => ({}));
  if (!s.authenticated) return showLogin();
  state.csrf = s.csrf; $('#login').classList.add('hidden'); $('#app').classList.remove('hidden');
  const t = await api('/api/tools'); state.tools = t.tools; state.cats = t.categories; await refreshStatus(); setView(state.view);
  clearInterval(state.polling); state.polling = setInterval(() => { refreshStatus(); if (state.view === 'jobs' && !document.activeElement?.closest?.('#view input,#view textarea')) renderJobs(); }, 3000);
}
$('#loginForm').addEventListener('submit', async (e) => { e.preventDefault(); $('#lerr').textContent = ''; try { const r = await api('/api/login', { method: 'POST', body: { username: $('#lu').value, password: $('#lp').value } }); state.csrf = r.csrf; $('#lp').value = ''; boot(); } catch (er) { $('#lerr').textContent = T(er.message); } });
async function refreshStatus() { try { state.status = (await api('/api/status')); const s = state.status; $('#diskInfo').textContent = `${s.storage.kind === 'asus' ? 'ASUS' : 'Local'} ${s.storage.up ? '✓' : '✗'}${s.storage.free != null ? ` · ${human(s.storage.free)} ${T('libre')}` : ''}`; renderNav(); } catch { /* hors ligne */ } }
function setView(v) { stopClipStream(); state.view = v; renderNav(); const root = $('#view'); root.replaceChildren(); ({ tools: renderTools, jobs: renderJobs, files: renderFiles, share: renderShare, clip: renderClip, settings: renderSettings }[v] ?? ((r) => state.extraTabs.find(x => x.id === v)?.render(r)))(root); }
function modal(...kids) { $('#mBody').replaceChildren(...kids.flat(Infinity).filter(x => x != null && x !== false)); $('#modal').classList.remove('hidden'); }
const closeModal = () => $('#modal').classList.add('hidden'); $('#mClose').addEventListener('click', closeModal); $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });

// ═════════ Outils ═════════
function renderTools(root = $('#view')) {
  const search = el('input', { type: 'search', placeholder: T('Rechercher un outil…'), value: state.q, oninput: (e) => { state.q = e.target.value; draw(); } });
  const chips = el('div', { class: 'chips' }); const grid = el('div', { class: 'grid' }); root.append(search, chips, grid);
  const draw = () => {
    chips.replaceChildren(...[{ id: 'all', name: 'Tous', icon: '' }, ...state.cats].map(c => el('button', { class: `chip${state.cat === c.id ? ' on' : ''}`, onclick: () => { state.cat = c.id; draw(); } }, `${c.icon} ${T(c.name)}`.trim())));
    const q = state.q.toLowerCase(); grid.replaceChildren(...state.tools.filter(t => (state.cat === 'all' || t.cat === state.cat) && (!q || `${t.name} ${T(t.name)} ${t.desc}`.toLowerCase().includes(q))).map(t =>
      el('button', { class: `card tool${t.available ? '' : ' off'}`, onclick: () => (t.available ? openTool(t) : toast(`${T('Outil non installé sur le serveur')} (${t.missing.join(', ')})`)) }, el('span', { class: 'ic', text: t.icon }), el('b', { text: T(t.name) }), el('span', { class: 'muted small', text: T(t.desc) }))));
  }; draw();
}
function optField(o, vals) {
  const lab = T(o.label); let inp;
  if (o.type === 'select') { inp = el('select', { onchange: (e) => { vals[o.key] = e.target.value; } }, o.choices.map(c => el('option', { value: c.value, text: T(c.label) }))); inp.value = o.default; }
  else if (o.type === 'bool') { inp = el('input', { type: 'checkbox', onchange: (e) => { vals[o.key] = e.target.checked; } }); inp.checked = !!o.default; return el('label', { class: 'row' }, inp, el('span', { text: lab })); }
  else if (o.type === 'number') inp = el('input', { type: 'number', min: o.min, max: o.max, value: o.default, oninput: (e) => { vals[o.key] = e.target.value; } });
  else if (o.multiline) inp = el('textarea', { maxlength: o.maxLength, value: o.default ?? '', oninput: (e) => { vals[o.key] = e.target.value; } });
  else inp = el('input', { type: o.type === 'password' ? 'password' : 'text', maxlength: o.maxLength, value: o.default ?? '', autocomplete: 'off', oninput: (e) => { vals[o.key] = e.target.value; } });
  vals[o.key] = o.type === 'bool' ? !!o.default : (o.default ?? ''); return el('label', {}, lab, inp);
}
// envoi par morceaux, reprenable
async function uploadFile(file, onProgress, signal) {
  const { upload } = await api('/api/uploads', { method: 'POST', body: { name: file.name, size: file.size } }); const CH = 8 * 1024 * 1024; let off = 0, tries = 0;
  if (file.size === 0) throw new Error('Empty file');
  while (off < file.size) {
    if (signal?.aborted) throw new Error('Annulé'); const end = Math.min(file.size, off + CH);
    try { const r = await fetch(`/api/uploads/${upload.id}?offset=${off}`, { method: 'PUT', headers: { 'X-CSRF-Token': state.csrf, 'Content-Type': 'application/octet-stream' }, body: file.slice(off, end), credentials: 'same-origin', signal }); const j = await r.json().catch(() => ({})); if (r.ok) { off = end; tries = 0; onProgress(off / file.size); continue; } if (r.status === 409 && j.received != null) { off = j.received; continue; } throw new Error(j.error || `Error ${r.status}`); }
    catch (e) { if (e.name === 'AbortError') throw e; if (++tries > 6) throw e; onProgress(off / file.size, T('Reprise de l\'envoi…')); await new Promise(r => setTimeout(r, 1500 * tries)); try { off = (await api(`/api/uploads/${upload.id}`)).upload.received; } catch { /* réessaie */ } }
  }
  return upload.id;
}
function openTool(t) {
  const files = []; const vals = {}; const status = el('p', { class: 'muted small' }); const list = el('div'); const optBox = el('div'); const detect = el('div', { class: 'muted small' }); const btn = el('button', { class: 'btn primary', text: T('Lancer') });
  const ac = new AbortController(); let busy = false; const batchBox = t.batchable && !t.noUpload ? el('input', { type: 'checkbox' }) : null;
  const bundleBox = !t.noUpload && !t.combine_ && t.batchable ? el('input', { type: 'checkbox' }) : null;
  const bundleRow = bundleBox ? el('label', { class: 'row small' }, bundleBox, el('span', { text: T('Assembler tous les résultats en un seul zip') })) : null;
  if (batchBox && bundleBox) { batchBox.addEventListener('change', () => { if (batchBox.checked) bundleBox.checked = false; }); bundleBox.addEventListener('change', () => { if (bundleBox.checked) batchBox.checked = false; }); }
  const batchRow = batchBox ? el('label', { class: 'row small' }, batchBox, el('span', { text: T('Mode lots : un travail indépendant par fichier (un échec n\'arrête pas les autres)') })) : null;
  const redraw = () => { list.replaceChildren(...files.map((f, i) => el('div', { class: 'row' }, el('span', { class: 'grow', text: f.name }), el('span', { class: 'muted small', text: human(f.size) }), f.pct != null && f.pct < 1 ? el('span', { class: 'small', text: `${Math.round(f.pct * 100)} %` }) : null,
    el('button', { class: 'btn small', text: '↑', disabled: i === 0, onclick: () => { [files[i - 1], files[i]] = [files[i], files[i - 1]]; redraw(); } }), el('button', { class: 'btn small', text: '↓', disabled: i === files.length - 1, onclick: () => { [files[i + 1], files[i]] = [files[i], files[i + 1]]; redraw(); } }), el('button', { class: 'btn small danger', text: '✕', onclick: () => { files.splice(i, 1); redraw(); detectFormats(); } })))); };
  const detectFormats = async () => {
    if (t.id !== 'convert-any') return; detect.replaceChildren(); if (!files.length || files.some(f => !f.ref)) return;
    try { const r = await api('/api/detect', { method: 'POST', body: { inputs: files.map(f => f.ref) } }); const common = r.files.filter(x => !x.error).map(x => new Set(x.targets.map(y => y.value))); const first = r.files.find(x => !x.error); if (!first) return;
      const opts = first.targets.filter(x => common.every(s => s.has(x.value))); detect.append(el('p', {}, `${T('Format détecté')} : ${[...new Set(r.files.map(x => x.label))].join(', ')}`), ...r.files.filter(x => x.mismatch).map(x => el('p', { class: 'err', text: `⚠ ${x.name} : ${x.label}` })));
      const sel = el('select', { onchange: (e) => { vals.target = e.target.value; } }, opts.length ? opts.map(o => el('option', { value: o.value, text: o.label })) : [el('option', { value: '', text: '—' })]); vals.target = opts[0]?.value ?? ''; detect.append(el('label', {}, T('Convertir en'), sel)); } catch (e) { detect.append(el('p', { class: 'err', text: e.message })); }
  };
  const addFiles = async (fl) => {
    for (const file of fl) { const f = { name: file.name, size: file.size, pct: 0 }; files.push(f); redraw(); busy = true;
      try { f.ref = { upload: await uploadFile(file, (p, msg) => { f.pct = p; status.textContent = msg ?? ''; redraw(); }, ac.signal) }; f.pct = 1; } catch (e) { files.splice(files.indexOf(f), 1); status.textContent = e.message; status.className = 'err small'; } busy = false; redraw(); }
    detectFormats();
  };
  const input = el('input', { type: 'file', multiple: t.max > 1, class: 'hidden', onchange: (e) => addFiles([...e.target.files]) });
  const drop = el('div', { class: 'drop', onclick: () => input.click() }, T('Glisse tes fichiers ici ou clique pour choisir'));
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); }); drop.addEventListener('dragleave', () => drop.classList.remove('over')); drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); addFiles([...e.dataTransfer.files]); });
  for (const o of t.options) if (!(t.id === 'convert-any' && o.key === 'target')) optBox.append(optField(o, vals));
  if (t.id === 'convert-any') vals.target = '';
  btn.addEventListener('click', async () => {
    if (busy) return toast(T('Envoi…')); if (!t.noUpload && !files.length) return toast(T('Choisis d\'abord un fichier'));
    btn.disabled = true; try { const r = await api('/api/jobs', { method: 'POST', body: { tool: t.id, inputs: files.map(f => f.ref), options: vals, batch: !!(batchBox && batchBox.checked && files.length > 1), bundle: !!(bundleBox && bundleBox.checked && files.length > 1) } }); if (r.batch?.rejected?.length) toast(`${r.batch.rejected.length} ${T('fichier(s) refusé(s)')} : ${r.batch.rejected[0].error}`); closeModal(); setView('jobs'); } catch (e) { status.textContent = T(e.message); status.className = 'err small'; btn.disabled = false; }
  });
  const fromStore = el('button', { class: 'btn', text: T('Depuis mes fichiers (ASUS)'), onclick: () => pickFromStore(t, (sel) => { for (const rel of sel) files.push({ name: rel.split('/').pop(), size: 0, ref: { rel } }); redraw(); detectFormats(); }) });
  modal(el('h2', {}, `${t.icon} ${T(t.name)}`), el('p', { class: 'muted', text: T(t.desc) }), t.noUpload ? null : [drop, input, el('div', { class: 'actions' }, fromStore), list, detect], status, el('h3', { text: T('Options') }), optBox, batchRow, bundleRow, el('div', { class: 'actions' }, btn));
  $('#mClose').onclick = () => { ac.abort(); closeModal(); };
}
async function pickFromStore(t, done) {
  const sel = new Set(); const box = el('div'); let dir = '';
  const load = async () => { try { const r = await api(`/api/storage?dir=${encodeURIComponent(dir)}`); box.replaceChildren(el('p', { class: 'mono small', text: `/${dir}` }), dir ? el('button', { class: 'btn small', text: '..', onclick: () => { dir = dir.split('/').slice(0, -1).join('/'); load(); } }) : null,
    ...r.items.map(i => el('div', { class: 'row' }, i.type === 'dir' ? el('button', { class: 'btn small grow', text: `📁 ${i.name}`, onclick: () => { dir = i.rel; load(); } }) : [el('input', { type: 'checkbox', checked: sel.has(i.rel), onchange: (e) => (e.target.checked ? sel.add(i.rel) : sel.delete(i.rel)) }), el('span', { class: 'grow', text: i.name }), el('span', { class: 'muted small', text: human(i.size) })])), el('button', { class: 'btn primary', text: T('Choisir des fichiers'), onclick: () => { closeModal(); done([...sel]); } })); } catch (e) { box.replaceChildren(el('p', { class: 'err', text: e.message })); } };
  modal(el('h2', { text: T('Depuis mes fichiers (ASUS)') }), box); load();
}

// ═════════ Tâches ═════════
const ST = { queued: 'En attente…', running: 'En cours', done: 'Terminé', failed: 'Échec', cancelled: 'Annulé' };
async function renderJobs(root = $('#view')) {
  let r; try { r = await api('/api/jobs'); } catch { return; } const box = el('div'); box.append(el('h2', { text: T('Tâches') }), el('p', { class: 'muted small', text: T('Les résultats sont enregistrés sur l\'ASUS dans « results ».') }));
  if (!r.jobs.length) box.append(el('p', { class: 'muted', text: T('Aucune tâche.') }));
  const batches = new Map(); for (const j of r.jobs) if (j.batch) { const b = batches.get(j.batch) ?? { id: j.batch, n: 0, done: 0, failed: 0, active: 0 }; b.n++; if (j.status === 'done') b.done++; else if (['failed', 'cancelled'].includes(j.status)) b.failed++; else b.active++; batches.set(j.batch, b); }
  for (const b of batches.values()) box.append(el('div', { class: 'card' }, el('div', { class: 'row' }, el('b', { class: 'grow', text: `${T('Lot')} : ${b.done}/${b.n} ${T('terminés')}${b.failed ? ` · ${b.failed} ${T('en échec')}` : ''}` }), b.active ? el('button', { class: 'btn small danger', text: T('Annuler le lot'), onclick: async () => { await api(`/api/batches/${b.id}/cancel`, { method: 'POST' }); renderJobs(); } }) : null)));
  for (const j of r.jobs) {
    const bar = el('div', { class: 'bar' }, el('i')); bar.firstChild.style.width = `${j.status === 'done' ? 100 : (j.percent ?? 0)}%`;
    box.append(el('div', { class: 'card job' }, el('div', { class: 'row' }, el('b', { class: 'grow', text: `${T(j.toolName)}${j.inputs.length ? ` — ${j.inputs.slice(0, 2).join(', ')}${j.inputs.length > 2 ? '…' : ''}` : ''}` }), el('span', { class: `pill ${j.status === 'done' ? 'ok' : j.status === 'failed' ? 'er' : ''}`, text: T(ST[j.status]) })),
      j.status === 'running' || j.status === 'queued' ? [el('p', { class: 'muted small', text: j.message }), bar] : null, j.error ? el('p', { class: 'err', text: j.error }) : (j.status === 'done' ? el('p', { class: 'small', text: j.message }) : null),
      j.items.length ? el('details', {}, el('summary', { text: `${T('Détail')} (${j.items.length})` }), el('table', { class: 'table' }, j.items.map(i => el('tr', {}, el('td', { text: i.status === 'ok' ? '✅' : i.status === 'skipped' ? '⏭️' : '❌' }), el('td', { text: i.name }), el('td', { text: i.inSize != null && i.outSize != null ? `${human(i.inSize)} → ${human(i.outSize)}` : '' }), el('td', { class: 'muted', text: i.note }))))) : null,
      j.files.length ? el('div', {}, j.files.slice(0, 40).map(f => el('div', { class: 'row' }, el('a', { class: 'grow', href: `/api/jobs/${j.id}/files/${encodeURIComponent(f.name)}`, text: f.name, download: '' }), el('span', { class: 'muted small', text: human(f.size) }), el('button', { class: 'btn small', text: T('Partager'), onclick: () => shareDialog(f.rel) }))), j.files.length > 40 ? el('p', { class: 'muted', text: `+${j.files.length - 40}` }) : null) : null,
      el('div', { class: 'actions' }, j.files.length > 1 ? el('a', { class: 'btn', href: `/api/jobs/${j.id}/zip`, text: T('Tout télécharger (ZIP)') }) : null, j.kept ? el('button', { class: 'btn', text: T('Réessayer l\'envoi vers l\'ASUS'), onclick: async () => { try { await api(`/api/jobs/${j.id}/resave`, { method: 'POST' }); } catch (e) { toast(e.message); } renderJobs(); } }) : null,
        ['queued', 'running'].includes(j.status) ? el('button', { class: 'btn danger', text: T('Annuler la tâche'), onclick: async () => { await api(`/api/jobs/${j.id}`, { method: 'DELETE' }); renderJobs(); } }) : el('button', { class: 'btn', text: T('Retirer de la liste'), onclick: async () => { await api(`/api/jobs/${j.id}`, { method: 'DELETE' }); renderJobs(); } }))));
  }
  if (state.view === 'jobs') $('#view').replaceChildren(box);
}

// ═════════ Fichiers ═════════
const TEXT_RE = /\.(txt|md|csv|json|html|xml|ya?ml|css|js|log|ini)$/i;
async function renderFiles(root = $('#view')) {
  let r; try { r = await api(`/api/storage?dir=${encodeURIComponent(state.dir)}`); } catch (e) { root.replaceChildren(el('p', { class: 'err', text: T(e.message) })); return; }
  const parts = state.dir ? state.dir.split('/') : []; const crumbs = el('div', { class: 'actions' }, el('button', { class: 'chip', text: '/', onclick: () => { state.dir = ''; renderFiles(); } }), parts.map((p, i) => el('button', { class: 'chip', text: p, onclick: () => { state.dir = parts.slice(0, i + 1).join('/'); renderFiles(); } })));
  if (state.fselDir !== state.dir) { state.fsel = new Set(); state.fselDir = state.dir; } const picked = () => { const x = r.items.filter(i => state.fsel.has(i.name)); return x.length ? x : r.items.filter(i => i.type === 'file'); };
  const tools = state.dir.includes('/') || TOP_WRITABLE(state.dir) ? el('div', { class: 'actions' }, el('button', { class: 'btn', text: T('Nouveau dossier'), onclick: () => prompt2(T('Nouveau dossier'), '', async (n) => { await op('mkdir', { rel: `${state.dir}/${n}` }); renderFiles(); }) }), el('button', { class: 'btn', text: T('Renommage en masse'), onclick: () => { const x = picked(); if (!x.length) return toast(T('Rien pour l\'instant.')); bulkRename(x); } }), el('button', { class: 'btn', text: T('Doublons'), onclick: () => dupes() })) : null;
  const rows = r.items.map(i => el('div', { class: 'row' }, state.dir ? el('input', { type: 'checkbox', title: T('Sélectionner'), checked: state.fsel.has(i.name), onchange: (e) => { e.target.checked ? state.fsel.add(i.name) : state.fsel.delete(i.name); } }) : null, i.type === 'dir' ? el('button', { class: 'btn small grow', text: `📁 ${i.name}`, onclick: () => { state.dir = i.rel; renderFiles(); } }) : el('a', { class: 'grow', href: `/api/storage/file?rel=${encodeURIComponent(i.rel)}`, text: i.name, download: '' }), el('span', { class: 'muted small', text: i.type === 'dir' ? '' : human(i.size) }),
    i.type === 'dir' && !state.dir ? null : el('span', { class: 'actions' }, i.type === 'file' ? el('button', { class: 'btn small', text: '🔗', title: T('Partager'), onclick: () => shareDialog(i.rel) }) : null, i.type === 'file' ? el('button', { class: 'btn small', text: '#', title: T('Empreinte SHA-256'), onclick: async () => { try { const x = await op('sha256', { rel: i.rel }); modal(el('h3', { text: i.name }), el('p', { class: 'mono', text: x.sha256 }), el('button', { class: 'btn', text: T('Copier'), onclick: () => copy(x.sha256) })); } catch (e) { toast(e.message); } } }) : null,
      i.type === 'file' && TEXT_RE.test(i.name) ? el('button', { class: 'btn small', text: '✏️', title: T('Modifier'), onclick: () => editText(i.rel) }) : null, el('button', { class: 'btn small', text: 'A→B', title: T('Renommer'), onclick: () => prompt2(T('Renommer'), i.name, async (n) => { await op('rename', { items: [{ from: i.rel, to: `${state.dir}/${n}` }] }); renderFiles(); }) }),
      el('button', { class: 'btn small danger', text: '🗑', title: T('Supprimer'), onclick: () => { if (confirm(`${T('Confirmer la suppression de')} « ${i.name} » ?`)) api('/api/storage', { method: 'DELETE', body: { rel: i.rel, confirm: i.rel, recursive: i.type === 'dir' } }).then(renderFiles).catch(e => toast(e.message)); } }))));
  root.replaceChildren(el('h2', { text: T('Fichiers') }), crumbs, tools, el('div', { class: 'card' }, rows.length ? rows : el('p', { class: 'muted', text: T('Rien pour l\'instant.') })));
}
const TOP_WRITABLE = (d) => ['saved', 'incoming'].includes(d);
async function op(name, args) { return (await api('/api/storage/op', { method: 'POST', body: { op: name, args } })).result; }
function prompt2(title, def, ok) { const i = el('input', { value: def, maxlength: 150 }); modal(el('h3', { text: title }), i, el('div', { class: 'actions' }, el('button', { class: 'btn primary', text: 'OK', onclick: async () => { try { await ok(i.value.trim()); closeModal(); } catch (e) { toast(T(e.message)); } } }))); i.focus(); }
async function editText(rel) { try { const { text } = await api(`/api/storage/text?rel=${encodeURIComponent(rel)}`); const ta = el('textarea', { class: 'mono' }); ta.value = text; ta.style.minHeight = '50vh'; modal(el('h3', { text: rel }), ta, el('button', { class: 'btn primary', text: T('Enregistrer'), onclick: async () => { try { await api('/api/storage/text', { method: 'PUT', body: { rel, text: ta.value, overwrite: true } }); toast('✓'); closeModal(); } catch (e) { toast(e.message); } } })); } catch (e) { toast(e.message); } }
async function dupes() { try { const r = await op('dupes', { dir: state.dir }); modal(el('h3', { text: T('Doublons') }), r.groups?.length ? r.groups.map(g => el('div', { class: 'card' }, el('p', { class: 'muted small', text: `${human(g.size)} × ${g.files.length}` }), g.files.map(f => el('div', { class: 'row' }, el('span', { class: 'grow mono small', text: f }), el('button', { class: 'btn small danger', text: '🗑', onclick: async (ev) => { await api('/api/storage', { method: 'DELETE', body: { rel: f, confirm: f } }); ev.target.closest('.row').remove(); } }))))) : el('p', { class: 'muted', text: T('Rien pour l\'instant.') })); } catch (e) { toast(e.message); } }
function bulkRename(items) {
  const names = items.map(i => i.name); const dir = state.dir; let timer = null; let last = null;
  const f = (type, props = {}) => el('input', { type, ...props }); const find = f('text', { maxlength: 100 }), rep = f('text', { maxlength: 100 }), rx = f('checkbox'), cs = f('checkbox', { checked: true }), clean = f('checkbox'), pre = f('text', { maxlength: 60 }), suf = f('text', { maxlength: 60 });
  const numOn = f('checkbox'), start = f('number', { value: 1, min: 0 }), pad = f('number', { value: 3, min: 1, max: 8 });
  const mk = (label, opts, def) => { const s = el('select', {}, opts.map(([v, l]) => el('option', { value: v, text: T(l) }))); s.value = def; s.title = label; return s; };
  const caseMode = mk(T('Casse'), [['none', 'Inchangée'], ['lower', 'minuscules'], ['upper', 'MAJUSCULES'], ['title', 'Première Lettre En Majuscule'], ['kebab', 'mots-séparés-par-des-tirets'], ['snake', 'mots_séparés_par_des_tirets_bas']], 'none');
  const numPos = mk(T('Place du numéro'), [['suffix', 'Après le nom'], ['prefix', 'Avant le nom'], ['replace', 'Remplace le nom']], 'suffix'); const ext = mk(T('Extension'), [['keep', 'Inchangée'], ['lower', 'en minuscules'], ['upper', 'EN MAJUSCULES'], ['remove', 'Supprimée']], 'keep');
  const prev = el('div', { class: 'mono small' }); const sum = el('p', { class: 'muted small' }); const go = el('button', { class: 'btn primary', text: T('Appliquer'), disabled: true });
  const rules = () => ({ find: find.value, replace: rep.value, regex: rx.checked, caseSensitive: cs.checked, clean: clean.checked, caseMode: caseMode.value, prefix: pre.value, suffix: suf.value, ext: ext.value, number: { enabled: numOn.checked, start: +start.value, pad: +pad.value, position: numPos.value } });
  const draw = async () => {
    try { last = await api('/api/rename/preview', { method: 'POST', body: { dir, names, rules: rules() } }); } catch (e) { last = null; prev.replaceChildren(); sum.textContent = e.message; go.disabled = true; return; }
    prev.replaceChildren(...last.plan.slice(0, 200).map(p => el('div', { class: p.error ? 'err' : '', text: p.changed || p.error ? `${p.from}  →  ${p.to}${p.error ? `   ✗ ${T(p.error)}` : ''}` : `${p.from}  =` })));
    sum.textContent = `${last.changes} ${T('à renommer')}${last.errors ? ` · ${last.errors} ${T('conflit(s)')}` : ''}${last.plan.length > 200 ? ` · ${T('aperçu limité à 200 lignes')}` : ''}`; go.disabled = !!last.errors || !last.changes;
  };
  const sched = () => { clearTimeout(timer); timer = setTimeout(draw, 200); };
  for (const x of [find, rep, rx, cs, clean, caseMode, pre, suf, numOn, start, pad, numPos, ext]) { x.addEventListener('input', sched); x.addEventListener('change', sched); }
  go.onclick = async () => { go.disabled = true; try { const r = await api('/api/rename/apply', { method: 'POST', body: { dir, names, rules: rules() } }); toast(`${r.renamed} ${T('renommé(s)')}`); closeModal(); renderFiles(); } catch (e) { toast(e.message); draw(); } };
  const row = (label, ...c) => el('label', { class: 'row' }, el('span', { class: 'muted small', text: label }), ...c);
  modal(el('h3', { text: `${T('Renommage en masse')} (${names.length})` }), row(T('Texte à remplacer'), find), row(T('Remplacer par'), rep), row(T('Expression régulière (avancé)'), rx), row(T('Respecter majuscules/minuscules'), cs), row(T('Nettoyer (sans accents ni caractères spéciaux, espaces → _)'), clean), row(T('Casse'), caseMode),
    row(T('Préfixe'), pre), row(T('Suffixe'), suf), row(T('Numéroter (001, 002…)'), numOn, start, pad, numPos), row(T('Extension'), ext), el('h4', { text: T('Aperçu') }), sum, prev, el('p', { class: 'muted small', text: T('Tout ou rien : s\'il y a un conflit, rien n\'est renommé.') }), go);
  draw();
}

// ═════════ Partage ═════════
function shareDialog(rel) {
  const hours = el('input', { type: 'number', value: 24, min: 1, max: 720 }); const pw = el('input', { type: 'password', autocomplete: 'off' }); const mx = el('input', { type: 'number', value: 0, min: 0 }); const out = el('div');
  modal(el('h3', { text: `${T('Partager')} : ${rel.split('/').pop()}` }), el('label', {}, T('Durée de validité (heures)'), hours), el('label', {}, T('Mot de passe (facultatif)'), pw), el('label', {}, T('Nombre max de téléchargements (0 = illimité)'), mx),
    el('button', { class: 'btn primary', text: T('Créer un lien'), onclick: async () => { try { const r = await api('/api/links', { method: 'POST', body: { rel, hours: Number(hours.value), password: pw.value, maxDownloads: Number(mx.value) } }); const img = el('img', { class: 'qr', alt: 'QR' }); out.replaceChildren(el('p', { class: 'mono', text: r.url }), el('div', { class: 'actions' }, el('button', { class: 'btn', text: T('Copier'), onclick: () => copy(r.url) }), navigator.share ? el('button', { class: 'btn', text: T('Partager'), onclick: () => navigator.share({ url: r.url, title: r.link.name }).catch(() => {}) }) : null), img);
      const b = await fetch('/api/qr', { method: 'POST', headers: { 'X-CSRF-Token': state.csrf, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: r.url }), credentials: 'same-origin' }); if (b.ok) img.src = URL.createObjectURL(await b.blob()); else img.remove(); } catch (e) { toast(e.message); } } }), out);
}
async function renderShare(root = $('#view')) {
  const r = await api('/api/links'); root.replaceChildren(el('h2', { text: T('Liens actifs') }), el('div', { class: 'card' }, r.links.length ? r.links.map(l => el('div', { class: 'row' }, el('span', { class: 'grow', text: l.name }), el('span', { class: 'muted small', text: `${T('Expire')} ${when(l.exp)} · ${l.dl}${l.maxDl ? `/${l.maxDl}` : ''} ${T('téléchargements')}${l.password ? ` · ${T('Protégé')}` : ''}${l.active ? '' : ' · ✗'}` }), el('button', { class: 'btn small danger', text: '🗑', onclick: async () => { await api(`/api/links/${l.id}`, { method: 'DELETE' }); renderShare(); } }))) : el('p', { class: 'muted', text: T('Aucun lien.') })));
}
// ═════════ Presse-papiers ═════════
function deviceName() { try { let d = localStorage.getItem('cz_device'); if (!d) { const ua = navigator.userAgent; d = (/Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'Appareil') + ' ' + Math.random().toString(36).slice(2, 5); localStorage.setItem('cz_device', d); } return d; } catch { return 'Appareil'; } }
function stopClipStream() { if (state.clipPaste) { document.removeEventListener('paste', state.clipPaste); state.clipPaste = null; } try { state.clipES?.close(); } catch { /* ok */ } state.clipES = null; clearTimeout(state.clipPoll); }
async function renderClip(root = $('#view')) {
  stopClipStream();
  const ta = el('textarea', { placeholder: T('Écris ou colle du texte…'), maxlength: 65000 }); const list = el('div', { class: 'card' }); const live = el('span', { class: 'pill', text: T('Synchronisation…') });
  const dev = el('input', { type: 'text', value: deviceName(), maxlength: 30, class: 'grow', onchange: (e) => { try { localStorage.setItem('cz_device', e.target.value.trim().slice(0, 30) || 'Appareil'); } catch { /* ok */ } } });
  const draw = async () => {
    let r; try { r = await api('/api/clipboard'); } catch { return; }
    const dl = (i) => `/api/clipboard/${i.id}/file`;
    list.replaceChildren(...(r.items.length ? r.items.map(i => el('div', { class: 'row' },
      i.kind === 'file' ? el('span', { class: 'grow' }, i.image ? el('img', { class: 'clipimg', src: `${dl(i)}?inline=1`, alt: i.name, loading: 'lazy' }) : null, el('a', { href: dl(i), download: i.name, text: `📎 ${i.name}` }), el('span', { class: 'muted small', text: ` (${human(i.size)})` })) : el('span', { class: 'grow mono small', text: i.text.slice(0, 300) }),
      el('span', { class: 'muted small', text: `${i.device ? i.device + ' · ' : ''}${when(i.at)}` }),
      i.kind === 'file' ? null : el('button', { class: 'btn small', text: T('Copier'), onclick: () => copy(i.text) }), el('button', { class: 'btn small', title: T('Épingler'), text: i.pin ? '📌' : '📍', onclick: async () => { await api(`/api/clipboard/${i.id}`, { method: 'PATCH', body: { pin: !i.pin } }); } }),
      el('button', { class: 'btn small danger', text: '🗑', onclick: async () => { await api(`/api/clipboard/${i.id}`, { method: 'DELETE' }); } }))) : [el('p', { class: 'muted', text: T('Rien pour l\'instant.') })]));
  };
  const sendFiles = async (files) => { for (const f of files) { if (!f.size) continue; const note = toast(`${T('Envoi')} : ${f.name}`); try { const up = await uploadFile(f); await api('/api/clipboard/file', { method: 'POST', body: { upload: up, device: dev.value.trim() || deviceName() } }); } catch (e) { toast(`${f.name} : ${e.message}`); } } await draw(); };
  const picker = el('input', { type: 'file', multiple: true, hidden: true, onchange: (e) => { sendFiles([...e.target.files]); e.target.value = ''; } });
  state.clipPaste = (e) => { const fs_ = [...(e.clipboardData?.files ?? [])]; if (fs_.length && state.view === 'clip') { e.preventDefault(); sendFiles(fs_.map((f, k) => f.name && f.name !== 'image.png' ? f : new File([f], `capture-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}${k ? '-' + k : ''}.${(f.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`, { type: f.type }))); } };
  document.addEventListener('paste', state.clipPaste);
  const connect = () => {
    if (state.view !== 'clip') return; try { const es = new EventSource('/api/clipboard/stream'); state.clipES = es; es.addEventListener('hello', () => { live.textContent = T('Synchronisé en direct'); live.className = 'pill ok'; draw(); }); es.addEventListener('change', draw);
      es.onerror = () => { live.textContent = T('Reconnexion…'); live.className = 'pill'; }; } catch { state.clipPoll = setTimeout(function poll() { if (state.view === 'clip') { draw(); state.clipPoll = setTimeout(poll, 5000); } }, 5000); }
  };
  root.replaceChildren(el('h2', { text: T('Presse-papiers') }), el('div', { class: 'row' }, live, el('label', { class: 'grow small muted' }, T('Nom de cet appareil'), ' ', dev)), ta,
    el('div', { class: 'actions' }, el('button', { class: 'btn primary', text: T('Envoyer au presse-papiers'), onclick: async () => { if (!ta.value) return; try { await api('/api/clipboard', { method: 'POST', body: { text: ta.value, device: dev.value.trim() || deviceName() } }); ta.value = ''; await draw(); } catch (e) { toast(e.message); } } }),
      el('button', { class: 'btn', text: T('Envoyer un fichier ou une image'), onclick: () => picker.click() }), picker, el('button', { class: 'btn', text: T('Copier le dernier'), onclick: async () => { const r = await api('/api/clipboard'); if (r.items[0]) copy(r.items[0].text); } }), el('button', { class: 'btn danger', text: T('Vider'), onclick: async () => { await api('/api/clipboard', { method: 'DELETE' }); } })), list);
  await draw(); connect();
}
// ═════════ Réglages ═════════
async function renderSettings(root = $('#view')) {
  await refreshStatus(); const s = state.status; const lang = el('select', { onchange: (e) => { setLang(e.target.value); renderNav(); setView('settings'); } }, el('option', { value: 'fr', text: 'Français' }), el('option', { value: 'en', text: 'English' })); lang.value = getLang();
  const warn = s.publicHostWarning ? el('div', { class: 'card' }, el('p', { class: 'err', text: T(s.publicHostWarning === 'ip_in_hostname' ? 'L\'adresse publique contient l\'IP du serveur Oracle (ex. sslip.io) : elle apparaît dans tous les liens partagés. Voir deploy/EXPOSITION-IP.md pour les solutions.' : 'L\'adresse publique n\'est pas en HTTPS.') })) : null;
  root.replaceChildren(el('h2', { text: T('Réglages') }), warn, el('div', { class: 'card' }, el('label', {}, T('Langue'), lang), el('div', { class: 'kv' }, el('b', { text: T('Stockage') }), el('span', { text: `${s.storage.kind === 'asus' ? 'ASUS' : 'Local'} — ${s.storage.up ? T('joignable') : T('injoignable')}${s.storage.free != null ? ` — ${human(s.storage.free)} ${T('libre')}` : ''}` }), el('b', { text: T('Espace temporaire (Oracle)') }), el('span', { text: `${human(s.temp)} / ${human(s.disk.free)} ${T('libre')}` }), el('b', { text: T('Tâches simultanées') }), el('span', { text: `${s.jobs} / ${s.capacity}` })), el('p', {}, el('button', { class: 'btn', text: T('Déconnexion'), onclick: async () => { try { await api('/api/logout', { method: 'POST' }); } catch { /* ok */ } showLogin(); } }))));
}
window.CZ = { api, el, T, human, toast, copy, state, modal, closeModal, openTool, uploadFile, pickFromStore, when, registerTab: (t) => { state.extraTabs.push(t); renderNav(); } };
applyStatic(); boot();
