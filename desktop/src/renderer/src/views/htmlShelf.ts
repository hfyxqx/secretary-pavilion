import { fmtBytes, fmtTime } from '../shared.js';
import { renderFileShelf } from './fileShelf.js';

/** HTML 书架：列出 40-知识/html书架/ 下全部 HTML，支持单删与批量删除（删除前备份；同名 .md 一起处理）。 */
export async function renderHtmlShelf(host: HTMLElement, opts?: { embedded?: boolean }): Promise<void> {
  await renderFileShelf(host, {
    embedded: opts?.embedded,
    endpoint: '/v1/admin/consciousness/kb/html',
    deleteEndpoint: '/v1/admin/consciousness/kb/html/delete',
    uploadEndpoint: '/v1/admin/consciousness/kb/html/upload',
    exportEndpoint: '/v1/admin/consciousness/kb/html/export',
    exportBaseName: 'html-shelf',
    accept: '.html,.htm,text/html',
    pageTitle: 'HTML 书架',
    pageSub: '伴学攒下来的 HTML 学习页面；点一张卡片就用系统默认软件打开',
    storageLabel: '40-知识/html书架/',
    itemLabel: ' HTML',
    emptyText: '书架还是空的。给 agent 发一份 .html 附件（不附文字），会自动存进这里。',
    noteText: (dirText) =>
      `${dirText}。聊天里单发 .html 附件会自动存进这里；点击卡片由系统默认软件打开，管理端不内嵌预览；删除前会先备份到 .backups/。`,
    deleteOneConfirm: (it, title) => ({
      title: `删除「${title}」？`,
      body: '会从 HTML 书架删掉这个 HTML 文件；如果它有同名 .md 讲解稿会一起删并自动重建索引。删除前都会备份到 40-知识/html书架/.backups/，可找回。',
    }),
    deleteManyConfirm: (count) => ({
      title: `删除所选 ${count} 个 HTML？`,
      body: '会从 HTML 书架删掉所选文件；带同名 .md 讲解稿的会一起删并自动重建索引。删除前都会备份到 40-知识/html书架/.backups/，可找回。',
    }),
    titleOf: (it) => it.title || it.name.replace(/\.html?$/i, ''),
    metaOf: (it) => [fmtBytes(it.size), it.mtime ? fmtTime(it.mtime) : ''].filter(Boolean).join(' · '),
  });
}
