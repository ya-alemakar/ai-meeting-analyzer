import { createServer } from 'node:http';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { MAX_VIDEO_BYTES, processVideo, VideoError } from './process-video.mjs';
import { downloadCloudVideo } from './cloud-import.mjs';
import { platformVideo, platformAudio } from './platform-audio.mjs';

const dataDir = process.env.MEETING_DATA_DIR || join(import.meta.dirname, 'data');
await mkdir(dataDir, { recursive: true });
const db = new DatabaseSync(join(dataDir, 'meetings.sqlite'));
db.exec(`
  CREATE TABLE IF NOT EXISTS meetings (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    status TEXT NOT NULL,
    result TEXT NOT NULL
  );
`);
if (!db.prepare('PRAGMA table_info(meetings)').all().some(column => column.name === 'content_hash')) {
  db.exec('ALTER TABLE meetings ADD COLUMN content_hash TEXT');
}
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS meetings_content_hash_unique ON meetings(content_hash) WHERE content_hash IS NOT NULL');
db.prepare("UPDATE meetings SET status = 'error', result = json_set(result, '$.error', ?) WHERE status = 'processing'")
  .run('Обработка прервалась при остановке сервера. Загрузите запись снова.');

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']],
]);
const list = db.prepare('SELECT id, name, created_at AS createdAt, status FROM meetings ORDER BY created_at DESC, rowid DESC');
const find = db.prepare('SELECT id, name, created_at AS createdAt, status, result FROM meetings WHERE id = ?');
const insert = db.prepare("INSERT INTO meetings (id, name, created_at, status, result) VALUES (?, ?, ?, 'processing', '{}')");
const findHash = db.prepare('SELECT id, name, created_at AS createdAt, status FROM meetings WHERE content_hash = ?');
const insertImported = db.prepare("INSERT INTO meetings (id, name, created_at, status, result, content_hash) VALUES (?, ?, ?, 'processing', '{}', ?)");
const retryImported = db.prepare("UPDATE meetings SET name = ?, created_at = ?, status = 'processing', result = '{}', content_hash = ? WHERE id = ?");
const update = db.prepare('UPDATE meetings SET status = ?, result = ? WHERE id = ?');
let activeUploads = 0;

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function receive(req, res) {
  let name;
  try {
    name = decodeURIComponent(req.headers['x-video-name'] ?? '').trim();
  } catch {
    return send(res, 400, { error: 'Не удалось прочитать имя файла.' });
  }
  const extension = name.match(/\.(mp3|m4a|mp4|webm)$/i)?.[0].toLowerCase();
  if (!extension || name.length > 255 || /[\\/\x00-\x1f]/.test(name)) {
    return send(res, 400, { error: 'Выберите файл в формате MP3, M4A, MP4 или WebM.' });
  }
  const length = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_VIDEO_BYTES) {
    return send(res, 413, { error: 'Выберите непустую запись размером до 200 МБ.' });
  }
  if (activeUploads >= 2) {
    return send(res, 429, { error: 'Сейчас обрабатываются две записи. Дождитесь завершения одной из них.' });
  }

  activeUploads++;
  let temp;
  let id;
  let partial = {};
  try {
    temp = await mkdtemp(join(tmpdir(), 'meeting-video-'));
    const videoPath = join(temp, `upload${extension}`);
    await pipeline(req, createWriteStream(videoPath));
    const createdAt = new Date().toISOString();
    const meetingId = randomUUID();
    insert.run(meetingId, name, createdAt);
    id = meetingId;
    send(res, 202, { id, name, createdAt, status: 'processing' });
    const result = await processVideo(videoPath, {
      onTranscript: value => {
        partial = value;
        update.run('processing', JSON.stringify(value), id);
      },
    });
    update.run('ready', JSON.stringify(result), id);
  } catch (error) {
    const message = error instanceof VideoError ? error.message : 'Не удалось обработать запись. Попробуйте загрузить её снова.';
    if (!(error instanceof VideoError)) console.error('Ошибка обработки:', error.code ?? error.name);
    if (id) update.run('error', JSON.stringify({ ...partial, error: message }), id);
    if (!res.headersSent && !res.destroyed) send(res, 500, { error: message });
  } finally {
    activeUploads--;
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}

