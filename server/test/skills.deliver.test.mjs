import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { useTempData, loadTempConfig } from './helpers.mjs';

const dataDir = useTempData();

function fakeRes() {
  return {
    status: 0,
    headers: {},
    raw: null,
    body: null,
    writeHead(s, headers = {}) {
      this.status = s;
      this.headers = headers;
    },
    end(b) {
      if (Buffer.isBuffer(b)) {
        this.raw = b;
        this.body = null;
      } else {
        this.raw = null;
        const text = String(b ?? '');
        try {
          this.body = JSON.parse(text);
        } catch {
          this.body = text;
        }
      }
    },
  };
}

function fakeReq(method, payload, headers = {}) {
  const handlers = {};
  return {
    method,
    headers,
    on(ev, cb) {
      handlers[ev] = cb;
      if (ev === 'data' && payload !== undefined) cb(Buffer.from(JSON.stringify(payload)));
      if (ev === 'end') cb();
    },
  };
}

function idHeaders(id) {
  return { 'x-end-id': id };
}

test('skill 书架与传送：管理端排传送 → 端领取清单/文件 → 确认', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const cstore = await import('../src/consciousness/store.js');
  const registryStore = await import('../src/store.js');
  const { skillsRoutes } = await import('../src/routes/skills.js');
  const { endRoutes } = await import('../src/routes/end.js');

  // 往书架放一个技能（模拟迁移导入后的状态）
  const skillDir = path.join(cstore.consciousnessRoot(), 'skills', '测试技能');
  await fs.mkdir(path.join(skillDir, 'scripts'), { recursive: true });
  await fs.writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: 测试技能\ndescription: 这是测试技能的中文描述\n---\n# 测试\n');
  await fs.writeFile(path.join(skillDir, 'scripts', 'a.sh'), 'echo hi\n');
  await registryStore.registerEnd('hermes', 'Hermes');
  await registryStore.registerEnd('phone', '手机端');
  registryStore.touchEnd('chatty', { name: '只聊天的端' });

  // 管理端书架列表
  let res = fakeRes();
  await skillsRoutes(fakeReq('GET'), res, new URL('http://x/v1/admin/skills'));
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  const shelfSkill = res.body.skills.find((s) => s.name === '测试技能');
  assert.ok(shelfSkill, '书架应列出技能');
  assert.equal(shelfSkill.description, '这是测试技能的中文描述');
  assert.equal(shelfSkill.files, 2);
  assert.ok(res.body.ends.some((e) => e.id === 'hermes' && e.online === true && e.endProtocol === true));
  assert.ok(res.body.ends.some((e) => e.id === 'chatty' && e.endProtocol === false), '只聊天的端应标为未走端协议');
  assert.ok(Array.isArray(res.body.deliveries));

  // 错误情况：技能不存在 / 端没接入
  res = fakeRes();
  await skillsRoutes(fakeReq('POST', { skill: '不存在', end: 'hermes' }), res, new URL('http://x/v1/admin/skills/deliver'));
  assert.equal(res.status, 400);
  res = fakeRes();
  await skillsRoutes(fakeReq('POST', { skill: '测试技能', end: 'nobody' }), res, new URL('http://x/v1/admin/skills/deliver'));
  assert.equal(res.status, 400);

  // 排一条传送
  res = fakeRes();
  await skillsRoutes(fakeReq('POST', { skill: '测试技能', end: 'hermes' }), res, new URL('http://x/v1/admin/skills/deliver'));
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  const delivery = res.body.delivery;
  assert.equal(delivery.status, 'pending');
  assert.equal(delivery.end, 'hermes');
  assert.equal(delivery.files.length, 2);
  assert.equal(delivery.descriptionZh, '这是测试技能的中文描述', '未写书架元数据时，中文描述应回退到 SKILL.md 描述');
  const deliveryId = delivery.id;

  // 同技能同端重复点不会排两条
  res = fakeRes();
  await skillsRoutes(fakeReq('POST', { skill: '测试技能', end: 'hermes' }), res, new URL('http://x/v1/admin/skills/deliver'));
  assert.equal(res.body.existing, true);
  assert.equal(res.body.delivery.id, deliveryId);

  // 别的端看不到这条
  res = fakeRes();
  await endRoutes(fakeReq('GET', undefined, idHeaders('phone')), res, new URL('http://x/v1/end/skills'));
  assert.equal(res.status, 200);
  assert.equal(res.body.deliveries.length, 0);

  // 目标端看到待领清单
  res = fakeRes();
  await endRoutes(fakeReq('GET', undefined, idHeaders('hermes')), res, new URL('http://x/v1/end/skills'));
  assert.equal(res.status, 200);
  assert.equal(res.body.deliveries.length, 1);
  assert.equal(res.body.deliveries[0].id, deliveryId);

  // 取清单 → 状态变 pulling
  res = fakeRes();
  await endRoutes(fakeReq('GET', undefined, idHeaders('hermes')), res, new URL(`http://x/v1/end/skills/${deliveryId}`));
  assert.equal(res.status, 200);
  assert.equal(res.body.delivery.displayName, '测试技能');
  assert.deepEqual(
    res.body.delivery.files.map((f) => f.path).sort(),
    ['SKILL.md', 'scripts/a.sh'],
  );

  // 取文件（含子目录）
  res = fakeRes();
  await endRoutes(
    fakeReq('GET', undefined, idHeaders('hermes')),
    res,
    new URL(`http://x/v1/end/skills/${deliveryId}/file?path=${encodeURIComponent('scripts/a.sh')}`),
  );
  assert.equal(res.status, 200);
  assert.equal(res.raw.toString('utf8'), 'echo hi\n');

  // 清单外路径（路径穿越）拒绝
  res = fakeRes();
  await endRoutes(
    fakeReq('GET', undefined, idHeaders('hermes')),
    res,
    new URL(`http://x/v1/end/skills/${deliveryId}/file?path=${encodeURIComponent('../测试技能/SKILL.md')}`),
  );
  assert.equal(res.status, 404);

  // 别的端不能取这条的文件/确认
  res = fakeRes();
  await endRoutes(
    fakeReq('GET', undefined, idHeaders('phone')),
    res,
    new URL(`http://x/v1/end/skills/${deliveryId}/file?path=SKILL.md`),
  );
  assert.equal(res.status, 404);

  // 管理端此时看到 pulling
  res = fakeRes();
  await skillsRoutes(fakeReq('GET'), res, new URL('http://x/v1/admin/skills'));
  assert.equal(res.body.deliveries.find((d) => d.id === deliveryId)?.status, 'pulling');

  // 确认领取 → done
  res = fakeRes();
  await endRoutes(
    fakeReq('POST', { ok: true }, idHeaders('hermes')),
    res,
    new URL(`http://x/v1/end/skills/${deliveryId}/ack`),
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'done');

  // 领取完，待领清单清空，管理端看到 done
  res = fakeRes();
  await endRoutes(fakeReq('GET', undefined, idHeaders('hermes')), res, new URL('http://x/v1/end/skills'));
  assert.equal(res.body.deliveries.length, 0);
  res = fakeRes();
  await skillsRoutes(fakeReq('GET'), res, new URL('http://x/v1/admin/skills'));
  const done = res.body.deliveries.find((d) => d.id === deliveryId);
  assert.equal(done.status, 'done');
  assert.ok(done.ackedAt);

  // 完成后可以再次传送（新的一条）；失败确认会标 failed 并带原因
  res = fakeRes();
  await skillsRoutes(fakeReq('POST', { skill: '测试技能', end: 'phone' }), res, new URL('http://x/v1/admin/skills/deliver'));
  const second = res.body.delivery;
  assert.equal(res.body.existing, false);
  res = fakeRes();
  await endRoutes(fakeReq('POST', { ok: false, error: '磁盘满了' }, idHeaders('phone')), res, new URL(`http://x/v1/end/skills/${second.id}/ack`));
  assert.equal(res.body.status, 'failed');
  res = fakeRes();
  await skillsRoutes(fakeReq('GET'), res, new URL('http://x/v1/admin/skills'));
  const failed = res.body.deliveries.find((d) => d.id === second.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, '磁盘满了');

  // 并发排两条传送：两条都必须落盘（不能后写覆盖前写）
  await registryStore.registerEnd('e1', '端一');
  await registryStore.registerEnd('e2', '端二');
  const deliver = await import('../src/skills/deliver.js');
  const [c1, c2] = await Promise.all([
    deliver.createDelivery({ skill: '测试技能', end: 'e1' }),
    deliver.createDelivery({ skill: '测试技能', end: 'e2' }),
  ]);
  const all = await deliver.listDeliveries(100);
  const ids = new Set(all.map((d) => d.id));
  assert.ok(ids.has(c1.delivery.id) && ids.has(c2.delivery.id), '并发创建的两条传送都应保留');

  // 符号链接指向技能目录外的文件：不得进入传送清单
  const outside = path.join(dataDir, 'outside-secret.txt');
  await fs.writeFile(outside, 'outside');
  let linked = false;
  try {
    await fs.symlink(outside, path.join(skillDir, 'link-out.txt'));
    linked = true;
  } catch {
    // Windows 未开启符号链接权限时跳过
  }
  const symRes = fakeRes();
  if (linked) {
    await skillsRoutes(fakeReq('POST', { skill: '测试技能', end: 'phone' }), symRes, new URL('http://x/v1/admin/skills/deliver'));
    const files = (symRes.body?.delivery?.files || []).map((f) => f.path);
    assert.ok(!files.includes('link-out.txt'), '指向外部的符号链接不得进入传送清单');
  }
});

