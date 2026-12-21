import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

function fakeRes() {
  return {
    status: 0,
    body: null,
    writeHead(s) {
      this.status = s;
    },
    end(b) {
      this.body = JSON.parse(b);
    },
  };
}

test('书架迁入知识库 10-素材/技能书架；删除技能先备份再清元数据', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const { buildZip } = await import('../src/skills/zip.js');
  const shelf = await import('../src/skills/shelf.js');

  const skillMd = Buffer.from('---\nname: 测试技能\ndescription: 测试用技能\n---\n实验内容。\n');
  const legacyRoot = path.join(dataDir, 'consciousness', 'skills');
  fs.mkdirSync(path.join(legacyRoot, '.legacy-dirs', 'old'), { recursive: true });
  fs.writeFileSync(path.join(legacyRoot, '测试技能.zip'), buildZip([{ name: 'SKILL.md', data: skillMd }]));
  fs.writeFileSync(path.join(legacyRoot, '.legacy-dirs', 'old', 'SKILL.md'), skillMd);
  fs.writeFileSync(
    path.join(legacyRoot, '.shelf.json'),
    JSON.stringify({ version: 1, skills: { 测试技能: { displayName: '测试技能', descriptionZh: '测试用技能', category: '其他' } } }),
  );

  const list = await shelf.scanShelf();
  assert.ok(shelf.shelfRoot().endsWith(path.join('10-素材', '技能书架')), shelf.shelfRoot());
  assert.ok(list.some((s) => s.name === '测试技能'), '旧书架技能应迁入新位置');
  assert.equal(fs.existsSync(path.join(shelf.shelfRoot(), '测试技能.zip')), true);
  assert.equal(fs.existsSync(path.join(shelf.shelfRoot(), '.legacy-dirs', 'old', 'SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(legacyRoot, '测试技能.zip')), false, '旧位置 zip 应已搬走');

  const imp = await shelf.importShelfSkillZip({
    filename: '演示技能.zip',
    buffer: buildZip([{ name: 'SKILL.md', data: Buffer.from('---\nname: 演示技能\ndescription: 新技能\n---\n内容') }]),
  });
  assert.equal(imp.ok, true);
  assert.equal(fs.existsSync(path.join(shelf.shelfRoot(), '演示技能.zip')), true);
  assert.equal(fs.existsSync(path.join(legacyRoot, '演示技能.zip')), false);

  const del = await shelf.deleteShelfSkill('测试技能');
  assert.equal(del.ok, true);
  assert.equal(del.name, '测试技能');
  assert.match(del.backup, /^backups\/shelf-skill-/);
  assert.ok(del.recycleName, '应生成回收站条目');
  assert.equal(fs.existsSync(path.join(shelf.shelfRoot(), '测试技能.zip')), false);
  const bkDir = path.join(dataDir, 'backups', del.recycleName);
  assert.equal(fs.existsSync(path.join(bkDir, 'manifest.json')), true, '回收站应写 manifest');
  assert.ok(fs.readdirSync(path.join(bkDir, 'files')).length >= 1, '回收站应保存原 zip');
  const meta = await shelf.readShelfMeta();
  assert.equal(meta.skills['测试技能'], undefined, '元数据应清掉');
  assert.equal((await shelf.scanShelf()).some((s) => s.name === '测试技能'), false);

  const again = await shelf.deleteShelfSkill('测试技能');
  assert.equal(again.ok, false);
  assert.equal(again.notFound, true);
  const bad = await shelf.deleteShelfSkill('../x');
  assert.equal(bad.ok, false);
  // 从回收站还原技能（zip + 元数据）
  const recycle = await import('../src/recycleBin.js');
  const listed = await recycle.listRecycleBin();
  const item = listed.items.find((it) => it.name === del.recycleName);
  assert.ok(item && item.kind === 'shelf-skill' && item.restorable === true, JSON.stringify(item));
  const restored = await recycle.restoreBackup(del.recycleName);
  assert.equal(restored.ok, true);
  assert.equal(fs.existsSync(path.join(shelf.shelfRoot(), '测试技能.zip')), true, '还原后技能 zip 应回来');
  assert.ok((await shelf.readShelfMeta()).skills['测试技能'], '还原后书架元数据应回来');
});

test('DELETE /v1/admin/skills/:name：删技能并取消未送达传送、保留已送达记录', async () => {
  const { skillsRoutes } = await import('../src/routes/skills.js');
  const { buildZip } = await import('../src/skills/zip.js');
  const shelf = await import('../src/skills/shelf.js');
  const name = '删除测试2';
  const imp = await shelf.importShelfSkillZip({
    filename: `${name}.zip`,
    buffer: buildZip([{ name: 'SKILL.md', data: Buffer.from(`---\nname: ${name}\ndescription: 删除用\n---\n内容`) }]),
  });
  assert.equal(imp.ok, true);
  fs.writeFileSync(
    path.join(dataDir, 'skill-deliveries.json'),
    JSON.stringify({
      version: 1,
      deliveries: [
        { id: 'p1', skill: name, end: 'hermes', status: 'pending' },
        { id: 'p2', skill: name, end: 'hermes', status: 'done' },
      ],
    }),
  );
  const res = fakeRes();
  const hit = await skillsRoutes(
    { method: 'DELETE', headers: {}, on() {} },
    res,
    new URL(`http://x/v1/admin/skills/${encodeURIComponent(name)}`),
  );
  assert.equal(hit, true);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.cancelledDeliveries, 1);
  const left = JSON.parse(fs.readFileSync(path.join(dataDir, 'skill-deliveries.json'), 'utf8')).deliveries;
  assert.deepEqual(left.map((d) => d.id), ['p2']);
});
