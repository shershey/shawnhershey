import { categories, presets } from '../../data/bpm-playlists.js';
import { pickSongs, orderSongs, formatDuration } from './build.js';
import * as spotify from './spotify.js';

const $ = (sel) => document.querySelector(sel);
const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v == null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    localStorage.setItem(key, JSON.stringify(value));
  },
};

const demo = new URLSearchParams(location.search).has('demo');
const LIB = demo ? 'bpm.demoLibrary' : 'bpm.library';

let library = store.get(LIB, null); // { updated, songs: [{ uri, name, artists, durationMs, bpm, cat }] }
let overrides = store.get('bpm.overrides', {}); // uri -> exact bpm
let result = null; // { songs, rows, cat }

// ---------- helpers ----------
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
function status(el, msg, kind = '') {
  el.textContent = msg;
  el.className = `status ${kind}`;
}
const bpmOf = (song) => overrides[song.uri] ?? song.bpm;
function songsIn(cat) {
  return (library?.songs || []).filter((s) => s.cat === cat).map((s) => ({ ...s, bpm: bpmOf(s) }));
}

// ---------- setup / sign-in ----------
function renderSetup() {
  $('#redirect-uri').textContent = spotify.redirectUri();
  $('#client-id').value = spotify.getClientId();
  const hasId = !!spotify.getClientId();
  const signedIn = spotify.isSignedIn();
  $('#setup').hidden = demo || (hasId && signedIn);
  $('#account').hidden = demo || !signedIn;
  $('#demo-note').hidden = !demo;
  $('#connect').disabled = !hasId;
}

$('#save-client-id').addEventListener('click', () => {
  spotify.setClientId($('#client-id').value);
  renderSetup();
});
$('#connect').addEventListener('click', () => spotify.signIn());
$('#sign-out').addEventListener('click', () => {
  spotify.signOut();
  renderSetup();
});
$('#copy-redirect').addEventListener('click', async () => {
  await navigator.clipboard.writeText(spotify.redirectUri());
  $('#copy-redirect').textContent = 'Copied';
});

// ---------- library ----------
function renderLibrary() {
  const el = $('#library-summary');
  if (!library?.songs?.length) {
    el.innerHTML = demo
      ? 'No sample songs yet.'
      : 'No songs yet. Press <b>Update from Spotify</b> to read your BPM playlists.';
  } else {
    const counts = categories
      .map((c) => `${c.name}: <b>${library.songs.filter((s) => s.cat === c.key).length}</b>`)
      .join(' · ');
    const when = new Date(library.updated).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
    el.innerHTML = `${counts}<br><span class="muted">Updated ${esc(when)}</span>`;
  }
  $('#build').disabled = !library?.songs?.length;
  updateRowInfo();
}

$('#update-library').addEventListener('click', async () => {
  const st = $('#library-status');
  if (demo) {
    library = makeDemoLibrary();
    store.set(LIB, library);
    renderLibrary();
    return;
  }
  if (!spotify.isSignedIn()) return status(st, 'Connect to Spotify first.', 'error');
  const btn = $('#update-library');
  btn.disabled = true;
  const songs = [];
  const problems = [];
  const all = categories.flatMap((c) => c.playlists.map((p) => ({ ...p, cat: c.key, catName: c.name })));
  try {
    for (const [i, p] of all.entries()) {
      status(st, `Reading ${p.catName} ${p.bpm} (${i + 1} of ${all.length})…`);
      try {
        const tracks = await spotify.playlistTracks(p.id);
        for (const t of tracks) {
          // A song in two playlists of the same style keeps the first BPM.
          if (!songs.some((s) => s.uri === t.uri && s.cat === p.cat)) songs.push({ ...t, bpm: p.bpm, cat: p.cat });
        }
      } catch (e) {
        problems.push(`${p.catName} ${p.bpm}: ${e.message}`);
      }
    }
    library = { updated: Date.now(), songs };
    store.set(LIB, library);
    renderLibrary();
    status(
      st,
      problems.length ? `Done, but ${problems.length} playlist(s) couldn't be read:\n${problems.join('\n')}` : `Done: ${songs.length} songs.`,
      problems.length ? 'error' : 'ok',
    );
  } catch (e) {
    status(st, e.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

$('#export-library').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify({ library, overrides }, null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'bpm-library.json';
  a.click();
});
$('#import-library').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!data.library?.songs) throw new Error('That file is not a BPM library.');
    library = data.library;
    overrides = { ...data.overrides, ...overrides };
    store.set(LIB, library);
    store.set('bpm.overrides', overrides);
    renderLibrary();
    status($('#library-status'), `Loaded ${library.songs.length} songs.`, 'ok');
  } catch (err) {
    status($('#library-status'), err.message, 'error');
  }
});

