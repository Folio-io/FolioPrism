'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ROOT_DIR, createDomHarness } = require('./helpers/render_harness');

function createFakeClock(initialNow = 100000) {
  let nowMs = initialNow;
  let nextId = 1;
  const tasks = new Map();

  const timers = {
    now: () => nowMs,
    setTimeout: (fn, ms, ...args) => {
      const id = nextId++;
      const delay = Math.max(0, Number(ms) || 0);
      tasks.set(id, { id, fireAt: nowMs + delay, fn, args });
      return id;
    },
    clearTimeout: (id) => {
      tasks.delete(id);
    },
  };

  async function flushMicrotasks() {
    for (let i = 0; i < 6; i++) await Promise.resolve();
    await new Promise((r) => setImmediate(r));
    for (let i = 0; i < 6; i++) await Promise.resolve();
  }

  async function advance(ms) {
    const target = nowMs + Math.max(0, Number(ms) || 0);
    while (true) {
      let earliest = null;
      for (const task of tasks.values()) {
        if (
          task.fireAt <= target &&
          (!earliest ||
            task.fireAt < earliest.fireAt ||
            (task.fireAt === earliest.fireAt && task.id < earliest.id))
        ) {
          earliest = task;
        }
      }
      if (!earliest) break;
      tasks.delete(earliest.id);
      nowMs = earliest.fireAt;
      if (typeof earliest.fn === 'function') earliest.fn(...earliest.args);
      await flushMicrotasks();
    }
    nowMs = target;
    await flushMicrotasks();
  }

  return { timers, now: () => nowMs, advance, flushMicrotasks };
}

function makeWordRange(doc, textNode, word, rect) {
  const txt = textNode.nodeValue || '';
  const idx = txt.indexOf(word);
  assert.ok(idx >= 0, `word "${word}" not found in "${txt}"`);
  const r = doc.createRange();
  r.setStart(textNode, idx);
  r.setEnd(textNode, idx + word.length);
  r._rect = rect || { left: 40, right: 120, top: 100, bottom: 120, width: 80, height: 20 };
  return r;
}

function setSelection(sandbox, range, textStr) {
  sandbox.getSelection = () => ({
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => range,
    toString: () => textStr,
    removeAllRanges() {
      sandbox.getSelection = () => ({ isCollapsed: true, rangeCount: 0, toString: () => '' });
    },
  });
}

function clearSelection(sandbox) {
  sandbox.getSelection = () => ({ isCollapsed: true, rangeCount: 0, toString: () => '' });
}

function setupWordHoverHarness(opts) {
  const o = opts || {};
  const clock = createFakeClock(o.initialNow || 100000);
  const docPath = o.docPath || 'D:\\docs\\sample.md';
  const mdText = o.mdText || 'Quantum entanglement connects alpha and beta photons.';
  const dictMap = Object.assign(
    {
      quantum: { word: 'quantum', phonetic: 'ˈkwɒntəm', meanings: ['量子'], source: 'youdao' },
      Quantum: { word: 'quantum', phonetic: 'ˈkwɒntəm', meanings: ['量子'], source: 'youdao' },
      entanglement: { word: 'entanglement', phonetic: 'ɪnˈtæŋɡəlmənt', meanings: ['纠缠'], source: 'youdao' },
      alpha: { word: 'alpha', phonetic: 'ˈælfə', meanings: ['阿尔法'], source: 'youdao' },
      beta: { word: 'beta', phonetic: 'ˈbiːtə', meanings: ['贝塔'], source: 'youdao' },
      Running: { word: 'run', phonetic: 'rʌn', meanings: ['跑'], source: 'youdao' },
      photons: { word: 'photon', phonetic: 'ˈfəʊtɒn', meanings: ['光子'], source: 'youdao' },
    },
    o.dictMap || {}
  );

  const markedObj = {
    parse: (src) => {
      if (o.customHtml) return o.customHtml;
      return `<p>${String(src || '').replace(/</g, '&lt;')}</p>`;
    },
  };

  let hitTable = [];
  const h = createDomHarness({
    markedObj,
    timers: clock.timers,
    files: Object.assign({ [docPath]: { text: mdText } }, o.extraFiles || {}),
    dictMap,
    customFetch: o.customFetch,
    caretRangeFromPoint: (x, y) => {
      for (const entry of hitTable) {
        if (x >= entry.x0 && x <= entry.x1 && y >= entry.y0 && y <= entry.y1) {
          const r = h.sandbox.document.createRange();
          const idx = entry.textNode.nodeValue.indexOf(entry.word);
          r.setStart(entry.textNode, Math.max(0, idx) + (entry.offsetDelta || 0));
          r.setEnd(entry.textNode, Math.max(0, idx) + (entry.offsetDelta || 0));
          r._rect = entry.rect || { left: entry.x0, right: entry.x1, top: entry.y0, bottom: entry.y1, width: 60, height: 20 };
          return r;
        }
      }
      return null;
    },
  });

  function setHits(entries) {
    hitTable = entries;
  }

  return { h, clock, docPath, setHits };
}

