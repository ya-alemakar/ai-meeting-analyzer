const input = document.querySelector('#video');
const choose = document.querySelector('#choose');
const dropZone = document.querySelector('#drop-zone');
const feedback = document.querySelector('#upload-status');
const history = document.querySelector('#history');
const historyToggle = document.querySelector('#history-toggle');
const historyStatus = document.querySelector('#history-status');
const clearHistoryButton = document.querySelector('#clear-history');
const count = document.querySelector('#count');
const result = document.querySelector('#result');
const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
const statuses = { processing: 'Обрабатывается', ready: 'Готово', error: 'Ошибка' };
const sections = {
  date: ['Дата', ''],
  title: ['Название', 'Название не указано.'],
  introduction: ['Введение', 'Общий контекст не выделен в расшифровке.'],
  problem: ['Проблема', 'Проблемы и вопросы для обсуждения не выделены.'],
  summary: ['Конспект', 'Основные тезисы не выделены.'],
  conclusion: ['Заключение', 'Решения и договорённости не выделены.'],
};

let meetings = [];
let historyOpen = false;
let selectedId = new URLSearchParams(location.search).get('meeting');
let displayed = '';
let pollTimer;
let refreshId = 0;
let detailId = 0;
let maxVideoBytes = 10_000_000;
let limitLabel = '10 МБ';
let chunkBytes = 4_000_000;
let clearing = false;
let canDeleteMeeting = false;
const deletingMeetings = new Set();

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

for (const height of [6, 12, 8, 17, 25, 12, 29, 44, 27, 53, 68, 28, 50, 82, 108, 63, 94, 119, 72, 104, 62, 40, 70, 43, 30, 26, 38, 19, 12, 15, 7]) {
  const bar = element('i');
  bar.style.height = `${height}px`;
  document.querySelector('.wave').append(bar);
}

async function request(url, options) {
  const response = await fetch(url, { ...options, signal: options?.signal || AbortSignal.timeout(60_000) });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch {
    throw new Error(response.status === 413 ? 'Файл слишком большой для сервера. Обновите страницу и повторите загрузку файла до 10 МБ.' :
      `Сервер вернул неожиданный ответ (HTTP ${response.status}). Повторите загрузку.`);
  }
  if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status });
  return data;
}

function badge(status) {
  return element('span', `badge ${status}`, statuses[status]);
}

function updateSelection() {
  for (const row of history.querySelectorAll('.meeting-row')) {
    row.setAttribute('aria-current', String(row.dataset.id === selectedId));
  }
}

function renderHistory() {
  count.textContent = meetings.length;
  count.hidden = meetings.length === 0;
  historyStatus.textContent = 'Загруженные записи появятся здесь.';
  historyStatus.hidden = !historyOpen || meetings.length > 0;
  history.hidden = !historyOpen;
  clearHistoryButton.hidden = !historyOpen;
  historyToggle.setAttribute('aria-expanded', String(historyOpen));
  const focusedId = history.contains(document.activeElement) ? document.activeElement.dataset.id : null;
  const rows = meetings.map(meeting => {
    const item = element('li', 'meeting-history-item');
    const row = element('button', 'meeting-row');
    row.type = 'button';
    row.dataset.id = meeting.id;
    const meta = element('span', 'meeting-meta');
    const time = element('time', '', dateFormat.format(new Date(meeting.createdAt)));
    time.dateTime = meeting.createdAt;
    meta.append(time, badge(meeting.status));
    row.append(element('span', 'meeting-name', meeting.name), meta);
    row.addEventListener('click', () => select(meeting));
    item.append(row);
    if (canDeleteMeeting && meeting.status !== 'processing') {
      const remove = element('button', 'meeting-delete', '×');
      remove.type = 'button';
      remove.disabled = deletingMeetings.has(meeting.id);
      remove.title = 'Удалить встречу';
      remove.setAttribute('aria-label', 'Удалить встречу «' + meeting.name + '»');
      remove.addEventListener('click', () => void deleteMeeting(meeting, remove));
      item.append(remove);
    }
    return item;
  });
  history.replaceChildren(...rows);
  updateSelection();
  if (focusedId) [...history.querySelectorAll('button')].find(row => row.dataset.id === focusedId)?.focus();
}

