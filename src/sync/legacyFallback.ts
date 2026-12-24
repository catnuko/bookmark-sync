/**
 * 旧版「回退文件夹」丢失映射后的捕获前修复（#88）。
 *
 * 背景：Chrome 双子树下账号根缺席时，旧版同步会在「其他书签」下建一个
 * 回退文件夹承载账号根（见 chromeBridge.ensureRootFallback）。卸载扩展会
 * 清空 chrome.storage 里的 chromeId↔uuid 映射与 fallback 记录，但浏览器
 * 里遗留的回退文件夹仍在。重装后首轮合并：
 *   - 旧回退文件夹没有映射 → captureLocalTree 把它当普通文件夹整树上传；
 *   - 随后 reverseApply 又为云端账号根新建一个回退文件夹 → 本机/云端重复。
 *
 * runSync 的顺序是 pull → capture → push → reverseApply，因此识别必须发生在
 * **捕获之前**：把遗留文件夹重新认领为对应落地根的回退（写入 fallback 记录），
 * 子树便按内容指纹正常认领、本地独有项照常新建，不会被当成普通目录上传。
 *
 * 识别条件刻意保守（防弱证据误认）：
 *   1. **仅首次恢复**：桥里没有任何用户映射、也没有旧 fallback 记录（原生根
 *      预置映射不算）；replica 不完整时禁止识别。正常轮次早退（连树都不读），
 *      但上一轮遗留的 review 项继续跳过捕获，防止下轮被当普通目录上传；
 *   2. 目标落地根当前没有真实原生根 / 已有映射 / 已有 fallback 记录；
 *   3. 候选是真实宿主根（本地「其他书签」）的直接子文件夹，且未被映射；
 *   4. 标题与 `ensureRootFallback` 实际写入值**精确相等**（root meta.title
 *      非空则用它，否则用 fallbackRootTitle；不 trim，不泛用恢复标题）；
 *   5. 直接子内容多重集重合度 ≥ 80%（两侧非空；交集 / 较大侧计数），且
 *      有强佐证（至少命中一条书签 URL，或至少两个不同名的命中文件夹）——
 *      只有一个同名子文件夹 / 重复同名文件夹属于弱证据，转 review；
 *   6. 唯一可靠：同一落地根只有唯一候选，且该候选不同时命中多个落地根。
 *
 * 多候选 / 低置信时：不认领、不上传、不删除，只把候选文件夹放进 skip 列表
 * （捕获阶段整棵跳过，防止下轮被当普通目录上传），并返回可展示的 review 项。
 * 云端已存在同名普通文件夹时：单个强候选走正常内容认领（不抢成 fallback），
 * 但有多个同名高重合候选时仍按歧义保护，避免全部放行导致整树重复上传。
 * 已上云的历史重复数据不在本模块清理。
 */

import {
  OTHER_BOOKMARKS_UUID,
  ACCOUNT_BOOKMARKS_BAR_UUID,
  ACCOUNT_OTHER_BOOKMARKS_UUID,
  ACCOUNT_MOBILE_UUID,
} from '../crdt/index.js';
import type { Metadata } from '../crdt/index.js';
import { contentKey } from './contentFingerprint.js';
import type { ChromeBookmarksAPI, ChromeTreeNode, IdBridge } from './chromeBridge.js';
import type { SyncCoordinator } from './syncEngine.js';

/** 直接子内容多重集重合阈值（交集 / max(两侧直接子数)）。 */
export const LEGACY_FALLBACK_OVERLAP_THRESHOLD = 0.8;

/** 账号（syncing）固定根：Chrome 未登录 / 无账号子树时没有原生根。 */
export const ACCOUNT_LANDING_ROOT_UUIDS: readonly string[] = [
  ACCOUNT_BOOKMARKS_BAR_UUID,
  ACCOUNT_OTHER_BOOKMARKS_UUID,
  ACCOUNT_MOBILE_UUID,
];

