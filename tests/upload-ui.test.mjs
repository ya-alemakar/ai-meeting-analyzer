import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
function interfaceFor(reply) {
  const nodes = new Map();
  function node() {
    return { disabled: false, hidden: true, value: '', files: [], dataset: {}, style: {},
      classList: { add() {}, remove() {}, toggle() {} }, handlers: {},
      addEventListener(name, handler) { this.handlers[name] = handler; },
      append() {}, replaceChildren() {}, setAttribute() {}, querySelectorAll() { return []; }, contains() { return false; },
      content: { cloneNode() { return node(); } }, click() {} };
  }
  const document = node();
  document.querySelector = selector => {
    if (!nodes.has(selector)) nodes.set(selector, node());
    return nodes.get(selector);
  };
  document.createElement = node;
  const calls = [];
  const fetch = async (url, options) => {
    if (options?.method === 'POST') { calls.push({ url, options }); return reply(options); }
    // История и конфигурация намеренно ещё не ответили: загрузка должна работать и в этом случае.
    return new Promise(() => {});
  };
  vm.runInNewContext(source, { document, location: { search: '', href: 'https://example.com' },
    window: {}, URL, URLSearchParams, Intl, fetch, AbortSignal, setTimeout, clearTimeout, crypto });
  return { document, nodes, calls };
}
async function settled(ui) {
  for (let i = 0; i < 30 && ui.nodes.get('#choose').disabled; i++) await new Promise(setImmediate);
  assert.equal(ui.nodes.get('#choose').disabled, false);
  assert.equal(ui.nodes.get('#video').disabled, false);
}

test('MP3 из окна выбора отправляется, ошибка видна и выбор снова доступен', async () => {
  const ui = interfaceFor(() => Response.json({ error: 'Проверочная ошибка' }, { status: 400 }));
  const file = { name: 'Совещание.MP3', size: 100 };
  ui.nodes.get('#video').files = [file];
  ui.nodes.get('#video').handlers.change();
  await settled(ui);
  assert.equal(ui.calls[0].options.body, file);
  assert.equal(ui.nodes.get('#upload-status').textContent, 'Проверочная ошибка');
});
test('MP3 можно перетащить на страницу; 5 МБ разбиваются на части до ответа конфигурации', async () => {
  const ui = interfaceFor(() => new Response('Payload too large', { status: 413 }));
  let prevented = false;
  const file = { name: 'audio.mp3', size: 5_000_000, slice: (start, end) => ({ start, end }) };
  ui.document.handlers.drop({ preventDefault() { prevented = true; }, dataTransfer: { types: ['Files'], files: [file] } });
  await settled(ui);
  assert.equal(prevented, true);
  assert.match(ui.calls[0].url, /part=0/);
  assert.equal(ui.calls[0].options.body.end, 4_000_000);
  assert.match(ui.nodes.get('#upload-status').textContent, /слишком большой/);
});
test('После сетевого тайм-аута выбор файла разблокируется', async () => {
  const ui = interfaceFor(() => { throw new DOMException('Timeout', 'TimeoutError'); });
  ui.nodes.get('#video').files = [{ name: 'audio.mp3', size: 100 }];
  ui.nodes.get('#video').handlers.change();
  await settled(ui);
  assert.match(ui.nodes.get('#upload-status').textContent, /не ответил за минуту/);
});