async function deleteMeeting(meeting, button) {
  if (clearing || deletingMeetings.has(meeting.id) ||
      !window.confirm('Удалить встречу «' + meeting.name + '», её расшифровку и конспект?')) return;

  const status = document.querySelector('#clear-status');
  deletingMeetings.add(meeting.id);
  button.disabled = true;
  status.hidden = true;
  try {
    await request('/api/meetings/' + meeting.id, { method: 'DELETE', headers: { 'X-Delete-Meeting': '1' } });
    refreshId++;
    meetings = meetings.filter(item => item.id !== meeting.id);
    if (selectedId === meeting.id) {
      selectedId = null;
      displayed = '';
      detailId++;
      const url = new URL(location.href);
      url.searchParams.delete('meeting');
      window.history.replaceState(null, '', url);
      result.replaceChildren(document.querySelector('#empty-result').content.cloneNode(true));
    }
    renderHistory();
    if (document.activeElement === document.body) historyToggle.focus();
    void refresh();
  } catch (error) {
    status.textContent = error.message || 'Не удалось удалить встречу. Попробуйте снова.';
    status.classList.add('error');
    status.hidden = false;
  } finally {
    deletingMeetings.delete(meeting.id);
    if (button.isConnected) button.disabled = false;
    else if (meetings.some(item => item.id === meeting.id)) renderHistory();
  }
}

function transcript(label, text) {
  const details = element('details', 'transcript');
  details.append(element('summary', '', label), element('p', '', text));
  return details;
}

function reportText(meeting, content, format) {
  const lines = [];
  for (const [key, [label, empty]] of Object.entries(sections)) {
    lines.push(format === 'md' ? `## ${label}` : label.toUpperCase());
    const entries = content[key];
    lines.push(...(entries.length ? entries.map(item => `• ${item.text}`) : [empty]));
    lines.push('');
  }
  return lines.join('\n');
}

function pdfEscape(value) {
  return value.replace(/[\\()]/g, char => `\\${char}`);
}

