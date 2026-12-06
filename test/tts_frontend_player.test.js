'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  ROOT_DIR,
  loadFrontendHarness,
  createBilingualTtsHarness,
} = require('./helpers/tts_harness');

test('splitTtsChunks splits short, >1200-char, unpunctuated, and CJK paragraphs cleanly', async () => {
  const { sandbox } = loadFrontendHarness();
  await new Promise((r) => setTimeout(r, 20));
  const split = sandbox.__reader.tts.splitChunks;

  // 短句不拆分；极短首片段（如编号）与下一句合并以保证自然停顿
  assert.deepStrictEqual(Array.from(split('Hello world.')), ['Hello world.']);
  assert.deepStrictEqual(
    Array.from(split('Step 1. Click the start button to listen.')),
    ['Step 1. Click the start button to listen.']
  );

  // 长英文段落：首块 <= 200，所有块 <= 1000，不丢失文本
  const sents = [];
  for (let i = 1; i <= 18; i++) {
    sents.push('Sentence number ' + i + ' explains why streaming neural speech synthesis dramatically reduces wait time.');
  }
  const longPara = sents.join(' ');
  assert.ok(longPara.length > 1600);
  const chunks = split(longPara);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks[0].length <= 200, 'first chunk should be <= 200 chars, got ' + chunks[0].length);
  for (const c of chunks) {
    assert.ok(c.length > 0 && c.length <= 1000, 'chunk length must be <= 1000, got ' + c.length);
  }
  assert.ok(chunks.join(' ').includes('Sentence number 18'));

  // 无标点长英文
  const unpunctuatedEn = Array.from({ length: 240 }, (_, i) => 'word' + i).join(' ');
  assert.ok(unpunctuatedEn.length > 1400);
  const enNoPunctChunks = split(unpunctuatedEn);
  assert.ok(enNoPunctChunks[0].length <= 200);
  for (const c of enNoPunctChunks) assert.ok(c.length <= 1000);

  // 中文带标点与无标点超长文本
  const zhLong = '这是一个用于测试中文长段落自动分块的句子，保证第一块足够短且每块不超过上限。'.repeat(40);
  const zhChunks = split(zhLong);
  assert.ok(zhChunks[0].length <= 200);
  for (const c of zhChunks) assert.ok(c.length <= 1000);

  const zhNoPunct = '中文无标点长文本测试'.repeat(160);
  const zhNoPunctChunks = split(zhNoPunct);
  assert.ok(zhNoPunctChunks[0].length <= 200);
  for (const c of zhNoPunctChunks) assert.ok(c.length <= 1000);
});

test('boot deduplicates /api/translate/status and pause-while-buffering does not trigger speechSynthesis', async () => {
  const { sandbox, fetchCalls, audioInstances, speechCalls, getEl } = loadFrontendHarness();

  await new Promise((r) => setTimeout(r, 30));
  const statusCalls = fetchCalls.filter((u) => u.includes('/api/translate/status'));
  assert.equal(statusCalls.length, 1, 'boot should only call /api/translate/status once');

  // 测试缓冲期暂停不触发 speechSynthesis 兜底
  sandbox.setPlayBehavior('abort-on-pause');
  sandbox.__reader.tts.state.segments = [
    { text: 'First segment buffering test.' },
    { text: 'Second segment for prefetch.' },
  ];
  sandbox.__reader.tts.state.mode = 'article';
  // 直接通过点击 #tts-play 触发 playSegment(0) -> pause
  sandbox.__reader.tts.state.index = 0;
  getEl('#tts-play').click(); // tts.audio is null -> calls playSegment(0)
  assert.equal(audioInstances.length, 1);

  // 在 audio.play() 尚未 resolve 时立刻点击暂停
  getEl('#tts-play').click();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sandbox.__reader.tts.state.paused, true);
  assert.equal(speechCalls.length, 0, 'AbortError during pause-while-buffering must NOT invoke speechSynthesis');

  // 恢复播放并完成，且验证预取只发生在 onplaying 之后
  const prefetchBeforePlaying = fetchCalls.filter((u) => u.includes('/api/tts'));
  assert.equal(prefetchBeforePlaying.length, 0, 'next segment must NOT prefetch before current audio starts playing');

  sandbox.setPlayBehavior('resolve');
  getEl('#tts-play').click(); // resume
  audioInstances[0].onplaying();
  await new Promise((r) => setTimeout(r, 20));
  const prefetchAfterPlaying = fetchCalls.filter((u) => u.includes('/api/tts'));
  assert.equal(prefetchAfterPlaying.length, 1, 'next segment should prefetch after current audio fires playing');
});

