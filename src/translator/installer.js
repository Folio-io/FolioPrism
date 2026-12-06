'use strict';

/**
 * 引擎安装器（uv tool install pdf2zh / edge-tts 及可选离线语音 sherpa-onnx 独立解耦流程）
 */

const cp = require('node:child_process');
const path = require('node:path');

const VALID_INSTALL_TARGETS = new Set(['all', 'pdf2zh', 'edge-tts', 'local-tts']);

const LOCAL_TTS_MODEL_DOWNLOAD_PY = [
  'import os, shutil, sys, tarfile, urllib.request',
  'dest = sys.argv[1]',
  'os.makedirs(dest, exist_ok=True)',
  'def has_all():',
  '    req = ("model-steps-3.onnx", "tokens.txt", "lexicon.txt", "vocos-16khz-univ.onnx")',
  '    return all(os.path.isfile(os.path.join(dest, f)) for f in req)',
  'def dl(url, out_path):',
  '    print("下载: " + url, flush=True)',
  '    req = urllib.request.Request(url, headers={"User-Agent": "FolioPrism"})',
  '    with urllib.request.urlopen(req, timeout=180) as r, open(out_path, "wb") as fp:',
  '        shutil.copyfileobj(r, fp)',
  'if not has_all():',
  '    try:',
  '        from huggingface_hub import snapshot_download',
  '        print("尝试从 HuggingFace / 镜像拉取 csukuangfj/matcha-icefall-zh-en ...", flush=True)',
  '        snapshot_download("csukuangfj/matcha-icefall-zh-en", local_dir=dest)',
  '    except Exception as e:',
  '        print("HuggingFace 拉取失败，尝试 GitHub Releases 回退: " + str(e), flush=True)',
  'if not all(os.path.isfile(os.path.join(dest, f)) for f in ("model-steps-3.onnx", "tokens.txt", "lexicon.txt")):',
  '    tbz = os.path.join(dest, "matcha-icefall-zh-en.tar.bz2")',
  '    dl("https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/matcha-icefall-zh-en.tar.bz2", tbz)',
  '    with tarfile.open(tbz, "r:bz2") as tf:',
  '        for m in tf.getmembers():',
  '            parts = m.name.split("/", 1)',
  '            rel = parts[1] if len(parts) > 1 and parts[0] == "matcha-icefall-zh-en" else m.name',
  '            if not rel or ".." in rel.split("/") or os.path.isabs(rel): continue',
  '            out_p = os.path.join(dest, rel)',
  '            if m.isdir(): os.makedirs(out_p, exist_ok=True)',
  '            elif m.isfile():',
  '                os.makedirs(os.path.dirname(out_p), exist_ok=True)',
  '                src = tf.extractfile(m)',
  '                if src:',
  '                    with src, open(out_p, "wb") as fp: shutil.copyfileobj(src, fp)',
  '    try: os.remove(tbz)',
  '    except OSError: pass',
  'voc = os.path.join(dest, "vocos-16khz-univ.onnx")',
  'if not os.path.isfile(voc):',
  '    hf = os.environ.get("HF_ENDPOINT", "https://hf-mirror.com").rstrip("/")',
  '    urls = [hf + "/csukuangfj/matcha-icefall-zh-en/resolve/main/vocos-16khz-univ.onnx", "https://github.com/k2-fsa/sherpa-onnx/releases/download/vocoder-models/vocos-16khz-univ.onnx"]',
  '    last = None',
  '    for u in urls:',
  '        try:',
  '            dl(u, voc)',
  '            if os.path.isfile(voc) and os.path.getsize(voc) > 1024: break',
  '        except Exception as e: last = e',
  '    if not os.path.isfile(voc): raise RuntimeError("vocoder 下载失败: " + str(last))',
  'if not has_all(): raise RuntimeError("模型文件不完整")',
  'print("离线语音模型就绪: " + dest, flush=True)',
].join('\n');

