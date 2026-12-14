/**
 * 复制到剪贴板的唯一入口。
 *
 * `navigator.clipboard` 在 `file://` 下可能不存在或被拒绝（旧版管理端页面早就踩过），
 * 所以这里保留「隐藏 textarea + document.execCommand('copy')」兜底。
 * 返回值只表示「真的写进去了没有」：调用方绝不能在写入没发生时显示「已复制」。
 *
 * 本模块是叶子模块，不 import 任何东西。
 */
export async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 接口在但写入被拒：继续走兜底
  }
  const prevFocus = document.activeElement as HTMLElement | null;
  let ta: HTMLTextAreaElement | null = null;
  try {
    ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    if (ta) {
      ta.value = '';
      ta.remove();
    }
    if (prevFocus && prevFocus.isConnected) prevFocus.focus();
  }
}
