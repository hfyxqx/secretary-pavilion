import qrcode from 'qrcode-generator';
import { button, modal, note, statusBox, toast } from '../ui.js';
import { el, esc } from '../shared.js';
import { writeClipboard } from '../clipboard.js';

function qrSvg(text: string): string {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 6, margin: 4, scalable: true });
}

/** 电脑屏幕显示二维码+链接，手机扫码即可在手机浏览器打开 Tailscale 登录页。 */
export function openTailscaleLoginQr(name: string, authUrl: string): void {
  const box = el('div');
  box.appendChild(statusBox('waiting', '手机端远程助手还需要用 Tailscale 登录一次。'));
  box.appendChild(
    note(
      '用手机相机或浏览器扫下面的二维码，登录和电脑相同的 Tailscale 账号并确认授权；也可以复制链接到手机浏览器，或在电脑浏览器登录同一账号授权。授权后手机助手会自动就绪。',
    ),
  );
  const qrBox = el('div', {
    style:
      'margin:12px auto;width:240px;max-width:100%;padding:10px;border-radius:12px;background:#fff;display:flex;align-items:center;justify-content:center;box-shadow:0 2px 12px rgba(0,0,0,.25)',
  });
  qrBox.innerHTML = qrSvg(authUrl);
  const svg = qrBox.querySelector('svg');
  if (svg) {
    svg.style.width = '100%';
    svg.style.height = 'auto';
    svg.style.display = 'block';
  }
  box.appendChild(qrBox);
  const row = el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;margin-top:10px' });
  row.appendChild(
    button('复制登录链接', 'ghost', async () => {
      const ok = await writeClipboard(authUrl);
      toast(ok ? '已复制 Tailscale 登录链接' : '复制失败', { error: !ok });
    }),
  );
  row.appendChild(button('在电脑浏览器打开', 'ghost', () => window.open(authUrl, '_blank')));
  box.appendChild(row);
  box.appendChild(
    el(
      'div',
      { class: 'mono muted', style: 'font-size:11.5px;margin-top:8px;word-break:break-all;user-select:all' },
      esc(authUrl),
    ),
  );
  box.appendChild(note('登录链接和二维码过期后，重新刷新或重新推送远程助手会生成新链接。'));
  void modal({ title: `扫码登录 Tailscale · ${name}`, body: box, confirmLabel: '我已授权', cancelLabel: '关闭' });
}
