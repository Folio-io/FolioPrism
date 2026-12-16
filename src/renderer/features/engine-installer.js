/* ==========================================================================
   FolioPrism（棱阅）—— PDF / 语音引擎状态渲染与独立安装任务轮询（表驱动）
   ========================================================================== */

import { $, onEl, toast } from '../core/dom.js';
import { api, apiPost } from '../core/api.js';

const ENGINES = [
  { key: 'pdf2zh', target: 'pdf2zh', btn: '#tm-install', badge: '#tm-engine-status', doneMsg: 'PDF 翻译引擎安装完成', errMsg: 'PDF 引擎安装失败，详情见日志', read: (e) => ({ ok: Boolean(e?.available), title: '', missCls: 'err', missTxt: '未安装' }) },
  { key: 'edgeTts', target: 'edge-tts', btn: '#tm-install-tts', badge: '#tm-tts-status', doneMsg: '语音朗读引擎安装完成', errMsg: '语音引擎安装失败，详情见日志', read: (e) => ({ ok: Boolean(e?.tts?.available), title: e?.tts?.path || '', missCls: 'err', missTxt: '未安装' }) },
  { key: 'localTts', target: 'local-tts', btn: '#tm-install-local-tts', badge: '#tm-local-tts-status', doneMsg: '离线神经语音引擎安装完成', errMsg: '离线语音引擎安装失败，详情见日志', read: (e) => ({ ok: Boolean(e?.tts?.local?.available), title: e?.tts?.local?.modelDir || '', missCls: '', missTxt: '未安装（可选）' }) },
];

let installInFlight = false, installPollTimer = null, installTargetInFlight = 'all';

export const normalizeInstallTarget = (t) => (t === 'pdf2zh' || t === 'edge-tts' || t === 'local-tts' || t === 'all' ? t : 'all');
export const isInstallInFlight = () => installInFlight;
const wants = (target, eng) => target === eng.target || (target === 'all' && eng.target !== 'local-tts');

export function setInstallButtonsDisabled(disabled) {
  if (typeof document === 'undefined') return;
  for (const e of ENGINES) { const b = $(e.btn); if (b) b.disabled = Boolean(disabled); }
}

export function setInstallStatusBadges(wantPdf, wantTts, text, cls, wantLocalTts) {
  if (typeof document === 'undefined') return;
  const flags = [wantPdf, wantTts, wantLocalTts];
  ENGINES.forEach((e, i) => {
    const el = flags[i] ? $(e.badge) : null;
    if (el) { el.className = cls; el.textContent = text; }
  });
}

export function renderEngineStatus(engine = {}) {
  if (typeof document === 'undefined') return;
  for (const e of ENGINES) {
    const el = $(e.badge);
    if (!el) continue;
    const info = e.read(engine);
    el.className = 'tm-status ' + (info.ok ? 'ok' : info.missCls);
    el.textContent = info.ok ? '已安装' : info.missTxt;
    if (e.target !== 'pdf2zh') el.title = info.title;
  }
  const pathEl = $('#tm-engine-path');
  if (pathEl) pathEl.textContent = engine?.path || '';
  if (installInFlight) {
    setInstallStatusBadges(wants(installTargetInFlight, ENGINES[0]), wants(installTargetInFlight, ENGINES[1]), '安装中…', 'tm-status', wants(installTargetInFlight, ENGINES[2]));
  }
}

export async function refreshEngineStatus() {
  try { const s = await api('/api/translate/status'); renderEngineStatus(s?.engine); return s; } catch (_) { return null; }
}

