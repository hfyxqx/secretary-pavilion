import { getConfig } from '../config.js';
import { createLogger, estimateTokens, todayStr } from '../util.js';
import * as archive from './archive.js';
import * as nodes from './sessionNodes.js';
import * as sessionLifecycle from './sessionLifecycle.js';
import { extractMemoriesForSession } from './sessionMemory.js';
import * as transcript from './transcript.js';
import * as vault from './vault.js';

const log = createLogger('consciousness:tidy');

const AUTO_SESSION_RE = /^(Write a dream diary entry|\[cron:|\[OpenClaw heartbeat poll\]|\[System\])/i;

function looksAutoSession(sessionId) {
  const firstUser = transcript.eventsFor(sessionId).find((e) => e.type === 'user');
  return AUTO_SESSION_RE.test(String(firstUser?.content || '').trim());
}

function activeDayCount(events) {
  const days = new Set();
  for (const e of events) {
    if (e.createdAt) days.add(todayStr(new Date(e.createdAt)));
  }
  return days.size;
}

/**
 * 会话整理（23:00 tidy）：
 *  assistant（默认）：普通一次性会话闲置 ≥ closeIdleHours → 归档；连续多天续聊的长期会话闲置 ≥ longIdleDays → 归档；
 *    cron/subagent 闲置 ≥ cronIdleHours → 归档；永不自动删除。
 *  archive-30d：所有普通会话闲置 ≥ archiveAfterDays 只归档不删除。
 *  legacy：按 tokens×idle 分档，allowDelete=false 时删除档改为归档。
 *  off：不自动处理。
 * 永不处理：pinned、main 会话、protectedSessionKeys。
 */
export async function tidy({ now = Date.now(), dryRun = false } = {}) {
  const cfg = getConfig().consciousness?.tidy || {};
  const policy = ['assistant', 'archive-30d', 'legacy', 'off'].includes(String(cfg.policy)) ? String(cfg.policy) : 'assistant';
  const archiveAfterDays = Math.max(1, Number(cfg.archiveAfterDays) || 30);
  const allowDelete = cfg.allowDelete === true;
  const closeIdleHours = Math.max(0.25, Number(cfg.closeIdleHours) || 12);
  const longLivedMinDays = Math.max(2, Number(cfg.longLivedMinDays) || 3);
  const longIdleDays = Math.max(1, Number(cfg.longIdleDays) || 7);
  const cronIdleHours = Math.max(0.25, Number(cfg.cronIdleHours) || 2);
  const delBelow = Number(cfg.deleteBelowTokens) || 60000;
  const delIdle = Number(cfg.deleteIdleHours) || 2;
  const midIdle = Number(cfg.archiveMidIdleHours) || 6;
  const highIdle = Number(cfg.archiveHighIdleHours) || 24;
  const highTokens = Number(cfg.highTokens) || 100000;
  const protectEnds = new Set(cfg.protectEnds || ['main']);
  const protectKeys = new Set(cfg.protectedSessionKeys || []);

  const out = { policy, dryRun, deleted: [], archived: [], skipped: [], protected: [] };
  if (policy === 'off') {
    log.info('tidy 已按配置关闭（tidy.policy=off）');
    return out;
  }

  for (const node of nodes.allNodes()) {
    const sid = node.current_session_id;
    if (!sid) continue;
    const events = transcript.eventsFor(sid);
    if (!events.length) continue;
    if (node.archived_at) {
      out.skipped.push({ sessionId: sid, reason: 'already-archived' });
      continue;
    }
    const tokens = events.reduce((n, e) => n + estimateTokens(e.content), 0);
    const idleH = node.last_activity_at ? (now - node.last_activity_at) / 3600000 : Infinity;

    const isCron =
      node.kind === 'cron' ||
      node.kind === 'subagent' ||
      String(node.end_id || '').startsWith('cron') ||
      String(node.session_key || '').startsWith('cron:') ||
      looksAutoSession(sid); // 兜底：调用方没带 kind 时按首条消息特征识别自动任务会话（P8）
    const isMain = protectEnds.has(node.end_id) || String(node.session_key || '').endsWith(':main');

    if (node.pinned_at || protectKeys.has(node.session_key) || isMain) {
      out.protected.push({ sessionId: sid, sessionKey: node.session_key, reason: node.pinned_at ? 'pinned' : isMain ? 'main' : 'protected' });
      continue;
    }

    let action = null;
    if (policy === 'archive-30d') {
      // 项目型：所有普通会话闲置超过 archiveAfterDays 天只归档，不删除
      if (idleH >= archiveAfterDays * 24) action = 'archive';
    } else if (policy === 'assistant') {
      // 助理型：普通一次性会话聊完就收；连续多天续聊的长期线程放宽；永不删除
      if (isCron) {
        if (idleH >= cronIdleHours) action = 'archive';
      } else if (activeDayCount(events) >= longLivedMinDays) {
        if (idleH >= longIdleDays * 24) action = 'archive';
      } else if (idleH >= closeIdleHours) {
        action = 'archive';
      }
    } else if (isCron) {
      if (idleH >= highIdle) action = 'archive';
    } else if (tokens < delBelow && idleH > delIdle) {
      action = allowDelete ? 'delete' : 'archive';
    } else if (tokens < highTokens && tokens >= delBelow && idleH > midIdle) {
      action = 'archive';
    } else if (tokens >= highTokens && idleH > highIdle) {
      action = 'archive';
    }

    if (!action) {
      out.skipped.push({ sessionId: sid, tokens: Math.round(tokens), idleH: Number(idleH.toFixed(2)), cron: isCron });
      continue;
    }

    if (dryRun) {
      (action === 'delete' ? out.deleted : out.archived).push({
        sessionId: sid,
        tokens: Math.round(tokens),
        idleH: Number(idleH.toFixed(2)),
        planned: true,
      });
      continue;
    }

    // 记忆抽取跟着归档设置走：非自动任务会话在归档前批量抽取一次，不再每轮调模型
    if (!isCron) {
      await extractMemoriesForSession({ sessionId: sid, endId: node.end_id, events, at: now }).catch((e) =>
        log.warn(`归档记忆抽取异常 ${sid}:`, e?.message || e),
      );
    }

    if (action === 'delete') {
      const res = await sessionLifecycle.deleteWithArchive({ sessionId: sid, sessionKey: node.session_key, at: now });
      if (res.ok) {
        out.deleted.push({ sessionId: sid, tokens: Math.round(tokens), idleH: Number(idleH.toFixed(2)), archivedEvents: res.events });
      } else {
        log.warn(`删除 ${sid} 中止（归档失败）: ${res.error || 'unknown'}`);
        out.skipped.push({ sessionId: sid, tokens: Math.round(tokens), idleH: Number(idleH.toFixed(2)), cron: isCron });
      }
    } else {
      const rel = await vault.exportSession({ sessionId: sid, endId: node.end_id, events, createdAt: events[0]?.createdAt });
      archive.archiveSession({ sessionId: sid, sessionKey: node.session_key, reason: 'archived', at: now });
      nodes.markNodeArchived(node.session_key, now);
      out.archived.push({ sessionId: sid, tokens: Math.round(tokens), idleH: Number(idleH.toFixed(2)), path: rel });
    }
  }

  log.info(
    `tidy${dryRun ? '（dry-run）' : ''} policy=${policy} deleted=${out.deleted.length} archived=${out.archived.length} skipped=${out.skipped.length} protected=${out.protected.length}`,
  );
  return out;
}
