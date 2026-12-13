#!/usr/bin/env node
/**
 * YT → MP4 — petit serveur local (zéro dépendance) au-dessus de yt-dlp.
 * Usage : node server.js   puis  http://localhost:8080
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const DL_DIR = path.join(__dirname, 'downloads');
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '127.0.0.1';
const YTDLP = process.env.YTDLP || 'yt-dlp';
const MAX_CONCURRENT = 3;
const JOB_TTL_MS = 60 * 60 * 1000; // 1 h

await fsp.mkdir(DL_DIR, { recursive: true });

/* ------------------------------------------------------------------ utils */

const ALLOWED_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtu.be', 'www.youtu.be', 'youtube-nocookie.com', 'www.youtube-nocookie.com',
]);

function normalizeUrl(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch { throw new Error('URL invalide.'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('URL invalide.');
  if (!ALLOWED_HOSTS.has(u.hostname)) throw new Error('Seules les URL YouTube sont acceptées.');
  return u.toString();
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.opus': 'audio/ogg',
};

function sendJson(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(data) });
  res.end(data);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('Requête trop volumineuse.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/* ------------------------------------------------------------- yt-dlp info */

function ytdlpJson(url) {
  return new Promise((resolve, reject) => {
    execFile(YTDLP, [
      '--dump-single-json', '--no-playlist', '--no-warnings',
      '--no-progress', '--socket-timeout', '20', url,
    ], { maxBuffer: 64 * 1024 * 1024, timeout: 90_000 }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === 'ENOENT') return reject(new Error("yt-dlp est introuvable. Installe-le : pip install -U yt-dlp"));
        return reject(new Error(cleanStderr(stderr) || "Impossible de lire cette vidéo."));
      }
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error('Réponse yt-dlp illisible.')); }
    });
  });
}

function cleanStderr(s = '') {
  const line = String(s).split('\n').map((l) => l.trim())
    .filter((l) => l && !l.startsWith('WARNING'))
    .map((l) => l.replace(/^ERROR:\s*/, '').replace(/^\[[^\]]+\]\s*[\w-]+:\s*/, ''))
    .pop();
  return line ? line.slice(0, 300) : '';
}

/* --------------------------------------------------------------- les jobs  */

/** @type {Map<string, any>} */
const jobs = new Map();
let running = 0;
const queue = [];

const FORMATS = {
  '2160': 'bestvideo[height<=2160]+bestaudio/best[height<=2160]',
  '1440': 'bestvideo[height<=1440]+bestaudio/best[height<=1440]',
  '1080': 'bestvideo[height<=1080]+bestaudio/best[height<=1080]',
  '720':  'bestvideo[height<=720]+bestaudio/best[height<=720]',
  '480':  'bestvideo[height<=480]+bestaudio/best[height<=480]',
  '360':  'bestvideo[height<=360]+bestaudio/best[height<=360]',
  'best': 'bestvideo+bestaudio/best',
};

function buildArgs(job) {
  const out = path.join(job.dir, '%(title).180B.%(ext)s');
  const common = [
    '--no-playlist', '--no-warnings', '--newline', '--no-color',
    '--socket-timeout', '20', '--retries', '3',
    '--progress-template', 'download:#P %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s',
    '-o', out,
  ];
  if (job.kind === 'mp3') {
    return [...common, '-f', 'bestaudio/best', '-x', '--audio-format', 'mp3', '--audio-quality', '0', job.url];
  }
  return [...common, '-f', FORMATS[job.quality] ?? FORMATS.best, '--merge-output-format', 'mp4', job.url];
}

function createJob({ url, kind, quality, title }) {
  const id = crypto.randomUUID();
  const job = {
    id, url, kind, quality, title: title || 'video',
    state: 'queued', percent: 0, speed: null, eta: null, stage: 'En file d’attente',
    error: null, file: null, size: null, createdAt: Date.now(),
    dir: path.join(DL_DIR, id), proc: null,
  };
  jobs.set(id, job);
  queue.push(id);
  pump();
  return job;
}

function pump() {
  while (running < MAX_CONCURRENT && queue.length) {
    const job = jobs.get(queue.shift());
    if (job && job.state === 'queued') startJob(job);
  }
}