async function openAndBindWords(ctx, words) {
  const { h, clock, docPath, setHits } = ctx;
  await clock.flushMicrotasks();
  await h.sandbox.__reader.openFile(docPath);
  await clock.flushMicrotasks();
  const p = h.content.querySelector('p') || h.content.querySelector('code') || h.content;
  const textNode = p.firstChild;
  assert.ok(textNode && textNode.nodeType === 3, 'expected text node in opened document');
  const coords = {};
  const entries = (words || []).map((word, idx) => {
    const x0 = 20 + idx * 100;
    const x1 = x0 + 60;
    const y0 = 100;
    const y1 = 120;
    coords[word] = { clientX: x0 + 10, clientY: y0 + 10 };
    return { word, textNode, x0, x1, y0, y1, offsetDelta: 1 };
  });
  setHits(entries);
  return { p, textNode, coords };
}

/* ========================================================================== */
/* R1: 划词与高亮查词锁定态                                                    */
/* ========================================================================== */

test('R1: #sb-lookup opens #word-tip in locked mode, ignores background mousemove & >12s, closes on explicit triggers', async () => {
  let resolveSlowDict = null;
  let delayNextDict = false;
  const ctx = setupWordHoverHarness({
    customFetch: async (u, _init, jsonRes) => {
      if (u.pathname === '/api/dict' && delayNextDict) {
        delayNextDict = false;
        const w = u.searchParams.get('word') || '';
        return new Promise((resolve) => {
          resolveSlowDict = () => resolve(jsonRes(200, { word: w, phonetic: 'ˈkwɒntəm', meanings: ['量子'], source: 'youdao' }));
        });
      }
      return undefined;
    },
  });
  const { h, clock } = ctx;
  const { textNode, coords } = await openAndBindWords(ctx, ['Quantum', 'alpha', 'beta']);

  // 1) Select "Quantum" -> #selection-bar opens -> click #sb-lookup while /api/dict is in flight
  const selRange = makeWordRange(h.sandbox.document, textNode, 'Quantum');
  setSelection(h.sandbox, selRange, 'Quantum');
  delayNextDict = true;
  h.content.dispatchEvent({ type: 'mouseup', target: textNode.parentElement });
  assert.equal(h.selectionBar.hidden, false, '#selection-bar must appear on selection');

  h.sandbox.document.getElementById('sb-lookup').click();
  assert.equal(h.selectionBar.hidden, true, 'clicking #sb-lookup should close #selection-bar');

  // While /api/dict is still in flight, hovering another word must NOT hijack or cancel locked lookup
  h.content.dispatchEvent({ type: 'mousemove', ...coords.alpha });
  await clock.advance(2500);
  assert.equal(h.dictCalls.includes('alpha'), false, 'in-flight locked lookup must block hover mousemove');

  // Resolve slow /api/dict
  assert.ok(resolveSlowDict, 'expected pending /api/dict fetch');
  resolveSlowDict();
  await clock.flushMicrotasks();

  assert.equal(h.wordTip.hidden, false, '#word-tip must appear after #sb-lookup');
  assert.equal(h.wtWord.textContent, 'Quantum');

  // Sweeping over other words & empty space does NOT close or switch locked #word-tip
  h.content.dispatchEvent({ type: 'mousemove', ...coords.alpha });
  await clock.advance(500);
  h.content.dispatchEvent({ type: 'mousemove', ...coords.beta });
  await clock.advance(2500);
  h.content.dispatchEvent({ type: 'mousemove', clientX: 900, clientY: 500 });
  await clock.advance(20000); // well past 12s
  assert.equal(h.wordTip.hidden, false, 'locked #word-tip must remain open past 12s and ignore hover mousemove');
  assert.equal(h.wtWord.textContent, 'Quantum');

  // Trigger 1: close via #wt-close
  h.wtClose.click();
  assert.equal(h.wordTip.hidden, true, '#wt-close click must close locked #word-tip');

  // Reopen via #sb-lookup -> verify Trigger 2: Escape key closes it
  setSelection(h.sandbox, selRange, 'Quantum');
  h.content.dispatchEvent({ type: 'mouseup', target: textNode.parentElement });
  h.sandbox.document.getElementById('sb-lookup').click();
  await clock.flushMicrotasks();
  assert.equal(h.wordTip.hidden, false);
  h.dispatchDocEvent('keydown', { key: 'Escape' });
  assert.equal(h.wordTip.hidden, true, 'Escape key must close locked #word-tip');

  // Reopen -> verify Trigger 3: mousedown inside #word-tip (even on TextNode) keeps open; outside mousedown (even on TextNode) closes
  setSelection(h.sandbox, selRange, 'Quantum');
  h.content.dispatchEvent({ type: 'mouseup', target: textNode.parentElement });
  h.sandbox.document.getElementById('sb-lookup').click();
  await clock.flushMicrotasks();
  assert.equal(h.wordTip.hidden, false);

  const tipInnerText = h.wtWord.firstChild;
  assert.ok(tipInnerText && tipInnerText.nodeType === 3);
  h.dispatchDocEvent('mousedown', { button: 0, target: tipInnerText });
  assert.equal(h.wordTip.hidden, false, 'mousedown on TextNode inside #word-tip must NOT close it');

  h.dispatchDocEvent('mousedown', { button: 0, target: textNode });
  assert.equal(h.wordTip.hidden, true, 'mousedown on TextNode outside #word-tip must close it');

  // Reopen -> verify Trigger 4a: window scroll closes it
  setSelection(h.sandbox, selRange, 'Quantum');
  h.content.dispatchEvent({ type: 'mouseup', target: textNode.parentElement });
  h.sandbox.document.getElementById('sb-lookup').click();
  await clock.flushMicrotasks();
  assert.equal(h.wordTip.hidden, false);
  h.dispatchWinEvent('scroll', {});
  assert.equal(h.wordTip.hidden, true, 'window scroll must close locked #word-tip');

  // Reopen -> verify Trigger 4b: #content capture scroll (e.g. .pdf-flow-body) closes it, while scrolling inside #word-tip does NOT
  setSelection(h.sandbox, selRange, 'Quantum');
  h.content.dispatchEvent({ type: 'mouseup', target: textNode.parentElement });
  h.sandbox.document.getElementById('sb-lookup').click();
  await clock.flushMicrotasks();
  assert.equal(h.wordTip.hidden, false);

  h.wtDefs.dispatchEvent({ type: 'scroll' });
  assert.equal(h.wordTip.hidden, false, 'scroll inside #word-tip must NOT close #word-tip');

  const flowScroller = h.sandbox.document.createElement('div');
  flowScroller.className = 'pdf-flow-body';
  h.content.appendChild(flowScroller);
  flowScroller.dispatchEvent({ type: 'scroll' });
  assert.equal(h.wordTip.hidden, true, 'scroll inside #content container must close locked #word-tip via capture listener');
});

