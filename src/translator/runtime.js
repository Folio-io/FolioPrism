'use strict';

/**
 * 翻译模块运行底座：外部工具探测缓存、子进程生命周期管理、后台任务进度表与过期缓存清理
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');

const TOOL_CACHE_TTL_EMPTY = 10000;

const CACHE_LIMITS = {
  ttsDays: 30,
  ttsBytes: 500 * 1024 * 1024,
  pdfDays: 90,
  pdfBytes: 2 * 1024 * 1024 * 1024,
};

const EXIT_HOOK_SYM = Symbol.for('folioprism.translator.exitHook');
const EXIT_REG_SYM = Symbol.for('folioprism.translator.exitRegistered');

/** 跨平台查找 PATH 中的可执行文件（Windows 用 where.exe，macOS / Linux 用 which） */
function whichBinary(name, opts) {
  const o = opts || {};
  const platform = o.platform || process.platform;
  const execFileSyncFn = o.execFileSync || cp.execFileSync;
  const existsSyncFn = o.existsSync || fs.existsSync;
  const cmd = platform === 'win32' ? 'where.exe' : 'which';
  try {
    const out = execFileSyncFn(cmd, [name], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    const first = String(out).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    if (first && existsSyncFn(first)) return first;
  } catch (_) {
    /* 不在 PATH 里 */
  }
  return '';
}

/** 跨平台计算 uv tools 安装目录候选列表（遵循 UV_TOOL_DIR / APPDATA / XDG_DATA_HOME） */
function uvToolDirs(opts) {
  const o = opts || {};
  const platform = o.platform || process.platform;
  const env = o.env || process.env;
  const home = o.home || os.homedir();
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const dirs = [];
  const push = (d) => {
    if (d && !dirs.includes(d)) dirs.push(d);
  };
  if (env.UV_TOOL_DIR) push(env.UV_TOOL_DIR);
  if (platform === 'win32') {
    const appData = env.APPDATA || pathMod.join(home, 'AppData', 'Roaming');
    push(pathMod.join(appData, 'uv', 'tools'));
  } else {
    if (env.XDG_DATA_HOME) push(pathMod.join(env.XDG_DATA_HOME, 'uv', 'tools'));
    push(pathMod.join(home, '.local', 'share', 'uv', 'tools'));
    if (platform === 'darwin') {
      push(pathMod.join(home, 'Library', 'Application Support', 'uv', 'tools'));
    }
  }
  return dirs;
}

/** 跨平台构建 uv 工具目录内可执行文件候选路径 */
function uvToolBinCandidates(toolName, binNames, opts) {
  const o = opts || {};
  const platform = o.platform || process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const subDir = platform === 'win32' ? 'Scripts' : 'bin';
  const out = [];
  for (const base of uvToolDirs(o)) {
    for (const bin of binNames) {
      out.push(pathMod.join(base, toolName, subDir, bin));
    }
  }
  return out;
}

/** 跨平台终止子进程树：Windows 用 taskkill /T /F，POSIX 优先向进程组发 SIGTERM */
function killProcessTree(child, opts) {
  if (!child || child.exitCode !== null) return;
  const o = opts || {};
  const platform = o.platform || process.platform;
  const spawnFn = o.spawn || cp.spawn;
  const killFn = o.kill || process.kill;

  try {
    if (platform === 'win32' && child.pid) {
      const tk = spawnFn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        detached: false,
      });
      if (tk && tk.unref) tk.unref();
      return;
    }
    if (platform !== 'win32' && child.pid) {
      try {
        killFn(-child.pid, 'SIGTERM');
        return;
      } catch (_) {
        /* 非进程组首进程时会抛 ESRCH，回退到直接杀子进程 */
      }
    }
  } catch (_) {
    /* 落到 child.kill */
  }
  try {
    child.kill('SIGTERM');
  } catch (_) {
    /* ignore */
  }
}

