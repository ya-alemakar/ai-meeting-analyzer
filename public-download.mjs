import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { Agent } from 'undici';
import { VideoError } from './process-video.mjs';

function publicAddress(value) {
  try {
    const address = ipaddr.process(value);
    return address.range() === 'unicast' &&
      (address.kind() === 'ipv4' || address.match(ipaddr.parseCIDR('2000::/3')));
  } catch {
    return false;
  }
}

export function validatePublicUrl(value) {
  let url;
  try {
    if (typeof value !== 'string' || value.length > 8192) throw new Error('Invalid URL');
    url = new URL(value);
  } catch {
    throw new VideoError('Введите полную ссылку HTTP или HTTPS на медиафайл.');
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) {
    throw new VideoError('Используйте ссылку HTTP или HTTPS со стандартным портом и без логина и пароля в адресе.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host || host === 'localhost' || /\.(localhost|local|internal|home\.arpa)$/.test(host) ||
      (isIP(host) && !publicAddress(host))) {
    throw new VideoError('Ссылка ведёт на внутренний или служебный адрес. Укажите публичную ссылку на файл.');
  }
  url.hash = '';
  return url;
}

// Проверенные DNS-адреса передаются прямо в TCP-соединение.
// Повторного разрешения имени после проверки нет.
export function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { all: true, family: options.family || 0, verbatim: true }).then(addresses => {
    if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) {
      throw new VideoError('Сайт разрешается во внутренний или служебный адрес. Укажите публичную ссылку на файл.');
    }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  }).catch(callback);
}

export const downloadAgent = new Agent({ connect: { lookup: publicLookup } });