/** 直接子内容比较用的合成 parent（只用于生成不含真实父 uuid 的指纹）。 */
const DIRECT_CONTENT_PARENT = '\u0000legacy-fallback-direct';

export interface LegacyFallbackAdoption {
  landingUuid: string;
  folderId: string;
  title: string;
  overlapRatio: number;
  localDirectCount: number;
  cloudDirectCount: number;
}

export type LegacyFallbackReviewReason = 'ambiguous' | 'low_confidence';

/** 需要用户处理的可恢复条目（单条对应一个被暂缓捕获的候选文件夹）。 */
export interface LegacyFallbackReviewItem {
  folderId: string;
  title: string;
  reason: LegacyFallbackReviewReason;
  landingUuid?: string;
  overlapRatio?: number;
}

export interface LegacyFallbackReconcileOptions {
  /** 回退文件夹标题（i18n，由调用方传；仅当 root meta.title 为空时使用）。 */
  fallbackRootTitle?: string;
  /** 只处理该 chrome 根子树内（多空间/容器空间调用方）；省略 = 整棵树。 */
  rootChromeId?: string;
  /** 上轮持久化的待处理条目：仍有效的继续暂缓捕获（防下轮被当普通目录上传）。 */
  previousReview?: LegacyFallbackReviewItem[];
  /** replica 缺行 / 解密失败时为 true：禁止自动认领。 */
  replicaIncomplete?: boolean;
}

export interface LegacyFallbackReconcileResult {
  adopted: LegacyFallbackAdoption[];
  /** 需要整棵跳过捕获的候选文件夹 chromeId（歧义/低置信/上轮遗留）。 */
  skippedFolderIds: string[];
  /** 本轮仍需用户处理的条目（含上轮遗留仍有效的条目）。 */
  review: LegacyFallbackReviewItem[];
}

interface DirectOverlap {
  localDirectCount: number;
  cloudDirectCount: number;
  ratio: number;
  bookmarkIntersection: number;
  distinctMatchedFolders: number;
}

function splitFingerprints(metas: Array<{ title?: unknown; url?: unknown }>): {
  bookmarks: string[];
  folders: string[];
} {
  const bookmarks: string[] = [];
  const folders: string[] = [];
  for (const meta of metas) {
    const url = typeof meta.url === 'string' && meta.url.length > 0 ? meta.url : undefined;
    const title = typeof meta.title === 'string' ? meta.title : '';
    const key = contentKey(DIRECT_CONTENT_PARENT, { title, ...(url !== undefined ? { url } : {}) });
    if (url !== undefined) bookmarks.push(key);
    else folders.push(key);
  }
  return { bookmarks, folders };
}

function countFingerprints(keys: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}

function multisetIntersection(a: Map<string, number>, b: Map<string, number>): number {
  let n = 0;
  for (const [key, count] of a) n += Math.min(count, b.get(key) ?? 0);
  return n;
}

function computeDirectOverlap(
  localChildren: ChromeTreeNode[],
  cloudChildren: Array<{ id: string; meta: Metadata }>,
): DirectOverlap {
  const local = splitFingerprints(
    localChildren
      .filter((c) => c.type !== 'separator')
      .map((c) => ({ title: c.title, url: c.url })),
  );
  const cloud = splitFingerprints(
    cloudChildren.map((c) => ({ title: c.meta?.title, url: c.meta?.url })),
  );
  const localBookmarks = countFingerprints(local.bookmarks);
  const cloudBookmarks = countFingerprints(cloud.bookmarks);
  const localFolders = countFingerprints(local.folders);
  const cloudFolders = countFingerprints(cloud.folders);

  const bookmarkIntersection = multisetIntersection(localBookmarks, cloudBookmarks);
  const folderIntersection = multisetIntersection(localFolders, cloudFolders);
  let distinctMatchedFolders = 0;
  for (const key of localFolders.keys()) {
    if ((cloudFolders.get(key) ?? 0) > 0) distinctMatchedFolders++;
  }
  const localDirectCount = local.bookmarks.length + local.folders.length;
  const cloudDirectCount = cloud.bookmarks.length + cloud.folders.length;
  const ratio =
    localDirectCount > 0 && cloudDirectCount > 0
      ? (bookmarkIntersection + folderIntersection) / Math.max(localDirectCount, cloudDirectCount)
      : 0;
  return {
    localDirectCount,
    cloudDirectCount,
    ratio,
    bookmarkIntersection,
    distinctMatchedFolders,
  };
}

