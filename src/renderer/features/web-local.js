/* ==========================================================================
   FolioPrism（棱阅）—— 纯 Web 模式本地 File API 智能编码读取与预览桥
   ========================================================================== */

const MAX_LOCAL_TEXT_BYTES = 32 * 1024 * 1024;

export async function readLocalFileTextSmart(fileObj) {
  const size = typeof fileObj?.size === 'number' ? fileObj.size : 0;
  if (size > MAX_LOCAL_TEXT_BYTES) {
    throw Object.assign(new Error('文件过大，暂不支持内联预览（上限 32 MB）'), { status: 413, code: 'too-large' });
  }
  const buf = new Uint8Array(await fileObj.arrayBuffer());
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(buf.subarray(3)), encoding: 'utf-8-bom', size: buf.length };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(buf.subarray(2)), encoding: 'utf-16le', size: buf.length };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), encoding: 'utf-16be', size: buf.length };
  }
  try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'utf-8', size: buf.length }; } catch (_) {}
  try { return { text: new TextDecoder('gbk').decode(buf), encoding: 'gbk', size: buf.length }; } catch (_) {}
  try { return { text: new TextDecoder('iso-8859-1').decode(buf), encoding: 'latin1', size: buf.length }; }
  catch (_) {
    const parts = [];
    for (let i = 0; i < buf.length; i += 0x8000) parts.push(String.fromCharCode(...buf.subarray(i, i + 0x8000)));
    return { text: parts.join(''), encoding: 'latin1', size: buf.length };
  }
}

export function createWebLocal({ openDocument }) {
  return {
    openWebLocalFile: (file, opts) => openDocument(file, Object.assign({}, opts, { isLocal: true })),
  };
}
