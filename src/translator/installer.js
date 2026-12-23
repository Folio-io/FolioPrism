'use strict';

/** 引擎安装器（uv tool install pdf2zh / edge-tts 及可选离线语音 sherpa-onnx 独立解耦流程） */

const cp = require('node:child_process');
const path = require('node:path');
const VALID_INSTALL_TARGETS = new Set(['all', 'pdf2zh', 'edge-tts', 'local-tts']);

const LOCAL_TTS_MODEL_DOWNLOAD_PY = `
import os, shutil, sys, tarfile, urllib.request
dest = sys.argv[1]; os.makedirs(dest, exist_ok=True)
req = ("model-steps-3.onnx", "tokens.txt", "lexicon.txt", "vocos-16khz-univ.onnx")
has_all = lambda: all(os.path.isfile(os.path.join(dest, f)) for f in req)
def dl(u, out):
    print("下载: " + u, flush=True)
    with urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": "FolioPrism"}), timeout=180) as r, open(out, "wb") as fp: shutil.copyfileobj(r, fp)
if not has_all():
    try:
        from huggingface_hub import snapshot_download
        print("尝试从 HuggingFace / 镜像拉取 csukuangfj/matcha-icefall-zh-en ...", flush=True)
        snapshot_download("csukuangfj/matcha-icefall-zh-en", local_dir=dest)
    except Exception as e: print("HuggingFace 拉取失败，尝试 GitHub Releases 回退: " + str(e), flush=True)
if not all(os.path.isfile(os.path.join(dest, f)) for f in req[:3]):
    tbz = os.path.join(dest, "matcha-icefall-zh-en.tar.bz2")
    dl("https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/matcha-icefall-zh-en.tar.bz2", tbz)
    with tarfile.open(tbz, "r:bz2") as tf:
        for m in tf.getmembers():
            p = m.name.split("/", 1)
            rel = p[1] if len(p) > 1 and p[0] == "matcha-icefall-zh-en" else m.name
            if not rel or ".." in rel.split("/") or os.path.isabs(rel): continue
            out = os.path.join(dest, rel)
            if m.isdir(): os.makedirs(out, exist_ok=True)
            elif m.isfile():
                os.makedirs(os.path.dirname(out), exist_ok=True)
                src = tf.extractfile(m)
                if src:
                    with src, open(out, "wb") as fp: shutil.copyfileobj(src, fp)
    try: os.remove(tbz)
    except OSError: pass
voc = os.path.join(dest, "vocos-16khz-univ.onnx")
if not os.path.isfile(voc):
    hf = os.environ.get("HF_ENDPOINT", "https://hf-mirror.com").rstrip("/"); last = None
    for u in (hf + "/csukuangfj/matcha-icefall-zh-en/resolve/main/vocos-16khz-univ.onnx", "https://github.com/k2-fsa/sherpa-onnx/releases/download/vocoder-models/vocos-16khz-univ.onnx"):
        try:
            dl(u, voc)
            if os.path.isfile(voc) and os.path.getsize(voc) > 1024: break
        except Exception as e: last = e
    if not os.path.isfile(voc): raise RuntimeError("vocoder 下载失败: " + str(last))
if not has_all(): raise RuntimeError("模型文件不完整")
print("离线语音模型就绪: " + dest, flush=True)
`.trim();