// ---------- builder ----------
const catSelect = $('#cat');
categories.forEach((c) => catSelect.add(new Option(c.name, c.key)));

function fillPresets() {
  const sel = $('#preset');
  sel.innerHTML = '';
  (presets[catSelect.value] || []).forEach((p, i) => sel.add(new Option(p.name, i)));
  applyPreset();
}
function applyPreset() {
  const p = (presets[catSelect.value] || [])[$('#preset').value];
  if (!p) return;
  $('#order').value = p.order;
  renderRows(p.rows.map((r) => ({ ...r })));
}

function renderRows(rows) {
  const box = $('#rows');
  box.innerHTML = '';
  rows.forEach((r) => box.appendChild(rowEl(r)));
  updateRowInfo();
}
function rowEl(r) {
  const div = document.createElement('div');
  div.className = 'row';
  div.innerHTML = `
    <input type="number" class="min" inputmode="numeric" step="10" value="${r.min}" aria-label="Lowest BPM">
    <span>–</span>
    <input type="number" class="max" inputmode="numeric" step="10" value="${r.max}" aria-label="Highest BPM">
    <span class="unit">BPM</span>
    <input type="number" class="pct" inputmode="numeric" step="5" min="0" value="${r.pct}" aria-label="Percent of time">
    <span class="unit">%</span>
    <button type="button" class="remove link" aria-label="Remove this range">✕</button>
    <span class="avail muted"></span>`;
  div.querySelector('.remove').addEventListener('click', () => {
    div.remove();
    updateRowInfo();
  });
  div.addEventListener('input', updateRowInfo);
  return div;
}
function readRows() {
  return [...document.querySelectorAll('#rows .row')].map((d) => ({
    min: Number(d.querySelector('.min').value) || 0,
    max: Number(d.querySelector('.max').value) || 0,
    pct: Number(d.querySelector('.pct').value) || 0,
  }));
}
// Shows how many minutes of music each range has to choose from.
function updateRowInfo() {
  const songs = songsIn(catSelect.value);
  const rows = readRows();
  document.querySelectorAll('#rows .row').forEach((d, i) => {
    const r = rows[i];
    const fit = songs.filter((s) => s.bpm >= r.min && s.bpm <= r.max);
    const mins = Math.round(fit.reduce((t, s) => t + s.durationMs, 0) / 60000);
    d.querySelector('.avail').textContent = library?.songs?.length ? `${fit.length} songs, ${mins} min` : '';
  });
  const total = rows.reduce((t, r) => t + r.pct, 0);
  $('#pct-total').textContent = total === 100 ? '' : `These add up to ${total}%; they'll be scaled to fit.`;
}

catSelect.addEventListener('change', fillPresets);
$('#preset').addEventListener('change', applyPreset);
$('#add-row').addEventListener('click', () => {
  const rows = readRows();
  const last = rows[rows.length - 1];
  $('#rows').appendChild(rowEl(last ? { min: last.max + 10, max: last.max + 30, pct: 10 } : { min: 180, max: 220, pct: 100 }));
  updateRowInfo();
});