function makePdf(pages) {
  const encoder = new TextEncoder();
  const chunks = [];
  let length = 0;
  const append = value => {
    const bytes = typeof value === 'string' ? encoder.encode(value) : value;
    chunks.push(bytes);
    length += bytes.length;
  };
  const offsets = [0];
  append('%PDF-1.4\n%âãÏÓ\n');
  const object = (id, body) => { offsets[id] = length; append(`${id} 0 obj\n${body}\nendobj\n`); };
  const pageIds = pages.map((_, index) => 4 + index * 3);
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, `<< /Type /Pages /Count ${pages.length} /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] >>`);
  object(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pages.forEach((jpeg, index) => {
    const pageId = pageIds[index];
    const imageId = pageId + 1;
    const contentId = pageId + 2;
    const imageBytes = new Uint8Array(jpeg);
    object(pageId, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /XObject << /Im${index} ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`);
    offsets[imageId] = length;
    append(`${imageId} 0 obj\n<< /Type /XObject /Subtype /Image /Width 1240 /Height 1754 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${imageBytes.length} >>\nstream\n`);
    append(imageBytes);
    append('\nendstream\nendobj\n');
    const commands = encoder.encode(`q\n595.28 0 0 841.89 0 0 cm\n/Im${index} Do\nQ`);
    offsets[contentId] = length;
    append(`${contentId} 0 obj\n<< /Length ${commands.length} >>\nstream\n`);
    append(commands);
    append('\nendstream\nendobj\n');
  });
  const xref = length;
  append(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (let id = 1; id < offsets.length; id++) append(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  append(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
  return new Blob(chunks, { type: 'application/pdf' });
}

function downloadPdf(meeting, content) {
  const canvas = document.createElement('canvas');
  canvas.width = 1240;
  canvas.height = 1754;
  const context = canvas.getContext('2d');
  const pages = [];
  const margin = 96;
  const lineHeight = 38;
  let y;
  function newPage() {
    if (y !== undefined) pages.push(canvas.toDataURL('image/jpeg', 0.88).split(',')[1]);
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#221b32';
    y = margin;
  }
  function drawWrapped(text, font, color = '#221b32') {
    context.font = font;
    context.fillStyle = color;
    const words = String(text).split(/\s+/);
    let line = '';
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (context.measureText(candidate).width > canvas.width - margin * 2 && line) {
        if (y > canvas.height - margin) newPage();
        context.fillText(line, margin, y);
        y += lineHeight;
        line = word;
      } else line = candidate;
    }
    if (line) {
      if (y > canvas.height - margin) newPage();
      context.fillText(line, margin, y);
      y += lineHeight;
    }
  }
  newPage();
  drawWrapped(meeting.name, 'bold 38px Arial');
  y += 14;
  for (const [key, [label, empty]] of Object.entries(sections)) {
    if (y > canvas.height - margin - 80) newPage();
    drawWrapped(label, 'bold 28px Arial', '#6241aa');
    for (const item of content[key].length ? content[key] : [{ text: empty }]) {
      drawWrapped(`• ${item.text}`, '24px Arial');
    }
    y += 18;
  }
  pages.push(canvas.toDataURL('image/jpeg', 0.88).split(',')[1]);
  const binaryPages = pages.map(value => Uint8Array.from(atob(value), char => char.charCodeAt(0)));
  const pdf = makePdf(binaryPages);
  const link = element('a');
  link.href = URL.createObjectURL(pdf);
  link.download = `${meeting.name.replace(/\.(mp3|m4a|mp4|webm)$/i, '')}.pdf`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function downloadReport(meeting, content, format) {
  if (format === 'pdf') {
    downloadPdf(meeting, content);
    return;
  }
  if (format === 'json') {
    const report = Object.fromEntries(
      Object.keys(sections).map(key => [key, content[key].map(item => item.text)])
    );
    const blob = new Blob([JSON.stringify(report, null, 2) + '\n'], {
      type: 'application/json;charset=utf-8',
    });
    const link = element('a');
    link.href = URL.createObjectURL(blob);
    link.download = `${meeting.name.replace(/\.(mp3|m4a|mp4|webm)$/i, '')}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    return;
  }
  const text = reportText(meeting, content, format);
  if (format === 'doc') {
    const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
    const sectionsHtml = Object.entries(sections).map(([key, [label, empty]]) => {
      const entries = content[key].length ? content[key].map(item => `<li>${escapeHtml(item.text)}</li>`).join('') : `<li>${escapeHtml(empty)}</li>`;
      return `<h2>${escapeHtml(label)}</h2><ul>${entries}</ul>`;
    }).join('');
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:Arial,sans-serif;color:#221b32}h1{font-size:22pt}h2{font-size:15pt;color:#6241aa;margin-top:18pt}li{margin:5pt 0;line-height:1.45}</style></head><body><h1>${escapeHtml(meeting.name)}</h1>${sectionsHtml}</body></html>`;
    const blob = new Blob([html], { type: 'application/msword;charset=utf-8' });
    const link = element('a');
    link.href = URL.createObjectURL(blob);
    link.download = `${meeting.name.replace(/\.(mp3|m4a|mp4|webm)$/i, '')}.doc`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    return;
  }
  const rtfText = [...text].map(char => {
    const code = char.codePointAt(0);
    if (char === '\\' || char === '{' || char === '}') return `\\${char}`;
    if (char === '\n') return '\\line ';
    if (code >= 32 && code <= 126) return char;
    const points = code > 0xffff ? [0xd800 + ((code - 0x10000) >> 10), 0xdc00 + ((code - 0x10000) & 0x3ff)] : [code];
    return points.map(point => `\\u${point > 32767 ? point - 65536 : point}?`).join('');
  }).join('');
  const rtf = `{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}\\f0\\fs22 ${rtfText}}`;
  const type = format === 'rtf' ? 'application/rtf' : 'text/plain;charset=utf-8';
  const blob = new Blob([format === 'rtf' ? rtf : text], { type });
  const link = element('a');
  link.href = URL.createObjectURL(blob);
  link.download = `${meeting.name.replace(/\.(mp3|m4a|mp4|webm)$/i, '')}.${format === 'md' ? 'md' : format === 'rtf' ? 'rtf' : 'txt'}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function renderMeeting(meeting) {
  const value = JSON.stringify(meeting);
  if (value === displayed) return;
  displayed = value;

  const top = element('div', 'result-top');
  top.append(badge(meeting.status));
  result.replaceChildren(top);

  if (meeting.status !== 'ready') {
    const message = element('p', `result-message ${meeting.status}`, meeting.error || (
      meeting.transcript ? 'Речь распознана. Готовим перевод и конспект.' : 'Извлекаем аудио и распознаём речь.'
    ));
    message.setAttribute('role', 'status');
    result.append(message);
  }

  const legacyNotes = meeting.notes || {};
  const content = {
    title: legacyNotes.title ? [{ text: legacyNotes.title }] : [{ text: meeting.name }],
    introduction: legacyNotes.introduction || [],
    problem: legacyNotes.problem || legacyNotes.questions || [],
    summary: legacyNotes.summary || [],
    conclusion: legacyNotes.conclusion || legacyNotes.decisions || [],
    date: [{ text: dateFormat.format(new Date(meeting.createdAt)) }],
  };
  if (legacyNotes.tasks?.length) {
    content.conclusion = [...content.conclusion, ...legacyNotes.tasks.map(item => ({
      ...item, text: `Договорённость: ${item.text}`,
    }))];
  }
  if (meeting.notes) {
    const notes = element('div', 'notes');
    let evidenceNumber = 0;
    for (const [key, [label, empty]] of Object.entries(sections)) {
      const section = element('section', `note-section note-${key}`);
      section.append(element('h3', '', label));
      const entries = content[key];
      if (!entries.length) {
        section.append(element('p', 'muted', empty));
      } else {
        const list = element('ul');
        for (const { text, quote } of entries) {
          const item = element('li');
          item.append(document.createTextNode(text));
          if (quote) {
            evidenceNumber++;
            const source = element('details', 'evidence');
            source.append(element('summary', '', `[${evidenceNumber}]`), element('blockquote', '', quote));
            item.append(' ', source);
          }
          list.append(item);
        }
        section.append(list);
      }
      notes.append(section);
    }
    result.append(notes);
  }

  if (meeting.transcriptRu && meeting.transcript && meeting.transcript !== meeting.transcriptRu) {
    const comparison = element('section', 'transcript-comparison');
    const details = element('details', 'transcript-details');
    const summary = element('summary', '', 'Расшифровка и перевод');
    details.append(summary);
    const columns = element('div', 'transcript-columns');
    if (meeting.transcriptSegments?.length) {
      const headings = element('div', 'transcript-row transcript-headings');
      headings.append(element('h4', '', 'Оригинал'), element('h4', '', 'Перевод на русский'));
      columns.append(headings);
      for (const segment of meeting.transcriptSegments) {
        const row = element('div', 'transcript-row');
        row.append(
          element('p', 'transcript-segment', segment.original),
          element('p', 'transcript-segment', segment.russian),
        );
        columns.append(row);
      }
    } else {
      const originalColumn = element('article', 'transcript-column');
      const russianColumn = element('article', 'transcript-column');
      originalColumn.append(element('h4', '', 'Оригинал'));
      russianColumn.append(element('h4', '', 'Перевод на русский'));
      originalColumn.append(element('p', 'transcript-segment', meeting.transcript));
      russianColumn.append(element('p', 'transcript-segment', meeting.transcriptRu));
      details.append(element('p', 'transcript-legacy-note', 'Эта запись обработана до появления построчной сверки. При повторной обработке перевод будет разбит на соответствующие фрагменты.'));
      columns.append(originalColumn, russianColumn);
    }
    details.append(columns);
    comparison.append(details);
    result.append(comparison);
  } else if (meeting.transcriptRu || meeting.transcript) {
    const label = 'Расшифровка оригинала';
    const details = transcript(label, meeting.transcriptRu || meeting.transcript);
    result.append(details);
  }
  if (meeting.notes && meeting.status === 'ready') {
    const exports = element('nav', 'export-actions');
    exports.setAttribute('aria-label', 'Скачать протокол');
    exports.append(element('p', 'export-label', 'Сохранить файл в формате:'));
    for (const [format, label] of [['txt', 'TXT'], ['rtf', 'RTF'], ['doc', 'DOC'], ['pdf', 'PDF'], ['md', 'MD'], ['json', 'JSON']]) {
      const button = element('button', 'export-button', label);
      button.type = 'button';
      button.addEventListener('click', () => downloadReport(meeting, content, format));
      exports.append(button);
    }
    result.append(exports);
  }
}

async function loadMeeting(id) {
  const requestId = ++detailId;
  try {
    const meeting = await request(`/api/meetings/${id}`);
    if (requestId === detailId && id === selectedId) renderMeeting(meeting);
  } catch {
    if (requestId === detailId && id === selectedId) {
      displayed = '';
      result.replaceChildren(element('p', 'result-message error', 'Не удалось открыть встречу.'));
    }
  }
}

function select(meeting) {
  selectedId = meeting.id;
  const url = new URL(location.href);
  url.searchParams.set('meeting', selectedId);
  window.history.replaceState(null, '', url);
  updateSelection();
  if (meeting.status === 'processing') renderMeeting(meeting);
  else {
    displayed = '';
    const loading = element('p', 'result-message', 'Открываем встречу…');
    loading.setAttribute('role', 'status');
    result.replaceChildren(loading);
  }
  void loadMeeting(meeting.id);
}

async function refresh() {
  if (clearing) return;
  clearTimeout(pollTimer);
  const requestId = ++refreshId;
  let retry = false;
  try {
    const items = await request('/api/meetings');
    if (requestId !== refreshId) return;
    const changed = JSON.stringify(meetings) !== JSON.stringify(items);
    meetings = items;
    if (changed || !historyStatus.hidden) renderHistory();
    const selected = meetings.find(meeting => meeting.id === selectedId);
    if (selected) {
      await loadMeeting(selected.id);
    } else {
      displayed = '';
      result.replaceChildren(document.querySelector('#empty-result').content.cloneNode(true));
    }
    retry = meetings.some(meeting => meeting.status === 'processing');
  } catch (error) {
    if (requestId !== refreshId) return;
    historyStatus.hidden = false;
    historyStatus.textContent = error.message || 'Связь с сервером потеряна. Повторяем запрос…';
    retry = true;
  }
  if (retry && requestId === refreshId) pollTimer = setTimeout(refresh, 1500);
}

function setFeedback(message = '', isError = false) {
  feedback.hidden = !message;
  feedback.textContent = message;
  feedback.classList.toggle('error', isError);
}

async function upload(file) {
  if (choose.disabled || clearing) return;
  if (!file) return setFeedback('Не удалось получить файл. Сохраните MP3 на компьютер и выберите его через кнопку.', true);
  if (!/\.(mp3|m4a|mp4|webm)$/i.test(file.name)) return setFeedback('Выберите запись MP3, M4A, MP4 или WebM.', true);
  if (!file.size || file.size > maxVideoBytes) return setFeedback(`Выберите непустой файл размером до ${limitLabel}.`, true);

  choose.disabled = true;
  input.disabled = true;
  setFeedback('Загружаем запись…');
  try {
    const headers = { 'Content-Type': 'application/octet-stream', 'X-Video-Name': encodeURIComponent(file.name) };
    let meeting;
    if (chunkBytes && file.size > chunkBytes) {
      const id = crypto.randomUUID();
      headers['X-Video-Size'] = String(file.size);
      const parts = Math.ceil(file.size / chunkBytes);
      for (let part = 0; part < parts; part++) {
        setFeedback(`Загружаем запись… Часть ${part + 1} из ${parts}.`);
        await request(`/api/meetings?upload=${id}&part=${part}`, {
          method: 'POST', headers, body: file.slice(part * chunkBytes, (part + 1) * chunkBytes),
        });
      }
      meeting = await request(`/api/meetings?upload=${id}`, { method: 'POST', headers });
    } else {
      meeting = await request('/api/meetings', {
      method: 'POST',
      headers,
      body: file,
    });
    }
    select(meeting);
    setFeedback('Файл загружен. Распознаём речь и готовим конспект…');
    await refresh();
  } catch (error) {
    setFeedback(error.name === 'TimeoutError' || error.name === 'AbortError' ? 'Сервер не ответил за минуту. Попробуйте загрузить файл ещё раз.' :
      error instanceof TypeError ? 'Связь с сервером прервалась. Проверьте интернет и повторите загрузку.' : error.message, true);
  } finally {
    choose.disabled = false;
    input.disabled = false;
  }
}

choose.addEventListener('click', () => input.click());
input.addEventListener('change', () => {
  const file = input.files[0];
  input.value = '';
  void upload(file);
});
for (const event of ['dragenter', 'dragover']) {
  dropZone.addEventListener(event, drag => {
    drag.preventDefault();
    drag.dataTransfer.dropEffect = choose.disabled ? 'none' : 'copy';
    dropZone.classList.add('dragging');
  });
}
dropZone.addEventListener('dragleave', drag => {
  if (!dropZone.contains(drag.relatedTarget)) dropZone.classList.remove('dragging');
});
dropZone.addEventListener('drop', drag => {
  drag.preventDefault();
  drag.stopPropagation();
  dropZone.classList.remove('dragging');
  if (drag.dataTransfer.files.length > 1) return setFeedback('Перетащите одну запись за раз.', true);
  void upload(drag.dataTransfer.files[0]);
});
// Перетаскивание в другую часть страницы также загружает файл вместо открытия его в браузере.
document.addEventListener('dragover', drag => {
  if ([...(drag.dataTransfer?.types || [])].includes('Files')) drag.preventDefault();
});
document.addEventListener('drop', drag => {
  if (![...(drag.dataTransfer?.types || [])].includes('Files')) return;
  drag.preventDefault();
  dropZone.classList.remove('dragging');
  if (drag.dataTransfer.files.length > 1) return setFeedback('Перетащите одну запись за раз.', true);
  void upload(drag.dataTransfer.files[0]);
});

historyToggle.addEventListener('click', () => {
  historyOpen = !historyOpen;
  historyToggle.setAttribute('aria-expanded', String(historyOpen));
  history.hidden = !historyOpen;
  clearHistoryButton.hidden = !historyOpen;
  historyStatus.hidden = !historyOpen || meetings.length > 0;
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void refresh();
});
result.append(document.querySelector('#empty-result').content.cloneNode(true));
void request('/api/meetings?config=1').then(config => {
  canDeleteMeeting = config.deleteMeeting === true;
  if (canDeleteMeeting) renderHistory();
  document.querySelector('#cloud-panel').hidden = !config.cloudImport;
  document.querySelector('#platform-hint').hidden = !config.platformAudio;
  if (Number.isInteger(config.maxVideoBytes) && config.maxVideoBytes > 0) {
    maxVideoBytes = config.maxVideoBytes;
    chunkBytes = config.chunkBytes;
    limitLabel = maxVideoBytes === 200 * 1024 * 1024 ? '200 МБ' : `${maxVideoBytes / 1_000_000} МБ`;
  }
}).catch(() => {});
void refresh();

document.querySelector('#cloud-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (clearing) return;
  const button = document.querySelector('#cloud-submit');
  const status = document.querySelector('#cloud-status');
  button.disabled = true;
  status.hidden = false;
  status.classList.remove('error');
  const url = document.querySelector('#cloud-url').value.trim();
  const platform = /^https:\/\/(?:(?:www|m)\.)?(?:youtube\.com|youtube-nocookie\.com|youtu\.be|rutube\.ru)\//i.test(url);
  status.textContent = platform && /rutube\.ru$/i.test(new URL(url).hostname)
    ? 'Загружаем видео Rutube и извлекаем звук…'
    : platform ? 'Ищем и скачиваем аудиодорожку…' : 'Проверяем ссылку и скачиваем файл…';
  try {
    const meeting = await request('/api/meetings?import=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cloud-Import': '1' },
      body: JSON.stringify({ url }),
      signal: AbortSignal.timeout(195_000),
    });
    status.textContent = meeting.duplicate ?
      'Эта запись уже есть в истории. Открываем её без повторного AI-анализа.' :
      'Запись получена. Транскрибация и AI-анализ запущены.';
    select(meeting);
    await refresh();
  } catch (error) {
    status.classList.add('error');
    status.textContent = error.message || 'Импорт не удался. Используйте обычную загрузку записи.';
  } finally {
    button.disabled = false;
  }
});

document.querySelector('#clear-history').addEventListener('click', async () => {
  if (choose.disabled || document.querySelector('#cloud-submit').disabled) {
    const status = document.querySelector('#clear-status');
    status.hidden = false;
    status.textContent = 'Дождитесь завершения загрузки файла или скачивания по ссылке.';
    return;
  }
  if (clearing || !window.confirm('Удалить все встречи, расшифровки и конспекты из общей истории? После этого записи можно обработать заново.')) return;
  clearing = true;
  const button = document.querySelector('#clear-history');
  const status = document.querySelector('#clear-status');
  const importer = document.querySelector('#cloud-submit');
  const uploadWasDisabled = choose.disabled;
  const importWasDisabled = importer.disabled;
  button.disabled = true;
  choose.disabled = true;
  input.disabled = true;
  importer.disabled = true;
  clearTimeout(pollTimer);
  refreshId++;
  detailId++;
  status.hidden = false;
  status.classList.remove('error');
  status.textContent = 'Очищаем историю…';
  try {
    await request('/api/meetings', { method: 'DELETE', headers: { 'X-Clear-History': '1' } });
    selectedId = null;
    displayed = '';
    meetings = [];
    const url = new URL(location.href);
    url.searchParams.delete('meeting');
    window.history.replaceState(null, '', url);
    history.replaceChildren();
    renderHistory();
    result.replaceChildren(document.querySelector('#empty-result').content.cloneNode(true));
    setFeedback();
    document.querySelector('#cloud-status').hidden = true;
    status.textContent = 'История очищена. Можно загрузить или импортировать запись заново.';
  } catch (error) {
    status.classList.add('error');
    status.textContent = error.message || 'Не удалось очистить историю. Попробуйте снова.';
  } finally {
    clearing = false;
    button.disabled = false;
    choose.disabled = uploadWasDisabled;
    input.disabled = uploadWasDisabled;
    importer.disabled = importWasDisabled;
    void refresh();
  }
});
