import { api, el, esc, getSettings } from '../shared.js';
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
  rewrite?: string;
  rewriteZh?: string;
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

type TokenDiff = {
  base: Array<{ tok: string; changed: boolean }>;
  target: Array<{ tok: string; changed: boolean }>;
};

function diffTokens(base: string, target: string): TokenDiff {
  const tokenize = (t: string) => t.match(/[A-Za-z0-9_@./:-]+|\s+|[\s\S]/g) || [];
  const a = tokenize(base);
  const b = tokenize(target);
  if (a.length > 1200 || b.length > 1200) {
    return {
      base: a.map((tok) => ({ tok, changed: true })),
      target: b.map((tok) => ({ tok, changed: true })),
    };
  }
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const keepA = new Array(m).fill(false);
  const keepB = new Array(n).fill(false);
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      keepA[i] = true;
      keepB[j] = true;
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return {
    base: a.map((tok, idx) => ({ tok, changed: !keepA[idx] })),
    target: b.map((tok, idx) => ({ tok, changed: !keepB[idx] })),
  };
}

function renderDiffLines(box: HTMLElement, base: string, target: string): void {
  box.replaceChildren();
  const pair = diffTokens(base || '', target || '');
  const hasChange = pair.base.some((t) => t.changed) || pair.target.some((t) => t.changed);
  if (!hasChange) return;
  const mkRow = (kind: 'del' | 'add', toks: Array<{ tok: string; changed: boolean }>) => {
    const line = el('div', { class: `d-tokens d-${kind}` });
    const mark = el('span', { class: 'd-mark' });
    mark.textContent = kind === 'del' ? '−' : '+';
    line.appendChild(mark);
    const wrap = el('span', { class: 'd-text' });
    for (const { tok, changed } of toks) {
      if (changed) {
        const span = el('span', { class: kind === 'del' ? 'tok-del' : 'tok-add' });
        span.textContent = tok;
        wrap.appendChild(span);
      } else {
        wrap.appendChild(document.createTextNode(tok));
      }
    }
    line.appendChild(wrap);
    box.appendChild(line);
  };
  mkRow('del', pair.base);
  mkRow('add', pair.target);
}