test('R1: .txt selection mouseup lookup works inside DOM_NON_PROSE_BASE and enters locked mode', async () => {
  const txtPath = 'D:\\docs\\notes.txt';
  const ctx = setupWordHoverHarness({
    docPath: txtPath,
    mdText: 'alpha entanglement beta',
    extraFiles: { [txtPath]: { text: 'alpha entanglement beta' } },
  });
  const { h, clock, setHits } = ctx;
  await clock.flushMicrotasks();
  await h.sandbox.__reader.openFile(txtPath);
  await clock.flushMicrotasks();

  const codeEl = h.content.querySelector('code');
  assert.ok(codeEl, '.txt file renders inside <code> (DOM_NON_PROSE_BASE)');
  const textNode = codeEl.firstChild;
  assert.ok(textNode && textNode.nodeType === 3);

  const range = makeWordRange(h.sandbox.document, textNode, 'entanglement');
  setSelection(h.sandbox, range, 'entanglement');
  h.content.dispatchEvent({ type: 'mouseup', target: codeEl });
  clearSelection(h.sandbox);

  // Before 2000ms timer fires, mousemove must NOT cancel pendingLocked selection lookup
  setHits([{ word: 'alpha', textNode, x0: 20, x1: 80, y0: 100, y1: 120, offsetDelta: 1 }]);
  h.content.dispatchEvent({ type: 'mousemove', clientX: 30, clientY: 110 });
  await clock.advance(1999);
  assert.equal(h.wordTip.hidden, true, 'should wait full 2000ms after .txt mouseup');

  await clock.advance(1);
  assert.equal(h.wordTip.hidden, false, '.txt selection mouseup must open #word-tip');
  assert.equal(h.wtWord.textContent, 'entanglement');

  // Verify it is locked: background mousemove & >12s keep it open
  h.content.dispatchEvent({ type: 'mousemove', clientX: 30, clientY: 110 });
  await clock.advance(15000);
  assert.equal(h.wordTip.hidden, false, '.txt selection #word-tip must be locked and stay open past 12s');
  assert.equal(h.wtWord.textContent, 'entanglement');
});

test('R1: mouseup selection enters pendingLocked, blocks real hover hit mousemove during 2s wait, and stays locked', async () => {
  const ctx = setupWordHoverHarness({
    customHtml: '<p>alpha beta</p><pre><code>Quantum</code></pre>',
  });
  const { h, clock } = ctx;
  const { coords } = await openAndBindWords(ctx, ['alpha', 'beta']);

  const codeEl = h.content.querySelector('code');
  const codeText = codeEl.firstChild;
  const range = makeWordRange(h.sandbox.document, codeText, 'Quantum');
  setSelection(h.sandbox, range, 'Quantum');
  h.content.dispatchEvent({ type: 'mouseup', target: codeEl });
  clearSelection(h.sandbox);
  assert.equal(h.selectionBar.hidden, true, 'code block selection skips #selection-bar and uses lookup mouseup');

  // During 2000ms pendingLocked wait, hovering over a real prose word "alpha" must NOT cancel or hijack Quantum
  h.content.dispatchEvent({ type: 'mousemove', ...coords.alpha });
  await clock.advance(1999);
  assert.equal(h.wordTip.hidden, true);
  await clock.advance(1);
  assert.equal(h.wordTip.hidden, false);
  assert.equal(h.wtWord.textContent, 'quantum');
  assert.equal(h.dictCalls.includes('alpha'), false);

  h.content.dispatchEvent({ type: 'mousemove', ...coords.alpha });
  await clock.advance(15000);
  assert.equal(h.wordTip.hidden, false, 'mouseup #word-tip must stay locked past 12s');
});

/* ========================================================================== */
/* R2: 悬停查词 300ms 移入宽限期                                              */
/* ========================================================================== */

