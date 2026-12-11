export { chunkDocument as chunkText } from './chunker.js';
export {
  rebuildIndex,
  verifyCounts,
  purgeOrphanVectors,
  exportIndexMeta,
  indexStats,
  scopeHash,
  CHUNK_TOKENS,
  CHUNK_OVERLAP,
  CHUNKING_VERSION,
} from './indexRebuild.js';
export { recallSearch, searchVector, searchFts, openOriginal } from './indexSearch.js';

import { recallSearch } from './indexSearch.js';

/** 兼容旧接口：返回 [{date,line,score,...}]。 */
export async function searchIndex(query, limit = 5) {
  const { hits } = await recallSearch(query, { topK: limit });
  return hits;
}
