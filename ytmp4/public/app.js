const $ = (sel) => document.querySelector(sel);

const form = $('#form');
const urlInput = $('#url');
const analyzeBtn = $('#analyze');
const errorBox = $('#error');
const card = $('#card');
const jobsBox = $('#jobs');
const kindsBox = $('#kinds');
const qualitiesBox = $('#qualities');
const qualityGroup = $('#quality-group');
const startBtn = $('#start');

let info = null;
let kind = 'mp4';
let quality = '1080';

/* ---------------------------------------------------------------- helpers */

const fmtDuration = (s) => {
  if (!s && s !== 0) return '';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
};

const fmtBytes = (b) => {
  if (b == null) return '';
  const u = ['o', 'Ko', 'Mo', 'Go'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
};

const fmtEta = (s) => (s == null ? '' : s >= 60 ? `${Math.floor(s / 60)} min ${s % 60}s` : `${Math.round(s)}s`);

function showError(msg) {
  errorBox.textContent = msg;
  errorBox.hidden = !msg;
}

function setLoading(on) {
  analyzeBtn.disabled = on;
  analyzeBtn.querySelector('.btn-label').textContent = on ? 'Analyse…' : 'Analyser';
  analyzeBtn.querySelector('.spinner').hidden = !on;
}

async function api(path, options) {
  const res = await fetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
  return data;
}

/* ------------------------------------------------------------------ étape 1 */

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  showError('');
  card.hidden = true;
  setLoading(true);
  try {
    info = await api('/api/info', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: urlInput.value }),
    });
    renderCard();
  } catch (err) {
    showError(err.message);
  } finally {
    setLoading(false);
  }
});

function renderCard() {
  $('#title').textContent = info.title || 'Vidéo';
  $('#uploader').textContent = info.uploader ? `par ${info.uploader}` : '';
  $('#views').textContent = info.viewCount
    ? `${info.viewCount.toLocaleString('fr-FR')} vues`
    : '';
  $('#duration').textContent = info.isLive ? 'EN DIRECT' : fmtDuration(info.duration);
  const thumb = $('#thumb');
  if (info.thumbnail) { thumb.src = info.thumbnail; thumb.alt = info.title || ''; }

  renderKinds();
  renderQualities();
  card.hidden = false;
  card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function chip(label, pressed, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'chip';
  b.textContent = label;
  b.setAttribute('aria-pressed', String(pressed));
  b.addEventListener('click', onClick);
  return b;
}

function renderKinds() {
  kindsBox.replaceChildren(
    chip('MP4 (vidéo)', kind === 'mp4', () => { kind = 'mp4'; renderKinds(); renderQualities(); }),
    chip('MP3 (audio)', kind === 'mp3', () => { kind = 'mp3'; renderKinds(); renderQualities(); }),
  );
}

function renderQualities() {
  qualityGroup.hidden = kind === 'mp3';
  if (kind === 'mp3') return;

  const available = (info.heights || []).filter((h) => h >= 360);
  const choices = available.length
    ? available.slice(0, 6).map((h) => ({ value: String(h), label: `${h}p` }))
    : [{ value: '1080', label: '1080p' }, { value: '720', label: '720p' }, { value: '480', label: '480p' }];

  const supported = ['2160', '1440', '1080', '720', '480', '360'];
  const list = choices.filter((c) => supported.includes(c.value));
  list.push({ value: 'best', label: 'Meilleure dispo' });

  if (!list.some((c) => c.value === quality)) quality = list[0].value;

  qualitiesBox.replaceChildren(
    ...list.map((c) => chip(c.label, quality === c.value, () => { quality = c.value; renderQualities(); })),
  );
}

/* ------------------------------------------------------------------ étape 2 */

startBtn.addEventListener('click', async () => {
  if (!info) return;
  startBtn.disabled = true;
  try {
    const job = await api('/api/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: info.url, kind, quality, title: info.title }),
    });
    trackJob(job, `${info.title} · ${kind === 'mp3' ? 'MP3' : quality === 'best' ? 'MP4' : quality + 'p'}`);
  } catch (err) {
    showError(err.message);
  } finally {
    startBtn.disabled = false;
  }
});

function trackJob(job, label) {
  const node = document.importNode($('#job-tpl').content, true).firstElementChild;
  const els = {
    title: node.querySelector('.job-title'),
    fill: node.querySelector('.bar-fill'),
    stage: node.querySelector('.job-stage'),
    stats: node.querySelector('.job-stats'),
    save: node.querySelector('.job-save'),
    error: node.querySelector('.job-error'),
    close: node.querySelector('.job-close'),
  };
  els.title.textContent = label;
  els.stage.textContent = 'En file d’attente…';
  jobsBox.prepend(node);

  let stopped = false;
  els.close.addEventListener('click', () => {
    stopped = true;
    fetch(`/api/jobs/${job.id}`, { method: 'DELETE' }).catch(() => {});
    node.remove();
  });

  const paint = (s) => {
    els.fill.style.width = `${s.percent}%`;
    els.stage.textContent = s.stage || '';
    const bits = [];
    if (s.state === 'running' && s.speed) bits.push(`${fmtBytes(s.speed)}/s`);
    if (s.state === 'running' && s.eta != null) bits.push(`≈ ${fmtEta(s.eta)}`);
    if (s.state !== 'done' && s.percent) bits.push(`${s.percent}%`);
    if (s.state === 'done' && s.size) bits.push(fmtBytes(s.size));
    els.stats.textContent = bits.join(' · ');
  };

  const poll = async () => {
    if (stopped) return;
    try {
      const s = await api(`/api/jobs/${job.id}`);
      paint(s);
      if (s.state === 'done') {
        node.classList.add('is-done');
        els.save.href = `/api/jobs/${job.id}/file`;
        els.save.textContent = `Enregistrer « ${s.file} »`;
        els.save.hidden = false;
        return;
      }
      if (s.state === 'error') {
        node.classList.add('is-error');
        els.stage.textContent = 'Échec';
        els.error.textContent = s.error || 'Erreur inconnue.';
        els.error.hidden = false;
        return;
      }
      setTimeout(poll, 600);
    } catch (err) {
      node.classList.add('is-error');
      els.error.textContent = err.message;
      els.error.hidden = false;
    }
  };

  poll();
}

/* ------------------------------------------------------- petit confort UX  */

urlInput.addEventListener('paste', () => {
  setTimeout(() => { if (urlInput.value.trim()) form.requestSubmit(); }, 30);
});
