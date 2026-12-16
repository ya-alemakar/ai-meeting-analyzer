import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processVideo } from '../process-video.mjs';

const run = promisify(execFile);

test('Реальные MP3, M4A и MP4 проходят общий обработчик, повреждённый MP3 отклоняется', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'meeting-media-test-'));
  const oldKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'test-key';
  t.after(async () => {
    if (oldKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = oldKey;
    await rm(temp, { recursive: true, force: true });
  });
  let transcriptions = 0;
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    if (url.endsWith('/audio/transcriptions')) {
      const audio = request.body.get('file');
      assert.equal(audio.type, 'audio/wav');
      assert.equal(Buffer.from(await audio.arrayBuffer()).toString('ascii', 0, 4), 'RIFF');
      transcriptions++;
      return Response.json({ text: 'Обсудили план.' });
    }
    assert.ok(url.endsWith('/responses'));
    return Response.json({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({
        transcriptRu: 'Обсудили план.', summary: [{ text: 'Обсудили план.', first: 1, last: 1 }],
        decisions: [], tasks: [], questions: [],
      }) }] }],
    });
  });

  const audio = join(temp, 'meeting.MP3');
  await run('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libmp3lame', audio], { windowsHide: true });
  const result = await processVideo(audio);
  assert.ok(result.duration > 0 && result.duration < 2);
  assert.equal(result.transcriptRu, 'Обсудили план.');
  assert.equal(result.notes.summary[0].quote, 'Обсудили план.');

  const video = join(temp, 'meeting.mp4');
  await run('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=size=32x32:rate=1:duration=1',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:v', 'libx264', '-c:a', 'aac', '-shortest', video,
  ], { windowsHide: true });
  assert.equal((await processVideo(video)).transcriptRu, 'Обсудили план.');
  assert.equal(transcriptions, 2);

  // M4A с AAC, ALAC и обложкой должен проходить как аудио без видеодорожки.
  for (const codec of ['aac', 'alac']) {
    const m4a = join(temp, `meeting-${codec}.M4A`);
    await run('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', codec, m4a], { windowsHide: true });
    assert.equal((await processVideo(m4a)).transcriptRu, 'Обсудили план.');
  }
  const cover = join(temp, 'cover.jpg');
  await run('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=size=32x32', '-frames:v', '1', cover], { windowsHide: true });
  const covered = join(temp, 'covered.m4a');
  await run('ffmpeg', ['-nostdin', '-v', 'error', '-i', join(temp, 'meeting-aac.M4A'), '-i', cover, '-map', '0:a', '-map', '1:v', '-c', 'copy', '-disposition:v', 'attached_pic', covered], { windowsHide: true });
  assert.equal((await processVideo(covered)).transcriptRu, 'Обсудили план.');
  assert.equal(transcriptions, 5);

  const broken = join(temp, 'broken.mp3');
  await writeFile(broken, 'This is not an MP3 file.');
  await assert.rejects(() => processVideo(broken), /Не удалось прочитать запись/);
  assert.equal(transcriptions, 5);
});