function createInstaller({ configStore, runtime, tts, localTts }) {
  const {
    findUv,
    findPdf2zhPython,
    findLocalTtsPython,
    toolPythonPath,
    invalidateToolCache,
    engineInfo,
    createJob,
    pushLog,
    publicJob,
    trackChild,
    killChild,
  } = runtime;

  let activeInstallJob = null;

  function abortActiveInstallJob() {
    if (activeInstallJob && activeInstallJob.status === 'running') {
      activeInstallJob.aborted = true;
    }
  }

  function startInstall(opts) {
    if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) {
      throw Object.assign(new Error('无效的安装参数'), { code: 'invalid-target' });
    }
    const o = opts || {};
    let target;
    if (o.target === undefined) {
      target = 'all';
    } else if (typeof o.target === 'string' && VALID_INSTALL_TARGETS.has(o.target)) {
      target = o.target;
    } else {
      throw Object.assign(new Error('不支持的安装目标：' + String(o.target)), {
        code: 'invalid-target',
      });
    }

    if (activeInstallJob && activeInstallJob.status === 'running') {
      throw Object.assign(new Error('已有安装任务正在运行，请等待完成'), {
        code: 'install-busy',
        job: publicJob(activeInstallJob),
      });
    }
    const uv = findUv();
    if (!uv) {
      throw Object.assign(
        new Error('没有找到 uv。请先安装 uv（https://docs.astral.sh/uv/），再点安装。'),
        { code: 'uv-missing' }
      );
    }

    const wantPdf2zh = target === 'all' || target === 'pdf2zh';
    const wantEdgeTts = target === 'all' || target === 'edge-tts';
    const wantLocalTts = target === 'local-tts';

    const job = createJob('install', {
      uv,
      target,
      partial: false,
      results: {
        pdf2zh: { requested: wantPdf2zh, ok: false, path: '', error: '' },
        edgeTts: { requested: wantEdgeTts, ok: false, path: '', error: '' },
        localTts: { requested: wantLocalTts, ok: false, path: '', modelDir: '', error: '' },
      },
    });
    activeInstallJob = job;
    job.log.push('使用 uv：' + uv + '（目标：' + target + '）');

    const cfg = configStore.getConfig();
    const env = Object.assign({}, process.env, {
      UV_DEFAULT_INDEX: cfg.install.indexUrl || 'https://pypi.tuna.tsinghua.edu.cn/simple',
      HF_ENDPOINT: cfg.hfEndpoint || 'https://hf-mirror.com',
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      PYTHONUNBUFFERED: '1',
    });

    let timedOut = false;
    let pdf2zhDone = false;
    let edgeTtsDone = false;
    let localTtsDone = false;
    let pdf2zhErr = '';
    let edgeTtsErr = '';
    let localTtsErr = '';

    const timer = setTimeout(() => {
      if (job.status !== 'running') return;
      timedOut = true;
      job.log.push('安装超时（20 分钟），已终止');
      killChild(job.child);
    }, 20 * 60 * 1000);
    if (timer.unref) timer.unref();

    function runCommandStep(bin, label, args, done) {
      let stepSettled = false;
      const settle = (errMsg) => {
        if (stepSettled) return;
        stepSettled = true;
        done(errMsg || '');
      };
      if (timedOut || job.aborted) {
        settle(timedOut ? '安装超时' : '安装已终止');
        return;
      }
      job.log.push('> ' + path.basename(bin) + ' ' + args.join(' '));
      let child;
      try {
        child = cp.spawn(bin, args, { env, windowsHide: true });
      } catch (e) {
        settle('启动 ' + path.basename(bin) + ' 失败：' + e.message);
        return;
      }
      job.child = trackChild(child);
      if (child.stdout) child.stdout.on('data', (d) => pushLog(job, d.toString()));
      if (child.stderr) child.stderr.on('data', (d) => pushLog(job, d.toString()));
      child.on('error', (e) => settle(label + '失败：' + e.message));
      child.on('close', (code) => {
        settle(code === 0 ? '' : label + '失败（退出码 ' + code + '）');
      });
    }

    function runSingleStep(label, args, done) {
      runCommandStep(uv, label, args, done);
    }

    // pdf2zh 的两个依赖没有锁版本，最新版会破坏导入（2026-11 实测）：
    //   tencentcloud-sdk-python-tmt 3.1+ 删掉了 TextTranslateRequest
    //   bitstring 5.x 删掉了 BitStream
    // 所以装完 pdf2zh 后再把这两个钉回可用版本；若 pdf2zh 失败则跳过此步，不阻断 edge-tts。
    function runPdf2zhGroup(next) {
      if (!wantPdf2zh || timedOut || job.aborted) {
        next();
        return;
      }
      runSingleStep(
        '安装 pdf2zh',
        ['tool', 'install', '--python', '3.12', '--force', 'pdf2zh'],
        (err) => {
          if (timedOut || job.aborted) {
            if (err) pdf2zhErr = err;
            next();
            return;
          }
          if (err) {
            pdf2zhErr = err;
            pdf2zhDone = true;
            if (wantEdgeTts) {
              job.log.push('pdf2zh 安装失败，将继续安装语音引擎 edge-tts');
            }
            next();
            return;
          }
          invalidateToolCache();
          const py = findPdf2zhPython() || toolPythonPath();
          runSingleStep(
            '修正依赖版本',
            [
              'pip',
              'install',
              '--python',
              py,
              'tencentcloud-sdk-python-tmt<3.1',
              'bitstring<4.2',
            ],
            (err2) => {
              if (err2) {
                pdf2zhErr = err2;
                if (wantEdgeTts && !timedOut && !job.aborted) {
                  job.log.push('pdf2zh 依赖修正失败，将继续安装语音引擎 edge-tts');
                }
              }
              if (!timedOut && !job.aborted) {
                pdf2zhDone = true;
              }
              next();
            }
          );
        }
      );
    }

    function runEdgeTtsGroup(next) {
      if (!wantEdgeTts || timedOut || job.aborted) {
        next();
        return;
      }
      runSingleStep(
        '安装语音引擎 edge-tts',
        ['tool', 'install', '--python', '3.12', '--force', 'edge-tts'],
        (err) => {
          if (err) edgeTtsErr = err;
          if (!timedOut && !job.aborted) {
            edgeTtsDone = true;
          }
          next();
        }
      );
    }

    function runLocalTtsGroup(next) {
      if (!wantLocalTts || timedOut || job.aborted) {
        next();
        return;
      }
      const venvDir = configStore.LOCAL_TTS_VENV_DIR;
      const modelDir = configStore.LOCAL_TTS_MODEL_DIR;
      configStore.ensureDir(configStore.LOCAL_TTS_DIR);
      runSingleStep('创建离线语音虚拟环境', ['venv', '--python', '3.12', '--clear', venvDir], (err1) => {
        if (err1 || timedOut || job.aborted) {
          localTtsErr = err1 || (timedOut ? '安装超时' : '安装已终止');
          if (!timedOut && !job.aborted) localTtsDone = true;
          next();
          return;
        }
        invalidateToolCache();
        const py =
          findLocalTtsPython() ||
          path.join(venvDir, process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python');
        runSingleStep(
          '安装离线语音运行时 sherpa-onnx',
          ['pip', 'install', '--python', py, 'sherpa-onnx', 'huggingface_hub'],
          (err2) => {
            if (err2 || timedOut || job.aborted) {
              localTtsErr = err2 || (timedOut ? '安装超时' : '安装已终止');
              if (!timedOut && !job.aborted) localTtsDone = true;
              next();
              return;
            }
            runCommandStep(
              py,
              '下载中英离线语音模型（matcha-icefall-zh-en）',
              ['-c', LOCAL_TTS_MODEL_DOWNLOAD_PY, modelDir],
              (err3) => {
                if (err3) localTtsErr = err3;
                if (!timedOut && !job.aborted) localTtsDone = true;
                next();
              }
            );
          }
        );
      });
    }

    function finish() {
      try {
        invalidateToolCache();
        tts.resetWorkerFailures();
        if (localTts && typeof localTts.resetFailures === 'function') localTts.resetFailures();
        const engine = engineInfo();

        if (wantPdf2zh) {
          if (!pdf2zhDone && timedOut) {
            job.meta.results.pdf2zh = {
              requested: true,
              ok: false,
              path: '',
              error: pdf2zhErr || '安装超时',
            };
          } else if (!pdf2zhDone && job.aborted) {
            job.meta.results.pdf2zh = {
              requested: true,
              ok: false,
              path: '',
              error: pdf2zhErr || '安装已终止',
            };
          } else if (pdf2zhErr) {
            job.meta.results.pdf2zh = {
              requested: true,
              ok: false,
              path: '',
              error: pdf2zhErr,
            };
          } else if (engine.available) {
            job.meta.results.pdf2zh = {
              requested: true,
              ok: true,
              path: engine.path,
              error: '',
            };
          } else {
            job.meta.results.pdf2zh = {
              requested: true,
              ok: false,
              path: '',
              error: '安装结束，但仍未找到 pdf2zh',
            };
          }
        }

        if (wantEdgeTts) {
          if (!edgeTtsDone && timedOut) {
            job.meta.results.edgeTts = {
              requested: true,
              ok: false,
              path: '',
              error: edgeTtsErr || '安装超时',
            };
          } else if (!edgeTtsDone && job.aborted) {
            job.meta.results.edgeTts = {
              requested: true,
              ok: false,
              path: '',
              error: edgeTtsErr || '安装已终止',
            };
          } else if (edgeTtsErr) {
            job.meta.results.edgeTts = {
              requested: true,
              ok: false,
              path: '',
              error: edgeTtsErr,
            };
          } else if (engine.tts && engine.tts.available) {
            job.meta.results.edgeTts = {
              requested: true,
              ok: true,
              path: engine.tts.path,
              error: '',
            };
          } else {
            job.meta.results.edgeTts = {
              requested: true,
              ok: false,
              path: '',
              error: '安装结束，但仍未找到 edge-tts',
            };
          }
        }

        if (wantLocalTts) {
          const loc = (engine.tts && engine.tts.local) || {};
          if (!localTtsDone && timedOut) {
            job.meta.results.localTts = {
              requested: true,
              ok: false,
              path: '',
              modelDir: '',
              error: localTtsErr || '安装超时',
            };
          } else if (!localTtsDone && job.aborted) {
            job.meta.results.localTts = {
              requested: true,
              ok: false,
              path: '',
              modelDir: '',
              error: localTtsErr || '安装已终止',
            };
          } else if (localTtsErr) {
            job.meta.results.localTts = {
              requested: true,
              ok: false,
              path: '',
              modelDir: '',
              error: localTtsErr,
            };
          } else if (loc.available) {
            job.meta.results.localTts = {
              requested: true,
              ok: true,
              path: loc.python || '',
              modelDir: loc.modelDir || '',
              error: '',
            };
          } else {
            job.meta.results.localTts = {
              requested: true,
              ok: false,
              path: '',
              modelDir: '',
              error: '安装结束，但离线语音运行时或模型不完整',
            };
          }
        }

        job.meta.partial =
          target === 'all' &&
          job.meta.results.pdf2zh.ok !== job.meta.results.edgeTts.ok;

        if (engine.tts && engine.tts.available && (wantEdgeTts || target === 'all')) {
          try {
            Promise.resolve(tts.warmTtsWorker()).catch(() => {});
          } catch (_) {}
        }

        const allOk =
          (!wantPdf2zh || job.meta.results.pdf2zh.ok) &&
          (!wantEdgeTts || job.meta.results.edgeTts.ok) &&
          (!wantLocalTts || job.meta.results.localTts.ok);

        if (allOk) {
          job.status = 'done';
          job.progress = 100;
          const donePaths = [];
          if (wantPdf2zh && job.meta.results.pdf2zh.path) donePaths.push(job.meta.results.pdf2zh.path);
          if (wantEdgeTts && job.meta.results.edgeTts.path) donePaths.push(job.meta.results.edgeTts.path);
          if (wantLocalTts && job.meta.results.localTts.modelDir) donePaths.push(job.meta.results.localTts.modelDir);
          job.log.push('安装完成：' + (donePaths.join('；') || target));
        } else {
          const failMsgs = [];
          if (wantPdf2zh && !job.meta.results.pdf2zh.ok) {
            failMsgs.push('pdf2zh：' + job.meta.results.pdf2zh.error);
          }
          if (wantEdgeTts && !job.meta.results.edgeTts.ok) {
            failMsgs.push('edge-tts：' + job.meta.results.edgeTts.error);
          }
          if (wantLocalTts && !job.meta.results.localTts.ok) {
            failMsgs.push('local-tts：' + job.meta.results.localTts.error);
          }
          let summary = failMsgs.join('；') || '安装失败';
          if (job.meta.partial) {
            const okLabel = job.meta.results.edgeTts.ok ? 'edge-tts' : 'pdf2zh';
            summary = '部分安装失败（' + okLabel + ' 已就绪）：' + summary;
          }
          job.status = 'error';
          job.error = summary + '\n' + job.log.slice(-8).join('\n');
        }
        job.endedAt = Date.now();
      } finally {
        clearTimeout(timer);
        job.child = null;
        if (activeInstallJob === job) activeInstallJob = null;
      }
    }

    try {
      runPdf2zhGroup(() => runEdgeTtsGroup(() => runLocalTtsGroup(finish)));
    } catch (e) {
      clearTimeout(timer);
      job.child = null;
      if (activeInstallJob === job) activeInstallJob = null;
      job.status = 'error';
      job.error = '安装调度异常：' + ((e && e.message) || String(e));
      job.endedAt = Date.now();
    }
    return { job: publicJob(job) };
  }

  return {
    startInstall,
    abortActiveInstallJob,
  };
}

module.exports = {
  createInstaller,
};
