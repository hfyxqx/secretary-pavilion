import { promises as fs } from 'node:fs';
import path from 'node:path';

/** 造一个仿 OpenClaw workspace：核心文档 + 记忆 + 项目 + 技能 + 雷区文件。 */
export async function makeOpenclawWorkspace(home) {
  const ws = path.join(home, '.openclaw', 'workspace');
  await fs.mkdir(path.join(ws, 'memory'), { recursive: true });
  await fs.mkdir(path.join(ws, 'projects'), { recursive: true });
  await fs.mkdir(path.join(ws, 'skills', 'demo'), { recursive: true });
  await fs.mkdir(path.join(ws, 'credentials'), { recursive: true });
  await fs.writeFile(path.join(ws, 'SOUL.md'), '# 人格\n\n我是小墨。\n\n路径 C:\\Users\\me\\.openclaw\\workspace 是我的家。\n');
  await fs.writeFile(path.join(ws, 'IDENTITY.md'), 'name: 小墨\n');
  await fs.writeFile(path.join(ws, 'USER.md'), '# 关于铭\n\n用户喜欢深色主题。\n');
  await fs.writeFile(
    path.join(ws, 'AGENTS.md'),
    [
      '# 准则',
      '',
      '- 我是助手，我会先确认再行动；我的工作区在 C:\\Users\\me\\.openclaw\\workspace。',
      '- 我自己决定，但咱们要先问铭；本人不擅自操作；我们保持一致；我方确认。',
      '- 自我纠偏；自我介绍要简短；我行我素不可取。',
      '- 示例 `I am my own` 原样保留；I/O 不换算。',
      "- I'm ready. My duty is to help; we follow our rules.",
      '- 用 openclaw gateway call 重启通道',
      '- 每周向微信群发周报',
      '- heartbeat:main 每 2 小时跑一次',
      '- 我的技能目录：C:\\Users\\me\\.openclaw\\skills\\demo',
      '',
    ].join('\n'),
  );
  await fs.writeFile(path.join(ws, 'MEMORY.md'), '# 长期记忆\n\n- 用户住在杭州。\n');
  await fs.writeFile(path.join(ws, 'DREAMS.md'), '# 整理日志\n\n（历史做梦记录）\n');
  await fs.writeFile(path.join(ws, 'memory', '2026-12-01.md'), '- 今天我学了向量检索\n- 技能装在 C:\\Users\\me\\.openclaw\\skills\\demo\n');
  await fs.writeFile(path.join(ws, 'memory', '2026-12-02.md'), '- 明天我整理项目\n- 旧家：C:\\Users\\me\\.openclaw\\workspace\\memory\n');
  await fs.writeFile(path.join(ws, 'projects', '投影仪.md'), '# 投影仪项目\n');
  await fs.writeFile(
    path.join(ws, 'skills', 'demo', 'SKILL.md'),
    '---\nname: 演示技能\ndescription: 演示用技能：把一段话变成大写，并演示技能迁移\n---\n\n# demo 技能\n',
  );
  await fs.mkdir(path.join(ws, 'skills', 'demo', 'scripts'), { recursive: true });
  await fs.writeFile(path.join(ws, 'skills', 'demo', 'scripts', 'run.js'), 'export const up = (s) => s.toUpperCase();\n');
  await fs.writeFile(path.join(ws, 'skills', 'demo', 'asset.bin'), Buffer.from([0, 1, 2, 255, 254]));
  await fs.writeFile(path.join(ws, 'skills', 'demo', '.env'), 'DEMO_TOKEN=sk-secret-value\n');
  await fs.mkdir(path.join(ws, 'skills', 'demo', 'node_modules', 'junk'), { recursive: true });
  await fs.writeFile(path.join(ws, 'skills', 'demo', 'node_modules', 'junk', 'index.js'), '// junk\n');
  await fs.writeFile(path.join(ws, 'credentials', 'key.txt'), 'sk-aaaaaaaaaaaaaaaa\n');
  await fs.writeFile(path.join(ws, 'openclaw.json'), '{"mcp":{"x":{}}}\n');
  return ws;
}