test('speakOne rapid A->B switch cancels A and starts B cleanly with post-start prefetch', async () => {
  const { sandbox, fetchCalls, audioInstances } = loadFrontendHarness();
  await new Promise((r) => setTimeout(r, 20));
  const ttsFetchBefore = fetchCalls.filter((u) => u.includes('/api/tts')).length;

  const paraA = 'Paragraph A first sentence. Paragraph A second sentence that is long enough to be chunked separately if needed. ' +
    'Paragraph A third sentence adds more length so total exceeds two hundred characters easily.';
  const paraB = 'Paragraph B first sentence. Paragraph B second sentence.';

  sandbox.__reader.tts.speak(paraA, null);
  assert.equal(audioInstances.length, 1);
  const audioA = audioInstances[0];

  // 快速切到 B
  sandbox.__reader.tts.speak(paraB, null);
  assert.equal(audioA.paused, true, 'paragraph A audio must be stopped on switch');
  assert.equal(audioInstances.length, 2);
  const textB = new URL(audioInstances[1].src).searchParams.get('text') || '';
  assert.ok(textB.includes('Paragraph B'), 'expected Paragraph B in audio src, got: ' + textB);

  // 触发 B 的 onplaying -> 应当记录 lastMetric，并在 playing 后才预取 B 的第 2 块
  assert.equal(fetchCalls.filter((u) => u.includes('/api/tts')).length, ttsFetchBefore);
  audioInstances[1].onplaying();
  await new Promise((r) => setTimeout(r, 10));
  const m = sandbox.__reader.tts.lastMetric;
  assert.ok(m && m.how === 'audio' && m.latencyMs >= 0, 'lastMetric should record playing latency');
  const prefetched = fetchCalls.filter((u) => u.includes('/api/tts'));
  assert.equal(prefetched.length, ttsFetchBefore + 1, 'chunk 1 should prefetch only after chunk 0 starts playing');

  audioInstances[1].onended();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(audioInstances.length, 3, 'chunk 1 should play after chunk 0 ends');
  audioInstances[2].onended();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sandbox.__reader.tts.state.playing, false);
});

test('splitTtsChunks preserves UTF-16 surrogate pairs and ASCII clause punctuation spaces', async () => {
  const { sandbox } = loadFrontendHarness();
  await new Promise((r) => setTimeout(r, 20));
  const split = sandbox.__reader.tts.splitChunks;

  // 1. Surrogate pair at chunk 0 boundary (index 199..200) and rest chunk boundary (799..800)
  const emoji199 = 'a'.repeat(199) + '😀' + 'b'.repeat(300);
  const c1 = Array.from(split(emoji199, 200, 800));
  assert.equal(c1.length, 2);
  assert.equal(c1[0], 'a'.repeat(199));
  assert.ok(c1[1].startsWith('😀'));
  for (const ch of c1) {
    assert.doesNotThrow(() => encodeURIComponent(ch), 'chunk must be valid UTF-16');
    const encoded = new URLSearchParams({ text: ch }).toString();
    assert.equal(encoded.includes('%EF%BF%BD'), false, 'must not contain U+FFFD replacement: ' + encoded);
  }
  assert.equal(c1.join('').replace(/\s+/g, ''), emoji199);

  const emoji799 = 'a'.repeat(150) + '. ' + 'b'.repeat(799) + '😀' + 'c'.repeat(200);
  const c2 = Array.from(split(emoji799, 200, 800));
  assert.ok(c2.length >= 3);
  for (const ch of c2) {
    assert.doesNotThrow(() => encodeURIComponent(ch), 'rest chunk must be valid UTF-16');
    assert.equal(new URLSearchParams({ text: ch }).toString().includes('%EF%BF%BD'), false);
  }

  // 2. Preserves space after ASCII clause punctuation [,;:-] when merging clauses
  const clauseText = 'Alpha, beta; gamma: delta - epsilon, ' + 'word '.repeat(60);
  const c3 = Array.from(split(clauseText, 200, 800));
  assert.ok(c3[0].includes('Alpha, beta; gamma: delta - epsilon,'), 'expected spaces after clause punctuation, got: ' + c3[0]);
  assert.equal(c3[0].includes('Alpha,beta'), false);
  assert.equal(c3[0].includes('beta;gamma'), false);
});