function createInstaller({ configStore, runtime, tts, localTts }) {
  const { findUv, findPdf2zhPython, findLocalTtsPython, toolPythonPath, invalidateToolCache, engineInfo, createJob, pushLog, publicJob, trackChild, killChild } = runtime;
  let activeInstallJob = null;
  const abortActiveInstallJob = () => { if (activeInstallJob?.status === 'running') activeInstallJob.aborted = true; };

  function startInstall(opts) {
    if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) throw Object.assign(new Error('无效的安装参数'), { code: 'invalid-target' });
    const o = opts || {};
    const target = o.target === undefined ? 'all' : (typeof o.target === 'string' && VALID_INSTALL_TARGETS.has(o.target) ? o.target : null);
    if (!target) throw Object.assign(new Error(`不支持的安装目标：${String(o.target)}`), { code: 'invalid-target' });
    if (activeInstallJob?.status === 'running') throw Object.assign(new Error('已有安装任务正在运行，请等待完成'), { code: 'install-busy', job: publicJob(activeInstallJob) });
    const uv = findUv();
    if (!uv) throw Object.assign(new Error('没有找到 uv。请先安装 uv（https://docs.astral.sh/uv/），再点安装。'), { code: 'uv-missing' });

    const want = { pdf2zh: target === 'all' || target === 'pdf2zh', edgeTts: target === 'all' || target === 'edge-tts', localTts: target === 'local-tts' };
    const job = createJob('install', {
      uv, target, partial: false,
      results: {
        pdf2zh: { requested: want.pdf2zh, ok: false, path: '', error: '' },
        edgeTts: { requested: want.edgeTts, ok: false, path: '', error: '' },
        localTts: { requested: want.localTts, ok: false, path: '', modelDir: '', error: '' },
      },
    });
    activeInstallJob = job;
    job.log.push(`使用 uv：${uv}（目标：${target}）`);

    const cfg = configStore.getConfig(), isWin = process.platform === 'win32';
    const env = { ...process.env, UV_DEFAULT_INDEX: cfg.install.indexUrl || 'https://pypi.tuna.tsinghua.edu.cn/simple', HF_ENDPOINT: cfg.hfEndpoint || 'https://hf-mirror.com', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' };
    let timedOut = false;
    const stopMsg = () => (timedOut ? '安装超时' : '安装已终止');
    const timer = setTimeout(() => { if (job.status === 'running') { timedOut = true; job.log.push('安装超时（20 分钟），已终止'); killChild(job.child); } }, 1200000);
    timer.unref?.();

    const runStep = (bin, label, args) => new Promise((resolve) => {
      let settled = false;
      const done = (err = '') => { if (!settled) { settled = true; resolve(err); } };
      if (timedOut || job.aborted) return done(stopMsg());
      job.log.push(`> ${path.basename(bin)} ${args.join(' ')}`);
      let child;
      try { child = cp.spawn(bin, args, { env, windowsHide: true }); }
      catch (e) { return done(`启动 ${path.basename(bin)} 失败：${e.message}`); }
      job.child = trackChild(child);
      child.stdout?.on('data', (d) => pushLog(job, d.toString()));
      child.stderr?.on('data', (d) => pushLog(job, d.toString()));
      child.on('error', (e) => done(`${label}失败：${e.message}`));
      child.on('close', (code) => done(code === 0 ? '' : `${label}失败（退出码 ${code}）`));
    });

    const specs = [
      {
        key: 'pdf2zh', label: 'pdf2zh',
        async run() {
          const e1 = await runStep(uv, '安装 pdf2zh', ['tool', 'install', '--python', '3.12', '--force', 'pdf2zh']);
          if (timedOut || job.aborted) return { done: false, err: e1 };
          if (e1) { if (want.edgeTts) job.log.push('pdf2zh 安装失败，将继续安装语音引擎 edge-tts'); return { done: true, err: e1 }; }
          invalidateToolCache();
          const e2 = await runStep(uv, '修正依赖版本', ['pip', 'install', '--python', findPdf2zhPython() || toolPythonPath(), 'tencentcloud-sdk-python-tmt<3.1', 'bitstring<4.2']);
          if (e2 && want.edgeTts && !timedOut && !job.aborted) job.log.push('pdf2zh 依赖修正失败，将继续安装语音引擎 edge-tts');
          return { done: !timedOut && !job.aborted, err: e2 };
        },
        verify: (eng) => (eng.available ? { ok: true, path: eng.path } : { ok: false, miss: '安装结束，但仍未找到 pdf2zh' }),
      },
      {
        key: 'edgeTts', label: 'edge-tts',
        async run() { return { err: await runStep(uv, '安装语音引擎 edge-tts', ['tool', 'install', '--python', '3.12', '--force', 'edge-tts']), done: !timedOut && !job.aborted }; },
        verify: (eng) => (eng.tts?.path ? { ok: true, path: eng.tts.path } : { ok: false, miss: '安装结束，但仍未找到 edge-tts' }),
      },
      {
        key: 'localTts', label: 'local-tts', hasModelDir: true,
        async run() {
          const venvDir = configStore.LOCAL_TTS_VENV_DIR, modelDir = configStore.LOCAL_TTS_MODEL_DIR;
          configStore.ensureDir(configStore.LOCAL_TTS_DIR);
          const e1 = await runStep(uv, '创建离线语音虚拟环境', ['venv', '--python', '3.12', '--clear', venvDir]);
          if (e1 || timedOut || job.aborted) return { done: !timedOut && !job.aborted, err: e1 || stopMsg() };
          invalidateToolCache();
          const py = findLocalTtsPython() || path.join(venvDir, isWin ? 'Scripts' : 'bin', isWin ? 'python.exe' : 'python');
          const e2 = await runStep(uv, '安装离线语音运行时 sherpa-onnx', ['pip', 'install', '--python', py, 'sherpa-onnx', 'huggingface_hub']);
          if (e2 || timedOut || job.aborted) return { done: !timedOut && !job.aborted, err: e2 || stopMsg() };
          return { err: await runStep(py, '下载中英离线语音模型（matcha-icefall-zh-en）', ['-c', LOCAL_TTS_MODEL_DOWNLOAD_PY, modelDir]), done: !timedOut && !job.aborted };
        },
        verify: (eng) => (eng.tts?.local?.available ? { ok: true, path: eng.tts.local.python || '', modelDir: eng.tts.local.modelDir || '' } : { ok: false, miss: '安装结束，但离线语音运行时或模型不完整' }),
      },
    ];

    const cleanup = () => { clearTimeout(timer); job.child = null; if (activeInstallJob === job) activeInstallJob = null; };
    (async () => {
      const outcomes = {};
      for (const spec of specs) if (want[spec.key] && !timedOut && !job.aborted) outcomes[spec.key] = await spec.run();
      try {
        invalidateToolCache(); tts?.resetWorkerFailures?.(); localTts?.resetFailures?.();
        const eng = engineInfo(), requested = specs.filter((s) => want[s.key]);
        for (const s of requested) {
          const st = outcomes[s.key] || { done: false, err: '' }, res = job.meta.results[s.key];
          if (!st.done && (timedOut || job.aborted)) res.error = st.err || stopMsg();
          else if (st.err) res.error = st.err;
          else { const v = s.verify(eng); if (v.ok) { res.ok = true; res.path = v.path; if (s.hasModelDir) res.modelDir = v.modelDir; } else res.error = v.miss; }
        }
        job.meta.partial = target === 'all' && job.meta.results.pdf2zh.ok !== job.meta.results.edgeTts.ok;
        if (eng.tts?.available && (want.edgeTts || target === 'all')) try { Promise.resolve(tts?.warmTtsWorker?.()).catch(() => {}); } catch (_) {}
        if (requested.every((s) => job.meta.results[s.key].ok)) {
          job.status = 'done'; job.progress = 100;
          job.log.push(`安装完成：${requested.map((s) => (s.hasModelDir ? job.meta.results[s.key].modelDir : job.meta.results[s.key].path)).filter(Boolean).join('；') || target}`);
        } else {
          const fails = requested.filter((s) => !job.meta.results[s.key].ok).map((s) => `${s.label}：${job.meta.results[s.key].error}`);
          let summary = fails.join('；') || '安装失败';
          if (job.meta.partial) summary = `部分安装失败（${job.meta.results.edgeTts.ok ? 'edge-tts' : 'pdf2zh'} 已就绪）：${summary}`;
          job.status = 'error'; job.error = `${summary}\n${job.log.slice(-8).join('\n')}`;
        }
        job.endedAt = Date.now();
      } finally { cleanup(); }
    })().catch((e) => { cleanup(); job.status = 'error'; job.error = `安装调度异常：${e?.message || String(e)}`; job.endedAt = Date.now(); });

    return { job: publicJob(job) };
  }
  return { startInstall, abortActiveInstallJob };
}
module.exports = { createInstaller };
