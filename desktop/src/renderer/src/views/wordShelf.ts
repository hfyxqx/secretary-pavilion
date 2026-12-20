import { fmtBytes, fmtTime } from '../shared.js';
import { renderFileShelf } from './fileShelf.js';

/** 文档书架：列出知识库根目录 文本/ 下全部文档，支持单删与批量删除（删除前备份）。 */
export async function renderWordShelf(host: HTMLElement, opts?: { embedded?: boolean }): Promise<void> {
  await renderFileShelf(host, {
    embedded: opts?.embedded,
    endpoint: '/v1/admin/consciousness/kb/word',
    deleteEndpoint: '/v1/admin/consciousness/kb/word/delete',
    uploadEndpoint: '/v1/admin/consciousness/kb/word/upload',
    exportEndpoint: '/v1/admin/consciousness/kb/word/export',
    exportBaseName: 'doc-shelf',
    accept: '.docx,.doc,.rtf,.wps,.pdf,.txt',
    pageTitle: '文档书架',
    pageSub: '收着单发的 Word / PDF / TXT 等文档；点一张卡片就用系统默认软件打开',
    storageLabel: '文本/',
    itemLabel: '文档',
    emptyText: '书架还是空的。给 agent 发一份 Word / PDF / TXT 等文档附件（不附文字），会自动存进这里。',
    noteText: (dirText) =>
      `${dirText}。聊天里单发 .docx/.doc/.rtf/.wps/.pdf/.txt 文档附件会自动存进这里；点击卡片由系统默认软件打开，管理端不内嵌预览；删除前会先备份到 .backups/。`,
    deleteOneConfirm: (_it, title) => ({
      title: `删除「${title}」？`,
      body: '会从文档书架删掉这个文件；删除前会先备份到 文本/.backups/，可找回。',
    }),
    deleteManyConfirm: (count) => ({
      title: `删除所选 ${count} 个文档？`,
      body: '会从文档书架删掉所选文件；删除前都会备份到 文本/.backups/，可找回。',
    }),
    titleOf: (it) => it.title || it.name.replace(/\.[^.]+$/, ''),
    metaOf: (it) =>
      [it.ext ? it.ext.toUpperCase() : '', fmtBytes(it.size), it.mtime ? fmtTime(it.mtime) : ''].filter(Boolean).join(' · '),
  });
}