test('R2: hover sweeps wait 300ms grace; entering #word-tip within 300ms cancels close and suppresses candidate lookup', async () => {
  const ctx = setupWordHoverHarness();
  const { h, clock } = ctx;
  const { coords } = await openAndBindWords(ctx, ['alpha', 'beta']);

  h.content.dispatchEvent({ type: 'mousemove', ...coords.alpha });
  await clock.advance(2000);
  assert.equal(h.wordTip.hidden, false);
  assert.equal(h.wtWord.textContent, 'alpha');
  const callsAfterAlpha = h.dictCalls.length;

  // Sweep mouse onto "beta": must NOT close immediately or at 250ms
  h.content.dispatchEvent({ type: 'mousemove', ...coords.beta });
  assert.equal(h.wordTip.hidden, false, 'must NOT immediately close when sweeping to another word');
  await clock.advance(250);
  assert.equal(h.wordTip.hidden, false, 'must stay open during 300ms grace period (at 250ms)');

  // Enter #word-tip before 300ms expires
  h.wordTip.dispatchEvent({ type: 'mouseenter' });
  await clock.advance(3000);
  assert.equal(h.wordTip.hidden, false, 'entering #word-tip within 300ms must cancel close');
  assert.equal(h.wtWord.textContent, 'alpha');
  assert.equal(h.dictCalls.length, callsAfterAlpha, 'beta must NOT be queried after entering #word-tip');
});

test('R2: returning to shownWord (even when data.word is lemmatized/lowercased) cancels grace without spurious close', async () => {
  const ctx = setupWordHoverHarness({
    mdText: 'Running fast past beta.',
  });
  const { h, clock } = ctx;
  const { coords } = await openAndBindWords(ctx, ['Running', 'beta']);

  h.content.dispatchEvent({ type: 'mousemove', ...coords.Running });
  await clock.advance(2000);
  assert.equal(h.wordTip.hidden, false);
  assert.equal(h.wtWord.textContent, 'run', 'display shows lemmatized data.word');
  const callsAfterRun = h.dictCalls.length;

  // Hovering back on surface word "Running" must recognize it as the active shownWord and NOT trigger 300ms grace
  h.content.dispatchEvent({ type: 'mousemove', ...coords.Running });
  await clock.advance(500);
  assert.equal(h.wordTip.hidden, false, 'surface "Running" vs lemmatized "run" must not spuriously close');
  assert.equal(h.dictCalls.length, callsAfterRun, 'must not re-lookup Running');

  // Sweep onto "beta", then return to "Running" within 150ms -> cancels 300ms grace
  h.content.dispatchEvent({ type: 'mousemove', ...coords.beta });
  await clock.advance(150);
  assert.equal(h.wordTip.hidden, false);
  h.content.dispatchEvent({ type: 'mousemove', ...coords.Running });
  await clock.advance(500);
  assert.equal(h.wordTip.hidden, false, 'returning to surface word within 300ms must cancel grace close');
  assert.equal(h.dictCalls.length, callsAfterRun);
});

test('R2: grace expires at 300ms -> closes current tip and schedules candidate word; mouseleave/empty space clears graceCandidate', async () => {
  const ctx = setupWordHoverHarness();
  const { h, clock } = ctx;
  const { coords } = await openAndBindWords(ctx, ['alpha', 'beta']);

  // Case A: alpha -> beta -> stay on beta past 300ms -> closes at 300ms, opens beta after 2000ms
  h.content.dispatchEvent({ type: 'mousemove', ...coords.alpha });
  await clock.advance(2000);
  assert.equal(h.wordTip.hidden, false);
  assert.equal(h.wtWord.textContent, 'alpha');

  h.content.dispatchEvent({ type: 'mousemove', ...coords.beta });
  await clock.advance(299);
  assert.equal(h.wordTip.hidden, false, 'must still be open at 299ms');
  await clock.advance(1);
  assert.equal(h.wordTip.hidden, true, 'must close when 300ms grace expires');

  await clock.advance(1999);
  assert.equal(h.wordTip.hidden, true, 'beta should wait 2000ms after grace expiry');
  await clock.advance(1);
  assert.equal(h.wordTip.hidden, false, 'beta should open 2000ms after grace expiry');
  assert.equal(h.wtWord.textContent, 'beta');

  // Case B: beta -> alpha (starts 300ms grace) -> #content mouseleave clears graceCandidate
  const callsBeforeLeave = h.dictCalls.length;
  h.content.dispatchEvent({ type: 'mousemove', ...coords.alpha });
  await clock.advance(100);
  assert.equal(h.wordTip.hidden, false);

  h.content.dispatchEvent({ type: 'mouseleave' });
  await clock.advance(199);
  assert.equal(h.wordTip.hidden, false, 'still inside 300ms grace window after mouseleave');
  await clock.advance(1);
  assert.equal(h.wordTip.hidden, true, 'closes when 300ms grace expires without entering tip');

  await clock.advance(3000);
  assert.equal(h.wordTip.hidden, true, 'must NOT open stale candidate alpha after #content mouseleave');
  assert.equal(h.dictCalls.length, callsBeforeLeave);

  // Case C: open alpha -> sweep to beta -> move to empty space (!hit) -> closes at 300ms without scheduling beta
  h.content.dispatchEvent({ type: 'mousemove', ...coords.alpha });
  await clock.advance(2000);
  assert.equal(h.wordTip.hidden, false);
  const callsAfterReopen = h.dictCalls.length;

  h.content.dispatchEvent({ type: 'mousemove', ...coords.beta });
  await clock.advance(100);
  h.content.dispatchEvent({ type: 'mousemove', clientX: 900, clientY: 500 }); // empty space
  await clock.advance(200);
  assert.equal(h.wordTip.hidden, true, 'closes at 300ms after moving into empty space');
  await clock.advance(3000);
  assert.equal(h.wordTip.hidden, true, 'empty space must clear graceCandidate so beta is not scheduled');
  assert.equal(h.dictCalls.length, callsAfterReopen);

  // Case D: open alpha -> move directly to empty space (!hit) without hitting another word -> stays open and keeps shownWord
  h.content.dispatchEvent({ type: 'mousemove', ...coords.alpha });
  await clock.advance(2000);
  assert.equal(h.wordTip.hidden, false);
  const callsBeforeGap = h.dictCalls.length;
  h.content.dispatchEvent({ type: 'mousemove', clientX: 900, clientY: 500 });
  await clock.advance(500);
  assert.equal(h.wordTip.hidden, false, 'crossing gap into empty space with no graceTimer must not close tip');
  h.content.dispatchEvent({ type: 'mousemove', ...coords.alpha });
  await clock.advance(2500);
  assert.equal(h.dictCalls.length, callsBeforeGap, 'returning to alpha after gap must not trigger duplicate lookup');
});