test('frontend state machine guards unexpected AbortError, start->stop->start loading race, and stopTts lastMetric', async () => {
  const { sandbox, audioInstances, speechCalls, getEl } = loadFrontendHarness();
  await new Promise((r) => setTimeout(r, 20));

  // Make mocked speechSynthesis settle via onend so fallback completes deterministically
  const origSpeak = sandbox.speechSynthesis.speak;
  sandbox.speechSynthesis.speak = (u) => {
    origSpeak(u);
    setImmediate(() => { if (typeof u.onend === 'function') u.onend(); });
  };

  // 1. Unexpected AbortError when !tts.paused must settle tts.playing (not hang true)
  sandbox.setPlayBehavior('abort-on-pause');
  sandbox.__reader.tts.speak('Unexpected abort test sentence.', null);
  assert.equal(sandbox.__reader.tts.state.playing, true);
  assert.equal(sandbox.__reader.tts.state.paused, false);
  assert.equal(audioInstances.length, 1);
  // Trigger AbortError without setting tts.paused = true
  audioInstances[0].pause();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(speechCalls.length, 1, 'unexpected AbortError while !paused must invoke fallback');
  assert.equal(sandbox.__reader.tts.state.playing, false, 'unexpected AbortError while !paused must settle tts.playing to false');

  // 2. stopTts() clears stale lastMetric
  sandbox.setPlayBehavior('resolve');
  sandbox.__reader.tts.speak('Metric reset check.', null);
  audioInstances[1].onplaying();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(sandbox.__reader.tts.lastMetric && sandbox.__reader.tts.lastMetric.playingAt > 0);
  sandbox.__reader.tts.stop();
  assert.equal(sandbox.__reader.tts.lastMetric, null, 'stopTts must clear stale lastMetric');

  // 3. startArticle() -> stop() -> startArticle() race must not clear loading prematurely
  let pdfReqCount = 0;
  const pdfResolvers = [];
  sandbox.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/pdf-text')) {
      pdfReqCount++;
      return new Promise((resolve) => {
        pdfResolvers.push(() =>
          resolve({
            ok: true,
            status: 200,
            json: async () => ({ path: 'a.pdf', pages: ['First page sentence.'], lang: 'en', mtime: pdfReqCount }),
          })
        );
      });
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  sandbox.__reader.state.currentFile = 'doc1.pdf';
  const p1 = sandbox.__reader.tts.start();
  assert.equal(sandbox.__reader.tts.state.loading, true);
  sandbox.__reader.tts.stop();
  assert.equal(sandbox.__reader.tts.state.loading, false);
  sandbox.__reader.state.currentFile = 'doc2.pdf';
  const p2 = sandbox.__reader.tts.start();
  assert.equal(sandbox.__reader.tts.state.loading, true);

  // Resolve the first (cancelled) request while the second is still pending
  pdfResolvers[0]();
  await p1;
  assert.equal(sandbox.__reader.tts.state.loading, true, 'first cancelled startArticle must NOT clear second startArticle loading flag');

  // Resolve the second request
  pdfResolvers[1]();
  await p2;
  assert.equal(sandbox.__reader.tts.state.loading, false, 'second startArticle must clear loading once finished');
  getEl('#tts-stop').click();
});

