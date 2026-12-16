import { test } from 'node:test';
import assert from 'node:assert/strict';
import { downloadCloudVideo, validateCloudUrl } from '../cloud-import.mjs';

test('Яндекс.Диск получает имя и адрес скачивания через публичный API', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(new URL(url));
    if (requests.length === 1) return Response.json({ name: 'Встреча.webm', type: 'file', size: 3 });
    if (requests.length === 2) return Response.json({ href: 'https://downloader.disk.yandex.ru/disk/token' });
    if (requests.length === 3) return new Response(null, {
      status: 302, headers: { Location: 'https://s123.storage.yandex.net/file' },
    });
    return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'video/webm' } });
  });
  const file = await downloadCloudVideo('https://disk.yandex.ru/i/example', 10_000_000);
  assert.equal(file.name, 'Встреча.webm');
  assert.equal(file.extension, '.webm');
  assert.equal(file.bytes.length, 3);
  assert.equal(requests[0].origin, 'https://cloud-api.yandex.net');
  assert.equal(requests[0].searchParams.get('public_key'), 'https://disk.yandex.ru/i/example');
  assert.equal(requests[1].pathname, '/v1/disk/public/resources/download');
  assert.equal(requests[3].hostname, 's123.storage.yandex.net');
  t.mock.restoreAll();
});

test('Папка и превышение лимита отклоняются до скачивания', async t => {
  for (const metadata of [
    { name: 'folder', type: 'dir' },
    { name: 'large.mp4', type: 'file', size: 10_000_001 },
  ]) {
    const stub = t.mock.method(globalThis, 'fetch', async () => Response.json(metadata));
    await assert.rejects(() => downloadCloudVideo('https://yadi.sk/d/example', 10_000_000));
    assert.equal(stub.mock.callCount(), 1);
    t.mock.restoreAll();
  }
});

test('MP3 с Яндекс.Диска сохраняет имя и расширение аудиозаписи', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) return Response.json({ name: 'Совещание.MP3', type: 'file', size: 3 });
    if (calls === 2) return Response.json({ href: 'https://downloader.disk.yandex.ru/disk/token' });
    return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'audio/mpeg' } });
  });
  const file = await downloadCloudVideo('https://disk.yandex.ru/i/example', 10_000_000);
  assert.equal(file.name, 'Совещание.MP3');
  assert.equal(file.extension, '.mp3');
  t.mock.restoreAll();
});

test('Поток ограничен размером даже без Content-Length', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(11)));
  await assert.rejects(() => downloadCloudVideo('https://www.dropbox.com/s/id/test.mp4', 10), /Размер/);
  t.mock.restoreAll();
});

test('Внутренние адреса, подмена домена и небезопасные переходы запрещены', async t => {
  for (const url of [
    'file:///etc/passwd', 'https://127.0.0.1/a.mp4',
    'https://localhost/a.mp4', 'https://user:pass@disk.yandex.ru/i/test',
    'http://169.254.169.254/latest/meta-data', 'http://[::ffff:127.0.0.1]/a.mp3',
  ]) assert.throws(() => validateCloudUrl(url));
  t.mock.method(globalThis, 'fetch', async () => new Response(null, {
    status: 302, headers: { Location: 'https://127.0.0.1/private.mp4' },
  }));
  await assert.rejects(() => downloadCloudVideo('https://www.dropbox.com/s/id/test.mp4', 10));
  t.mock.restoreAll();
});

test('Прямая HTTP-ссылка и переход на другой публичный CDN', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) return new Response(null, { status: 302, headers: { Location: 'https://cdn.example.org/audio' } });
    return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'audio/mpeg' } });
  });
  const file = await downloadCloudVideo('http://media.example.com/meeting.mp3?download=1', 100);
  assert.equal(file.name, 'meeting.mp3');
  assert.equal(file.extension, '.mp3');
  assert.equal(calls, 2);
  t.mock.restoreAll();
});

test('Имя файла берётся из Content-Disposition, формат — из MIME при отсутствии расширения', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1]), {
    headers: { 'Content-Disposition': "attachment; filename*=UTF-8''%D0%97%D0%B0%D0%BF%D0%B8%D1%81%D1%8C.MP3" },
  }));
  assert.equal((await downloadCloudVideo('https://media.example.org/download?id=123', 100)).name, 'Запись.MP3');
  t.mock.restoreAll();
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1]), {
    headers: { 'Content-Type': 'video/mp4' },
  }));
  const video = await downloadCloudVideo('https://cdn.example.org/download/123', 100);
  assert.equal(video.name, 'Запись.mp4');
  assert.equal(video.extension, '.mp4');
  t.mock.restoreAll();
});

