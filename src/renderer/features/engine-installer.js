/* ==========================================================================
   FolioPrism（棱阅）—— PDF / 语音引擎状态渲染与独立安装任务轮询
   ========================================================================== */

import { $, toast } from '../core/dom.js';
import { api, apiPost } from '../core/api.js';

let installInFlight = false;
let installPollTimer = null;
let installTargetInFlight = 'all';

export function normalizeInstallTarget(target) {
  return target === 'pdf2zh' || target === 'edge-tts' || target === 'local-tts' || target === 'all'
    ? target
    : 'all';
}

export function isInstallInFlight() {
  return installInFlight;
}

export function setInstallButtonsDisabled(disabled) {
  if (typeof document === 'undefined') return;
  const flag = !!disabled;
  const btnPdf = $('#tm-install');
  const btnTts = $('#tm-install-tts');
  const btnLocalTts = $('#tm-install-local-tts');
  if (btnPdf) btnPdf.disabled = flag;
  if (btnTts) btnTts.disabled = flag;
  if (btnLocalTts) btnLocalTts.disabled = flag;
}

export function setInstallStatusBadges(wantPdf, wantTts, text, cls, wantLocalTts) {
  if (typeof document === 'undefined') return;
  const st = $('#tm-engine-status');
  const ts = $('#tm-tts-status');
  const lts = $('#tm-local-tts-status');
  if (wantPdf && st) {
    st.className = cls;
    st.textContent = text;
  }
  if (wantTts && ts) {
    ts.className = cls;
    ts.textContent = text;
  }
  if (wantLocalTts && lts) {
    lts.className = cls;
    lts.textContent = text;
  }
}

export function renderEngineStatus(engine) {
  if (typeof document === 'undefined') return;
  const eng = engine || {};
  const st = $('#tm-engine-status');
  const pathEl = $('#tm-engine-path');
  if (st) {
    st.className = 'tm-status ' + (eng.available ? 'ok' : 'err');
    st.textContent = eng.available ? '已安装' : '未安装';
  }
  if (pathEl) pathEl.textContent = eng.path || '';

  const ts = $('#tm-tts-status');
  if (ts) {
    const ok = !!(eng.tts && eng.tts.available);
    ts.className = 'tm-status ' + (ok ? 'ok' : 'err');
    ts.textContent = ok ? '已安装' : '未安装';
    ts.title = (eng.tts && eng.tts.path) || '';
  }

  const lts = $('#tm-local-tts-status');
  if (lts) {
    const localInfo = eng.tts && eng.tts.local;
    const lok = Boolean(localInfo && localInfo.available);
    lts.className = 'tm-status ' + (lok ? 'ok' : '');
    lts.textContent = lok ? '已安装' : '未安装（可选）';
    lts.title = (localInfo && localInfo.modelDir) || '';
  }

  if (installInFlight) {
    setInstallStatusBadges(
      installTargetInFlight === 'all' || installTargetInFlight === 'pdf2zh',
      installTargetInFlight === 'all' || installTargetInFlight === 'edge-tts',
      '安装中…',
      'tm-status',
      installTargetInFlight === 'local-tts'
    );
  }
}

export async function refreshEngineStatus() {
  try {
    const s = await api('/api/translate/status');
    renderEngineStatus(s && s.engine);
    return s;
  } catch (_) {
    return null;
  }
}