test('WebAudio streaming player decodes MP3 frames, handles rate/pause/fallback cleanly', async () => {
  const { sandbox, audioInstances } = loadFrontendHarness();
  await new Promise((r) => setTimeout(r, 20));

  const startedNodes = [];
  let ctxState = 'running';
  let decodeShouldReject = false;

  // Build valid 24kHz 48kbps MPEG-2 Layer III frames (header 0xFF 0xF3 0x64 0xC4 -> 144 bytes/frame)
  const frameCount = 12;
  const mp3Bytes = new Uint8Array(frameCount * 144);
  for (let f = 0; f < frameCount; f++) {
    const off = f * 144;
    mp3Bytes[off] = 0xff;
    mp3Bytes[off + 1] = 0xf3;
    mp3Bytes[off + 2] = 0x64;
    mp3Bytes[off + 3] = 0xc4;
  }

  sandbox.ReadableStream = function () {};
  sandbox.AudioContext = function () {
    return {
      get state() { return ctxState; },
      currentTime: 10,
      destination: {},
      resume: async () => { ctxState = 'running'; },
      suspend: async () => { ctxState = 'suspended'; },
      decodeAudioData: async (ab) => {
        if (decodeShouldReject) throw new Error('decode failed');
        const approxFrames = Math.max(1, Math.round(ab.byteLength / 144));
        return { duration: approxFrames * 0.024, length: approxFrames * 1152, sampleRate: 48000 };
      },
      createBufferSource: () => {
        const node = {
          buffer: null,
          playbackRate: { value: 1 },
          onended: null,
          connect() {},
          disconnect() {},
          start(when, offset, dur) {
            startedNodes.push({ node, when, offset, dur, rate: node.playbackRate.value });
          },
          stop() {},
        };
        return node;
      },
    };
  };

  sandbox.fetch = async (url) => {
    if (String(url).includes('/api/tts')) {
      let idx = 0;
      const parts = [mp3Bytes.slice(0, 6 * 144), mp3Bytes.slice(6 * 144)];
      return {
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: async () => (idx < parts.length ? { done: false, value: parts[idx++] } : { done: true, value: undefined }),
          }),
        },
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const p = sandbox.__reader.tts.speak('WebAudio streaming test.', null);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(startedNodes.length >= 1, 'WebAudio should start BufferSourceNode playback');
  assert.equal(sandbox.__reader.tts.lastMetric.how, 'audio');
  assert.equal(audioInstances.length, 0, 'should not use HTMLAudioElement when WebAudio succeeds');

  // Dynamic rate change updates playbackRate
  sandbox.__reader.tts.state.audio.playbackRate = 1.3;
  assert.equal(sandbox.__reader.tts.state.audio.playbackRate, 1.3);

  // Pause/resume suspends/resumes context
  sandbox.__reader.tts.state.audio.pause();
  assert.equal(ctxState, 'suspended');
  await sandbox.__reader.tts.state.audio.play();
  assert.equal(ctxState, 'running');

  // Finish playback
  for (const entry of startedNodes) {
    if (typeof entry.node.onended === 'function') entry.node.onended();
  }
  await p;
  assert.equal(sandbox.__reader.tts.state.playing, false);

  // Fallback to HTMLAudioElement if decodeAudioData fails before playback starts
  decodeShouldReject = true;
  sandbox.__reader.tts.speak('WebAudio fallback test.', null);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(audioInstances.length, 1, 'should fall back to HTMLAudioElement when decodeAudioData fails');
  sandbox.__reader.tts.stop();
});