function hasStrongCorroboration(overlap: DirectOverlap): boolean {
  // 仅文件夹标题重名（尤其只有一个同名子文件夹或重复同名文件夹）不算强证据；
  // 至少要有 URL 命中的书签，或两个不同名的命中文件夹作为佐证。
  return overlap.bookmarkIntersection >= 1 || overlap.distinctMatchedFolders >= 2;
}

function isFolderNode(node: ChromeTreeNode): boolean {
  return node.type !== 'separator' && !(typeof node.url === 'string' && node.url.length > 0);
}

/** ensureRootFallback 实际写入标题：meta.title 非空优先，否则 fallbackRootTitle。 */
function expectedFallbackTitle(meta: Metadata, fallbackRootTitle: string): string {
  const rootTitle = typeof meta.title === 'string' ? meta.title : '';
  return rootTitle || fallbackRootTitle;
}

function buildTreeMaps(tree: ChromeTreeNode[]): {
  nodeById: Map<string, ChromeTreeNode>;
  parentOf: Map<string, string>;
} {
  const nodeById = new Map<string, ChromeTreeNode>();
  const parentOf = new Map<string, string>();
  const seed = (n: ChromeTreeNode, parentId?: string): void => {
    nodeById.set(n.id, n);
    if (parentId !== undefined) parentOf.set(n.id, parentId);
    for (const c of n.children ?? []) seed(c, n.id);
  };
  for (const r of tree) seed(r);
  return { nodeById, parentOf };
}

function hostInScope(
  hostCid: string,
  rootChromeId: string | undefined,
  nodeById: Map<string, ChromeTreeNode>,
  parentOf: Map<string, string>,
): boolean {
  if (!rootChromeId) return true;
  if (!nodeById.has(rootChromeId)) return false;
  let cur: string | undefined = hostCid;
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    if (cur === rootChromeId) return true;
    seen.add(cur);
    cur = parentOf.get(cur);
  }
  return false;
}

function pruneReviewItems(
  items: LegacyFallbackReviewItem[],
  nodeById: Map<string, ChromeTreeNode>,
  parentOf: Map<string, string>,
  hostCid: string,
  bridge: IdBridge,
): LegacyFallbackReviewItem[] {
  const out: LegacyFallbackReviewItem[] = [];
  for (const item of items) {
    const node = nodeById.get(item.folderId);
    if (!node || parentOf.get(node.id) !== hostCid) continue;
    if (!isFolderNode(node)) continue;
    if (node.title !== item.title) continue;
    if (bridge.toUuid(node.id) !== null) continue;
    if (bridge.isFallbackChromeId(node.id)) continue;
    if (bridge.isProtectedChromeId(node.id)) continue;
    out.push({ ...item });
  }
  return out;
}

function carryReview(items: LegacyFallbackReviewItem[]): LegacyFallbackReconcileResult {
  const review = items.map((item) => ({ ...item }));
  return {
    adopted: [],
    skippedFolderIds: review.map((item) => item.folderId),
    review,
  };
}

/**
 * 捕获前识别并修复（或暂缓）丢失映射的旧回退文件夹。
 *
 * 会直接修改 `bridge`：唯一可靠时 `markFallback(landingUuid, folderId)` +
 * `map(folderId, landingUuid)`。持久化由调用方负责（写回 idmap / fallback）。
 */