async function pollInstall(jobId, target) {
  const fb = normalizeInstallTarget(target), log = typeof document !== 'undefined' ? $('#tm-log') : null;
  try {
    const r = await api('/api/pdf-translate/status', { id: jobId }), job = r?.job;
    if (!job) throw new Error('无效的安装任务状态');
    const meta = job.meta || {}, eff = normalizeInstallTarget(meta.target || fb), results = meta.results || {};
    installTargetInFlight = eff;
    if (log) { log.hidden = false; log.textContent = (job.log || []).join('\n'); log.scrollTop = log.scrollHeight; }
    if (job.status === 'running') {
      setInstallStatusBadges(wants(eff, ENGINES[0]), wants(eff, ENGINES[1]), '安装中…', 'tm-status', wants(eff, ENGINES[2]));
      installPollTimer = setTimeout(() => pollInstall(jobId, eff), 1500);
      return;
    }
    installPollTimer = null; installInFlight = false; setInstallButtonsDisabled(false);
    const refreshed = await refreshEngineStatus();
    if (!refreshed && !installInFlight && typeof document !== 'undefined') {
      for (const e of ENGINES) {
        const el = wants(eff, e) ? $(e.badge) : null;
        if (!el) continue;
        const ok = results[e.key] ? Boolean(results[e.key].ok) : job.status === 'done';
        el.className = 'tm-status ' + (ok ? 'ok' : 'err');
        el.textContent = ok ? '已安装' : '安装失败';
      }
    }
    const spec = ENGINES.find((e) => e.target === eff);
    if (job.status === 'done') toast(spec ? spec.doneMsg : 'PDF 翻译引擎与语音引擎安装完成');
    else if (meta.partial) {
      const pdfOk = Boolean(results.pdf2zh?.ok), ttsOk = Boolean(results.edgeTts?.ok);
      toast(!pdfOk && ttsOk ? 'PDF 引擎安装失败，但语音引擎已安装就绪（详情见日志）' : pdfOk && !ttsOk ? '语音引擎安装失败，但 PDF 引擎已安装就绪（详情见日志）' : '部分引擎安装失败，详情见日志', 'warn');
    } else toast(spec ? spec.errMsg : '安装失败，详情见日志', 'err');
  } catch (e) {
    installPollTimer = null; installInFlight = false; setInstallButtonsDisabled(false);
    const refreshed = await refreshEngineStatus();
    if (!refreshed && !installInFlight) setInstallStatusBadges(wants(fb, ENGINES[0]), wants(fb, ENGINES[1]), '安装失败', 'tm-status err', wants(fb, ENGINES[2]));
    toast('安装状态获取失败：' + (e?.message || String(e || '')), 'err');
  }
}

export async function startEngineInstall(target = 'all') {
  const norm = normalizeInstallTarget(target);
  if (installInFlight) { setInstallButtonsDisabled(true); return; }
  clearTimeout(installPollTimer); installPollTimer = null;
  installInFlight = true; installTargetInFlight = norm;
  setInstallButtonsDisabled(true);
  const log = typeof document !== 'undefined' ? $('#tm-log') : null;
  if (log) { log.hidden = false; log.textContent = '正在启动安装…'; }
  setInstallStatusBadges(wants(norm, ENGINES[0]), wants(norm, ENGINES[1]), '安装中…', 'tm-status', wants(norm, ENGINES[2]));
  try {
    const r = await apiPost('/api/pdf-engine/install', { target: norm });
    if (!r?.job?.id) throw new Error('无效的安装任务响应');
    pollInstall(r.job.id, norm);
  } catch (e) {
    installInFlight = false; setInstallButtonsDisabled(false);
    if (log) { log.hidden = false; log.textContent = e?.message || String(e || '安装失败'); }
    if (e?.status === 409 || e?.data?.code === 'install-busy') {
      toast(e?.message || '已有安装任务正在运行，请等待完成', 'warn');
      await refreshEngineStatus();
      return;
    }
    setInstallStatusBadges(wants(norm, ENGINES[0]), wants(norm, ENGINES[1]), '安装失败', 'tm-status err', wants(norm, ENGINES[2]));
    toast('安装失败：' + (e?.message || String(e || '')), 'err');
  }
}

export function bindEngineInstallerControls() {
  if (typeof document === 'undefined') return;
  for (const e of ENGINES) onEl($(e.btn), 'click', () => startEngineInstall(e.target));
}