function createRuntime({ configStore, getActivePdfJob }) {
  /* ------------------------------------------------------------------ */
  /* 可执行文件探测                                                        */
  /* ------------------------------------------------------------------ */

  const toolCache = {
    uv: null,
    pdf2zh: null,
    edgeTts: null,
    edgeTtsPython: null,
    localTtsPython: null,
    localTtsModelDir: null,
  };

  function invalidateToolCache() {
    toolCache.uv = null;
    toolCache.pdf2zh = null;
    toolCache.edgeTts = null;
    toolCache.edgeTtsPython = null;
    toolCache.localTtsPython = null;
    toolCache.localTtsModelDir = null;
  }

  function getCachedTool(key, probeFn) {
    const entry = toolCache[key];
    if (entry) {
      if (entry.value) {
        if (fs.existsSync(entry.value)) return entry.value;
      } else if (Date.now() - entry.at < TOOL_CACHE_TTL_EMPTY) {
        return '';
      }
    }
    const value = probeFn() || '';
    toolCache[key] = { value, at: Date.now() };
    return value;
  }

  function which(name) {
    return whichBinary(name);
  }

  function firstExisting(list) {
    for (const item of list) {
      const p = typeof item === 'function' ? item() : item;
      if (p && fs.existsSync(p)) return p;
    }
    return '';
  }

  function findUv() {
    const cfg = configStore.getConfig();
    if (cfg.install.uvPath && fs.existsSync(cfg.install.uvPath)) return cfg.install.uvPath;
    return getCachedTool('uv', () => {
      const home = os.homedir();
      const candidates =
        process.platform === 'win32'
          ? [
              path.join(home, '.local', 'bin', 'uv.exe'),
              path.join(home, '.cargo', 'bin', 'uv.exe'),
              path.join(process.env.LOCALAPPDATA || '', 'Programs', 'uv', 'uv.exe'),
            ]
          : [
              path.join(home, '.local', 'bin', 'uv'),
              path.join(home, '.cargo', 'bin', 'uv'),
              '/opt/homebrew/bin/uv',
              '/usr/local/bin/uv',
            ];
      candidates.push(() => which('uv'));
      return firstExisting(candidates);
    });
  }

  function findPdf2zh() {
    const cfg = configStore.getConfig();
    if (cfg.pdf.pdf2zhPath && fs.existsSync(cfg.pdf.pdf2zhPath)) return cfg.pdf.pdf2zhPath;
    return getCachedTool('pdf2zh', () => {
      const home = os.homedir();
      const isWin = process.platform === 'win32';
      const candidates = [
        ...uvToolBinCandidates('pdf2zh', isWin ? ['pdf2zh.exe'] : ['pdf2zh']),
        ...(isWin
          ? [path.join(home, '.local', 'bin', 'pdf2zh.exe'), path.join(home, '.local', 'bin', 'pdf2zh')]
          : [path.join(home, '.local', 'bin', 'pdf2zh')]),
        () => which('pdf2zh'),
      ];
      return firstExisting(candidates);
    });
  }

  function findEdgeTts() {
    const cfg = configStore.getConfig();
    if (cfg.tts.edgeTtsPath && fs.existsSync(cfg.tts.edgeTtsPath)) return cfg.tts.edgeTtsPath;
    return getCachedTool('edgeTts', () => {
      const home = os.homedir();
      const isWin = process.platform === 'win32';
      // 优先用 uv 工具目录里的新版：PATH 上可能有别的项目装的旧版（协议会失效）
      const candidates = [
        ...uvToolBinCandidates('edge-tts', isWin ? ['edge-tts.exe'] : ['edge-tts']),
        ...(isWin
          ? [path.join(home, '.local', 'bin', 'edge-tts.exe')]
          : [path.join(home, '.local', 'bin', 'edge-tts')]),
        () => which('edge-tts'),
      ];
      return firstExisting(candidates);
    });
  }

  function findEdgeTtsPython() {
    const exe = findEdgeTts();
    if (!exe) return '';
    const isWin = process.platform === 'win32';
    const pyNames = isWin ? ['python.exe'] : ['python', 'python3'];
    const sibling = firstExisting(pyNames.map((n) => path.join(path.dirname(exe), n)));
    if (sibling) return sibling;
    return getCachedTool('edgeTtsPython', () =>
      firstExisting(uvToolBinCandidates('edge-tts', pyNames))
    );
  }

  function toolPythonPath() {
    const isWin = process.platform === 'win32';
    const candidates = uvToolBinCandidates('pdf2zh', isWin ? ['python.exe'] : ['python', 'python3']);
    return firstExisting(candidates) || candidates[0] || '';
  }

  function findPdf2zhPython() {
    const exe = findPdf2zh();
    if (!exe) return '';
    const isWin = process.platform === 'win32';
    const pyNames = isWin ? ['python.exe'] : ['python', 'python3'];
    const sibling = firstExisting(pyNames.map((n) => path.join(path.dirname(exe), n)));
    if (sibling) return sibling;
    const uvPy = toolPythonPath();
    return uvPy && fs.existsSync(uvPy) ? uvPy : '';
  }

  function hasValidLocalModelDir(dir) {
    if (!dir || !fs.existsSync(dir)) return false;
    const dirs = [dir];
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.isDirectory()) dirs.push(path.join(dir, ent.name));
      }
    } catch (_) {
      /* ignore */
    }
    for (const d of dirs) {
      if (!fs.existsSync(path.join(d, 'tokens.txt'))) continue;
      const hasMatcha =
        fs.existsSync(path.join(d, 'model-steps-3.onnx')) &&
        fs.existsSync(path.join(d, 'lexicon.txt')) &&
        (fs.existsSync(path.join(d, 'vocos-16khz-univ.onnx')) ||
          fs.existsSync(path.join(dir, 'vocos-16khz-univ.onnx')));
      if (hasMatcha) return true;
      try {
        const onnx = fs.readdirSync(d).some((f) => f.endsWith('.onnx') && !f.toLowerCase().includes('vocos'));
        if (onnx) return true;
      } catch (_) {
        /* ignore */
      }
    }
    return false;
  }

  function findLocalTtsPython() {
    const cfg = configStore.getConfig();
    if (cfg.tts.localPythonPath && fs.existsSync(cfg.tts.localPythonPath)) {
      return cfg.tts.localPythonPath;
    }
    return getCachedTool('localTtsPython', () => {
      const venv = configStore.LOCAL_TTS_VENV_DIR;
      if (!venv) return '';
      return firstExisting([
        path.join(venv, 'Scripts', 'python.exe'),
        path.join(venv, 'bin', 'python'),
        path.join(venv, 'bin', 'python3'),
      ]);
    });
  }

  function findLocalTtsModelDir() {
    const cfg = configStore.getConfig();
    if (cfg.tts.localModelDir && hasValidLocalModelDir(cfg.tts.localModelDir)) {
      return cfg.tts.localModelDir;
    }
    return getCachedTool('localTtsModelDir', () => {
      const defDir = configStore.LOCAL_TTS_MODEL_DIR;
      return hasValidLocalModelDir(defDir) ? defDir : '';
    });
  }

  function engineInfo() {
    const exe = findPdf2zh();
    const ttsExe = findEdgeTts();
    const py = findPdf2zhPython();
    const localPy = findLocalTtsPython();
    const localModelDir = findLocalTtsModelDir();
    return {
      available: !!exe,
      path: exe,
      uv: findUv(),
      toolPython: py || '',
      tts: {
        available: !!ttsExe,
        path: ttsExe,
        local: {
          available: !!(localPy && localModelDir),
          python: localPy || '',
          modelDir: localModelDir || '',
          modelName: 'matcha-icefall-zh-en',
        },
      },
      hint: exe ? '' : '首次使用请点「安装 / 修复 PDF 引擎」，会通过 uv 安装 PDFMathTranslate（pdf2zh）。',
    };
  }

  function status() {
    return {
      engine: engineInfo(),
      config: configStore.publicConfig(),
      cacheDir: configStore.PDF_CACHE_DIR,
    };
  }

  /* ------------------------------------------------------------------ */
  /* 任务管理与子进程生命周期                                              */
  /* ------------------------------------------------------------------ */

  const jobs = new Map();
  let jobSeq = 0;

  /** 所有由阅读器拉起的子进程（pdf2zh / uv / edge-tts），退出时统一清理 */
  const activeChildren = new Set();

  function trackChild(child) {
    if (!child) return child;
    activeChildren.add(child);
    const drop = () => activeChildren.delete(child);
    child.on('close', drop);
    child.on('error', drop);
    return child;
  }

  /** 跨平台终止子进程树（Windows taskkill /T /F；POSIX 优先 SIGTERM 进程组） */
  function killChild(child) {
    return killProcessTree(child);
  }

  function killTrackedChildren() {
    for (const c of Array.from(activeChildren)) killChild(c);
    activeChildren.clear();
  }

  // 单槽位退出钩子：反复重载 translator 模块（如单元测试）不会累积 MaxListeners
  process[EXIT_HOOK_SYM] = () => {
    for (const c of activeChildren) {
      try {
        c.kill();
      } catch (_) {
        /* ignore */
      }
    }
  };
  if (!process[EXIT_REG_SYM]) {
    process[EXIT_REG_SYM] = true;
    process.on('exit', () => {
      const fn = process[EXIT_HOOK_SYM];
      if (typeof fn === 'function') fn();
    });
  }

  function createJob(kind, meta) {
    const id = Date.now().toString(36) + '-' + (++jobSeq).toString(36);
    const job = {
      id,
      kind,
      status: 'running',
      progress: 0,
      log: [],
      error: '',
      meta: meta || {},
      startedAt: Date.now(),
      endedAt: 0,
      child: null,
    };
    jobs.set(id, job);
    // 只保留最近 20 个任务，避免内存增长
    if (jobs.size > 20) {
      const old = Array.from(jobs.values()).sort((a, b) => a.startedAt - b.startedAt);
      for (const j of old.slice(0, jobs.size - 20)) {
        if (j.status !== 'running') jobs.delete(j.id);
      }
    }
    return job;
  }

  function pushLog(job, chunk) {
    const text = String(chunk || '');
    for (const line of text.split(/\r\n|\n|\r/)) {
      if (!line.trim()) continue;
      job.log.push(line.slice(0, 500));
    }
    if (job.log.length > 300) job.log.splice(0, job.log.length - 300);
    const ms = text.match(/(\d{1,3})%/g);
    if (ms && ms.length) {
      const p = parseInt(ms[ms.length - 1], 10);
      if (Number.isFinite(p)) job.progress = Math.max(job.progress, Math.min(99, p));
    }
  }

  function publicJob(job) {
    if (!job) return null;
    return {
      id: job.id,
      kind: job.kind,
      status: job.status,
      progress: job.progress,
      error: job.error,
      log: job.log.slice(-120),
      meta: job.meta ? JSON.parse(JSON.stringify(job.meta)) : {},
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      elapsed: Math.round(((job.endedAt || Date.now()) - job.startedAt) / 1000),
    };
  }

  function getJob(id) {
    return publicJob(jobs.get(String(id || '')));
  }

  /* ------------------------------------------------------------------ */
  /* 缓存清理                                                             */
  /* ------------------------------------------------------------------ */

  async function removePath(full) {
    try {
      await fs.promises.rm(full, { recursive: true, force: true });
    } catch (_) {
      /* 文件被占用时下次启动再清 */
    }
  }

  async function entrySize(full, isDir) {
    if (!isDir) {
      try {
        return (await fs.promises.stat(full)).size;
      } catch (_) {
        return 0;
      }
    }
    let total = 0;
    let items = [];
    try {
      items = await fs.promises.readdir(full, { withFileTypes: true });
    } catch (_) {
      return 0;
    }
    for (const it of items) {
      total += await entrySize(path.join(full, it.name), it.isDirectory());
    }
    return total;
  }

  /** 按「过期时间 + 总容量」清理一个缓存目录；超容量时从最旧的开始删 */
  async function pruneCacheDir(dir, opts) {
    let entries = [];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    const now = Date.now();
    const ageMs = opts.days * 24 * 60 * 60 * 1000;
    const items = [];
    const activePdfJob = typeof getActivePdfJob === 'function' ? getActivePdfJob() : null;

    for (const d of entries) {
      if (opts.dirsOnly && !d.isDirectory()) continue;
      if (!opts.dirsOnly && !d.isFile()) continue;
      // 正在写入的翻译任务目录不能清
      if (activePdfJob && activePdfJob.status === 'running' && activePdfJob.meta.key === d.name) continue;
      const full = path.join(dir, d.name);
      let st;
      try {
        st = await fs.promises.stat(full);
      } catch (_) {
        continue;
      }
      if (now - st.mtimeMs > ageMs) {
        await removePath(full);
        continue;
      }
      items.push({ full, mtime: st.mtimeMs, size: opts.dirsOnly ? await entrySize(full, true) : st.size });
    }

    let total = items.reduce((n, it) => n + it.size, 0);
    if (total <= opts.bytes) return;
    items.sort((a, b) => a.mtime - b.mtime);
    for (const it of items) {
      if (total <= opts.bytes) break;
      await removePath(it.full);
      total -= it.size;
    }
  }

  /** 启动后延迟执行，避免和首屏抢 I/O */
  function scheduleCachePrune() {
    const timer = setTimeout(() => {
      pruneCacheDir(configStore.TTS_CACHE_DIR, {
        days: CACHE_LIMITS.ttsDays,
        bytes: CACHE_LIMITS.ttsBytes,
        dirsOnly: false,
      });
      pruneCacheDir(configStore.PDF_CACHE_DIR, {
        days: CACHE_LIMITS.pdfDays,
        bytes: CACHE_LIMITS.pdfBytes,
        dirsOnly: true,
      });
    }, 4000);
    if (timer.unref) timer.unref();
  }

  return {
    invalidateToolCache,
    findUv,
    findPdf2zh,
    findPdf2zhPython,
    findEdgeTts,
    findEdgeTtsPython,
    findLocalTtsPython,
    findLocalTtsModelDir,
    toolPythonPath,
    engineInfo,
    status,
    trackChild,
    killChild,
    killTrackedChildren,
    createJob,
    pushLog,
    publicJob,
    getJob,
    pruneCacheDir,
    scheduleCachePrune,
  };
}

module.exports = {
  createRuntime,
  CACHE_LIMITS,
  whichBinary,
  uvToolDirs,
  uvToolBinCandidates,
  killProcessTree,
};