/* ========================================================================== */
/* R3: 浮层内悬停保活、点击按钮重置保活与拖选防误关                                */
/* ========================================================================== */

test('R3: #word-tip mouseenter pauses 12s countdown and mouseleave resumes remaining time', async () => {
  const ctx = setupWordHoverHarness();
  const { h, clock } = ctx;
  const { coords } = await openAndBindWords(ctx, ['alpha', 'beta']);

  h.content.dispatchEvent({ type: 'mousemove', ...coords.alpha });
  await clock.advance(2000);
  assert.equal(h.wordTip.hidden, false);

  // Consume 5000ms -> 7000ms remaining
  await clock.advance(5000);
  assert.equal(h.wordTip.hidden, false);

  // Enter #word-tip -> pauses countdown; stay inside for 20000ms
  h.wordTip.dispatchEvent({ type: 'mouseenter' });
  await clock.advance(20000);
  assert.equal(h.wordTip.hidden, false, '#word-tip must remain open past 12s while pointer is inside');

  // Even background mousemove while pointerInTip is ignored
  h.content.dispatchEvent({ type: 'mousemove', ...coords.beta });
  await clock.advance(500);
  assert.equal(h.wordTip.hidden, false);
  assert.equal(h.wtWord.textContent, 'alpha');

  // Leave #word-tip -> resumes remaining ~7000ms
  h.wordTip.dispatchEvent({ type: 'mouseleave' });
  await clock.advance(6999);
  assert.equal(h.wordTip.hidden, false, 'must stay open until remaining 7000ms elapses');
  await clock.advance(1);
  assert.equal(h.wordTip.hidden, true, 'must auto-hide when remaining countdown expires after mouseleave');
});

test('R3: clicking #wt-speak synchronously resets keepalive to 12s (and triggers TTS without background mousemove close)', async () => {
  const ctx = setupWordHoverHarness();
  const { h, clock } = ctx;
  const { coords } = await openAndBindWords(ctx, ['alpha', 'beta']);

  h.content.dispatchEvent({ type: 'mousemove', ...coords.alpha });
  await clock.advance(2000);
  assert.equal(h.wordTip.hidden, false);

  // Advance 10000ms -> only 2000ms left
  await clock.advance(10000);
  assert.equal(h.wordTip.hidden, false);

  // Enter tip, click #wt-speak -> resets keepalive to full 12000ms
  h.wordTip.dispatchEvent({ type: 'mouseenter' });
  const audioBefore = h.audioInstances.length;
  h.wtSpeak.click();
  assert.ok(h.audioInstances.length > audioBefore, '#wt-speak click must trigger speakOne');

  // Stay inside for 15000ms -> still open
  await clock.advance(15000);
  assert.equal(h.wordTip.hidden, false);

  // Leave tip -> must last full 12000ms (not the old 2000ms!)
  h.wordTip.dispatchEvent({ type: 'mouseleave' });
  await clock.advance(11999);
  assert.equal(h.wordTip.hidden, false, 'keepalive must have reset to full 12000ms on #wt-speak click');
  await clock.advance(1);
  assert.equal(h.wordTip.hidden, true, 'must close after full 12000ms post-mouseleave');
});

