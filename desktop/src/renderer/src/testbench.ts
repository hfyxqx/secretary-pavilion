import { api, el, esc, getSettings } from './shared.js';
import { button, drawer, modal, note, segmented, statusBox, toast, toggle } from './ui.js';
import { getState } from './state.js';

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

let activeClose: (() => void) | null = null;

export function openTestbench(): void {
  if (activeClose) {
    try {
      activeClose();
    } catch {
      // ignore
    }
    activeClose = null;
  }
  let cleanupClosed: (() => void) | null = null;
  const d = drawer('试一句', {
    onClose: () => {
      activeClose = null;
      cleanupClosed?.();
    },
  });
  activeClose = d.close;
  const body = d.body;

  const st = getState();
  const ends = Object.keys(st.health?.ends || {});
  let end = ends[0] || 'desktop';
  let sessionMode: 'new' | 'reuse' = 'new';
  let streamOn = true;
  let showTools = true;
  let showRaw = false;
  let currentSessionId = '';
  let history: ChatMessage[] = [];
  let running = false;
  let activeStreamId = '';
  let stopStreamSub: (() => void) | null = null;
  let finishReason = '';
  let lastError = '';
  let lastRawFirstLine = '';
  let assistantNode: HTMLElement | null = null;

  cleanupClosed = () => {
    if (activeStreamId) {
      const id = activeStreamId;
      activeStreamId = '';
      void window.secretaryPavilion.stopStream(id);
    }
    stopStreamSub?.();
    stopStreamSub = null;
    running = false;
  };

  body.appendChild(
    note('这里的对话会真的被记住（会写入代理会话与记忆）；验证完可以删掉这条会话。'),
  );

  const controls = el('div', { style: 'margin-top:10px' });
  controls.appendChild(el('label', {}, '端点（X-End-Id）'));
  const endIn = el('input', { placeholder: 'desktop', spellcheck: 'false' });
  endIn.value = end;
  endIn.addEventListener('input', () => {
    end = endIn.value.trim() || 'desktop';
  });
  controls.appendChild(endIn);
  if (ends.length) {
    controls.appendChild(
      el('div', { class: 'muted', style: 'font-size:11.5px;margin-top:4px' }, `已接入端：${ends.join('、')}`),
    );
  }

  controls.appendChild(el('label', { style: 'margin-top:10px' }, '会话'));
  const sessionSeg = segmented(
    [
      { key: 'new', label: '新建会话' },
      { key: 'reuse', label: '沿用上一条' },
    ],
    sessionMode,
    (key) => {
      sessionMode = key === 'reuse' ? 'reuse' : 'new';
    },
  );
  controls.appendChild(sessionSeg.root);

  const optRow = el('div', { class: 'row', style: 'align-items:center;gap:12px;flex-wrap:wrap;margin-top:10px' });
  optRow.appendChild(
    toggle(true, (next) => {
      streamOn = next;
    }, '流式'),
  );
  optRow.appendChild(
    toggle(true, (next) => {
      showTools = next;
      timelineHost.style.display = showTools ? '' : 'none';
    }, '显示工具事件'),
  );
  optRow.appendChild(
    toggle(false, (next) => {
      showRaw = next;
      updateDiag();
    }, '显示原始标记'),
  );
  controls.appendChild(optRow);
  body.appendChild(controls);

  const promptIn = el('textarea', { rows: '3', placeholder: '输入要发给TA的一句话…' });
  promptIn.style.width = '100%';
  promptIn.style.marginTop = '10px';
  body.appendChild(promptIn);

  const actionRow = el('div', { class: 'row', style: 'margin-top:8px;flex-wrap:wrap' });
  const sendBtn = button('发送', 'primary');
  const stopBtn = button('停止', 'ghost');
  const clearBtn = button('清空', 'ghost');
  const delBtn = button('删掉这条会话', 'ghost');
  stopBtn.disabled = true;
  actionRow.append(sendBtn, stopBtn, clearBtn, delBtn);
  body.appendChild(actionRow);

  const chatHost = el('div', { style: 'margin-top:12px' });
  const timelineHost = el('div', { style: 'margin-top:10px' });
  const diagHost = el('div', { style: 'margin-top:10px;font-size:11.5px' });
  body.append(chatHost, timelineHost, diagHost);

  function updateDiag(): void {
    diagHost.replaceChildren();
    const bits: string[] = [];
    bits.push(`会话：${currentSessionId || '（发送后生成）'}`);
    if (finishReason) bits.push(`结束原因：${finishReason}`);
    if (showRaw) bits.push(`第一行原文：${lastRawFirstLine || '（暂无）'}`);
    diagHost.appendChild(el('div', { class: 'muted mono' }, esc(bits.join(' · '))));
    if (lastError) diagHost.appendChild(statusBox('err', lastError));
  }
  updateDiag();

  function addBubble(role: 'user' | 'assistant', text: string): HTMLElement {
    const msg = el('div', {
      class: 'card',
      style: `margin-top:8px;padding:8px 10px;font-size:12.5px;line-height:1.65;white-space:pre-wrap;${role === 'user' ? 'border-left:3px solid var(--accent)' : ''}`,
    });
    msg.appendChild(el('div', { class: 'muted', style: 'font-size:11px;margin-bottom:4px' }, role === 'user' ? `用户 · ${end}` : '代理'));
    const content = el('div', {}, esc(text));
    msg.appendChild(content);
    chatHost.appendChild(msg);
    return content;
  }

  function renderToolEvt(payload: any): void {
    if (!payload || typeof payload !== 'object') return;
    const type = String(payload.type || '');
    const callId = String(payload.callId || '');
    if (type === 'tool_start') {
      const row = el('div', { class: 'card', style: 'margin-top:6px;padding:6px 8px;font-size:11.5px' });
      row.dataset.call = callId;
      row.textContent = `工具开始：${payload.end || '?'} · ${payload.tool || '?'}`;
      timelineHost.appendChild(row);
    } else if (type === 'progress') {
      const row = timelineHost.querySelector<HTMLElement>(`[data-call="${CSS.escape(callId)}"]`);
      if (row) row.textContent = `${row.textContent} | 进度：${payload.text || ''}`;
    } else if (type === 'tool_result') {
      const row = timelineHost.querySelector<HTMLElement>(`[data-call="${CSS.escape(callId)}"]`);
      const text = `${payload.end || '?'} · ${payload.tool || '?'} → ${payload.status || '?'} · ${String(payload.preview || '').slice(0, 120)}`;
      if (row) row.textContent = text;
      else {
        const node = el('div', { class: 'card', style: 'margin-top:6px;padding:6px 8px;font-size:11.5px' }, esc(`工具结果：${text}`));
        timelineHost.appendChild(node);
      }
    }
  }

  function finishStream(ok: boolean): void {
    running = false;
    activeStreamId = '';
    stopStreamSub?.();
    stopStreamSub = null;
    sendBtn.disabled = false;
    stopBtn.disabled = true;
    if (ok) {
      const text = assistantNode?.textContent || '';
      if (text) history.push({ role: 'assistant', content: text });
    }
    updateDiag();
  }

  async function send(): Promise<void> {
    if (running) return;
    const text = promptIn.value.trim();
    if (!text) {
      toast('先写一句要发送的内容', { error: true });
      return;
    }
    const settings = getSettings();
    let sid = '';
    if (sessionMode === 'reuse') {
      if (!currentSessionId) {
        toast('还没有可沿用的会话，请先发送一次或改成「新建会话」', { error: true });
        return;
      }
      sid = currentSessionId;
    } else {
      sid = `tb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      currentSessionId = sid;
    }
    history.push({ role: 'user', content: text });
    promptIn.value = '';
    lastError = '';
    finishReason = '';
    lastRawFirstLine = '';
    timelineHost.replaceChildren();
    timelineHost.style.display = showTools ? '' : 'none';
    addBubble('user', text);
    const node = addBubble('assistant', '');
    assistantNode = node;
    const model = String(getState().overview?.config?.upstream?.model || 'secretary-pavilion');
    const headers: Record<string, string> = { 'X-End-Id': end };
    if (sid) headers['X-Session-Id'] = sid;
    const messages = history.map((m) => ({ role: m.role, content: m.content }));

    running = true;
    sendBtn.disabled = true;
    stopBtn.disabled = false;
    updateDiag();

    if (!streamOn) {
      try {
        const res = await window.secretaryPavilion.request({
          baseUrl: settings.baseUrl,
          token: settings.token,
          path: '/v1/chat/completions',
          method: 'POST',
          body: { model, messages, stream: false },
          headers,
        });
        if (res.error || !res.ok || !res.json) {
          lastError = res.error || `HTTP ${res.status}`;
          node.textContent = '';
          finishStream(false);
          return;
        }
        const choice = res.json?.choices?.[0];
        const content = String(choice?.message?.content ?? '');
        node.textContent = content;
        finishReason = String(choice?.finish_reason || '');
        lastRawFirstLine = content.split(/\r?\n/)[0] || '';
        finishStream(true);
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
        finishStream(false);
      }
      return;
    }

    activeStreamId = `tb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    let streamText = '';
    stopStreamSub?.();
    stopStreamSub = window.secretaryPavilion.onStreamEvent((evt: any) => {
      if (!evt || evt.id !== activeStreamId) return;
      if (evt.type === 'status') {
        if (evt.sessionId) currentSessionId = String(evt.sessionId);
        updateDiag();
      } else if (evt.type === 'delta') {
        streamText += String(evt.content || '');
        if (node.isConnected) node.textContent = streamText;
        lastRawFirstLine = streamText.split(/\r?\n/)[0] || '';
      } else if (evt.type === 'evt') {
        renderToolEvt(evt.payload);
      } else if (evt.type === 'finish') {
        finishReason = String(evt.reason || '');
        updateDiag();
      } else if (evt.type === 'error') {
        lastError = String(evt.message || '请求失败');
        finishStream(false);
      } else if (evt.type === 'done') {
        finishStream(true);
      }
    });
    try {
      const started = (await window.secretaryPavilion.startStream({
        id: activeStreamId,
        baseUrl: settings.baseUrl,
        token: settings.token,
        path: '/v1/chat/completions',
        method: 'POST',
        body: { model, messages, stream: true },
        headers,
      })) as { ok?: boolean; error?: string; status?: number } | undefined;
      if (started && started.ok === false) {
        lastError = started.error || `HTTP ${started.status ?? '?'}`;
        finishStream(false);
      }
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
      finishStream(false);
    }
  }

  sendBtn.addEventListener('click', () => void send());
  promptIn.addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void send();
    }
  });
  stopBtn.addEventListener('click', () => {
    if (!activeStreamId) return;
    void window.secretaryPavilion.stopStream(activeStreamId);
    finishStream(false);
  });
  clearBtn.addEventListener('click', () => {
    history = [];
    chatHost.replaceChildren();
    timelineHost.replaceChildren();
    lastError = '';
    finishReason = '';
    lastRawFirstLine = '';
    updateDiag();
  });
  delBtn.addEventListener('click', async () => {
    if (!currentSessionId) {
      toast('还没有可删除的测试会话', { error: true });
      return;
    }
    const ok = await modal({
      title: '删除这条测试会话？',
      body: '会删除这条测试会话，并同步清理索引与知识库导出；删除前会先备份进「回收站」，可在那里还原。',
      confirmLabel: '删除',
      danger: true,
    });
    if (!ok) return;
    const r = await api(`/v1/admin/sessions/${encodeURIComponent(currentSessionId)}`, 'DELETE');
    if (!r.ok) {
      toast(r.error || '删除失败', { error: true });
      return;
    }
    currentSessionId = '';
    history = [];
    chatHost.replaceChildren();
    timelineHost.replaceChildren();
    lastError = '';
    updateDiag();
    toast('已删除测试会话');
  });
}