test('playSpeech onFallback does not auto-play HTMLAudioElement while tts.paused and recovers on resume', async () => {
  const { sandbox, audioInstances, speechCalls, getEl } = loadFrontendHarness();
  await new Promise((r) => setTimeout(r, 20));

  const frameCount = 12;
  const mp3Bytes = new Uint8Array(frameCount * 144);
  for (let f = 0; f < frameCount; f++) {
    const off = f * 144;
    mp3Bytes[off] = 0xff;
    mp3Bytes[off + 1] = 0xf3;
    mp3Bytes[off + 2] = 0x64;
    mp3Bytes[off + 3] = 0xc4;
  }

  let rejectDecode;
  let decodeShouldReject = true;
  sandbox.ReadableStream = function () {};
  sandbox.AudioContext = function () {
    return {
      state: 'running',
      currentTime: 10,
      destination: {},
      resume: async () => {},
      suspend: async () => {},
      decodeAudioData: () => {
        if (!decodeShouldReject) {
          return Promise.resolve({ duration: 0.288, length: 13824, sampleRate: 48000 });
        }
        return new Promise((_, rej) => {
          rejectDecode = () => rej(new Error('corrupt mp3'));
        });
      },
      createBufferSource: () => ({
        buffer: null,
        playbackRate: { value: 1 },
        onended: null,
        connect() {},
        disconnect() {},
        start() {},
        stop() {},
      }),
    };
  };

  sandbox.fetch = async (url) => {
    if (String(url).includes('/api/tts')) {
      let idx = 0;
      const parts = [mp3Bytes];
      return {
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: async () => (idx < parts.length ? { done: false, value: parts[idx++] } : { done: true, value: undefined }),
          }),
        },
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  sandbox.__reader.tts.state.segments = [{ text: 'Pause fallback regression sentence.' }];
  sandbox.__reader.tts.state.mode = 'article';
  sandbox.__reader.tts.state.index = 0;

  // 1. Start segment 0 while decodeAudioData is pending, then pause via #tts-play
  getEl('#tts-play').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(typeof rejectDecode, 'function', 'decodeAudioData should be in flight');

  getEl('#tts-play').click();
  assert.equal(sandbox.__reader.tts.state.paused, true);
  assert.equal(sandbox.__reader.tts.state.playing, false);

  // 2. Reject decodeAudioData while paused -> onFallback MUST NOT start HTMLAudioElement or speechSynthesis
  rejectDecode();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(audioInstances.length, 0, 'HTMLAudioElement must NOT be constructed/played while tts.paused === true');
  assert.equal(speechCalls.length, 0, 'speechSynthesis must NOT run while tts.paused === true');
  assert.equal(sandbox.__reader.tts.state.paused, true);
  assert.ok(sandbox.__reader.tts.state.audio && sandbox.__reader.tts.state.audio.error, 'activeError should be retained for resume recovery');

  // 3. Resume via #tts-play -> toggleTtsPause detects error and replays segment cleanly
  decodeShouldReject = false;
  getEl('#tts-play').click();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sandbox.__reader.tts.state.paused, false);
  assert.equal(sandbox.__reader.tts.state.playing, true);
  assert.equal(audioInstances.length, 0);
  sandbox.__reader.tts.stop();
});

test('createWebAudioTtsPlayer applyRate prevents segment overlap across multiple rate changes', async () => {
  const { sandbox } = loadFrontendHarness();
  await new Promise((r) => setTimeout(r, 20));

  const startLog = [];
  let mockTime = 10.0;
  let decodeIdx = 0;

  // Build two 16-frame MPEG-2 Layer III batches so both seg0 and seg1 enqueue cleanly
  const makeBatch = (count) => {
    const b = new Uint8Array(count * 144);
    for (let f = 0; f < count; f++) {
      const off = f * 144;
      b[off] = 0xff;
      b[off + 1] = 0xf3;
      b[off + 2] = 0x64;
      b[off + 3] = 0xc4;
    }
    return b;
  };
  const batch0 = makeBatch(6);
  const batch1 = makeBatch(16);

  sandbox.ReadableStream = function () {};
  sandbox.AudioContext = function () {
    return {
      state: 'running',
      get currentTime() { return mockTime; },
      destination: {},
      resume: async () => {},
      suspend: async () => {},
      decodeAudioData: async () => {
        const idx = decodeIdx++;
        // Give seg0 dur=1.0s (after skipSec=0) and seg1 dur=1.048s (skipSec=0.048 -> playDurSec=1.0)
        return idx === 0
          ? { duration: 1.0, length: 48000, sampleRate: 48000 }
          : { duration: 1.048, length: 50304, sampleRate: 48000 };
      },
      createBufferSource: () => {
        const node = {
          buffer: null,
          playbackRate: { value: 1 },
          onended: null,
          connect() {},
          disconnect() {},
          start(when, offset, dur) {
            startLog.push({ node, when, offset, dur, rate: node.playbackRate.value });
          },
          stop() {},
        };
        return node;
      },
    };
  };

  sandbox.fetch = async (url) => {
    if (String(url).includes('/api/tts')) {
      let idx = 0;
      const parts = [batch0, batch1];
      return {
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: async () => (idx < parts.length ? { done: false, value: parts[idx++] } : { done: true, value: undefined }),
          }),
        },
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  sandbox.__reader.tts.speak('Double rate change overlap regression test.', null);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(startLog.length, 2, 'expected initial scheduling of seg0 and seg1');
  assert.ok(Math.abs(startLog[0].when - 10.005) < 1e-6);
  assert.ok(Math.abs(startLog[1].when - 11.005) < 1e-6);

  // First rate change at t=10.205: 0.2s played at 1.0x -> 0.8s remaining at 2.0x -> seg0 ends at 10.605
  mockTime = 10.205;
  sandbox.__reader.tts.state.audio.playbackRate = 2.0;
  assert.equal(startLog.length, 3);
  assert.ok(Math.abs(startLog[2].when - 10.605) < 1e-6, 'first reschedule should place seg1 at 10.605, got ' + startLog[2].when);

  // Second rate change at t=10.405: +0.2s played at 2.0x (=0.4s buf, total 0.6s buf) -> 0.4s remaining at 0.5x -> seg0 ends at 11.205
  mockTime = 10.405;
  sandbox.__reader.tts.state.audio.playbackRate = 0.5;
  assert.equal(startLog.length, 4);
  const seg1When = startLog[3].when;
  const seg0ActualEnd = 10.405 + (1.0 - (0.2 * 1.0 + 0.2 * 2.0)) / 0.5; // 11.205
  assert.ok(
    seg1When >= seg0ActualEnd - 1e-9,
    'seg1 rescheduled when (' + seg1When + ') must be >= seg0 actual end (' + seg0ActualEnd + ')'
  );
  sandbox.__reader.tts.stop();
});

