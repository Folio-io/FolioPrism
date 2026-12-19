'use strict';

/** 翻译模块运行底座：外部工具探测缓存、子进程生命周期管理、后台任务进度表与过期缓存清理 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');

const TOOL_TTL_MS = 30000, TOOL_EMPTY_TTL_MS = 10000;
const CACHE_LIMITS = { ttsDays: 30, ttsBytes: 500 * 1024 * 1024, pdfDays: 90, pdfBytes: 2 * 1024 * 1024 * 1024 };
const EXIT_HOOK_SYM = Symbol.for('folioprism.translator.exitHook');
const EXIT_REG_SYM = Symbol.for('folioprism.translator.exitRegistered');

function whichBinary(name, opts = {}) {
  const cmd = (opts.platform || process.platform) === 'win32' ? 'where.exe' : 'which';
  const execFn = opts.execFileSync || cp.execFileSync, existsFn = opts.existsSync || fs.existsSync;
  try {
    const first = String(execFn(cmd, [name], { encoding: 'utf8', windowsHide: true, timeout: 5000 })).split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first && existsFn(first)) return first;
  } catch (_) {}
  return '';
}

function uvToolDirs(opts = {}) {
  const plat = opts.platform || process.platform, env = opts.env || process.env, home = opts.home || os.homedir();
  const pm = plat === 'win32' ? path.win32 : path.posix, dirs = [];
  const push = (d) => { if (d && !dirs.includes(d)) dirs.push(d); };
  if (env.UV_TOOL_DIR) push(env.UV_TOOL_DIR);
  if (plat === 'win32') push(pm.join(env.APPDATA || pm.join(home, 'AppData', 'Roaming'), 'uv', 'tools'));
  else {
    if (env.XDG_DATA_HOME) push(pm.join(env.XDG_DATA_HOME, 'uv', 'tools'));
    push(pm.join(home, '.local', 'share', 'uv', 'tools'));
    if (plat === 'darwin') push(pm.join(home, 'Library', 'Application Support', 'uv', 'tools'));
  }
  return dirs;
}

function uvToolBinCandidates(toolName, binNames, opts = {}) {
  const plat = opts.platform || process.platform, pm = plat === 'win32' ? path.win32 : path.posix, sub = plat === 'win32' ? 'Scripts' : 'bin';
  return uvToolDirs(opts).flatMap((base) => binNames.map((bin) => pm.join(base, toolName, sub, bin)));
}

function killProcessTree(child, opts = {}) {
  if (!child || child.exitCode !== null) return;
  const plat = opts.platform || process.platform, spawnFn = opts.spawn || cp.spawn, killFn = opts.kill || process.kill;
  try {
    if (plat === 'win32' && child.pid) { spawnFn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', detached: false })?.unref?.(); return; }
    if (plat !== 'win32' && child.pid) { try { killFn(-child.pid, 'SIGTERM'); return; } catch (_) {} }
  } catch (_) {}
  try { child.kill('SIGTERM'); } catch (_) {}
}

function firstExisting(list) {
  for (const item of list) { const p = typeof item === 'function' ? item() : item; if (p && fs.existsSync(p)) return p; }
  return '';
}

function hasValidLocalModelDir(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  const dirs = [dir];
  try { for (const ent of fs.readdirSync(dir, { withFileTypes: true })) if (ent.isDirectory()) dirs.push(path.join(dir, ent.name)); } catch (_) {}
  for (const d of dirs) {
    if (!fs.existsSync(path.join(d, 'tokens.txt'))) continue;
    if (fs.existsSync(path.join(d, 'model-steps-3.onnx')) && fs.existsSync(path.join(d, 'lexicon.txt')) &&
      (fs.existsSync(path.join(d, 'vocos-16khz-univ.onnx')) || fs.existsSync(path.join(dir, 'vocos-16khz-univ.onnx')))) return true;
    try { if (fs.readdirSync(d).some((f) => f.endsWith('.onnx') && !f.toLowerCase().includes('vocos'))) return true; } catch (_) {}
  }
  return false;
}

function createRuntime({ configStore, getActivePdfJob, hasNativeEdgeTts }) {
  const isWin = process.platform === 'win32', pyBins = isWin ? ['python.exe'] : ['python', 'python3'];
  const toolCache = new Map();
  const invalidateToolCache = () => toolCache.clear();

  function findTool(key, probe) {
    const hit = toolCache.get(key), now = Date.now();
    if (hit && now - hit.at < (hit.val ? TOOL_TTL_MS : TOOL_EMPTY_TTL_MS)) return hit.val;
    const val = probe() || '';
    toolCache.set(key, { val, at: now });
    return val;
  }

  const siblingPy = (exe) => (exe ? firstExisting(pyBins.map((n) => path.join(path.dirname(exe), n))) : '');
  const uvTool = (key, name, cfgPath, winExtra) => findTool(key, () => {
    const home = os.homedir(), bin = isWin ? `${name}.exe` : name;
    return firstExisting([cfgPath, ...uvToolBinCandidates(name, [bin]), path.join(home, '.local', 'bin', bin), ...(isWin && winExtra ? [path.join(home, '.local', 'bin', name)] : []), () => whichBinary(name)]);
  });

  const findUv = () => findTool('uv', () => {
    const h = os.homedir();
    const cands = isWin
      ? [path.join(h, '.local', 'bin', 'uv.exe'), path.join(h, '.cargo', 'bin', 'uv.exe'), path.join(process.env.LOCALAPPDATA || '', 'Programs', 'uv', 'uv.exe')]
      : [path.join(h, '.local', 'bin', 'uv'), path.join(h, '.cargo', 'bin', 'uv'), '/opt/homebrew/bin/uv', '/usr/local/bin/uv'];
    return firstExisting([configStore.getConfig().install.uvPath, ...cands, () => whichBinary('uv')]);
  });
  const findPdf2zh = () => uvTool('pdf2zh', 'pdf2zh', configStore.getConfig().pdf.pdf2zhPath, true);
  const findEdgeTts = () => uvTool('edgeTts', 'edge-tts', configStore.getConfig().tts.edgeTtsPath, false);
  const toolPythonPath = () => { const c = uvToolBinCandidates('pdf2zh', pyBins); return firstExisting(c) || c[0] || ''; };
  const findPdf2zhPython = () => findTool('pdf2zhPython', () => { const e = findPdf2zh(); return e ? (siblingPy(e) || firstExisting(uvToolBinCandidates('pdf2zh', pyBins))) : ''; });
  const findEdgeTtsPython = () => findTool('edgeTtsPython', () => { const e = findEdgeTts(); return e ? (siblingPy(e) || firstExisting(uvToolBinCandidates('edge-tts', pyBins))) : ''; });
  const findLocalTtsPython = () => findTool('localTtsPython', () => {
    const v = configStore.LOCAL_TTS_VENV_DIR;
    return firstExisting([configStore.getConfig().tts.localPythonPath, ...(v ? [path.join(v, 'Scripts', 'python.exe'), path.join(v, 'bin', 'python'), path.join(v, 'bin', 'python3')] : [])]);
  });
  const findLocalTtsModelDir = () => findTool('localTtsModelDir', () => {
    const c = configStore.getConfig().tts.localModelDir, d = configStore.LOCAL_TTS_MODEL_DIR;
    return c && hasValidLocalModelDir(c) ? c : (hasValidLocalModelDir(d) ? d : '');
  });

  function engineInfo() {
    const exe = findPdf2zh(), ttsExe = findEdgeTts(), py = findPdf2zhPython();
    const localPy = findLocalTtsPython(), localModelDir = findLocalTtsModelDir();
    const nativeEdge = typeof hasNativeEdgeTts === 'function' ? Boolean(hasNativeEdgeTts()) : (typeof WebSocket === 'function' && process.env.FOLIOPRISM_DISABLE_NATIVE_TTS !== '1');
    return {
      available: !!exe, path: exe, uv: findUv(), toolPython: py || '',
      tts: {
        available: !!(ttsExe || nativeEdge), native: nativeEdge, path: ttsExe,
        local: { available: !!(localPy && localModelDir), python: localPy || '', modelDir: localModelDir || '', modelName: 'matcha-icefall-zh-en' },
      },
      hint: exe ? '' : '首次使用请点「安装 / 修复 PDF 引擎」，会通过 uv 安装 PDFMathTranslate（pdf2zh）。',
    };
  }
  const status = () => ({ engine: engineInfo(), config: configStore.publicConfig(), cacheDir: configStore.PDF_CACHE_DIR });

  const jobs = new Map(), activeChildren = new Set();
  let jobSeq = 0;

  function trackChild(child) {
    if (!child) return child;
    activeChildren.add(child);
    const drop = () => activeChildren.delete(child);
    child.on('close', drop); child.on('error', drop);
    return child;
  }
  const killChild = (child) => killProcessTree(child);
  function killTrackedChildren() { for (const c of Array.from(activeChildren)) killChild(c); activeChildren.clear(); }

  process[EXIT_HOOK_SYM] = () => { for (const c of activeChildren) try { c.kill(); } catch (_) {} };
  if (!process[EXIT_REG_SYM]) { process[EXIT_REG_SYM] = true; process.on('exit', () => process[EXIT_HOOK_SYM]?.()); }

  function createJob(kind, meta) {
    const id = `${Date.now().toString(36)}-${(++jobSeq).toString(36)}`;
    const job = { id, kind, status: 'running', progress: 0, log: [], error: '', meta: meta || {}, startedAt: Date.now(), endedAt: 0, child: null };
    jobs.set(id, job);
    if (jobs.size > 20) {
      for (const j of Array.from(jobs.values()).sort((a, b) => a.startedAt - b.startedAt).slice(0, jobs.size - 20)) if (j.status !== 'running') jobs.delete(j.id);
    }
    return job;
  }

  function pushLog(job, chunk) {
    const text = String(chunk || '');
    for (const line of text.split(/\r\n|\n|\r/)) if (line.trim()) job.log.push(line.slice(0, 500));
    if (job.log.length > 300) job.log.splice(0, job.log.length - 300);
    const ms = text.match(/(\d{1,3})%/g);
    if (ms?.length) { const p = parseInt(ms[ms.length - 1], 10); if (Number.isFinite(p)) job.progress = Math.max(job.progress, Math.min(99, p)); }
  }

  const publicJob = (job) => (!job ? null : {
    id: job.id, kind: job.kind, status: job.status, progress: job.progress, error: job.error,
    log: job.log.slice(-120), meta: job.meta ? structuredClone(job.meta) : {},
    startedAt: job.startedAt, endedAt: job.endedAt, elapsed: Math.round(((job.endedAt || Date.now()) - job.startedAt) / 1000),
  });
  const getJob = (id) => publicJob(jobs.get(String(id || '')));

  const removePath = (full) => fs.promises.rm(full, { recursive: true, force: true }).catch(() => {});
  async function entrySize(full, isDir) {
    if (!isDir) return fs.promises.stat(full).then((s) => s.size, () => 0);
    let total = 0;
    for (const it of await fs.promises.readdir(full, { withFileTypes: true }).catch(() => [])) total += await entrySize(path.join(full, it.name), it.isDirectory());
    return total;
  }

  async function pruneCacheDir(dir, opts) {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => null);
    if (!entries) return;
    const now = Date.now(), ageMs = opts.days * 86400000, items = [], activePdf = getActivePdfJob?.();
    for (const d of entries) {
      if ((opts.dirsOnly ? !d.isDirectory() : !d.isFile()) || (activePdf?.status === 'running' && activePdf.meta.key === d.name)) continue;
      const full = path.join(dir, d.name), st = await fs.promises.stat(full).catch(() => null);
      if (!st) continue;
      if (now - st.mtimeMs > ageMs) { await removePath(full); continue; }
      items.push({ full, mtime: st.mtimeMs, size: opts.dirsOnly ? await entrySize(full, true) : st.size });
    }
    let total = items.reduce((n, it) => n + it.size, 0);
    if (total <= opts.bytes) return;
    items.sort((a, b) => a.mtime - b.mtime);
    for (const it of items) { if (total <= opts.bytes) break; await removePath(it.full); total -= it.size; }
  }

  function scheduleCachePrune() {
    setTimeout(() => {
      void pruneCacheDir(configStore.TTS_CACHE_DIR, { days: CACHE_LIMITS.ttsDays, bytes: CACHE_LIMITS.ttsBytes, dirsOnly: false });
      void pruneCacheDir(configStore.PDF_CACHE_DIR, { days: CACHE_LIMITS.pdfDays, bytes: CACHE_LIMITS.pdfBytes, dirsOnly: true });
    }, 4000).unref?.();
  }

  return {
    invalidateToolCache, resetToolCache: invalidateToolCache, which: whichBinary,
    findUv, findPdf2zh, findPdf2zhPython, findEdgeTts, findEdgeTtsPython, findLocalTtsPython, findLocalTtsModelDir,
    toolPythonPath, engineInfo, status, trackChild, killChild, killTrackedChildren,
    createJob, pushLog, publicJob, getJob, pruneCacheDir, scheduleCachePrune,
  };
}

module.exports = { createRuntime, CACHE_LIMITS, whichBinary, uvToolDirs, uvToolBinCandidates, killProcessTree };
