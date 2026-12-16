import { VideoError } from './process-video.mjs';
import { downloadAgent, validatePublicUrl } from './public-download.mjs';

const yandexShare = host => ['disk.yandex.ru', 'disk.yandex.com', 'disk.360.yandex.ru', 'yadi.sk'].includes(host);
export function validateCloudUrl(value) {
  const url = validatePublicUrl(value);
  if (url.hostname === 'dropbox.com' || url.hostname === 'www.dropbox.com') {
    url.searchParams.delete('raw');
    url.searchParams.set('dl', '1');
  }
  return url;
}

function decodedName(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function downloadedName(response, url, providerName, originalName) {
  const disposition = response.headers.get('content-disposition') || '';
  const encoded = disposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/i)?.[1];
  const plain = disposition.match(/filename\s*=\s*"([^"]+)"/i)?.[1] ||
    disposition.match(/filename\s*=\s*([^;]+)/i)?.[1];
  const names = [providerName, decodedName(encoded || plain || ''),
    decodedName(url.pathname.split('/').pop() || ''), originalName];
  let name = names.find(value => typeof value === 'string' && /\.(mp3|mp4|webm)$/i.test(value.trim()));
  if (!name) {
    const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const extension = {
      'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/x-mp3': 'mp3',
      'video/mp4': 'mp4', 'application/mp4': 'mp4', 'video/webm': 'webm',
    }[mime];
    if (extension) name = `Запись.${extension}`;
  }
  if (!name) throw new VideoError('Нужна прямая ссылка на MP3, MP4 или WebM. Сервер не сообщил формат файла.');
  name = name.trim().replace(/[\\/\x00-\x1f]/g, '_').slice(-255);
  return { name, extension: name.match(/\.(mp3|mp4|webm)$/i)[0].toLowerCase() };
}

export async function downloadCloudVideo(link, maxBytes) {
  const original = validateCloudUrl(link);
  let url = original;
  const originalName = decodedName(original.pathname.split('/').pop() || '');
  let providerName;
  const signal = AbortSignal.timeout(45_000);
  try {
    if (yandexShare(original.hostname)) {
      const endpoint = new URL('https://cloud-api.yandex.net/v1/disk/public/resources');
      endpoint.searchParams.set('public_key', original.href);
      endpoint.searchParams.set('fields', 'name,type,size');
      const metadataResponse = await fetch(endpoint, { signal, redirect: 'error', dispatcher: downloadAgent });
      if (!metadataResponse.ok) throw new VideoError('Яндекс.Диск не разрешает открыть файл. Проверьте ссылку и общий доступ.');
      const metadata = await metadataResponse.json();
      if (metadata.type !== 'file') throw new VideoError('Ссылка Яндекс.Диска ведёт на папку. Укажите ссылку на отдельную запись.');
      if (metadata.size > maxBytes) throw new VideoError('Размер записи превышает 10 МБ.');
      providerName = metadata.name;
      endpoint.pathname += '/download';
      endpoint.searchParams.delete('fields');
      const downloadResponse = await fetch(endpoint, { signal, redirect: 'error', dispatcher: downloadAgent });
      if (!downloadResponse.ok) throw new VideoError('Яндекс.Диск запретил скачивание. Проверьте доступ и лимит скачиваний.');
      const download = await downloadResponse.json();
      if (typeof download.href !== 'string') throw new VideoError('Яндекс.Диск не выдал ссылку на скачивание.');
      url = validatePublicUrl(download.href);
    }
    for (let hop = 0; hop < 6; hop++) {
      const response = await fetch(url, { redirect: 'manual', signal, dispatcher: downloadAgent });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location) throw new VideoError('Сайт вернул некорректное перенаправление.');
        url = validatePublicUrl(new URL(location, url).href);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new VideoError(response.status === 401 || response.status === 403 ?
          'Сайт запретил скачивание. Проверьте общий доступ и срок действия ссылки.' :
          `Файл недоступен (HTTP ${response.status}). Возможно, ссылка истекла или файл удалён.`);
      }
      if (!response.body) throw new VideoError('Сайт вернул пустой файл.');
      if (/text\/(html|xml)|application\/(json|xhtml\+xml)/i.test(response.headers.get('content-type') || '')) {
        await response.body?.cancel();
        throw new VideoError('Сайт вернул страницу вместо записи. Скопируйте прямую ссылку на скачивание медиафайла.');
      }
      let file;
      try { file = downloadedName(response, url, providerName, originalName); }
      catch (error) { await response.body?.cancel(); throw error; }
      if (Number(response.headers.get('content-length')) > maxBytes) {
        await response.body?.cancel();
        throw new VideoError(`Размер записи превышает ${Math.round(maxBytes / 1_000_000)} МБ.`);
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > maxBytes) throw new VideoError(`Размер записи превышает ${Math.round(maxBytes / 1_000_000)} МБ.`);
        chunks.push(chunk);
      }
      if (!size) throw new VideoError('Сайт вернул пустой файл.');
      return { bytes: Buffer.concat(chunks), ...file };
    }
    throw new VideoError('Сайт вернул слишком много перенаправлений.');
  } catch (error) {
    if (error instanceof VideoError) throw error;
    if (error.cause instanceof VideoError) throw error.cause;
    throw new VideoError('Не удалось скачать запись. Проверьте доступность ссылки. Ожидание ограничено 45 секундами.');
  }
}
