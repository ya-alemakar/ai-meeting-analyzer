import { test } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { publicLookup, validatePublicUrl, downloadAgent } from '../public-download.mjs';

test('Публичные HTTP/HTTPS разрешены, внутренние адреса и варианты их записи запрещены', () => {
  for (const url of ['http://media.example.org/a.mp3', 'https://media.example.org/a.mp4',
    'https://8.8.8.8/a.webm', 'https://[2606:4700:4700::1111]/a.mp3']) {
    assert.ok(validatePublicUrl(url));
  }
  for (const host of ['127.0.0.1', '2130706433', '0x7f000001', '10.0.0.1', '172.16.0.1',
    '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
    '[::1]', '[fc00::1]', '[fe80::1]', '[::ffff:127.0.0.1]', '[2001:db8::1]',
    '[64:ff9b::a00:1]', 'localhost.', 'metadata.internal']) {
    assert.throws(() => validatePublicUrl('http://' + host + '/file.mp3'), /внутренний|служебный/);
  }
});

test('В соединение передаются только проверенные DNS-адреса', async t => {
  const addresses = [{ address: '93.184.216.34', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }];
  const stub = t.mock.method(dns, 'lookup', async () => addresses);
  const received = await new Promise((resolve, reject) => {
    publicLookup('media.example.org', { all: true }, (error, result) => error ? reject(error) : resolve(result));
  });
  assert.deepEqual(received, addresses);
  assert.equal(stub.mock.callCount(), 1);
  t.mock.restoreAll();
});

test('DNS со смешанными публичными и внутренними адресами отклоняется', async t => {
  t.mock.method(dns, 'lookup', async () => [
    { address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 },
  ]);
  await assert.rejects(() => new Promise((resolve, reject) => {
    publicLookup('media.example.org', {}, error => error ? reject(error) : resolve());
  }), /внутренний/);
  t.mock.restoreAll();
});

test('HTTP-клиент отклоняет подмену DNS до соединения с внутренним сервером', async t => {
  t.mock.method(dns, 'lookup', async () => [{ address: '127.0.0.1', family: 4 }]);
  await assert.rejects(() => fetch('http://unsafe.example.org/test.mp3', {
    dispatcher: downloadAgent, signal: AbortSignal.timeout(3000),
  }), error => /внутренний/.test(error.cause?.message || ''));
  t.mock.restoreAll();
});