async function runAnalyzeStreaming(
  end: string,
  hooks: { onProgress?: (done: number, total: number, stage: string) => void; onLine?: (text: string) => void },
): Promise<AnalyzeResult> {
  const s = getSettings();
  const id = `an_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  let result: AnalyzeResult | null = null;
  let error = '';
  const off = window.secretaryPavilion.onStreamEvent((evt: any) => {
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
    await window.secretaryPavilion.startStream({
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
      el('span', { class: 'muted', style: 'font-size:12px' }, `${new Date(d.receivedAt).toLocaleString()} · 客户端模型: ${esc(d.clientModel || '-')} · ${d.messages.length} 条消息`),
    );
    receivedHost.appendChild(meta);
    for (const m of d.messages) {
      const row = el('div', { class: `msg ${m.role === 'user' ? 'user' : m.role === 'assistant' ? 'assistant' : ''}` });
      row.appendChild(el('div', { class: 'role' }, esc(m.role)));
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
    capHost.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-bottom:6px' }, `已截取完整系统提示词${software ? ` · 来自 ${esc(software)}` : ''}`));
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

  // 只有用户主动点击才开始标注：进入本步/重新打开应用都不会自动请求模型
  const runAnalyzeNow = async () => {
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
      const retryRow = el('div', { class: 'row', style: 'margin-top:12px' });
      const retry = bigButton('重新标注');
      retryRow.appendChild(retry);
      host.appendChild(retryRow);
      retry.addEventListener('click', () => void runAnalyzeNow());
      return;
    }
    pw.done();
    analysisCache = { end: ctx.state.firstEnd || '', data };
    renderEditor(host, ctx, analysisCache.data);
  };

  const boot = (): void => {
    if (analysisCache && analysisCache.end === (ctx.state.firstEnd || '')) {
      renderEditor(host, ctx, analysisCache.data);
      return;
    }
    host.replaceChildren();
    const card = el('div', { class: 'card' });
    card.appendChild(el('h3', { style: 'margin-top:0' }, '还没开始标注'));
    card.appendChild(
      el(
        'p',
        { class: 'muted', style: 'font-size:12.5px;line-height:1.75;margin:0' },
        '标注与翻译会让代理单独请求模型，对截取内容做分类与整理。这一步不会自动开始——你点下面的按钮它才开始跑。',
      ),
    );
    const row = el('div', { class: 'row', style: 'margin-top:12px' });
    const startBtn = bigButton('开始智能标注');
    row.appendChild(startBtn);
    card.appendChild(row);
    host.appendChild(card);
    startBtn.addEventListener('click', () => {
      startBtn.disabled = true;
      startBtn.textContent = '标注与翻译中…';
      void runAnalyzeNow();
    });
  };

  type Snap = {
    text: string;
    zh?: string;
    rewrite?: string;
    rewriteZh?: string;
    keep: boolean;
  };
  type ChangeInfo = {
    status: 'pending' | 'accepted' | 'reverted';
    snap: Snap;
  };
  const renderEditor = (target: HTMLElement, c: WizardCtx, data: AnalyzeResult) => {
    const regularSegs = (data.segments || []).map((s) => ({ ...s }));
    const customSegs: Segment[] = [];
    const changes = new Map<Segment, ChangeInfo>();
    const edited = new Set<Segment>();
    let lang: 'zh' | 'orig' = 'zh';
    target.replaceChildren();

    const head = el('div', { class: 'row' });
    if (data.software) head.appendChild(el('span', { class: 'tag' }, `来自 ${data.software}`));
    const counter = el('span', { class: 'muted', style: 'font-size:12px' });
    head.appendChild(counter);
    target.appendChild(head);

    const reviewBar = el('div', { class: 'review-bar' });
    const reviewText = el('span', { class: 'review-text' });
    const undoAllBtn = el('button', { class: 'review-btn' }, '撤回全部');
    const keepAllBtn = el('button', { class: 'review-btn primary' }, '保留全部');
    const navBox = el('div', { class: 'review-nav' });
    const prevBtn = el('button', { class: 'review-btn' }, '‹');
    const nextBtn = el('button', { class: 'review-btn' }, '›');
    const navText = el('span', {}, '0/0');
    navBox.appendChild(prevBtn);
    navBox.appendChild(navText);
    navBox.appendChild(nextBtn);
    reviewBar.appendChild(el('span', { class: 'review-spark' }, '✦'));
    reviewBar.appendChild(reviewText);
    reviewBar.appendChild(undoAllBtn);
    reviewBar.appendChild(keepAllBtn);
    reviewBar.appendChild(navBox);
    target.appendChild(reviewBar);

    const switchRow = el('div', { class: 'row', style: 'margin:8px 0' });
    const zhBtn = el('button', { class: 'btn' }, '左列：中文译文');
    const origBtn = el('button', { class: 'btn ghost' }, '左列：原文语言');
    switchRow.appendChild(zhBtn);
    switchRow.appendChild(origBtn);
    switchRow.appendChild(
      el('span', { class: 'muted', style: 'font-size:11.5px' }, '模型改写与你的编辑都会形成「变更」：红=被替换的旧内容，绿=新内容；点「保留」采纳、「撤回」恢复。'),
    );
    target.appendChild(switchRow);

    const doc = el('div', { class: 'seg-doc seg-doc-tall' });
    const pick = (s: Segment) => {
      if (lang === 'zh') return (s.rewriteZh && s.rewriteZh.trim()) || (s.zh && s.zh.trim() ? s.zh : s.text) || '';
      return (s.rewrite && s.rewrite.trim()) || s.text || '';
    };
    const pickSnap = (snap: Snap) => (lang === 'zh' ? snap.zh || snap.text || '' : snap.text || snap.zh || '');
    const snapshotOf = (s: Segment): Snap => ({ text: s.text, zh: s.zh, rewrite: s.rewrite, rewriteZh: s.rewriteZh, keep: s.keep });
    const restore = (s: Segment, snap: Snap) => {
      s.text = snap.text;
      s.zh = snap.zh;
      s.rewrite = snap.rewrite;
      s.rewriteZh = snap.rewriteZh;
      s.keep = snap.keep;
    };
    const pendingSegs = () => [...changes.entries()].filter(([, v]) => v.status === 'pending').map(([k]) => k);
    const savedText = () => {
      const parts = [
        ...regularSegs.filter((s) => s.keep).map(pick),
        ...customSegs.filter((s) => s.keep).map(pick),
      ]
        .map((t) => (t || '').trim())
        .filter(Boolean);
      if (!parts.length) return '';
      const header = `## ${c.state.firstEnd || ''} 端${data.software ? `（客户端：${data.software}）` : ''}\n\n`;
      return header + parts.join('\n\n');
    };

    const refreshHead = () => {
      const keptCount = regularSegs.filter((s) => s.keep).length + customSegs.filter((s) => s.keep && pick(s).trim()).length;
      const rewriteCount = regularSegs.filter((s) => s.keep && ((s.rewrite || '').trim() || (s.rewriteZh || '').trim())).length;
      const manualCount = regularSegs.filter((s) => s.keep && edited.has(s)).length;
      counter.textContent = `共 ${regularSegs.length} 段 · 将保存 ${keptCount} 段（改写 ${rewriteCount} · 手动修改 ${manualCount}）· 自定义 ${customSegs.length} 段`;
    };
    const refreshSwitch = () => {
      zhBtn.className = lang === 'zh' ? 'btn' : 'btn ghost';
      origBtn.className = lang === 'orig' ? 'btn' : 'btn ghost';
    };
    let navIndex = 0;
    const refreshBar = () => {
      const pend = pendingSegs();
      if (!pend.length) {
        reviewBar.classList.add('done');
        reviewText.textContent = '所有变更已确认。';
        undoAllBtn.style.display = 'none';
        keepAllBtn.style.display = 'none';
        navBox.style.display = 'none';
        return;
      }
      reviewBar.classList.remove('done');
      undoAllBtn.style.display = '';
      keepAllBtn.style.display = '';
      navBox.style.display = '';
      navIndex = Math.min(navIndex, pend.length - 1);
      reviewText.textContent = `变更已完成，请确认是否采纳（${pend.length} 处待确认；左列可直接改字后点「保留」）。`;
      navText.textContent = `${navIndex + 1}/${pend.length}`;
    };

    const rows: Array<{
      seg: Segment;
      row: HTMLElement;
      left: HTMLElement;
      diffBox: HTMLElement;
      pill: HTMLButtonElement;
      actions: HTMLElement;
      isCustom: boolean;
    }> = [];

    const paintRow = (r: (typeof rows)[number]) => {
      const { seg, row, pill, actions, isCustom } = r;
      const info = changes.get(seg);
      const pend = info?.status === 'pending';
      const isEdited = edited.has(seg);
      const isRewritten = Boolean((seg.rewrite || '').trim() || (seg.rewriteZh || '').trim());
      if (pend && info) {
        row.className = 'seg-row pending';
        pill.style.display = 'none';
        actions.style.display = 'flex';
        renderDiffLines(r.diffBox, pickSnap(info.snap), pick(seg));
        r.diffBox.appendChild(el('div', { class: 'seg-note' }, '左列文字可直接编辑，改完点「保留」'));
        if (lang === 'zh' && ((seg.rewrite || '').trim()) && !((seg.rewriteZh || '').trim())) {
          r.diffBox.appendChild(el('div', { class: 'seg-note' }, '此变更仅影响原文语言，可切「原文语言」查看差异'));
        }
        return;
      }
      pill.style.display = '';
      actions.style.display = 'none';
      r.diffBox.replaceChildren();
      if (seg.keep) {
        row.className = isEdited ? 'seg-row modified' : isRewritten ? 'seg-row rewritten' : 'seg-row keep';
        pill.className = isEdited ? 'keep-pill modified' : isRewritten ? 'keep-pill rewritten' : 'keep-pill on';
        pill.textContent = isEdited ? '✏ 修改稿·将保存' : isRewritten ? '✏ 已改写·将保存' : '✔ 将保存';
      } else {
        row.className = isEdited ? 'seg-row edited-off' : 'seg-row';
        pill.className = isEdited ? 'keep-pill edited-off' : 'keep-pill';
        pill.textContent = isEdited ? '✏ 已改·不保存（点此恢复保存）' : '× 不保存';
      }
      void isCustom;
    };
    const paintAll = () => {
      for (const r of rows) {
        r.left.textContent = pick(r.seg);
        paintRow(r);
      }
      refreshHead();
      refreshBar();
    };
    const paintOne = (seg: Segment) => {
      const rec = rows.find((r) => r.seg === seg);
      if (rec) {
        paintRow(rec);
        refreshHead();
        refreshBar();
      }
    };
    const acceptOne = (seg: Segment) => {
      const info = changes.get(seg);
      if (!info || info.status !== 'pending') return;
      info.status = 'accepted';
      seg.keep = true;
      if (info.snap.text !== seg.text || info.snap.rewrite !== seg.rewrite || info.snap.rewriteZh !== seg.rewriteZh || info.snap.zh !== seg.zh) {
        edited.add(seg);
      }
    };
    const revertOne = (seg: Segment) => {
      const info = changes.get(seg);
      if (!info || info.status !== 'pending') return;
      restore(seg, info.snap);
      info.status = 'reverted';
    };

    const buildRow = (seg: Segment, isCustom: boolean): void => {
      const row = el('div', { class: 'seg-row' });
      const leftCell = el('div', { class: 'seg-left' });
      const left = el('div', { class: 'seg-orig', contenteditable: 'true' });
      left.textContent = pick(seg);
      const diffBox = el('div', { class: 'diff-box' });
      left.addEventListener('input', () => {
        const info = changes.get(seg);
        if (!info || info.status !== 'pending') {
          changes.set(seg, { status: 'pending', snap: snapshotOf(seg) });
        }
        const val = left.textContent || '';
        if (lang === 'zh') {
          if (seg.rewriteZh) seg.rewriteZh = val;
          else seg.zh = val;
        } else if (seg.rewrite) {
          seg.rewrite = val;
        } else {
          seg.text = val;
        }
        edited.add(seg);
        if (!seg.keep) seg.keep = true;
        paintOne(seg);
      });
      leftCell.appendChild(left);
      leftCell.appendChild(diffBox);

      const right = el('div', { class: 'seg-anno' });
      const pill = el('button', { class: 'keep-pill' }, '× 不保存');
      right.appendChild(pill);
      if (seg.label) right.appendChild(el('div', { class: 'seg-note' }, `注：${seg.label}`));

      const actions = el('div', { class: 'change-actions' });
      const keepBtn = el('button', { class: 'review-btn primary' }, '保留');
      const undoBtn = el('button', { class: 'review-btn' }, '撤回');
      actions.appendChild(keepBtn);
      actions.appendChild(undoBtn);
      right.appendChild(actions);
      keepBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        acceptOne(seg);
        paintOne(seg);
      });
      undoBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        revertOne(seg);
        const rec = rows.find((r) => r.seg === seg);
        if (rec) rec.left.textContent = pick(seg);
        paintOne(seg);
      });

      if (isCustom) {
        const del = el('button', { class: 'btn ghost', style: 'padding:3px 10px;font-size:11px' }, '删除本段');
        del.addEventListener('click', (e) => {
          e.stopPropagation();
          const idx = customSegs.indexOf(seg);
          if (idx >= 0) customSegs.splice(idx, 1);
          row.remove();
          const ridx = rows.findIndex((r) => r.seg === seg);
          if (ridx >= 0) rows.splice(ridx, 1);
          refreshHead();
          refreshBar();
        });
        right.appendChild(del);
      }
      right.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('.change-actions')) return;
        const info = changes.get(seg);
        if (info?.status === 'pending') return;
        seg.keep = !seg.keep;
        paintOne(seg);
        refreshHead();
      });

      row.appendChild(leftCell);
      row.appendChild(right);
      doc.appendChild(row);
      rows.push({ seg, row, left, diffBox, pill, actions, isCustom });
    };

    for (const seg of regularSegs) {
      const isRewritten = Boolean((seg.rewrite || '').trim() || (seg.rewriteZh || '').trim());
      if (isRewritten) {
        changes.set(seg, {
          status: 'pending',
          snap: { text: seg.text, zh: seg.zh, rewrite: '', rewriteZh: '', keep: seg.keep },
        });
      }
      buildRow(seg, false);
    }
    target.appendChild(doc);
    paintAll();
    refreshSwitch();

    const focusHunk = () => {
      const pend = pendingSegs();
      if (!pend.length) return;
      const seg = pend[Math.min(navIndex, pend.length - 1)];
      const r = rows.find((x) => x.seg === seg);
      r?.row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    };
    prevBtn.addEventListener('click', () => {
      const pend = pendingSegs();
      if (!pend.length) return;
      navIndex = (navIndex - 1 + pend.length) % pend.length;
      refreshBar();
      focusHunk();
    });
    nextBtn.addEventListener('click', () => {
      const pend = pendingSegs();
      if (!pend.length) return;
      navIndex = (navIndex + 1) % pend.length;
      refreshBar();
      focusHunk();
    });
    undoAllBtn.addEventListener('click', () => {
      for (const seg of pendingSegs()) revertOne(seg);
      paintAll();
    });
    keepAllBtn.addEventListener('click', () => {
      for (const seg of pendingSegs()) acceptOne(seg);
      paintAll();
    });
    if (target.dataset.reviewKeys !== '1') {
      target.dataset.reviewKeys = '1';
      target.addEventListener('keydown', (e) => {
        if (e.ctrlKey && e.key === 'Enter') {
          e.preventDefault();
          for (const seg of pendingSegs()) acceptOne(seg);
          paintAll();
        } else if (e.ctrlKey && e.key === 'Backspace') {
          e.preventDefault();
          for (const seg of pendingSegs()) revertOne(seg);
          paintAll();
        }
      });
    }

    zhBtn.addEventListener('click', () => {
      lang = 'zh';
      refreshSwitch();
      paintAll();
    });
    origBtn.addEventListener('click', () => {
      lang = 'orig';
      refreshSwitch();
      paintAll();
    });

    const row = el('div', { class: 'row', style: 'margin-top:12px' });
    const saveBtn = bigButton('确认保存这部分');
    const addBtn = ghostButton('＋ 新增一段');
    const redoBtn = ghostButton('重新标注');
    row.appendChild(saveBtn);
    row.appendChild(addBtn);
    row.appendChild(redoBtn);
    target.appendChild(row);
    addBtn.addEventListener('click', () => {
      const seg: Segment = { text: '', keep: true, label: '自定义补充', zh: '' };
      customSegs.push(seg);
      buildRow(seg, true);
      paintAll();
      const last = rows.find((r) => r.seg === seg);
      last?.left.focus();
    });
    redoBtn.addEventListener('click', () => {
      analysisCache = null;
      void runAnalyzeNow();
    });

    saveBtn.addEventListener('click', async () => {
      const pend = pendingSegs().length;
      if (pend > 0 && !window.confirm(`还有 ${pend} 处变更未确认，将按当前内容保存。要继续吗？`)) return;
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
        '去客户端里：先复制「原文备份」留存，再把系统提示词替换成下面的内容。之后人格与记忆统一由代理管理。',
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
      await markStep({ review: true });
      c.goNext();
    });
  };

  void boot();
}