$('#build').addEventListener('click', build);
function build() {
  const cat = catSelect.value;
  const rows = readRows().filter((r) => r.pct > 0);
  const minutes = Number($('#minutes').value) || 60;
  const avoid = new Set();
  const skipN = $('#skip-recent').checked ? Number($('#skip-count').value) || 0 : 0;
  if (skipN) store.get('bpm.history', []).slice(-skipN).forEach((h) => h.forEach((u) => avoid.add(u)));
  const { songs, shortRows } = pickSongs(songsIn(cat), rows, minutes, { avoid });
  result = { cat, rows, songs: orderSongs(songs, $('#order').value) };
  const short = shortRows.map((i) => `${rows[i].min}–${rows[i].max}`);
  status(
    $('#build-status'),
    short.length ? `Not enough songs at ${short.join(', ')} BPM to fill their share, so the session is shorter.` : '',
    short.length ? 'error' : '',
  );
  const d = new Date();
  $('#playlist-name').value = `${categories.find((c) => c.key === cat).name.split(' ')[0]} practice ${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
  renderResult();
}

function renderResult() {
  const box = $('#result');
  box.hidden = !result;
  if (!result) return;
  const { songs } = result;
  const total = songs.reduce((t, s) => t + s.durationMs, 0);
  $('#result-summary').textContent = `${songs.length} songs · ${formatDuration(total)}`;
  drawChart(songs);
  $('#song-list').innerHTML = songs
    .map(
      (s, i) => `<li>
        <button type="button" class="bpm" data-i="${i}" title="Set exact BPM">${s.bpm}</button>
        <span class="title"><b>${esc(s.name)}</b><br><span class="muted">${esc(s.artists)} · ${formatDuration(s.durationMs)}</span></span>
        <span class="actions">
          <button type="button" class="link swap" data-i="${i}" title="Swap for another song at this tempo">Swap</button>
          <button type="button" class="link drop" data-i="${i}" aria-label="Remove">✕</button>
        </span>
      </li>`,
    )
    .join('');
  $('#save-status').textContent = '';
}

// Small bar chart: one bar per song, in play order, height = BPM.
function drawChart(songs) {
  const svg = $('#chart');
  if (!songs.length) return (svg.innerHTML = '');
  const W = 600;
  const H = 120;
  const max = Math.max(...songs.map((s) => s.bpm), 100);
  const lo = Math.max(0, Math.min(...songs.map((s) => s.bpm)) - 30);
  const bw = W / songs.length;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const bars = songs
    .map((s, i) => {
      const h = ((s.bpm - lo) / (max - lo)) * H;
      return `<rect x="${i * bw + 1}" y="${H - h}" width="${Math.max(bw - 2, 1)}" height="${h}" rx="1"><title>${s.bpm} BPM · ${esc(s.name)}</title></rect>`;
    })
    .join('');
  svg.innerHTML = bars;
  $('#chart-range').textContent = `Tempo of each song in play order (${Math.min(...songs.map((s) => s.bpm))}–${max} BPM)`;
}

$('#song-list').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn || !result) return;
  const i = Number(btn.dataset.i);
  const song = result.songs[i];
  if (btn.classList.contains('drop')) {
    result.songs.splice(i, 1);
  } else if (btn.classList.contains('swap')) {
    const row = result.rows[song.row];
    const inUse = new Set(result.songs.map((s) => s.uri));
    const options = songsIn(result.cat).filter((s) => s.bpm >= row.min && s.bpm <= row.max && !inUse.has(s.uri));
    if (!options.length) return alert('No other songs in that tempo range.');
    result.songs[i] = { ...options[Math.floor(Math.random() * options.length)], row: song.row };
  } else if (btn.classList.contains('bpm')) {
    const v = prompt(`Exact BPM for "${song.name}"?\n(Saved for next time. Leave blank to go back to the playlist's ${library.songs.find((s) => s.uri === song.uri)?.bpm}.)`, song.bpm);
    if (v === null) return;
    if (v.trim() === '') delete overrides[song.uri];
    else if (Number(v) > 0) overrides[song.uri] = Math.round(Number(v));
    store.set('bpm.overrides', overrides);
    song.bpm = bpmOf(song);
    updateRowInfo();
  }
  renderResult();
});

$('#save').addEventListener('click', async () => {
  const st = $('#save-status');
  if (!result?.songs.length) return;
  if (demo) return status(st, 'Sample mode: connect Spotify (open this page without ?demo) to save real playlists.', 'error');
  const btn = $('#save');
  btn.disabled = true;
  status(st, 'Saving to Spotify…');
  try {
    const rows = result.rows.map((r) => `${r.min}-${r.max} ${r.pct}%`).join(', ');
    const url = await spotify.createPlaylist(
      $('#playlist-name').value || 'Practice',
      `Made with shawnhershey.com/bpm · ${rows}`,
      result.songs.map((s) => s.uri),
    );
    const history = store.get('bpm.history', []);
    history.push(result.songs.map((s) => s.uri));
    store.set('bpm.history', history.slice(-10));
    st.className = 'status ok';
    st.innerHTML = `Saved. <a href="${esc(url)}" target="_blank" rel="noopener">Open in Spotify</a>`;
  } catch (e) {
    status(st, e.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

// ---------- sample data (?demo) ----------
function makeDemoLibrary() {
  const words = ['Swing', 'Blues', 'Rhythm', 'Moonlight', 'Harlem', 'Stomp', 'Jump', 'Sweet', 'Hot', 'Lady', 'Shuffle', 'Boogie', 'Ballroom', 'Midnight', 'Riff'];
  const bands = ['The Sample Orchestra', 'Demo Hot Five', 'Test Pattern Swingtet', 'Placeholder Big Band'];
  const songs = [];
  let n = 0;
  for (const c of categories) {
    for (const p of c.playlists) {
      const count = 8 + ((p.bpm * 7) % 9);
      for (let i = 0; i < count; i++) {
        n++;
        songs.push({
          uri: `demo:${n}`,
          name: `${words[n % words.length]} ${words[(n * 7) % words.length]} No. ${n}`,
          artists: bands[n % bands.length],
          durationMs: (150 + ((n * 37) % 120)) * 1000,
          bpm: p.bpm,
          cat: c.key,
        });
      }
    }
  }
  return { updated: Date.now(), songs };
}

// ---------- start ----------
(async () => {
  const err = await spotify.handleRedirect();
  if (err) status($('#setup-status'), err, 'error');
  renderSetup();
  renderLibrary();
  fillPresets();
  if (demo && !library) $('#update-library').click();
})();
