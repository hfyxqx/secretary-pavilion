import { api, el, getSettings } from '../shared.js';
import {
  bigButton,
  copyLine,
  fetchStatus,
  ghostButton,
  markStep,
  startPoll,
  statusBox,
  stopPoll,
  type WizardCtx,
} from './run.js';

interface Segment {
  text: string;
  keep: boolean;
  label: string;
  zh?: string;
}

interface AnalyzeResult {
  ok: boolean;
  segments?: Segment[];
  translation?: string;
  error?: string;
  source?: string;
  software?: string;
}

interface CacheEntry {
  end: string;
  data: AnalyzeResult;
}

let analysisCache: CacheEntry | null = null;

async function runAnalyzeStreaming(
  end: string,
  hooks: { onProgress?: (done: number, total: number, stage: string) => void; onLine?: (text: string) => void },
): Promise<AnalyzeResult> {
  const s = getSettings();
  const id = `an_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  let result: AnalyzeResult | null = null;
  let error = '';
  const off = window.xiaomo.onStreamEvent((evt: any) => {
    if (!evt || evt.id !== id) return;
    if (evt.type === 'evt') {
      const p = evt.payload || {};
      if (p.type === 'progress') hooks.onProgress?.(p.done, p.total, p.stage);
      else if (p.type === 'line') hooks.onLine?.(p.text || '');
      else if (p.type === 'result') result = p.data as AnalyzeResult;
      else if (p.type === 'error') error = p.error || '标注失败';
    } else if (evt.type === 'error' && !result) {
      error = evt.message || '请求失败';
    }
  });
  try {
    await window.xiaomo.startStream({
      id,
      baseUrl: s.baseUrl,
      token: s.token,
      path: '/v1/admin/prompts/analyze/stream',
      method: 'POST',
      body: { end },
    });
  } catch (e) {
    error = error || (e instanceof Error ? e.message : String(e));
  } finally {
    off();
  }
  if (result && (result as AnalyzeResult).ok) return result as AnalyzeResult;
  return { ok: false, error: error || '标注没有返回结果' };
}

function progressWidget(host: HTMLElement) {
  host.replaceChildren();
  const bar = el('div', { class: 'progress-mini' });
  const fill = el('i');
  bar.appendChild(fill);
  const label = el('div', { class: 'muted', style: 'font-size:11.5px;margin-top:6px' }, '准备中…');
  const line = el('div', { class: 'live-line' });
  host.appendChild(bar);
  host.appendChild(label);
  host.appendChild(line);
  return {
    onProgress: (done: number, total: number, stage: string) => {
      const pct = total ? Math.round((done / total) * 100) : 0;
      fill.style.width = `${pct}%`;
      label.textContent = `${stage === 'classify' ? '分类' : '翻译'} · 第 ${done}/${total} 批（${pct}%）`;
    },
    onLine: (text: string) => {
      line.textContent = text.replace(/s+/g, ' ');
    },
    done: () => {
      fill.style.width = '100%';
      label.textContent = '完成';
    },
    fail: (msg: string) => {
      label.textContent = `失败：${msg}`;
    },
  };
}

// ---------- 第 3 步：看看它发来的内容 ----------

export function renderStepPrompt(ctx: WizardCtx): void {
  const p = ctx.panel;
  p.replaceChildren();
  p.appendChild(el('h2', { class: 'step-title' }, '这台设备发来的内容'));
  p.appendChild(
    el(
      'p',
      { class: 'step-lead' },
      '先看看代理实际收到了什么。截取到系统提示词后，可以点「智能标注并继续」，进入下一页挑选要长期保存的部分。',
    ),
  );

  const recCard = el('div', { class: 'card' });
  const recHead = el('div', { class: 'row' });
  recHead.appendChild(el('h3', { style: 'margin:0' }, '代理收到的请求'));
  const refreshBtn = ghostButton('刷新');
  recHead.appendChild(refreshBtn);
  recCard.appendChild(recHead);
  const receivedHost = el('div');
  recCard.appendChild(receivedHost);
  p.appendChild(recCard);

  const renderReceived = async () => {
    const end = ctx.state.firstEnd;
    if (!end) {
      receivedHost.replaceChildren(statusBox('waiting', '还不知道是哪台设备，先回到上一步完成连接。'));
      return;
    }
    const r = await api<{
      receivedAt: number;
      clientModel: string;
      systemCount: number;
      messages: Array<{ role: string; content: string }>;
    }>(`/v1/admin/clients/${encodeURIComponent(end)}/last-request`);
    receivedHost.replaceChildren();
    if (!r.ok || !r.data) {
      const st = await ctx.refreshStatus();
      const fails = st?.authFails?.[end] || 0;
      if (fails > 0) {
        receivedHost.appendChild(
          statusBox('err', `检测到 ${fails} 次请求被口令拦截（未通过鉴权）：请到客户端里，把访问口令改成上面显示的那个，重新保存后再发一句话。`),
        );
      } else {
        receivedHost.appendChild(statusBox('waiting', '还没有收到这个设备的对话请求。在客户端里发一句话试试。'));
      }
      return;
    }
    const d = r.data;
    const meta = el('div', { class: 'row', style: 'margin-bottom:8px' });
    meta.appendChild(
      el('span', { class: `tag ${d.systemCount > 0 ? 'ok' : 'off'}` }, d.systemCount > 0 ? `带系统提示词 ${d.systemCount} 条` : '未携带系统提示词'),
    );
    meta.appendChild(
      el('span', { class: 'muted', style: 'font-size:12px' }, `${new Date(d.receivedAt).toLocaleString()} · 客户端模型: ${d.clientModel || '-'} · ${d.messages.length} 条消息`),
    );
    receivedHost.appendChild(meta);
    for (const m of d.messages) {
      const row = el('div', { class: `msg ${m.role === 'user' ? 'user' : m.role === 'assistant' ? 'assistant' : ''}` });
      row.appendChild(el('div', { class: 'role' }, m.role));
      const body = el('div', { class: 'body' });
      body.textContent = m.content || '（空）';
      row.appendChild(body);
      receivedHost.appendChild(row);
    }
  };
  refreshBtn.addEventListener('click', () => void renderReceived());
  const live = async () => {
    if (!receivedHost.isConnected) return;
    await renderReceived();
    window.setTimeout(live, 4000);
  };
  void live();

  const capCard = el('div', { class: 'card' });
  capCard.appendChild(el('h3', {}, '系统提示词'));
  const capHost = el('div');
  capCard.appendChild(capHost);
  p.appendChild(capCard);

  let mounted = false;
  const goSkipAll = async () => {
    stopPoll();
    await markStep({ capture: true, review: true });
    ctx.goNext(2);
  };

  const showCapture = (software: string, content: string) => {
    mounted = true;
    capHost.replaceChildren();
    capHost.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-bottom:6px' }, `已截取完整系统提示词${software ? ` · 来自 ${software}` : ''}`));
    const pre = el('div', { class: 'pre', style: 'max-height:200px' });
    pre.textContent = content;
    capHost.appendChild(pre);

    const row = el('div', { class: 'row', style: 'margin-top:12px' });
    const analyzeBtn = bigButton('智能标注并继续');
    const manualBtn = ghostButton('跳过标注，手动整理');
    row.appendChild(analyzeBtn);
    row.appendChild(manualBtn);
    capHost.appendChild(row);
    capHost.appendChild(
      el('div', { class: 'muted', style: 'font-size:11.5px;margin-top:8px' }, '标注与翻译由代理单独请求模型完成，不影响你与客户端的对话。'),
    );

    const progressHost = el('div', { style: 'margin-top:10px' });
    capHost.appendChild(progressHost);
    analyzeBtn.addEventListener('click', async () => {
      analyzeBtn.disabled = true;
      manualBtn.disabled = true;
      analyzeBtn.textContent = '标注与翻译中…';
      const pw = progressWidget(progressHost);
      const data = await runAnalyzeStreaming(ctx.state.firstEnd || '', {
        onProgress: pw.onProgress,
        onLine: pw.onLine,
      });
      if (!data.ok || !data.segments?.length) {
        pw.fail(data.error || '未知原因');
        analyzeBtn.disabled = false;
        manualBtn.disabled = false;
        analyzeBtn.textContent = '智能标注并继续';
        return;
      }
      pw.done();
      analysisCache = { end: ctx.state.firstEnd || '', data };
      await markStep({ capture: true });
      window.setTimeout(() => ctx.goNext(), 500);
    });
    manualBtn.addEventListener('click', async () => {
      analysisCache = {
        end: ctx.state.firstEnd || '',
        data: { ok: true, segments: [{ text: content, keep: true, label: '手动整理', zh: '' }], software },
      };
      await markStep({ capture: true });
      ctx.goNext();
    });
  };

  startPoll(async () => {
    const status = await fetchStatus();
    if (!status) return false;
    if (!ctx.state.firstEnd) {
      const anyEnd = Object.keys(status.clients || status.captureEnds || {})[0];
      if (anyEnd) {
        ctx.state.firstEnd = anyEnd;
        void renderReceived();
      }
    }
    const end = ctx.state.firstEnd && status.captureEnds[ctx.state.firstEnd] ? ctx.state.firstEnd : Object.keys(status.captureEnds)[0];
    if (!end) {
      capHost.replaceChildren(statusBox('waiting', '等待收到「带系统提示词」的请求：在客户端设置里填一段系统提示词，再发一句话。'));
      return false;
    }
    ctx.state.firstEnd = end;
    const info = await api<{ captures: Record<string, { content: string; software?: string }> }>('/v1/admin/prompts');
    const capture = info.data?.captures?.[end];
    if (!capture?.content) return false;
    showCapture(capture.software || '', capture.content);
    return true;
  }, 2500);

  capHost.appendChild(statusBox('waiting', '等待收到「带系统提示词」的请求：在客户端设置里填一段系统提示词，再发一句话。'));
  const skipRow = el('div', { class: 'row', style: 'margin-top:10px' });
  const skipBtn = ghostButton('这台不带系统提示词，跳过');
  skipRow.appendChild(skipBtn);
  p.appendChild(skipRow);
  skipBtn.addEventListener('click', () => void goSkipAll());
}

// ---------- 第 4 步：挑出要保存的部分 ----------

export function renderReviewStep(ctx: WizardCtx): void {
  const p = ctx.panel;
  p.replaceChildren();
  p.appendChild(el('h2', { class: 'step-title' }, '挑出要保存的部分'));
  p.appendChild(
    el(
      'p',
      { class: 'step-lead' },
      '下面是截取内容的中文全文。点任意段落切换「保存 / 不保存」，绿色为要保存的部分；灰色备注只是给你看的说明，不会被保存。',
    ),
  );
  const host = el('div');
  p.appendChild(host);

  const boot = async () => {
    if (!analysisCache || analysisCache.end !== (ctx.state.firstEnd || '')) {
      host.replaceChildren();
      const holder = el('div');
      host.appendChild(holder);
      const pw = progressWidget(holder);
      const data = await runAnalyzeStreaming(ctx.state.firstEnd || '', {
        onProgress: pw.onProgress,
        onLine: pw.onLine,
      });
      if (!data.ok || !data.segments?.length) {
        pw.fail(data.error || '未知原因');
        host.appendChild(
          statusBox('err', `标注没成功：${data.error || '未知原因'}。可以点「重新标注」重试，或让客户端再发一句话后重试。`),
        );
        return;
      }
      pw.done();
      analysisCache = { end: ctx.state.firstEnd || '', data };
    }
    renderEditor(host, ctx, analysisCache.data);
  };

  const renderEditor = (target: HTMLElement, c: WizardCtx, data: AnalyzeResult) => {
    const segments = (data.segments || []).map((s) => ({ ...s }));
    let lang: 'zh' | 'orig' = 'zh';
    target.replaceChildren();
    const head = el('div', { class: 'row' });
    if (data.software) head.appendChild(el('span', { class: 'tag' }, `来自 ${data.software}`));
    const counter = el('span', { class: 'muted', style: 'font-size:12px' });
    head.appendChild(counter);
    target.appendChild(head);

    const switchRow = el('div', { class: 'row', style: 'margin:8px 0' });
    const zhBtn = el('button', { class: 'btn' }, '左列：中文译文');
    const origBtn = el('button', { class: 'btn ghost' }, '左列：原文语言');
    switchRow.appendChild(zhBtn);
    switchRow.appendChild(origBtn);
    switchRow.appendChild(
      el('span', { class: 'muted', style: 'font-size:11.5px' }, '左列可直接编辑（保存的就是左列当前语言的内容）；右列是标注：点一下切换保存/不保存，备注只给你看。'),
    );
    target.appendChild(switchRow);

    const doc = el('div', { class: 'seg-doc seg-doc-tall' });
    const savedText = () => {
      const pick = (s: Segment) => (lang === 'zh' ? (s.zh && s.zh.trim() ? s.zh : s.text) : s.text) || '';
      return segments
        .filter((s) => s.keep)
        .map((s) => pick(s).trim())
        .filter(Boolean)
        .join('\n\n');
    };
    const refreshHead = () => {
      counter.textContent = `共 ${segments.length} 段 · 已选 ${segments.filter((s) => s.keep).length} 段`;
    };
    const refreshSwitch = () => {
      zhBtn.className = lang === 'zh' ? 'btn' : 'btn ghost';
      origBtn.className = lang === 'orig' ? 'btn' : 'btn ghost';
    };

    const rows: Array<{ seg: Segment; left: HTMLElement; pill: HTMLElement }> = [];
    const paintLeft = () => {
      for (const r of rows) {
        r.left.textContent = lang === 'zh' ? (r.seg.zh && r.seg.zh.trim() ? r.seg.zh : r.seg.text) : r.seg.text;
      }
    };

    for (const seg of segments) {
      const row = el('div', { class: `seg-row${seg.keep ? ' keep' : ''}` });
      const left = el('div', { class: 'seg-orig', contenteditable: 'true' });
      left.addEventListener('input', () => {
        if (lang === 'zh') seg.zh = left.textContent || '';
        else seg.text = left.textContent || '';
      });
      const right = el('div', { class: 'seg-anno' });
      const pill = el('button', { class: `keep-pill${seg.keep ? ' on' : ''}` }, seg.keep ? '✔ 将保存' : '× 不保存');
      right.appendChild(pill);
      if (seg.label) {
        right.appendChild(el('div', { class: 'seg-note' }, `注：${seg.label}`));
      }
      right.addEventListener('click', () => {
        seg.keep = !seg.keep;
        row.className = `seg-row${seg.keep ? ' keep' : ''}`;
        pill.className = `keep-pill${seg.keep ? ' on' : ''}`;
        pill.textContent = seg.keep ? '✔ 将保存' : '× 不保存';
        refreshHead();
      });
      row.appendChild(left);
      row.appendChild(right);
      doc.appendChild(row);
      rows.push({ seg, left, pill });
    }
    target.appendChild(doc);
    paintLeft();
    refreshHead();
    refreshSwitch();

    zhBtn.addEventListener('click', () => {
      lang = 'zh';
      refreshSwitch();
      paintLeft();
    });
    origBtn.addEventListener('click', () => {
      lang = 'orig';
      refreshSwitch();
      paintLeft();
    });

    const row = el('div', { class: 'row', style: 'margin-top:12px' });
    const saveBtn = bigButton('确认保存这部分');
    const redoBtn = ghostButton('重新标注');
    row.appendChild(saveBtn);
    row.appendChild(redoBtn);
    target.appendChild(row);
    redoBtn.addEventListener('click', () => {
      analysisCache = null;
      void boot();
    });

    saveBtn.addEventListener('click', async () => {
      const content = savedText();
      if (!content) {
        row.appendChild(statusBox('err', '没有选中任何段落。'));
        return;
      }
      saveBtn.disabled = true;
      saveBtn.textContent = '保存中…';
      const r = await api('/v1/admin/prompts/keep', 'PUT', { end: c.state.firstEnd, content });
      if (!r.ok) {
        saveBtn.disabled = false;
        saveBtn.textContent = '确认保存这部分';
        row.appendChild(statusBox('err', r.error || '保存失败'));
        return;
      }
      await showReplacement(target, row, c, content, data);
    });
  };

  const showReplacement = async (target: HTMLElement, anchor: HTMLElement, c: WizardCtx, kept: string, data: AnalyzeResult) => {
    anchor.replaceChildren(statusBox('ok', '已保存。下面这段用来替换客户端原来的系统提示词。'));
    const rep = await api<{ replacement?: string; original?: string; error?: string }>('/v1/admin/prompts/replacement', 'POST', {
      end: c.state.firstEnd,
    });
    const replacement = rep.data?.replacement || '';
    const card = el('div', { style: 'margin-top:14px' });
    card.appendChild(el('h3', {}, '一键复制：替换用提示词'));
    card.appendChild(
      el(
        'p',
        { class: 'muted', style: 'font-size:12px;line-height:1.7' },
        '去客户端里：先复制「原文备份」留存，再把系统提示词替换成下面的内容。之后人格与记忆统一由小墨管理。',
      ),
    );
    const pre = el('div', { class: 'pre', style: 'max-height:150px' });
    pre.textContent = replacement;
    card.appendChild(pre);
    card.appendChild(copyLine('替换用提示词', replacement));
    card.appendChild(copyLine('原文备份（替换前先存一份）', rep.data?.original || ''));
    const row = el('div', { class: 'row', style: 'margin-top:12px' });
    const next = bigButton('完成，下一步');
    row.appendChild(next);
    card.appendChild(row);
    target.appendChild(card);
    void data;
    void kept;
    next.addEventListener('click', async () => {
      if (c.state.secondEnd && c.state.firstEnd === c.state.secondEnd) {
        await markStep({ review: true, end2: true });
        c.goNext(3);
      } else {
        await markStep({ review: true });
        c.goNext();
      }
    });
  };

  void boot();
}