test('bilingual translation mounts idempotent TTS buttons on .bi-zh and .trans-block, speaks on click, and cleans up on off', async () => {
  const extraParas = Array.from({ length: 20 }, (_, idx) => `<p>Extra sentence ${idx + 1}.</p>`).join('\n');
  const htmlDoc = [
    '<h1>Title One</h1>',
    '<p>First sentence in paragraph. Second sentence in paragraph. Third sentence without translation.</p>',
    '<p>Single sentence block.</p>',
    '<ul><li>List item one.</li></ul>',
    extraParas,
  ].join('\n');

  const translateMap = {
    'Title One': '标题一',
    'First sentence in paragraph.': '段落第一句。',
    'Second sentence in paragraph.': '段落第二句。',
    'Third sentence without translation.': '',
    'Single sentence block.': '单句段落。',
    'List item one.': '列表项一。',
  };

  const { sandbox, content, audioInstances, translateRequests } = createBilingualTtsHarness({
    files: { 'sample.md': htmlDoc },
    translateMap,
  });

  await new Promise((r) => setTimeout(r, 20));
  const opened = await sandbox.__reader.openFile('sample.md');
  assert.equal(opened, true);

  sandbox.__reader.bilingual.setMode('dual');
  await new Promise((r) => setTimeout(r, 40));

  // 超过 20 句触发 2 批翻译
  assert.equal(translateRequests.length, 2, 'should batch translate >20 units in 2 requests');

  // 非空 .bi-zh 与 .trans-block 都应恰好有 1 个朗读按钮，无重复；空译文节点不挂按钮
  const zhLines = content.querySelectorAll('.bi-zh');
  assert.equal(zhLines.length, 3);
  assert.equal(zhLines[0].querySelectorAll(':scope > .tts-block-btn').length, 1);
  assert.equal(zhLines[1].querySelectorAll(':scope > .tts-block-btn').length, 1);
  assert.equal(zhLines[2].textContent, '');
  assert.equal(zhLines[2].querySelectorAll(':scope > .tts-block-btn').length, 0);

  const transBlocks = content.querySelectorAll('.trans-block');
  assert.ok(transBlocks.length >= 23);
  for (const tb of transBlocks) {
    assert.equal(tb.querySelectorAll(':scope > .tts-block-btn').length, 1, 'trans-block must have exactly 1 TTS button');
  }

  // 点击 .bi-zh 按钮、标题 .trans-block 按钮、列表项内 .trans-block.in-host 按钮
  const listHostTrans = content.querySelector('li > .trans-block.in-host');
  assert.ok(listHostTrans, 'expected .trans-block.in-host inside li');
  const headingTrans = content.querySelector('h1 + .trans-block');
  assert.ok(headingTrans, 'expected .trans-block after h1');

  zhLines[0].querySelector(':scope > .tts-block-btn').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(zhLines[0].classList.contains('tts-current'), true);
  const u0 = new URL(audioInstances[0].src);
  assert.equal(u0.searchParams.get('text'), '段落第一句。');
  assert.equal(u0.searchParams.get('voice'), 'zh-CN-XiaoxiaoNeural');
  assert.equal(u0.searchParams.get('lang'), 'zh-CN');

  headingTrans.querySelector(':scope > .tts-block-btn').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(headingTrans.classList.contains('tts-current'), true);
  assert.equal(zhLines[0].classList.contains('tts-current'), false);
  const u1 = new URL(audioInstances[1].src);
  assert.equal(u1.searchParams.get('text'), '标题一');
  assert.equal(u1.searchParams.get('voice'), 'zh-CN-XiaoxiaoNeural');

  listHostTrans.querySelector(':scope > .tts-block-btn').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(listHostTrans.classList.contains('tts-current'), true);
  const u2 = new URL(audioInstances[2].src);
  assert.equal(u2.searchParams.get('text'), '列表项一。');
  assert.equal(u2.searchParams.get('lang'), 'zh-CN');

  // 关闭双语：清理全部译文 DOM 与译文按钮，恢复原文与原文朗读按钮
  sandbox.__reader.bilingual.setMode('off');
  assert.equal(content.querySelectorAll('.trans-block').length, 0);
  assert.equal(content.querySelectorAll('.bi-zh').length, 0);
  assert.equal(content.querySelectorAll('.bi-lines-host').length, 0);
  const li = content.querySelector('li');
  assert.equal(li.querySelectorAll(':scope > .tts-block-btn').length, 1);
  sandbox.__reader.tts.stop();
});