async function startJob(job) {
  running++;
  job.state = 'running';
  job.stage = 'Préparation…';
  try { await fsp.mkdir(job.dir, { recursive: true }); } catch {}

  const proc = spawn(YTDLP, buildArgs(job), { stdio: ['ignore', 'pipe', 'pipe'] });
  job.proc = proc;
  let stderrTail = '';

  const onLine = (line) => {
    if (line.startsWith('#P ')) {
      const [, dl, total, est, speed, eta] = line.split(' ');
      const totalBytes = num(total) ?? num(est);
      const done = num(dl);
      if (totalBytes && done != null) job.percent = Math.min(99, Math.round((done / totalBytes) * 100));
      job.speed = num(speed);
      job.eta = num(eta);
      if (job.stage === 'Préparation…' || job.stage === 'En file d’attente') job.stage = 'Téléchargement…';
      return;
    }
    if (/^\[download\]\s+Destination/.test(line)) job.stage = 'Téléchargement…';
    else if (/^\[Merger\]/.test(line)) { job.stage = 'Fusion vidéo + audio…'; job.percent = 99; }
    else if (/^\[ExtractAudio\]/.test(line)) { job.stage = 'Extraction audio…'; job.percent = 99; }
    else if (/^\[(FixupM4a|VideoConvertor|Metadata)\]/.test(line)) job.stage = 'Finalisation…';
  };

  lines(proc.stdout, onLine);
  lines(proc.stderr, (l) => { stderrTail = (stderrTail + '\n' + l).slice(-2000); });

  proc.on('error', (err) => {
    job.state = 'error';
    job.error = err.code === 'ENOENT'
      ? "yt-dlp est introuvable sur ce serveur. Installe-le : pip install -U yt-dlp"
      : err.message;
    finish(job);
  });

  proc.on('close', async (code) => {
    if (job.state === 'canceled') return finish(job);
    if (code !== 0) {
      job.state = 'error';
      job.error = cleanStderr(stderrTail) || `yt-dlp s’est arrêté (code ${code}).`;
      return finish(job);
    }
    try {
      const found = (await fsp.readdir(job.dir)).filter((f) => !f.endsWith('.part'));
      if (!found.length) throw new Error('Aucun fichier produit.');
      found.sort();
      job.file = found[0];
      job.size = (await fsp.stat(path.join(job.dir, job.file))).size;
      job.state = 'done';
      job.percent = 100;
      job.stage = 'Terminé';
    } catch (e) {
      job.state = 'error';
      job.error = e.message;
    }
    finish(job);
  });
}

function finish(job) {
  job.proc = null;
  running = Math.max(0, running - 1);
  pump();
}

function num(v) {
  if (v == null || v === 'NA' || v === 'None' || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function lines(stream, cb) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.search(/[\r\n]/)) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) cb(line);
    }
  });
  stream.on('end', () => { if (buf.trim()) cb(buf.trim()); });
}

function publicJob(job) {
  return {
    id: job.id, state: job.state, percent: job.percent, stage: job.stage,
    speed: job.speed, eta: job.eta, error: job.error,
    file: job.file, size: job.size, kind: job.kind, quality: job.quality,
  };
}

async function removeJob(id) {
  const job = jobs.get(id);
  if (!job) return;
  if (job.proc) { job.state = 'canceled'; try { job.proc.kill('SIGTERM'); } catch {} }
  jobs.delete(id);
  try { await fsp.rm(job.dir, { recursive: true, force: true }); } catch {}
}

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs) if (now - job.createdAt > JOB_TTL_MS) removeJob(id);
}, 5 * 60 * 1000).unref();

/* ------------------------------------------------------------------ static */

async function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== path.join(PUBLIC_DIR, 'index.html')) {
    return sendJson(res, 403, { error: 'Interdit' });
  }
  try {
    const st = await fsp.stat(file);
    if (!st.isFile()) throw new Error('not a file');
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'content-length': st.size,
      'cache-control': 'no-cache',
    });
    fs.createReadStream(file).pipe(res);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('404');
  }
}

/* -------------------------------------------------------------------- API  */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  try {
    if (req.method === 'POST' && p === '/api/info') {
      const { url: raw } = JSON.parse((await readBody(req)) || '{}');
      const target = normalizeUrl(raw);
      const info = await ytdlpJson(target);
      const heights = [...new Set((info.formats || [])
        .filter((f) => f.vcodec && f.vcodec !== 'none' && f.height)
        .map((f) => f.height))].sort((a, b) => b - a);
      return sendJson(res, 200, {
        url: target,
        id: info.id,
        title: info.title,
        uploader: info.uploader || info.channel || null,
        duration: info.duration ?? null,
        thumbnail: info.thumbnail || null,
        viewCount: info.view_count ?? null,
        isLive: !!info.is_live,
        heights,
      });
    }

    if (req.method === 'POST' && p === '/api/jobs') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const target = normalizeUrl(body.url);
      const kind = body.kind === 'mp3' ? 'mp3' : 'mp4';
      const quality = Object.hasOwn(FORMATS, String(body.quality)) ? String(body.quality) : 'best';
      if (jobs.size > 60) return sendJson(res, 429, { error: 'Trop de téléchargements en cours.' });
      const job = createJob({ url: target, kind, quality, title: body.title });
      return sendJson(res, 201, publicJob(job));
    }

    const jobMatch = p.match(/^\/api\/jobs\/([0-9a-f-]{36})(\/file)?$/);
    if (jobMatch) {
      const job = jobs.get(jobMatch[1]);
      if (!job) return sendJson(res, 404, { error: 'Téléchargement introuvable ou expiré.' });

      if (req.method === 'DELETE') { await removeJob(job.id); return sendJson(res, 200, { ok: true }); }
      if (req.method === 'GET' && !jobMatch[2]) return sendJson(res, 200, publicJob(job));

      if (req.method === 'GET' && jobMatch[2]) {
        if (job.state !== 'done' || !job.file) return sendJson(res, 409, { error: 'Fichier pas encore prêt.' });
        const file = path.join(job.dir, job.file);
        const st = await fsp.stat(file);
        res.writeHead(200, {
          'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
          'content-length': st.size,
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(job.file)}`,
        });
        return fs.createReadStream(file).pipe(res);
      }
    }

    if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'Route inconnue.' });
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Méthode non autorisée.' });
    return serveStatic(req, res, p);
  } catch (err) {
    return sendJson(res, 400, { error: err.message || 'Erreur inattendue.' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`▶  YT → MP4 : http://${HOST}:${PORT}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    for (const id of [...jobs.keys()]) await removeJob(id);
    process.exit(0);
  });
}