test('R3: dragging text inside #word-tip and slipping outside onto #content ignores mousemove/mouseup and blocks #selection-bar', async () => {
  const ctx = setupWordHoverHarness();
  const { h, clock } = ctx;
  const { textNode, coords } = await openAndBindWords(ctx, ['alpha', 'beta']);

  h.content.dispatchEvent({ type: 'mousemove', ...coords.alpha });
  await clock.advance(2000);
  assert.equal(h.wordTip.hidden, false);
  const callsAfterAlpha = h.dictCalls.length;

  // Enter #word-tip and start left-button drag inside #wt-defs
  h.wordTip.dispatchEvent({ type: 'mouseenter' });
  h.wtDefs.dispatchEvent({ type: 'mousedown', button: 0 });

  // Slip out of #word-tip bounds and move across #content words with button still held (buttons: 1)
  h.wordTip.dispatchEvent({ type: 'mouseleave' });
  h.content.dispatchEvent({ type: 'mousemove', buttons: 1, ...coords.beta });
  await clock.advance(20000);

  assert.equal(h.wordTip.hidden, false, 'dragging from #word-tip onto #content must NOT close or resume timer');
  assert.equal(h.wtWord.textContent, 'alpha');
  assert.equal(h.dictCalls.length, callsAfterAlpha, 'must NOT look up beta during #word-tip drag');

  // Simulate cross-boundary Selection (startContainer in #content before #word-tip in DOM, endContainer in #word-tip)
  const tipText = h.wtDefs.firstChild && h.wtDefs.firstChild.firstChild;
  assert.ok(tipText && tipText.nodeType === 3, 'expected definition text node inside #wt-defs');
  const crossRange = h.sandbox.document.createRange();
  crossRange.setStart(textNode, 0);
  crossRange.setEnd(tipText, tipText.nodeValue.length);
  setSelection(h.sandbox, crossRange, 'alpha 阿尔法');

  // Release mouse over #content (bubbles to document mouseup) followed by document click
  h.content.dispatchEvent({ type: 'mouseup', target: textNode.parentElement });
  h.dispatchDocEvent('click', { target: textNode.parentElement });

  assert.equal(h.selectionBar.hidden, true, 'cross-boundary drag from #word-tip must NOT open #selection-bar');
  assert.equal(h.sandbox.__reader.state.selectionBarOpen, false);
  assert.equal(h.wordTip.hidden, false, 'post-drag mouseup/click must NOT close #word-tip');
  assert.equal(h.wtWord.textContent, 'alpha');

  // Now that drag ended with pointer outside tip, 12s countdown resumes and closes at 12000ms
  await clock.advance(11999);
  assert.equal(h.wordTip.hidden, false);
  await clock.advance(1);
  assert.equal(h.wordTip.hidden, true);

  // Also verify window blur ends draggingInTip cleanly and cross-boundary #content->#word-tip range never opens #selection-bar
  h.content.dispatchEvent({ type: 'mousemove', ...coords.alpha });
  await clock.advance(2000);
  assert.equal(h.wordTip.hidden, false);

  h.wordTip.dispatchEvent({ type: 'mouseenter' });
  h.wtDefs.dispatchEvent({ type: 'mousedown', button: 0 });
  h.dispatchWinEvent('blur', {});
  h.wordTip.dispatchEvent({ type: 'mouseleave' });

  // After blur cleared draggingInTip, cross-boundary range (start in #content, end in #word-tip) still must NOT open #selection-bar
  const tipText2 = h.wtDefs.firstChild && h.wtDefs.firstChild.firstChild;
  const crossRange2 = h.sandbox.document.createRange();
  crossRange2.setStart(textNode, 0);
  crossRange2.setEnd(tipText2, tipText2.nodeValue.length);
  setSelection(h.sandbox, crossRange2, 'alpha 阿尔法');
  h.content.dispatchEvent({ type: 'mouseup', target: textNode.parentElement });
  assert.equal(h.selectionBar.hidden, true, 'annotation-anchor must reject Range whose endContainer is inside #word-tip');
  clearSelection(h.sandbox);

  // Normal hover over beta works again after blur cleared drag state
  h.content.dispatchEvent({ type: 'mousemove', ...coords.beta });
  await clock.advance(300);
  assert.equal(h.wordTip.hidden, true);
  await clock.advance(2000);
  assert.equal(h.wordTip.hidden, false);
  assert.equal(h.wtWord.textContent, 'beta');
});

/* ========================================================================== */
/* R4: 复用 + 生词本（右侧面板管理）且不添加“一键复制”按钮                         */
/* ========================================================================== */

test('R4: #wt-save-vocab reuses vocab + right-panel, resets keepalive, and no copy button exists in #word-tip', async () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'index.html'), 'utf8');
  const tipSectionMatch = /<div id="word-tip"[\s\S]*?<\/div>\s*<div id="selection-bar"/.exec(html);
  assert.ok(tipSectionMatch, 'index.html must contain #word-tip block');
  const tipHtml = tipSectionMatch[0];
  assert.ok(tipHtml.includes('id="wt-save-vocab"'), '#word-tip must expose #wt-save-vocab');
  assert.ok(tipHtml.includes('+ 生词本'), '#word-tip must keep "+ 生词本" label');
  assert.equal(/一键复制|复制释义|wt-copy/.test(tipHtml), false, '#word-tip must NOT add any copy button');

  const ctx = setupWordHoverHarness();
  const { h, clock } = ctx;
  const { coords } = await openAndBindWords(ctx, ['alpha', 'beta']);

  h.content.dispatchEvent({ type: 'mousemove', ...coords.alpha });
  await clock.advance(2000);
  assert.equal(h.wordTip.hidden, false);
  assert.equal(h.wtSaveVocab.textContent, '+ 生词本');

  // Consume 10000ms, enter tip, click + 生词本 -> toggles saved state & resets keepalive to 12000ms
  await clock.advance(10000);
  h.wordTip.dispatchEvent({ type: 'mouseenter' });
  h.wtSaveVocab.click();
  await clock.flushMicrotasks();

  assert.equal(h.sandbox.__reader.vocab.has('alpha'), true, 'vocab store must record alpha');
  assert.equal(h.wtSaveVocab.textContent, '★ 已收录');
  assert.equal(h.wtSaveVocab.getAttribute('aria-pressed'), 'true');

  // Open right panel via #btn-vocab-panel and verify alpha appears in vocab panel
  h.btnVocabPanel.click();
  assert.equal(h.rightPanel.hidden, false, '#btn-vocab-panel must open #right-panel');
  assert.ok(h.rightPanel.textContent.includes('alpha'), 'vocab panel must render saved word alpha');

  // Verify keepalive reset to full 12000ms after #wt-save-vocab click
  h.wordTip.dispatchEvent({ type: 'mouseleave' });
  await clock.advance(11999);
  assert.equal(h.wordTip.hidden, false, '#wt-save-vocab click must reset keepalive to 12000ms');
  await clock.advance(1);
  assert.equal(h.wordTip.hidden, true);
});