async function receiveLink(req, res) {
  if (req.headers['x-cloud-import'] !== '1') return send(res, 400, { error: 'Некорректный запрос импорта.' });
  if (activeUploads >= 2) return send(res, 429, { error: 'Сейчас обрабатываются две записи. Дождитесь завершения одной из них.' });
  activeUploads++;
  let temp;
  let id;
  let partial = {};
  let responseSent = false;
  try {
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      if (length > 16_384) return send(res, 413, { error: 'Ссылка слишком длинная.' });
      chunks.push(chunk);
    }
    let payload;
    try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { return send(res, 400, { error: 'Введите HTTPS-ссылку на запись.' }); }
    if (typeof payload.url !== 'string') return send(res, 400, { error: 'Введите HTTPS-ссылку на запись.' });

    const video = platformVideo(payload.url);
    temp = await mkdtemp(join(tmpdir(), 'meeting-link-'));
    const file = video ? await platformAudio(video, temp, MAX_VIDEO_BYTES)
      : await downloadCloudVideo(payload.url, MAX_VIDEO_BYTES);
    const { bytes, name, extension } = file;
    const contentHash = createHash('sha256').update(bytes).digest('hex');
    const existing = findHash.get(contentHash);
    if (existing?.status === 'ready' || existing?.status === 'processing') {
      return send(res, 200, { ...existing, duplicate: true });
    }

    const createdAt = new Date().toISOString();
    const meetingId = existing?.id || randomUUID();
    if (existing) retryImported.run(name, createdAt, contentHash, meetingId);
    else {
      try { insertImported.run(meetingId, name, createdAt, contentHash); }
      catch (error) {
        if (!String(error.code || '').startsWith('ERR_SQLITE_CONSTRAINT')) throw error;
        const owner = findHash.get(contentHash);
        if (owner) return send(res, 200, { ...owner, duplicate: true });
        throw error;
      }
    }
    id = meetingId;
    const filePath = file.path || join(temp, `import${extension}`);
    if (!file.path) await writeFile(filePath, bytes);
    send(res, 202, { id, name, createdAt, status: 'processing' });
    responseSent = true;
    const result = await processVideo(filePath, {
      audioOnly: Boolean(video),
      onTranscript: value => {
        partial = value;
        update.run('processing', JSON.stringify(value), id);
      },
    });
    update.run('ready', JSON.stringify(result), id);
  } catch (error) {
    const message = error instanceof VideoError ? error.message : 'Не удалось импортировать запись по ссылке.';
    if (!(error instanceof VideoError)) console.error('Ошибка импорта ссылки:', error.code ?? error.name);
    if (id) update.run('error', JSON.stringify({ ...partial, error: message }), id);
    if (!responseSent && !res.headersSent && !res.destroyed) {
      send(res, 400, { error: `${message} Можно скачать запись и выбрать её через «Выбрать запись».` });
    }
  } finally {
    activeUploads--;
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}

const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'");
  try {
    const port = server.address().port;
    const host = String(req.headers.host || '').toLowerCase();
    const allowedHosts = new Set((process.env.ALLOWED_HOSTS || '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean));
    if (![ `127.0.0.1:${port}`, `localhost:${port}` ].includes(host) && !allowedHosts.has(host)) {
      return send(res, 403, { error: 'Откройте приложение через разрешённый адрес.' });
    }
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    if (req.method === 'GET' && assets.has(path)) {
      const [file, type] = assets.get(path);
      const body = await readFile(join(import.meta.dirname, 'public', file));
      res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
      return res.end(body);
    }
    if (path === '/api/meetings') {
      if (req.method === 'DELETE') {
        if (req.headers['x-clear-history'] !== '1') {
          return send(res, 400, { error: 'Подтвердите очистку истории в приложении.' });
        }
        const cleared = db.prepare('DELETE FROM meetings').run().changes;
        return send(res, 200, { cleared });
      }
      if (req.method === 'GET' && url.searchParams.has('config')) {
        return send(res, 200, { maxVideoBytes: MAX_VIDEO_BYTES, cloudImport: true, platformAudio: true, deleteMeeting: true });
      }
      if (req.method === 'GET') return send(res, 200, list.all());
      if (req.method === 'POST' && url.searchParams.has('import')) return await receiveLink(req, res);
      if (req.method === 'POST') return await receive(req, res);
    }
    const id = path.match(/^\/api\/meetings\/([a-f0-9-]{36})$/)?.[1];
    if (req.method === 'DELETE' && id) {
      if (req.headers['x-delete-meeting'] !== '1') {
        return send(res, 400, { error: 'Подтвердите удаление встречи в приложении.' });
      }
      const deleted = db.prepare("DELETE FROM meetings WHERE id = ? AND status <> 'processing'").run(id).changes;
      if (!deleted && find.get(id)) {
        return send(res, 409, { error: 'Дождитесь завершения обработки встречи и повторите удаление.' });
      }
      return send(res, 200, { deleted });
    }
    if (req.method === 'GET' && id) {
      const row = find.get(id);
      if (row) {
        const { result, ...meeting } = row;
        return send(res, 200, { ...meeting, ...JSON.parse(result) });
      }
    }
    send(res, 404, { error: 'Страница или встреча не найдена.' });
  } catch (error) {
    console.error('Ошибка сервера:', error.code ?? error.name);
    if (!res.headersSent && !res.destroyed) send(res, 500, { error: 'Внутренняя ошибка сервера.' });
  }
});

const port = Number(process.env.PORT || 3000);
server.listen(port, process.env.HOST || '0.0.0.0', () => {
  console.log(`AI анализатор аудио-видео файлов: http://127.0.0.1:${server.address().port}`);
});