async function pollInstall(jobId, target) {
  const fallbackTarget = normalizeInstallTarget(target);
  const log = typeof document !== 'undefined' ? $('#tm-log') : null;
  try {
    const r = await api('/api/pdf-translate/status', { id: jobId });
    const job = r && r.job;
    if (!job) throw new Error('无效的安装任务状态');
    const meta = job.meta || {};
    const effTarget = normalizeInstallTarget(meta.target || fallbackTarget);
    const wantPdf = effTarget === 'all' || effTarget === 'pdf2zh';
    const wantTts = effTarget === 'all' || effTarget === 'edge-tts';
    const wantLocalTts = effTarget === 'local-tts';
    const results = meta.results || {};
    installTargetInFlight = effTarget;

    if (log) {
      log.hidden = false;
      log.textContent = (job.log || []).join('\n');
      log.scrollTop = log.scrollHeight;
    }
    if (job.status === 'running') {
      setInstallStatusBadges(wantPdf, wantTts, '安装中…', 'tm-status', wantLocalTts);
      installPollTimer = setTimeout(() => pollInstall(jobId, effTarget), 1500);
      return;
    }

    installPollTimer = null;
    installInFlight = false;
    setInstallButtonsDisabled(false);

    const refreshed = await refreshEngineStatus();
    if (!refreshed && !installInFlight && typeof document !== 'undefined') {
      const st = $('#tm-engine-status');
      const ts = $('#tm-tts-status');
      const lts = $('#tm-local-tts-status');
      if (wantPdf && st) {
        const pdfOk = results.pdf2zh ? !!results.pdf2zh.ok : job.status === 'done';
        st.className = 'tm-status ' + (pdfOk ? 'ok' : 'err');
        st.textContent = pdfOk ? '已安装' : '安装失败';
      }
      if (wantTts && ts) {
        const ttsOk = results.edgeTts ? !!results.edgeTts.ok : job.status === 'done';
        ts.className = 'tm-status ' + (ttsOk ? 'ok' : 'err');
        ts.textContent = ttsOk ? '已安装' : '安装失败';
      }
      if (wantLocalTts && lts) {
        const locOk = results.localTts ? !!results.localTts.ok : job.status === 'done';
        lts.className = 'tm-status ' + (locOk ? 'ok' : 'err');
        lts.textContent = locOk ? '已安装' : '安装失败';
      }
    }

    if (job.status === 'done') {
      if (effTarget === 'edge-tts') toast('语音朗读引擎安装完成');
      else if (effTarget === 'local-tts') toast('离线神经语音引擎安装完成');
      else if (effTarget === 'pdf2zh') toast('PDF 翻译引擎安装完成');
      else toast('PDF 翻译引擎与语音引擎安装完成');
    } else if (meta.partial) {
      const pdfOk = !!(results.pdf2zh && results.pdf2zh.ok);
      const ttsOk = !!(results.edgeTts && results.edgeTts.ok);
      if (!pdfOk && ttsOk) {
        toast('PDF 引擎安装失败，但语音引擎已安装就绪（详情见日志）', 'warn');
      } else if (pdfOk && !ttsOk) {
        toast('语音引擎安装失败，但 PDF 引擎已安装就绪（详情见日志）', 'warn');
      } else {
        toast('部分引擎安装失败，详情见日志', 'warn');
      }
    } else if (effTarget === 'edge-tts') {
      toast('语音引擎安装失败，详情见日志', 'err');
    } else if (effTarget === 'local-tts') {
      toast('离线语音引擎安装失败，详情见日志', 'err');
    } else if (effTarget === 'pdf2zh') {
      toast('PDF 引擎安装失败，详情见日志', 'err');
    } else {
      toast('安装失败，详情见日志', 'err');
    }
  } catch (e) {
    installPollTimer = null;
    installInFlight = false;
    setInstallButtonsDisabled(false);
    const refreshed = await refreshEngineStatus();
    if (!refreshed && !installInFlight) {
      setInstallStatusBadges(
        fallbackTarget === 'all' || fallbackTarget === 'pdf2zh',
        fallbackTarget === 'all' || fallbackTarget === 'edge-tts',
        '安装失败',
        'tm-status err',
        fallbackTarget === 'local-tts'
      );
    }
    toast('安装状态获取失败：' + (e && e.message ? e.message : String(e || '')), 'err');
  }
}

export async function startEngineInstall(target = 'all') {
  const normTarget = normalizeInstallTarget(target);
  if (installInFlight) {
    setInstallButtonsDisabled(true);
    return;
  }
  const wantPdf = normTarget === 'all' || normTarget === 'pdf2zh';
  const wantTts = normTarget === 'all' || normTarget === 'edge-tts';
  const wantLocalTts = normTarget === 'local-tts';
  const log = typeof document !== 'undefined' ? $('#tm-log') : null;
  if (installPollTimer) {
    clearTimeout(installPollTimer);
    installPollTimer = null;
  }
  installInFlight = true;
  installTargetInFlight = normTarget;
  setInstallButtonsDisabled(true);
  if (log) {
    log.hidden = false;
    log.textContent = '正在启动安装…';
  }
  setInstallStatusBadges(wantPdf, wantTts, '安装中…', 'tm-status', wantLocalTts);
  try {
    const r = await apiPost('/api/pdf-engine/install', { target: normTarget });
    if (!r || !r.job || !r.job.id) throw new Error('无效的安装任务响应');
    pollInstall(r.job.id, normTarget);
  } catch (e) {
    installInFlight = false;
    setInstallButtonsDisabled(false);
    if (log) {
      log.hidden = false;
      log.textContent = e && e.message ? e.message : String(e || '安装失败');
    }
    const isBusy = !!(e && (e.status === 409 || (e.data && e.data.code === 'install-busy')));
    if (isBusy) {
      toast((e && e.message) || '已有安装任务正在运行，请等待完成', 'warn');
      await refreshEngineStatus();
      return;
    }
    setInstallStatusBadges(wantPdf, wantTts, '安装失败', 'tm-status err', wantLocalTts);
    toast('安装失败：' + (e && e.message ? e.message : String(e || '')), 'err');
  }
}

export function bindEngineInstallerControls() {
  if (typeof document === 'undefined') return;
  const btnInstallPdf = $('#tm-install');
  if (btnInstallPdf && typeof btnInstallPdf.addEventListener === 'function') {
    btnInstallPdf.addEventListener('click', () => startEngineInstall('pdf2zh'));
  }
  const btnInstallTts = $('#tm-install-tts');
  if (btnInstallTts && typeof btnInstallTts.addEventListener === 'function') {
    btnInstallTts.addEventListener('click', () => startEngineInstall('edge-tts'));
  }
  const btnInstallLocalTts = $('#tm-install-local-tts');
  if (btnInstallLocalTts && typeof btnInstallLocalTts.addEventListener === 'function') {
    btnInstallLocalTts.addEventListener('click', () => startEngineInstall('local-tts'));
  }
}