/* ========================================================================== */
/* R5: 右边缘回退取词、超 80 字转翻译、Loading/失败重试与 AbortSignal             */
/* ========================================================================== */

test('R5: wordAtPoint falls back to previous word on right-edge space/punctuation and skips double-space gaps', async () => {
  const ctx = setupWordHoverHarness({
    mdText: 'Quantum  entanglement, alpha photons.',
  });
  const { h, clock, setHits } = ctx;
  await clock.flushMicrotasks();
  await h.sandbox.__reader.openFile(ctx.docPath);
  await clock.flushMicrotasks();

  const p = h.content.querySelector('p');
  const textNode = p.firstChild;
  assert.ok(textNode && textNode.nodeType === 3);

  setHits([
    // Right edge of "Quantum" -> offset lands on trailing space
    { word: 'Quantum', textNode, x0: 10, x1: 50, y0: 100, y1: 120, offsetDelta: 'Quantum'.length },
    // Second space in "Quantum  entanglement" -> must NOT hit "Quantum"
    { word: 'Quantum', textNode, x0: 60, x1: 90, y0: 100, y1: 120, offsetDelta: 'Quantum'.length + 1 },
    // Right edge of "entanglement" -> offset lands on trailing comma
    { word: 'entanglement', textNode, x0: 110, x1: 150, y0: 100, y1: 120, offsetDelta: 'entanglement'.length },
    // Space after comma -> must NOT hit "entanglement"
    { word: 'entanglement', textNode, x0: 160, x1: 190, y0: 100, y1: 120, offsetDelta: 'entanglement'.length + 1 },
    // Right edge of "photons" -> offset lands on trailing period
    { word: 'photons', textNode, x0: 210, x1: 250, y0: 100, y1: 120, offsetDelta: 'photons'.length },
  ]);

  // 1) Space right after "Quantum" resolves to "Quantum"
  h.content.dispatchEvent({ type: 'mousemove', clientX: 20, clientY: 110 });
  await clock.advance(2000);
  assert.equal(h.wordTip.hidden, false);
  assert.equal(h.wtWord.textContent, 'quantum');
  h.wtClose.click();

  // 2) Second space in double-space gap returns null (no lookup)
  const callsBeforeGap = h.dictCalls.length;
  h.content.dispatchEvent({ type: 'mousemove', clientX: 70, clientY: 110 });
  await clock.advance(2500);
  assert.equal(h.wordTip.hidden, true);
  assert.equal(h.dictCalls.length, callsBeforeGap, 'second space must not fall back to previous word');

  // 3) Comma right after "entanglement" resolves to "entanglement"
  h.content.dispatchEvent({ type: 'mousemove', clientX: 120, clientY: 110 });
  await clock.advance(2000);
  assert.equal(h.wordTip.hidden, false);
  assert.equal(h.wtWord.textContent, 'entanglement');
  // Save to vocab to verify lazy getContext still extracts the full sentence on lookup
  h.wtSaveVocab.click();
  const savedItem = h.sandbox.__reader.vocab.state().items.find((it) => it.word === 'entanglement');
  assert.ok(savedItem && savedItem.context.includes('entanglement'), 'lazy getContext must populate sentence context');
  h.wtClose.click();

  // 4) Space after comma returns null (no lookup)
  const callsAfterComma = h.dictCalls.length;
  h.content.dispatchEvent({ type: 'mousemove', clientX: 170, clientY: 110 });
  await clock.advance(2500);
  assert.equal(h.wordTip.hidden, true);
  assert.equal(h.dictCalls.length, callsAfterComma, 'space after comma must not trigger lookup');

  // 5) Period right after "photons" resolves to "photons"
  h.content.dispatchEvent({ type: 'mousemove', clientX: 220, clientY: 110 });
  await clock.advance(2000);
  assert.equal(h.wordTip.hidden, false);
  assert.equal(h.wtWord.textContent, 'photon');
});