export async function reconcileLegacyFallbackRoots(
  chrome: ChromeBookmarksAPI,
  coordinator: SyncCoordinator,
  bridge: IdBridge,
  opts: LegacyFallbackReconcileOptions = {},
): Promise<LegacyFallbackReconcileResult> {
  const previousReview = opts.previousReview ?? [];
  const empty: LegacyFallbackReconcileResult = { adopted: [], skippedFolderIds: [], review: [] };
  const firstRecovery = !bridge.hasUserMappings() && bridge.fallbackEntries().length === 0;

  // 非首次恢复 / replica 不完整：不做新识别（甚至不额外 getTree / 构建索引），
  // 只在已有 review 时继续保护它们。prune 读树异常照常抛出，不能当空放行上传。
  if (!firstRecovery || opts.replicaIncomplete) {
    if (previousReview.length === 0) return empty;
    const hostCid = bridge.toChromeId(OTHER_BOOKMARKS_UUID);
    if (!hostCid) return carryReview(previousReview);
    const tree = await chrome.getTree();
    const { nodeById, parentOf } = buildTreeMaps(tree ?? []);
    const host = nodeById.get(hostCid);
    if (!host || !isFolderNode(host) || bridge.isFallbackChromeId(hostCid)) {
      return carryReview(previousReview);
    }
    if (!hostInScope(hostCid, opts.rootChromeId, nodeById, parentOf)) {
      return carryReview(previousReview);
    }
    const pruned = pruneReviewItems(previousReview, nodeById, parentOf, hostCid, bridge);
    return {
      adopted: [],
      skippedFolderIds: pruned.map((item) => item.folderId),
      review: pruned,
    };
  }

  const hostCid = bridge.toChromeId(OTHER_BOOKMARKS_UUID);
  if (!hostCid) return carryReview(previousReview);

  const tree = await chrome.getTree();
  const { nodeById, parentOf } = buildTreeMaps(tree ?? []);
  const host = nodeById.get(hostCid);
  if (!host || !isFolderNode(host) || bridge.isFallbackChromeId(hostCid)) {
    return carryReview(previousReview);
  }
  if (!hostInScope(hostCid, opts.rootChromeId, nodeById, parentOf)) {
    return carryReview(previousReview);
  }

  const reviewByFolder = new Map<string, LegacyFallbackReviewItem>();
  for (const item of pruneReviewItems(previousReview, nodeById, parentOf, hostCid, bridge)) {
    reviewByFolder.set(item.folderId, item);
  }

  const localCandidates = (host.children ?? []).filter(
    (n) =>
      isFolderNode(n) &&
      n.id !== hostCid &&
      bridge.toUuid(n.id) === null &&
      !bridge.isFallbackChromeId(n.id) &&
      !bridge.isProtectedChromeId(n.id),
  );

  // 可见 CRDT 树：固定根下的直接子节点、以及宿主「其他书签」下的普通文件夹标题。
  const visibleChildren = new Map<string, Array<{ id: string; meta: Metadata }>>();
  for (const edge of coordinator.replica.getVisibleTree()) {
    const arr = visibleChildren.get(edge.parent);
    const entry = { id: edge.child, meta: edge.meta ?? {} };
    if (arr) arr.push(entry);
    else visibleChildren.set(edge.parent, [entry]);
  }
  const ordinaryCloudTitles = new Set<string>();
  for (const { id, meta } of visibleChildren.get(OTHER_BOOKMARKS_UUID) ?? []) {
    if (bridge.isLandingRoot(id)) continue;
    if (typeof meta.url === 'string' && meta.url.length > 0) continue;
    ordinaryCloudTitles.add(typeof meta.title === 'string' ? meta.title : '');
  }

  interface Match {
    landingUuid: string;
    candidate: ChromeTreeNode;
    overlap: DirectOverlap;
  }
  const matches: Match[] = [];
  for (const landingUuid of ACCOUNT_LANDING_ROOT_UUIDS) {
    // 已有 fallback 记录 / 已有映射 / 真实原生根在场 → 不是「首绑缺失映射」场景。
    if (bridge.fallbackFor(landingUuid) !== null) continue;
    const existingCid = bridge.toChromeId(landingUuid);
    if (existingCid !== null && nodeById.has(existingCid)) continue;

    const cloudKids = visibleChildren.get(landingUuid) ?? [];
    if (cloudKids.length === 0) continue;

    const landingMeta = coordinator.replica.getNodeMeta(landingUuid) ?? {};
    const expectedTitle = expectedFallbackTitle(landingMeta, opts.fallbackRootTitle ?? '');
    if (!expectedTitle) continue;

    for (const candidate of localCandidates) {
      if (candidate.title !== expectedTitle) continue;
      const overlap = computeDirectOverlap(candidate.children ?? [], cloudKids);
      if (overlap.ratio <= 0) continue; // 零重合 = 普通同名，保持正常捕获
      matches.push({ landingUuid, candidate, overlap });
    }
  }

  // 每个候选命中了哪些落地根（用于避免一个文件夹被两个根同时认领）。
  const rootsByCandidate = new Map<string, Set<string>>();
  for (const m of matches) {
    let set = rootsByCandidate.get(m.candidate.id);
    if (!set) {
      set = new Set();
      rootsByCandidate.set(m.candidate.id, set);
    }
    set.add(m.landingUuid);
  }

  const adopted: LegacyFallbackAdoption[] = [];
  const adoptedFolderIds = new Set<string>();
  const skippedFolderIds = new Set<string>();

  for (const landingUuid of ACCOUNT_LANDING_ROOT_UUIDS) {
    const ms = matches.filter((m) => m.landingUuid === landingUuid);
    if (ms.length === 0) continue;

    const multiCandidate = ms.length > 1;
    const multiRoot = ms.some((m) => (rootsByCandidate.get(m.candidate.id)?.size ?? 0) > 1);
    const strong = ms.filter(
      (m) =>
        m.overlap.ratio >= LEGACY_FALLBACK_OVERLAP_THRESHOLD && hasStrongCorroboration(m.overlap),
    );

    if (!multiCandidate && !multiRoot && strong.length === 1) {
      const winner = strong[0];
      // 云端普通同名文件夹存在且只有一个强候选 → 走正常内容认领，不抢成 fallback。
      if (!ordinaryCloudTitles.has(winner.candidate.title)) {
        bridge.markFallback(landingUuid, winner.candidate.id);
        bridge.map(winner.candidate.id, landingUuid);
        adoptedFolderIds.add(winner.candidate.id);
        adopted.push({
          landingUuid,
          folderId: winner.candidate.id,
          title: winner.candidate.title,
          overlapRatio: winner.overlap.ratio,
          localDirectCount: winner.overlap.localDirectCount,
          cloudDirectCount: winner.overlap.cloudDirectCount,
        });
      }
      continue;
    }

    // 单候选但重合不足 / 只有弱证据 → low_confidence；多候选/多根 → ambiguous。
    // 云端有同名普通文件夹 + 本地多个同名高重合候选也会落到这里（保护歧义，
    // 避免把多个候选全部放行、整树额外上传到云端）。
    const reason: LegacyFallbackReviewReason =
      multiCandidate || multiRoot ? 'ambiguous' : 'low_confidence';
    for (const m of ms) {
      skippedFolderIds.add(m.candidate.id);
      if (adoptedFolderIds.has(m.candidate.id)) continue;
      reviewByFolder.set(m.candidate.id, {
        folderId: m.candidate.id,
        title: m.candidate.title,
        reason,
        landingUuid,
        overlapRatio: m.overlap.ratio,
      });
    }
  }

  // 已在本轮被成功认领的文件夹，从遗留 review/skip 中移除。
  for (const id of adoptedFolderIds) {
    reviewByFolder.delete(id);
    skippedFolderIds.delete(id);
  }
  // 上轮遗留仍有效：继续跳过捕获（即使本轮目标根已有新 fallback 而不再匹配）。
  for (const item of reviewByFolder.values()) {
    if (!adoptedFolderIds.has(item.folderId)) skippedFolderIds.add(item.folderId);
  }

  return {
    adopted,
    skippedFolderIds: [...skippedFolderIds],
    review: [...reviewByFolder.values()],
  };
}
