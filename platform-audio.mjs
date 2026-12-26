import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { readFile, stat, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { VideoError } from './process-video.mjs';
import { validatePublicUrl } from './public-download.mjs';

const run = promisify(execFile);
const python = join(import.meta.dirname, 'data', 'media-env',
  process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');

export function platformVideo(link) {
  const url = validatePublicUrl(link);
  const host = url.hostname.replace(/^(www|m)\./, '');
  let id;
  let site;
  if (['youtube.com', 'youtu.be', 'youtube-nocookie.com'].includes(host)) {
    site = 'YouTube';
    id = host === 'youtu.be' ? url.pathname.slice(1).replace(/\/$/, '') :
      url.pathname === '/watch' ? url.searchParams.get('v') :
      url.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]+)\/?$/)?.[1];
    if (!/^[\w-]{11}$/.test(id || '')) id = null;
  } else if (host === 'rutube.ru') {
    site = 'Rutube';
    id = url.pathname.match(/^\/(?:video|shorts|(?:play\/)?embed)\/([a-z0-9]{32})\/?$/i)?.[1];
  } else return null;
  if (!id || url.protocol !== 'https:') throw new VideoError('Вставьте HTTPS-ссылку на один ролик ' + site + '.');
  return { site, id, url: site === 'YouTube' ? 'https://www.youtube.com/watch?v=' + id : 'https://rutube.ru/video/' + id + '/' };
}

export async function platformAudio(video, dir, limit) {
  const { site, id, url } = video;
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8' };
  delete env.OPENAI_API_KEY;
  const rutube = site === 'Rutube';
  const cookies = join(dir, 'session.txt');
  const auth = [];
  if (!rutube && process.env.YOUTUBE_COOKIES_FILE && existsSync(process.env.YOUTUBE_COOKIES_FILE)) {
    const raw = await readFile(process.env.YOUTUBE_COOKIES_FILE, 'utf8').catch(() => '');
    const rows = raw.split(/\r?\n/).filter(line =>
      /^(?:#HttpOnly_)?\.?(?:[\w-]+\.)*youtube\.com\t/i.test(line) && line.split('\t').length === 7);
    if (!rows.length) throw new VideoError('Проверьте путь YOUTUBE_COOKIES_FILE и формат файла сеанса YouTube (Netscape).');
    await writeFile(cookies, '# Netscape HTTP Cookie File\n' + rows.join('\n') + '\n', { mode: 0o600 });
    auth.push('--cookies', cookies);
  }
  try {
    const { stdout } = await run(python, [
      '-I', '-m', 'yt_dlp', '--ignore-config', '--no-playlist', '--no-cache-dir',
      '--js-runtimes', 'node:' + process.execPath, '--no-progress', '--no-simulate',
      '--socket-timeout', '15', '--retries', '2', '--fragment-retries', '2',
      '--abort-on-unavailable-fragments', '--max-filesize', String(limit),
      '--match-filter', '!is_live & duration <= 600', '--no-part',
      ...auth, '-f', rutube ? 'worst[ext=mp4]/worst[ext=webm]/ba[ext=m4a]' : 'ba[ext=m4a]/ba[ext=webm]/ba[ext=mp3]/ba[ext=mp4]',
      '-o', 'audio.%(ext)s', '--print', 'after_move:%(.{title,ext})j', '--', url,
    ], { cwd: dir, env, windowsHide: true, timeout: 150000, maxBuffer: 1024 * 1024 });
    if (!stdout.trim()) throw new VideoError('Нужна завершённая запись до 10 минут и до 200 МБ с известной длительностью.');
    const { title, ext } = JSON.parse(stdout.trim());
    if (!['m4a', 'webm', 'mp3', 'mp4'].includes(ext)) throw new VideoError('Не удалось определить формат аудио.');
    let extension = '.' + ext;
    let path = join(dir, 'audio' + extension);
    const { size } = await stat(path);
    if (!size || size > limit) throw new VideoError('Нужна непустая аудиодорожка до 200 МБ.');
    if (rutube && ext !== 'm4a') {
      const source = path;
      extension = '.m4a';
      path = join(dir, 'track.m4a');
      try {
        await run('ffmpeg', ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file',
          '-i', source, '-map', '0:a:0', '-vn', '-map_metadata', '-1', '-t', '601',
          '-ac', '1', '-ar', '16000', '-c:a', 'aac', '-b:a', '64k', path],
          { cwd: dir, env, windowsHide: true, timeout: 30000 });
      } catch {
        throw new VideoError('Не удалось извлечь звук из видео Rutube. Проверьте звуковую дорожку и установку FFmpeg.');
      } finally {
        await rm(source, { force: true, maxRetries: 3 });
      }
    }
    const name = site + ' — ' + (title || id).replace(/[\\/\x00-\x1f]/g, ' ').slice(0, 220) + extension;
    return { name, extension, bytes: await readFile(path), path };
  } catch (error) {
    if (error instanceof VideoError) throw error;
    if ((error.code === 'ENOENT' && error.syscall !== 'stat') || /No module named yt_dlp/.test(error.stderr))
      throw new VideoError('Загрузчик аудио не установлен. См. раздел YouTube и Rutube в README.');
    if (error.killed) throw new VideoError('Скачивание заняло больше 150 секунд. Повторите попытку.');
    if (!rutube && /sign in|not a bot|cookies|login required/i.test(error.stderr))
      throw new VideoError(auth.length ? 'YouTube не принял сеанс. Обновите файл сеанса или загрузите запись с компьютера.' :
        'YouTube просит подтвердить вход. Сохраните файл сеанса в data/youtube.txt по инструкции в README и повторите импорт.');
    if (/requested format is not available/i.test(error.stderr))
      throw new VideoError(site + ' не предоставил отдельную аудиодорожку для этого ролика.');
    throw new VideoError('Не удалось получить аудио с ' + site + '. Проверьте подключение и доступ к ролику без входа в аккаунт.');
  } finally {
    if (auth.length) await rm(cookies, { force: true });
  }
}