test('Страница сайта, пустой ответ и слишком большой Content-Length отклоняются', async t => {
  for (const response of [
    new Response('<html>Page</html>', { headers: { 'Content-Type': 'text/html' } }),
    new Response(null, { status: 204 }),
    new Response(new Uint8Array([1]), { headers: { 'Content-Length': '101' } }),
  ]) {
    t.mock.method(globalThis, 'fetch', async () => response);
    await assert.rejects(() => downloadCloudVideo('https://media.example.org/file.mp3', 100));
    t.mock.restoreAll();
  }
});

test('ZvukiPro: ссылка скачивания выбирает MP3 точного id среди нескольких плееров', async t => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(String(url));
    if (urls.length === 1) return new Response(null, { status: 302, headers: { Location: '/collection.html' } });
    if (urls.length === 2) return new Response(`
      <li data-url="https://zvukipro.com/uploads/files/first.mp3"></li>
      <a href="/index.php?do=download&amp;id=74576">Скачать</a>
      <li data-url="https://zvukipro.com/uploads/files/selected.mp3"></li>
      <a href="/index.php?do=download&amp;id=74578">Скачать</a>
      <li data-url="https://zvukipro.com/uploads/files/last.mp3"></li>
      <a href="/index.php?do=download&amp;id=74579">Скачать</a>
    `, { headers: { 'content-type': 'text/html; charset=UTF-8' } });
    return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/mpeg' } });
  });
  const file = await downloadCloudVideo('https://zvukipro.com/index.php?do=download&id=74578', 10_000_000);
  assert.equal(file.name, 'selected.mp3');
  assert.equal(urls[2], 'https://zvukipro.com/uploads/files/selected.mp3');
});

test('ZvukiPro: не подставляет чужой id, внешний сервер или внутренний адрес', async t => {
  for (const html of [
    '<li data-url="/uploads/files/other.mp3"></li><a href="/index.php?do=download&id=74577">Скачать</a><a href="/index.php?do=download&id=74578">Скачать</a>',
    '<li data-url="http://127.0.0.1/a.mp3"></li><a href="/index.php?do=download&id=74578">Скачать</a>',
    '<li data-url="https://example.com/a.mp3"></li><a href="/index.php?do=download&id=74578">Скачать</a>',
    'x'.repeat(1_000_001),
  ]) {
    const stub = t.mock.method(globalThis, 'fetch', async () => new Response(html, { headers: { 'content-type': 'text/html' } }));
    await assert.rejects(() => downloadCloudVideo('https://zvukipro.com/index.php?do=download&id=74578', 10_000_000));
    assert.equal(stub.mock.callCount(), 1);
    t.mock.restoreAll();
  }
});

test('Ссылка страницы VK объясняет отсутствие доступного аудиофайла', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) return new Response(null, { status: 302, headers: { Location: 'https://m.vk.ru/audio' } });
    return new Response('<html><title>VK</title>Войти</html>', { headers: { 'content-type': 'text/html' } });
  });
  await assert.rejects(() => downloadCloudVideo('https://vk.ru/audio1026212_456240091_07ca7339a5319ab55d', 10_000_000), /без входа в VK не удалось/);
  assert.equal(calls, 2);
});

test('Прямая ссылка на MP3 с домена VK остаётся доступна', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/mpeg' } }));
  assert.equal((await downloadCloudVideo('https://vk.ru/audio-test.mp3', 100)).extension, '.mp3');
});

test('M4A импортируется по имени файла и по MIME без расширения в ссылке', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'application/octet-stream' } }));
  const named = await downloadCloudVideo('https://example.com/meeting.M4A', 100);
  assert.equal(named.extension, '.m4a');
  assert.equal(named.name, 'meeting.M4A');
  t.mock.restoreAll();
  for (const type of ['audio/mp4', 'audio/x-m4a', 'audio/m4a']) {
    t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': type } }));
    assert.equal((await downloadCloudVideo('https://example.com/download?id=42', 100)).extension, '.m4a');
    t.mock.restoreAll();
  }
});