test('skill 书架手动导入 zip：要求 SKILL.md、去敏感/垃圾、同名冲突可覆盖', async () => {
  await loadTempConfig(dataDir);
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const cstore = await import('../src/consciousness/store.js');
  const { skillsRoutes } = await import('../src/routes/skills.js');
  const { buildZip } = await import('../src/skills/zip.js');

  const zipBuf = buildZip([
    { name: '导入技能/SKILL.md', data: '---\nname: 导入技能\ndescription: 手动导入测试技能\n---\n# hi\n' },
    { name: '导入技能/scripts/run.sh', data: 'echo run\n' },
    { name: '导入技能/.env', data: 'SECRET=1\n' },
    { name: '导入技能/node_modules/a.js', data: 'x' },
  ]);
  const post = async (payload) => {
    const res = fakeRes();
    await skillsRoutes(fakeReq('POST', payload), res, new URL('http://x/v1/admin/skills/import'));
    return res;
  };

  let res = await post({ filename: 'whatever.zip', dataBase64: zipBuf.toString('base64') });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.name, '导入技能');
  assert.equal(res.body.files, 2, '.env 与 node_modules 应跳过');
  const zipPath = path.join(cstore.consciousnessRoot(), 'skills', '导入技能.zip');
  assert.ok(await fs.stat(zipPath).then((st) => st.isFile()), '导入后书架保存为 zip');

  res = fakeRes();
  await skillsRoutes(fakeReq('GET'), res, new URL('http://x/v1/admin/skills'));
  const listed = res.body.skills.find((s) => s.name === '导入技能');
  assert.ok(listed);
  assert.equal(listed.files, 2);
  assert.equal(listed.description, '手动导入测试技能');
  assert.equal(listed.source?.label, '手动导入');

  // 同名冲突需确认覆盖
  res = await post({ filename: 'whatever.zip', dataBase64: zipBuf.toString('base64') });
  assert.equal(res.status, 409);
  assert.equal(res.body.conflict, true);
  assert.equal(res.body.name, '导入技能');
  res = await post({ filename: 'whatever.zip', dataBase64: zipBuf.toString('base64'), overwrite: true });
  assert.equal(res.status, 200);
  assert.equal(res.body.overwritten, true);

  // 没有 SKILL.md 拒绝
  const bad = buildZip([{ name: 'readme.txt', data: 'no skill md' }]);
  res = await post({ filename: 'bad.zip', dataBase64: bad.toString('base64') });
  assert.equal(res.status, 400);
});
