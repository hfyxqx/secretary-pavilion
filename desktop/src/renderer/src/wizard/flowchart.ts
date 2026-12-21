import { el } from '../shared.js';

const NS = 'http://www.w3.org/2000/svg';
let uid = 0;

function svg(tag: string, attrs: Record<string, string> = {}): SVGElement {
  const node = document.createElementNS(NS, tag) as SVGElement;
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

function textLines(cx: number, cy: number, lines: string[], cls = 'fs-text'): SVGElement {
  const t = svg('text', { x: String(cx), y: String(cy), 'text-anchor': 'middle', class: cls });
  const lh = 13;
  const start = cy - ((lines.length - 1) * lh) / 2;
  lines.forEach((line, i) => {
    const span = svg('tspan', { x: String(cx), y: String(start + i * lh) });
    span.textContent = line;
    t.appendChild(span);
  });
  return t;
}

interface EdgeOpts {
  dashed?: boolean;
  label?: string;
  labelX?: number;
  labelY?: number;
}

function makeCanvas(width: number, height: number) {
  const markerId = `fs-arrow-${++uid}`;
  const root = svg('svg', { viewBox: `0 0 ${width} ${height}`, class: 'fs-svg', 'aria-hidden': 'true' }) as SVGSVGElement;
  const defs = svg('defs');
  const marker = svg('marker', {
    id: markerId,
    viewBox: '0 0 10 10',
    refX: '8',
    refY: '5',
    markerWidth: '6',
    markerHeight: '6',
    orient: 'auto-start-reverse',
  });
  marker.appendChild(svg('path', { d: 'M 0 0 L 10 5 L 0 10 z', class: 'fs-arrow-head' }));
  defs.appendChild(marker);
  root.appendChild(defs);

  const box = (x: number, y: number, w: number, h: number, lines: string[], kind: 'process' | 'terminal' = 'process'): void => {
    root.appendChild(
      svg('rect', {
        x: String(x),
        y: String(y),
        width: String(w),
        height: String(h),
        rx: kind === 'terminal' ? '16' : '7',
        class: kind === 'terminal' ? 'fs-box fs-terminal' : 'fs-box fs-process',
      }),
    );
    root.appendChild(textLines(x + w / 2, y + h / 2, lines));
  };

  const diamond = (cx: number, cy: number, w: number, h: number, lines: string[]): void => {
    const pts = [
      [cx, cy - h / 2],
      [cx + w / 2, cy],
      [cx, cy + h / 2],
      [cx - w / 2, cy],
    ]
      .map((p) => p.join(','))
      .join(' ');
    root.appendChild(svg('polygon', { points: pts, class: 'fs-box fs-decision' }));
    root.appendChild(textLines(cx, cy, lines, 'fs-text fs-text-decision'));
  };

  const edge = (d: string, opts: EdgeOpts = {}): void => {
    const path = svg('path', {
      d,
      class: `fs-edge${opts.dashed ? ' fs-edge-back' : ''}`,
      'marker-end': `url(#${markerId})`,
    });
    root.appendChild(path);
    if (opts.label) {
      const t = svg('text', {
        x: String(opts.labelX ?? 0),
        y: String(opts.labelY ?? 0),
        class: 'fs-label',
        'text-anchor': 'middle',
      });
      t.textContent = opts.label;
      root.appendChild(t);
    }
  };

  return { root, box, diamond, edge };
}

function sheet(
  title: string,
  hint: string | null,
  width: number,
  height: number,
  build: (c: ReturnType<typeof makeCanvas>) => void,
  collapsed = false,
): HTMLElement {
  const wrap = el('details', { class: 'flow-sheet' });
  if (!collapsed) wrap.setAttribute('open', '');
  const summary = el('summary', {});
  summary.appendChild(el('span', { class: 'flow-sheet-title' }, title));
  wrap.appendChild(summary);
  if (hint) wrap.appendChild(el('div', { class: 'flow-sheet-hint' }, hint));
  const c = makeCanvas(width, height);
  build(c);
  wrap.appendChild(c.root);
  return wrap;
}

export function renderConversationFlow(maxRounds: number): HTMLElement {
  return sheet('对话回合（每轮都跑，含工具循环）', '普通对话与工具调用共用这一条主回路；菱形是判断，虚线是回边。', 720, 545, (c) => {
    c.box(260, 12, 200, 30, ['收到用户消息'], 'terminal');
    c.edge('M 360 42 L 360 62');
    c.box(175, 62, 370, 46, ['装配系统上下文', '内置环境描述 · 核心文档 · tools.md · 记忆召回']);
    c.edge('M 360 108 L 360 130');
    c.box(230, 130, 260, 36, ['请求默认主 API（流式）']);
    c.edge('M 360 166 L 360 188');
    c.diamond(360, 222, 214, 64, ['模型返回工具调用？']);
    c.edge('M 360 254 L 360 282', { label: '否', labelX: 372, labelY: 272 });
    c.box(235, 282, 250, 44, ['剥离 [to:端] 标记', '把回复送回发起的那只手']);
    c.edge('M 360 326 L 360 350');
    c.box(185, 350, 350, 42, ['保存会话 / 截取系统提示词']);
    c.edge('M 360 392 L 360 414');
    c.box(165, 414, 390, 46, ['记录对话（按会话 id 归并）', '多轮消息算同一条；归档时再抽取记忆']);
    c.edge('M 360 460 L 360 484');
    c.box(280, 484, 160, 30, ['本轮结束'], 'terminal');

    c.edge('M 467 222 L 540 222', { label: '是', labelX: 502, labelY: 212 });
    c.box(540, 200, 170, 44, ['分发并执行工具', '代理工具 / 端工具']);
    c.edge('M 625 244 L 625 254');
    c.diamond(625, 285, 176, 60, [`达到 maxRounds（${maxRounds}）？`]);
    c.edge('M 625 315 L 625 338', { label: '是', labelX: 638, labelY: 330 });
    c.box(538, 338, 174, 30, ['结束本轮（工具上限）'], 'terminal');
    c.edge('M 537 285 L 100 285 L 100 148 L 226 148', {
      dashed: true,
      label: '否 · 继续下一轮工具循环',
      labelX: 180,
      labelY: 274,
    });
  });
}

export function renderSchedulerFlow(eventsMinutes: number, catchUp: boolean): HTMLElement {
  return sheet(
    '后台维护调度（常驻循环）',
    catchUp ? '每分钟 tick 一次；错过时间点的任务当天会补跑。' : '每分钟 tick 一次；错过时间点不补跑。',
    720,
    550,
    (c) => {
      c.box(250, 12, 220, 30, ['调度器启动 / 每 60s tick'], 'terminal');
      c.edge('M 360 42 L 360 62');
      c.diamond(360, 96, 266, 64, ['调度已启用 且 无任务正在运行？']);
      c.edge('M 227 96 L 80 96 L 80 27 L 246 27', { dashed: true, label: '否 · 等下一 tick', labelX: 100, labelY: 84 });
      c.edge('M 360 128 L 360 158', { label: '是', labelX: 372, labelY: 148 });
      c.box(170, 158, 380, 46, ['按固定顺序检查任务', `事件（每 ${eventsMinutes} 分钟）→ 整理 → 知识 → 梦境`, '→ 巡检 → 画像 → 备份']);
      c.edge('M 360 204 L 360 224');
      c.diamond(360, 258, 252, 62, ['该任务到期 且 今日未完成？']);
      c.edge('M 486 258 L 640 258 L 640 27 L 474 27', { dashed: true, label: '否', labelX: 560, labelY: 248 });
      c.edge('M 360 289 L 360 316', { label: '是', labelX: 372, labelY: 306 });
      c.box(200, 316, 320, 44, ['执行一个到期任务', '（非事件任务执行后跳出本轮）']);
      c.edge('M 360 360 L 360 382');
      c.diamond(360, 414, 186, 58, ['执行失败？']);
      c.edge('M 453 414 L 540 414', { label: '是', labelX: 500, labelY: 404 });
      c.box(540, 392, 170, 44, ['记录日志 / 死信', '不中断调度']);
      c.edge('M 360 443 L 360 466', { label: '否', labelX: 372, labelY: 456 });
      c.box(230, 466, 260, 40, ['写 last_run', '下一 tick 继续循环']);
      c.edge('M 625 436 L 625 486 L 492 486', { dashed: true });
    },
  );
}

export function renderEventsFlow(): HTMLElement {
  return sheet('任务内循环：事件消费（每 15 分钟）', '游标驱动逐行消费；失败进死信，游标仍前进，避免堵住队列。', 720, 405, (c) => {
    c.box(250, 12, 220, 30, ['事件消费'], 'terminal');
    c.edge('M 360 42 L 360 62');
    c.box(205, 62, 310, 44, ['读取游标，逐行解析 JSONL 事件', '单轮上限 500 条']);
    c.edge('M 360 106 L 360 130');
    c.diamond(360, 162, 196, 56, ['还有未处理行？']);
    c.edge('M 458 162 L 520 162', { label: '否', labelX: 490, labelY: 152 });
    c.box(520, 146, 170, 32, ['本轮结束'], 'terminal');
    c.edge('M 360 190 L 360 214', { label: '是', labelX: 372, labelY: 206 });
    c.box(240, 214, 240, 44, ['处理这一行', 'handler 分发到注册表 / 归档']);
    c.edge('M 360 258 L 360 282');
    c.diamond(360, 312, 186, 54, ['handler 异常？']);
    c.edge('M 453 312 L 520 312', { label: '是', labelX: 490, labelY: 302 });
    c.box(520, 290, 170, 44, ['写 failed/ 死信', '游标继续前进']);
    c.edge('M 270 312 L 150 312 L 150 162 L 262 162', { dashed: true, label: '否 · 下一行', labelX: 165, labelY: 300 });
    c.edge('M 605 334 L 605 380 L 150 380 L 150 312', { dashed: true, label: '继续循环', labelX: 380, labelY: 372 });
  }, true);
}

export function renderTidyFlow(data: any): HTMLElement {
  const t = data?.config?.tidy || {};
  const policy = ['archive-30d', 'legacy', 'off'].includes(String(t.policy)) ? String(t.policy) : 'archive-30d';
  const archiveDays = Math.max(1, Number(t.archiveAfterDays) || 30);
  const allowDelete = t.allowDelete === true;
  const delBelow = Math.round(Number(t.deleteBelowTokens) || 60000);
  const delIdle = Number(t.deleteIdleHours) || 2;
  const midIdle = Number(t.archiveMidIdleHours) || 6;
  const highIdle = Number(t.archiveHighIdleHours) || 24;
  const high = Math.round(Number(t.highTokens) || 100000);
  const k = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

  if (policy === 'off') {
    return sheet('任务内策略：会话整理已关闭', 'tidy.policy=off：夜间任务不归档、不删除任何会话。', 720, 190, (c) => {
      c.box(250, 12, 220, 30, ['会话整理'], 'terminal');
      c.edge('M 360 42 L 360 66');
      c.box(190, 66, 340, 40, ['跳过所有会话（不归档、不删除）']);
      c.edge('M 360 106 L 360 130');
      c.box(280, 130, 160, 30, ['本轮结束'], 'terminal');
    }, true);
  }

  if (policy === 'archive-30d') {
    return sheet(
      `任务内策略：闲置 ${archiveDays} 天自动归档（不删除）`,
      '默认策略：所有普通会话闲置达到天数后只归档；固定/主会话/保护键始终跳过。',
      720,
      370,
      (c) => {
        c.box(250, 12, 220, 30, ['会话整理：遍历普通会话'], 'terminal');
        c.edge('M 360 42 L 360 62');
        c.diamond(360, 94, 250, 56, ['pinned / main / 保护键？']);
        c.edge('M 485 94 L 540 94', { label: '是', labelX: 508, labelY: 84 });
        c.box(540, 74, 160, 34, ['跳过，不处理'], 'terminal');
        c.edge('M 360 122 L 360 146', { label: '否', labelX: 372, labelY: 138 });
        c.diamond(360, 182, 240, 58, [`闲置 ≥ ${archiveDays} 天？`]);
        c.edge('M 480 182 L 540 182', { label: '否', labelX: 510, labelY: 172 });
        c.box(540, 162, 160, 34, ['跳过'], 'terminal');
        c.edge('M 360 211 L 360 236', { label: '是', labelX: 372, labelY: 228 });
        c.box(200, 236, 320, 46, ['导出 md → 归档', '保留原文，不删除']);
        c.edge('M 360 282 L 360 322 L 40 322 L 40 94 L 233 94', { dashed: true, label: '下一会话 · 循环', labelX: 300, labelY: 314 });
      },
      true,
    );
  }

  return sheet(
    '任务内分支：会话整理（legacy）',
    allowDelete ? 'legacy 策略：允许自动删除；删除前先归档，可恢复。' : 'legacy 策略：已禁止自动删除；删除档会自动改为归档。',
    720,
    440,
    (c) => {
      c.box(250, 12, 220, 30, ['会话整理：遍历活跃会话'], 'terminal');
      c.edge('M 360 42 L 360 62');
      c.diamond(360, 94, 250, 56, ['pinned / main / 保护键？']);
      c.edge('M 485 94 L 540 94', { label: '是', labelX: 508, labelY: 84 });
      c.box(540, 74, 160, 34, ['跳过，不处理'], 'terminal');
      c.edge('M 360 122 L 360 146', { label: '否', labelX: 372, labelY: 138 });
      c.diamond(360, 182, 260, 64, [`tokens < ${k(delBelow)} 且闲置 > ${delIdle}h？`]);
      c.edge('M 230 182 L 150 182 L 150 232', { label: '是', labelX: 205, labelY: 172 });
      c.box(
        35,
        232,
        230,
        46,
        allowDelete ? ['先归档 reason=deleted', '再从库中删除（可恢复）'] : ['导出 md 归档', '不删除原文（自动删除已关闭）'],
      );
      c.edge('M 360 214 L 360 238', { label: '否', labelX: 372, labelY: 230 });
      c.diamond(360, 274, 280, 64, [`${k(delBelow)}–${k(high)} 且闲置>${midIdle}h`, `或 ≥${k(high)} 且闲置>${highIdle}h？`]);
      c.edge('M 500 274 L 540 274', { label: '是', labelX: 518, labelY: 264 });
      c.box(540, 252, 170, 46, ['导出 md 并归档', '原文保留，可恢复']);
      c.edge('M 360 306 L 360 330', { label: '否', labelX: 372, labelY: 322 });
      c.box(265, 330, 190, 34, ['跳过（未达门槛）'], 'terminal');
      c.edge('M 360 364 L 360 410 L 40 410 L 40 94 L 233 94', { dashed: true, label: '下一会话 · 循环', labelX: 300, labelY: 402 });
    },
    true,
  );
}

export function renderDreamFlow(data: any): HTMLElement {
  const minConf = Number(data?.config?.dreaming?.minPromoteConfidence) || 0.6;
  return sheet('任务内分支：梦境整理（Light → REM → Deep）', '空语料零模型调用；证据不可解析或置信度不足不晋级。', 720, 560, (c) => {
    c.box(250, 12, 220, 30, ['梦境整理'], 'terminal');
    c.edge('M 360 42 L 360 62');
    c.diamond(360, 94, 200, 56, ['有新语料？']);
    c.edge('M 460 94 L 520 94', { label: '否', labelX: 490, labelY: 84 });
    c.box(520, 76, 180, 38, ['空跑：不调模型'], 'terminal');
    c.edge('M 360 122 L 360 146', { label: '是', labelX: 372, labelY: 138 });
    c.box(235, 146, 250, 38, ['Light：提取候选（调模型）']);
    c.edge('M 360 184 L 360 206');
    c.diamond(360, 236, 196, 54, ['候选数量 > 0？']);
    c.edge('M 458 236 L 520 236', { label: '否', labelX: 490, labelY: 226 });
    c.box(520, 218, 180, 38, ['空跑：不调模型'], 'terminal');
    c.edge('M 360 263 L 360 286', { label: '是', labelX: 372, labelY: 278 });
    c.box(245, 286, 230, 34, ['REM：归纳重复主题']);
    c.edge('M 360 320 L 360 342');
    c.box(230, 342, 260, 38, ['Deep：逐候选打分（调模型）']);
    c.edge('M 360 380 L 360 402');
    c.diamond(360, 436, 300, 62, [`evidence 可解析 且 confidence ≥ ${minConf}？`]);
    c.edge('M 510 436 L 540 436', { label: '否', labelX: 524, labelY: 426 });
    c.box(540, 414, 170, 44, ['不晋级', '写 DREAMS 日志']);
    c.edge('M 360 467 L 360 488', { label: '是', labelX: 372, labelY: 480 });
    c.box(220, 488, 280, 38, ['去重后写入 MEMORY / USER']);
    c.edge('M 220 507 L 80 507 L 80 436 L 208 436', { dashed: true, label: '还有候选 · 循环', labelX: 140, labelY: 498 });
  }, true);
}

export function renderKnowledgeFlow(): HTMLElement {
  return sheet('任务内分支：每日知识维护', '八个步骤顺序固定；任何一步失败只记录，不阻塞其余步骤。', 720, 470, (c) => {
    c.box(250, 12, 220, 30, ['每日知识维护'], 'terminal');
    c.edge('M 360 42 L 360 62');
    c.box(100, 62, 520, 58, ['顺序执行：事件消费 → 补漏导出 → 双向对齐', '→ 注册表自愈 → 去空段 → 索引去尸/重建 → 结构 lint']);
    c.edge('M 360 120 L 360 144');
    c.diamond(360, 176, 220, 56, ['某一步执行失败？']);
    c.edge('M 470 176 L 520 176', { label: '是', labelX: 494, labelY: 166 });
    c.box(520, 154, 180, 44, ['记入结果', '继续下一步（try/catch）']);
    c.edge('M 360 204 L 360 230', { label: '否 / 继续', labelX: 420, labelY: 222 });
    c.box(180, 230, 360, 40, ['八个步骤全部走完（不因单步失败中断）']);
    c.edge('M 360 270 L 360 294');
    c.diamond(360, 326, 280, 60, ['主题派生已启用 且 有输入？']);
    c.edge('M 500 326 L 540 326', { label: '否', labelX: 518, labelY: 316 });
    c.box(540, 306, 170, 38, ['跳过主题派生'], 'terminal');
    c.edge('M 360 356 L 360 382', { label: '是', labelX: 372, labelY: 374 });
    c.box(190, 382, 340, 40, ['调模型生成 1–N 页 → 写入 50-派生']);
    c.edge('M 360 422 L 360 442');
    c.box(280, 442, 160, 26, ['任务结束'], 'terminal');
  }, true);
}

export function renderMem0Flow(): HTMLElement {
  return sheet('对话回合（Mem0 模式）', 'Mem0 模式下没有本地夜间维护回路；Mem0 不可用时回退本地笔记检索。', 720, 360, (c) => {
    c.box(260, 12, 200, 30, ['收到用户消息'], 'terminal');
    c.edge('M 360 42 L 360 62');
    c.box(200, 62, 320, 40, ['装配上下文：环境描述 · 核心文档']);
    c.edge('M 360 102 L 360 122');
    c.diamond(360, 154, 220, 56, ['Mem0 服务可用？']);
    c.edge('M 470 154 L 540 154', { label: '否', labelX: 505, labelY: 144 });
    c.box(540, 134, 170, 40, ['回退：本地笔记检索']);
    c.edge('M 360 182 L 360 204', { label: '是', labelX: 372, labelY: 196 });
    c.box(230, 204, 260, 36, ['向 Mem0 检索并注入召回']);
    c.edge('M 625 174 L 625 190 L 490 190');
    c.edge('M 360 240 L 360 262');
    c.box(230, 262, 260, 36, ['请求默认主 API（流式）']);
    c.edge('M 360 298 L 360 320');
    c.box(210, 320, 300, 36, ['回复 → 本轮结束；本轮对话写入 Mem0']);
  });
}