test('translated node TTS selects voices matching targetLang across zh-TW, fr, pure-kanji ja, and en', async () => {
  const cases = [
    {
      targetLang: 'zh-TW',
      detectedLang: 'en',
      html: '<p>Hello world.</p>',
      tr: '你好世界。',
      voice: 'zh-TW-HsiaoChenNeural',
      ttsCfg: { voiceEn: 'en-US-AriaNeural', voiceZh: 'zh-CN-XiaoxiaoNeural', rate: 0 },
    },
    {
      targetLang: 'fr',
      detectedLang: 'en',
      html: '<p>Hello world.</p>',
      tr: 'Bonjour le monde.',
      voice: 'fr-FR-DeniseNeural',
      ttsCfg: { voiceEn: 'en-US-AriaNeural', voiceZh: 'zh-CN-XiaoxiaoNeural', rate: 0 },
    },
    {
      targetLang: 'ja',
      detectedLang: 'en',
      html: '<p>Japanese language.</p>',
      tr: '日本語',
      voice: 'ja-JP-NanamiNeural',
      ttsCfg: { voiceEn: 'en-US-AriaNeural', voiceZh: 'zh-CN-XiaoxiaoNeural', rate: 0 },
    },
    {
      targetLang: 'en',
      detectedLang: 'zh',
      html: '<p>你好世界。</p>',
      tr: 'Hello world.',
      voice: 'en-US-GuyNeural',
      ttsCfg: { voiceEn: 'en-US-GuyNeural', voiceZh: 'zh-CN-XiaoxiaoNeural', rate: 0 },
    },
  ];

  for (const c of cases) {
    const srcText = c.html.replace(/<[^>]+>/g, '');
    const { sandbox, content, audioInstances } = createBilingualTtsHarness({
      config: { service: 'bing', sourceLang: 'auto', targetLang: c.targetLang, tts: c.ttsCfg },
      detectedLang: c.detectedLang,
      files: { 'doc.md': c.html },
      translateMap: { [srcText]: c.tr },
    });
    await new Promise((r) => setTimeout(r, 20));
    await sandbox.__reader.openFile('doc.md');
    sandbox.__reader.bilingual.setMode('dual');
    await new Promise((r) => setTimeout(r, 30));

    const btn = content.querySelector('.trans-block > .tts-block-btn');
    assert.ok(btn, 'expected translation button for targetLang=' + c.targetLang);
    btn.click();
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(audioInstances.length, 1);
    const u = new URL(audioInstances[0].src);
    assert.equal(u.searchParams.get('text'), c.tr);
    assert.equal(u.searchParams.get('voice'), c.voice, 'voice mismatch for targetLang=' + c.targetLang);
    assert.equal(u.searchParams.get('lang'), c.targetLang);
    sandbox.__reader.tts.stop();
  }
});