test('R5: lookupTextAtRect >80 chars uses /api/translate (truncating >500 chars), shows loading, aborts on close, and retries on error', async () => {
  let failNextDict = false;
  let holdNextDict = false;
  let releaseDict = null;
  const seenSignals = [];

  const longPhrase =
    'Quantum entanglement enables non-classical correlations across spatially separated photonic subsystems in modern optical experiments.';
  assert.ok(longPhrase.length > 80 && longPhrase.length < 500);
  const over500Phrase = (longPhrase + ' ').repeat(5).trim();
  assert.ok(over500Phrase.length > 500);

  const ctx = setupWordHoverHarness({
    mdText: over500Phrase,
    customFetch: async (u, init, jsonRes) => {
      if (init && init.signal) seenSignals.push(init.signal);
      if (u.pathname === '/api/dict') {
        if (holdNextDict) {
          holdNextDict = false;
          return new Promise((resolve, reject) => {
            if (init && init.signal) {
              init.signal.addEventListener('abort', () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
              });
            }
            releaseDict = () =>
              resolve(jsonRes(200, { word: 'Quantum', phonetic: 'ˈkwɒntəm', meanings: ['量子'], source: 'youdao' }));
          });
        }
        if (failNextDict) {
          failNextDict = false;
          return jsonRes(502, { error: '翻译服务暂时不可用' });
        }
      }
      return undefined;
    },
  });
  const { h, clock } = ctx;
  await clock.flushMicrotasks();
  await h.sandbox.__reader.openFile(ctx.docPath);
  await clock.flushMicrotasks();

  const p = h.content.querySelector('p');
  const textNode = p.firstChild;

  // 1) >80 chars selection via #sb-lookup goes to /api/translate instead of /api/dict
  const rLong = makeWordRange(h.sandbox.document, textNode, longPhrase);
  setSelection(h.sandbox, rLong, longPhrase);
  h.content.dispatchEvent({ type: 'mouseup', target: p });
  h.sandbox.document.getElementById('sb-lookup').click();
  await clock.flushMicrotasks();

  assert.equal(h.dictCalls.length, 0, '>80 chars lookup must NOT call /api/dict');
  assert.equal(h.translateRequests.length, 1, '>80 chars lookup must call /api/translate');
  assert.deepEqual(h.translateRequests[0], [longPhrase]);
  assert.equal(h.wordTip.hidden, false);
  assert.equal(h.wtWord.textContent, longPhrase.slice(0, 40) + '…');
  assert.ok(h.wtDefs.textContent.includes('译:' + longPhrase));
  assert.equal(h.wtFoot.textContent.includes('500'), false);
  h.wtClose.click();

  // 2) >500 chars selection truncates payload to 500 chars and notes truncation in footer
  const rOver = makeWordRange(h.sandbox.document, textNode, over500Phrase);
  setSelection(h.sandbox, rOver, over500Phrase);
  h.content.dispatchEvent({ type: 'mouseup', target: p });
  h.sandbox.document.getElementById('sb-lookup').click();
  await clock.flushMicrotasks();

  assert.equal(h.dictCalls.length, 0);
  assert.equal(h.translateRequests.length, 2);
  assert.equal(h.translateRequests[1][0].length, 500);
  assert.equal(h.translateRequests[1][0], over500Phrase.slice(0, 500));
  assert.ok(h.wtFoot.textContent.includes('500'), 'footer must note 500-char truncation');
  h.wtClose.click();

  // 3) In-flight lookup immediately shows loading state and closing aborts AbortSignal
  const rWord = makeWordRange(h.sandbox.document, textNode, 'Quantum');
  setSelection(h.sandbox, rWord, 'Quantum');
  holdNextDict = true;
  h.content.dispatchEvent({ type: 'mouseup', target: p });
  h.sandbox.document.getElementById('sb-lookup').click();

  assert.equal(h.wordTip.hidden, false, 'loading state must show #word-tip immediately');
  assert.equal(h.wtWord.textContent, 'Quantum');
  assert.ok(h.wtDefs.textContent.includes('正在查询'));
  const pendingSig = seenSignals[seenSignals.length - 1];
  assert.ok(pendingSig && pendingSig.aborted === false);

  h.wtClose.click();
  assert.equal(pendingSig.aborted, true, 'hideWordTip must abort in-flight lookup signal');
  assert.equal(h.wordTip.hidden, true);
  if (releaseDict) releaseDict();
  await clock.flushMicrotasks();
  assert.equal(h.wordTip.hidden, true, 'aborted lookup must stay hidden');

  // 4) Failed lookup shows visible error message and working Retry button instead of hiding
  setSelection(h.sandbox, rWord, 'Quantum');
  failNextDict = true;
  h.content.dispatchEvent({ type: 'mouseup', target: p });
  h.sandbox.document.getElementById('sb-lookup').click();
  await clock.flushMicrotasks();

  assert.equal(h.wordTip.hidden, false, 'failed lookup must NOT silently hide #word-tip');
  assert.ok(h.wtDefs.textContent.includes('翻译服务暂时不可用'), 'error message must be visible');
  const retryBtn = h.wtDefs.querySelector('.wt-retry-btn');
  assert.ok(retryBtn, 'error view must render a Retry button');
  assert.equal(retryBtn.textContent, '重试');

  retryBtn.click();
  await clock.flushMicrotasks();
  assert.equal(h.wordTip.hidden, false);
  assert.equal(h.wtWord.textContent, 'quantum');
  assert.ok(h.wtDefs.textContent.includes('量子'), 'clicking Retry must re-fetch and render meanings');
});
