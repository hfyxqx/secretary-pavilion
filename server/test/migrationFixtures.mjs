import { promises as fs } from 'node:fs';
import path from 'node:path';

/** 造一个仿 OpenClaw workspace：核心文档 + 记忆 + 项目 + 技能 + 雷区文件。 */
export async function makeOpenclawWorkspace(home) {
  const ws = path.join(home, '.openclaw', 'workspace');
  await fs.mkdir(path.join(ws, 'memory'), { recursive: true });
  await fs.mkdir(path.join(ws, 'projects'), { recursive: true });
  await fs.mkdir(path.join(ws, 'skills', 'demo'), { recursive: true });
  await fs.mkdir(path.join(ws, 'credentials'), { recursive: true });
  await fs.writeFile(path.join(ws, 'SOUL.md'), '# 人格\n\n我是小墨。路径 C:\\Users\\me\\.openclaw\\workspace 是我的家。\n');
  await fs.writeFile(path.join(ws, 'IDENTITY.md'), 'name: 小墨\n');
  await fs.writeFile(path.join(ws, 'USER.md'), '# 关于铭\n\n用户喜欢深色主题。\n');
  await fs.writeFile(path.join(ws, 'AGENTS.md'), '# 准则\n\n- 用 openclaw gateway call 重启通道\n- 每周向微信群发周报\n- heartbeat:main 每 2 小时跑一次\n');
  await fs.writeFile(path.join(ws, 'MEMORY.md'), '# 长期记忆\n\n- 用户住在杭州。\n');
  await fs.writeFile(path.join(ws, 'DREAMS.md'), '# 整理日志\n\n（历史做梦记录）\n');
  await fs.writeFile(path.join(ws, 'memory', '2026-12-01.md'), '- 今天学了向量检索\n');
  await fs.writeFile(path.join(ws, 'memory', '2026-12-02.md'), '- 明天整理项目\n');
  await fs.writeFile(path.join(ws, 'projects', '投影仪.md'), '# 投影仪项目\n');
  await fs.writeFile(path.join(ws, 'skills', 'demo', 'SKILL.md'), '# demo 技能\n');
  await fs.writeFile(path.join(ws, 'credentials', 'key.txt'), 'sk-aaaaaaaaaaaaaaaa\n');
  await fs.writeFile(path.join(ws, 'openclaw.json'), '{"mcp":{"x":{}}}\n');
  return ws;
}