test('article TTS reads originals in dual mode, reads translations (with fallback & non-Latin scripts) in zh mode', async () => {
  const htmlDoc = [
    '<p>First English sentence. Second English sentence. Missing translation sentence.</p>',
    '<p>Korean source.</p>',
    '<p>Russian source.</p>',
    '<p>Japanese kana source.</p>',
  ].join('\n');

  const translateMap = {
    'First English sentence.': '句子甲。',
    'Second English sentence.': '句子乙。',
    'Missing translation sentence.': '',
    'Korean source.': '안녕하세요.',
    'Russian source.': 'Привет.',
    'Japanese kana source.': 'こんにちは。',
  };

  const { sandbox, content, audioInstances } = createBilingualTtsHarness({
    files: { 'article.md': htmlDoc },
    translateMap,
  });
  await new Promise((r) => setTimeout(r, 20));
  await sandbox.__reader.openFile('article.md');

  // 1. dual 模式下全文朗读仍读原文
  sandbox.__reader.bilingual.setMode('dual');
  await new Promise((r) => setTimeout(r, 30));
  await sandbox.__reader.tts.start();
  assert.equal(sandbox.__reader.tts.state.segments.length, 6);
  assert.equal(sandbox.__reader.tts.state.segments[0].text, 'First English sentence.');
  assert.equal(new URL(audioInstances[0].src).searchParams.get('text'), 'First English sentence.');
  sandbox.__reader.tts.stop();

  // 2. zh 模式下全文朗读优先读译文、未译句子自动回退原文，且保留韩/俄/纯假名译文
  const beforeZh = audioInstances.length;
  sandbox.__reader.bilingual.setMode('zh');
  await new Promise((r) => setTimeout(r, 30));
  await sandbox.__reader.tts.start();

  const segs = sandbox.__reader.tts.state.segments;
  assert.deepStrictEqual(
    Array.from(segs.map((s) => s.text)),
    ['句子甲。', '句子乙。', 'Missing translation sentence.', '안녕하세요.', 'Привет.', 'こんにちは。']
  );

  const zhLines = content.querySelectorAll('.bi-zh');
  const enLines = content.querySelectorAll('.bi-en');
  // 依次播放完 6 段，检查高亮与音色
  const expectedVoices = [
    'zh-CN-XiaoxiaoNeural',
    'zh-CN-XiaoxiaoNeural',
    'en-US-AriaNeural',
    'ko-KR-SunHiNeural',
    'ru-RU-SvetlanaNeural',
    'ja-JP-NanamiNeural',
  ];
  for (let i = 0; i < segs.length; i++) {
    const audio = audioInstances[beforeZh + i];
    assert.ok(audio, 'missing audio for segment ' + i);
    const u = new URL(audio.src);
    assert.equal(u.searchParams.get('text'), segs[i].text);
    assert.equal(u.searchParams.get('voice'), expectedVoices[i]);
    if (i === 0) assert.equal(zhLines[0].classList.contains('tts-current'), true);
    if (i === 2) assert.equal(enLines[2].classList.contains('tts-current'), true);
    audio.onended();
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(sandbox.__reader.tts.state.mode, 'idle');
});

test('style.css includes hover and active highlight rules for translated TTS buttons', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'style.css'), 'utf8');
  assert.ok(css.includes('.bi-zh:hover > .tts-block-btn'));
  assert.ok(css.includes('.trans-block:hover > .tts-block-btn'));
  assert.ok(css.includes('.trans-src-text:hover > .tts-block-btn'));
  assert.ok(css.includes('.bi-zh.tts-current'));
  assert.ok(css.includes('.trans-block.tts-current'));
});
