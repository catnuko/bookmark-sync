/**
 * tests/sync/legacyFallback.test.ts — #88 重装后旧回退文件夹恢复/暂缓。
 *
 * 真机形态：Ego Lite(Chromium) 只有本地根 5/6/7（folderType local，无账号根），
 * 旧版在「其他书签」下留下「账号书签栏」回退文件夹 3729（映射已随重装清空）。
 * 直接 repair 之前 capture 会把 3729 当普通目录整树上传，随后投影又新建 4802。
 *
 * 覆盖：
 *   - 唯一可靠：宿主+标题+直接子内容多重集高重合 → 捕获前复用并持久化 fallback，
 *     子树正常认领、本地独有项保留、云端独有项投影进同一回退，不产生普通目录；
 *   - 重装两轮：第二轮重载 idmap/fallback 后零新建、零重复文件夹/无墓碑；
 *   - 多候选歧义 / 低置信：不认领、不上传、不删除、返回可恢复 review；
 *   - 遗留 review 下轮继续 skip（防下轮被当普通目录上传），用户改名后解除；
 *   - 反例：普通同名、已有映射、云端普通同名、原生账号根、作用域不匹配；
 *   - 已有 fallback 下，未映射重复节点不会反复抢认同一 uuid。
 */

import { describe, it, expect } from 'vitest';
import {
  MemoryOpLogTransport,
  SyncCoordinator,
  IdBridge,
  captureLocalTree,
  reverseApply,
  reconcileLegacyFallbackRoots,
  resolveRoots,
  type ChromeBookmarksAPI,
  type ChromeTreeNode,
} from '../../src/sync/index.js';
import {
  generateKey,
  OTHER_BOOKMARKS_UUID,
  ACCOUNT_BOOKMARKS_BAR_UUID,
  TRASH_NODE_ID,
} from '../../src/crdt/index.js';

const SPACE = 'eeeeeeee-0000-4000-8000-666666666666';
const FALLBACK_TITLE = '同步恢复的书签';

interface N extends ChromeTreeNode {
  parentId?: string;
  index?: number;
}

/**
 * 有状态 chrome.bookmarks mock：
 *   - 本地根 id 故意用 5/6/7（folderType local + syncing:false，无账号根）复刻真机；
 *   - 根 "0" 不可 create/move 为父；本地永久根不可 move/update；
 *   - removeTree 递归删除并记录，用于断言「未删除」。
 */
function makeChrome(otherChildren: ChromeTreeNode[], extraRootChildren: ChromeTreeNode[] = []) {
  const tree = new Map<string, N>();
  const removed: string[] = [];
  const seed = (n: N, parentId?: string): void => {
    if (parentId !== undefined && n.parentId === undefined) n.parentId = parentId;
    n.children ??= [];
    n.children.forEach((c, i) => {
      if (c.index === undefined) c.index = i;
      seed(c as N, n.id);
    });
    tree.set(n.id, n);
  };
  const ROOT_CHILDREN: N[] = [
    {
      id: '5',
      title: '书签栏',
      parentId: '0',
      index: 0,
      folderType: 'bookmarks-bar',
      syncing: false,
      children: [],
    },
    {
      id: '6',
      title: '其他书签',
      parentId: '0',
      index: 1,
      folderType: 'other',
      syncing: false,
      children: otherChildren,
    },
    {
      id: '7',
      title: '移动设备书签',
      parentId: '0',
      index: 2,
      folderType: 'mobile',
      syncing: false,
      children: [],
    },
    ...extraRootChildren.map((c, i) => ({ ...(c as N), parentId: '0', index: 3 + i })),
  ];
  const ROOTS: N[] = [{ id: '0', title: '', children: ROOT_CHILDREN }];
  for (const r of ROOTS) seed(r);
  let seq = 0;
  const MODIFY_ROOT = "Can't modify the root bookmark folders.";
  const PERMANENT = new Set(['0', '5', '6', '7']);
  const assertNotRootParent = (id: string): void => {
    if (id === '0') throw new Error(MODIFY_ROOT);
  };
  const assertPermanent = (id: string): void => {
    if (PERMANENT.has(id)) throw new Error(MODIFY_ROOT);
  };
  const nextId = (): string => {
    let id = 'n' + ++seq;
    while (tree.has(id)) id = 'n' + ++seq;
    return id;
  };

  const api: ChromeBookmarksAPI = {
    getTree: async () => {
      const clone = (n: N): N => ({ ...n, children: (n.children ?? []).map(clone) });
      return ROOTS.map(clone);
    },
    get: async (id) => {
      const ids = Array.isArray(id) ? id : [id];
      return ids
        .map((i) => tree.get(i))
        .filter((n): n is N => !!n)
        .map((n) => ({ ...n }) as ChromeTreeNode);
    },
    getChildren: async (parentId) => {
      const p = tree.get(parentId);
      return (p?.children ?? []).map((c) => ({ ...c }) as ChromeTreeNode);
    },
    create: async (props) => {
      assertNotRootParent(props.parentId);
      const parent = tree.get(props.parentId);
      if (!parent || parent.url) throw new Error("Can't find bookmark for id.");
      const id = nextId();
      const kids = (parent.children ??= []);
      const idx = Math.min(props.index ?? kids.length, kids.length);
      const node: N = {
        id,
        parentId: props.parentId,
        index: idx,
        title: props.title ?? '',
        ...(props.url !== undefined ? { url: props.url } : {}),
        children: [],
      };
      kids.splice(idx, 0, node);
      kids.forEach((c, i) => (c.index = i));
      tree.set(id, node);
      return { ...node } as ChromeTreeNode;
    },
    move: async (id, mp) => {
      assertPermanent(id);
      assertNotRootParent(mp.parentId);
      const node = tree.get(id);
      const newParent = tree.get(mp.parentId);
      if (!node || !newParent) throw new Error("Can't find bookmark for id.");
      const old = tree.get(node.parentId!)!;
      old.children = (old.children ?? []).filter((c) => c.id !== id);
      node.parentId = mp.parentId;
      const kids = (newParent.children ??= []);
      const idx = Math.min(mp.index ?? kids.length, kids.length);
      kids.splice(idx, 0, node);
      kids.forEach((c, i) => (c.index = i));
      return { ...node } as ChromeTreeNode;
    },
    update: async (id, ch) => {
      assertPermanent(id);
      const node = tree.get(id);
      if (!node) throw new Error("Can't find bookmark for id.");
      if (ch.title !== undefined) node.title = ch.title;
      if (ch.url !== undefined) node.url = ch.url;
      return { ...node } as ChromeTreeNode;
    },
    remove: async (id) => {
      const p = tree.get(id);
      if (!p?.parentId) return;
      const parent = tree.get(p.parentId)!;
      parent.children = (parent.children ?? []).filter((c) => c.id !== id);
      tree.delete(id);
      removed.push(id);
    },
    removeTree: async (id) => {
      const p = tree.get(id);
      if (!p?.parentId) return;
      const parent = tree.get(p.parentId)!;
      parent.children = (parent.children ?? []).filter((c) => c.id !== id);
      const drop = (n: N): void => {
        tree.delete(n.id);
        removed.push(n.id);
        for (const c of n.children ?? []) drop(c as N);
      };
      drop(p);
    },
    onCreated: { addListener: () => {} },
    onChanged: { addListener: () => {} },
    onMoved: { addListener: () => {} },
    onRemoved: { addListener: () => {} },
  };
  return { api, removed, tree };
}

const folder = (id: string, title: string, children: ChromeTreeNode[] = []): ChromeTreeNode => ({
  id,
  title,
  children,
});
const bookmark = (id: string, title: string, url: string): ChromeTreeNode => ({
  id,
  title,
  url,
});

/** 造云端 CRDT（推送到共享 transport，便于重装设备 pull 复刻真实重装）。 */
async function makeCloud() {
  const transport = new MemoryOpLogTransport();
  const key = await generateKey();
  const cloud = new SyncCoordinator({ spaceId: SPACE, deviceId: 'dev-cloud', transport, key });
  return { transport, key, cloud };
}

async function newDevice(transport: MemoryOpLogTransport, key: CryptoKey, deviceId: string) {
  const coord = new SyncCoordinator({ spaceId: SPACE, deviceId, transport, key });
  await coord.pull();
  return coord;
}

async function freshBridge(chrome: ChromeBookmarksAPI): Promise<IdBridge> {
  const res = resolveRoots(await chrome.getTree(), false);
  return new IdBridge(undefined, { roots: res.pairs });
}

/** 模拟 SW 冷启动/重装下一轮：按持久化 idmap + fallbackRoots 重建桥。 */
async function rehydrateBridge(
  chrome: ChromeBookmarksAPI,
  idmap: Record<string, string>,
  fallbacks: Record<string, string>,
): Promise<IdBridge> {
  const res = resolveRoots(await chrome.getTree(), false);
  const bridge = new IdBridge(undefined, { roots: res.pairs });
  bridge.load(idmap);
  bridge.loadFallbacks(fallbacks);
  for (const [u, f] of bridge.fallbackEntries()) {
    if (!bridge.toChromeId(u)) bridge.map(f, u);
  }
  return bridge;
}

async function treeNodeIds(chrome: ChromeBookmarksAPI, parentId: string): Promise<string[]> {
  let parent: ChromeTreeNode | null = null;
  const walk = (ns: ChromeTreeNode[]): void => {
    for (const n of ns) {
      if (n.id === parentId) parent = n;
      walk(n.children ?? []);
    }
  };
  walk(await chrome.getTree());
  return ((parent as ChromeTreeNode | null)?.children ?? []).map((n) => n.id);
}

describe('旧回退文件夹：#88 重装两轮与唯一项保留', () => {
  it('唯一可靠时捕获前复用并持久化 fallback，子树认领、独有项保留、第二轮零新建', async () => {
    const { transport, key, cloud } = await makeCloud();
    // 云端账号书签栏：直接子节点 [工作 文件夹, Example 书签]；工作下是「云端独有」。
    cloud.createNodeWithId('c-work', ACCOUNT_BOOKMARKS_BAR_UUID, { title: '工作' });
    cloud.createNodeWithId('c-cloud-only', 'c-work', {
      title: '云端独有',
      url: 'https://cloud-only.example',
    });
    cloud.createNodeWithId('c-example', ACCOUNT_BOOKMARKS_BAR_UUID, {
      title: 'Example',
      url: 'https://example.com',
    });
    await cloud.flushPush();

    // 重装后本机：只有本地根 5/6/7，无账号根；6 下遗留旧回退文件夹 3729。
    // 直接子内容与云端账号根一致（[工作, Example]），深层不同且含本地独有项。
    const chromeState = makeChrome([
      {
        id: '3729',
        parentId: '6',
        title: '账号书签栏',
        children: [
          folder('l-work', '工作', [
            bookmark('l-unique', '本地独有', 'https://local-only.example'),
          ]),
          bookmark('l-example', 'Example', 'https://example.com'),
        ],
      },
    ]);
    const chrome = chromeState.api;
    const bridge = await freshBridge(chrome);
    expect(bridge.toChromeId(ACCOUNT_BOOKMARKS_BAR_UUID)).toBeNull(); // 无原生账号根
    const coord = await newDevice(transport, key, 'dev-reinstalled');

    const res = await reconcileLegacyFallbackRoots(chrome, coord, bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
    });
    expect(res.adopted).toHaveLength(1);
    expect(res.adopted[0]).toMatchObject({
      landingUuid: ACCOUNT_BOOKMARKS_BAR_UUID,
      folderId: '3729',
      overlapRatio: 1,
    });
    expect(res.review).toEqual([]);
    expect(res.skippedFolderIds).toEqual([]);
    // 已复用并写进桥（持久化数据源）
    expect(bridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBe('3729');
    expect(bridge.toChromeId(ACCOUNT_BOOKMARKS_BAR_UUID)).toBe('3729');
    expect(bridge.toUuid('3729')).toBe(ACCOUNT_BOOKMARKS_BAR_UUID);
    // 第一轮捕获：3729 自身不建节点；子树按内容认领，本地独有新建到「工作」下。
    const captured = await captureLocalTree(
      chrome,
      coord,
      bridge,
      '0',
      new Set(res.skippedFolderIds),
    );
    expect(captured).toBe(1); // 只新建 l-unique
    expect(bridge.toUuid('l-work')).toBe('c-work');
    expect(bridge.toUuid('l-example')).toBe('c-example');
    const uniqueUuid = bridge.toUuid('l-unique')!;
    expect(uniqueUuid).toBeTruthy();
    expect(uniqueUuid).not.toBe('c-cloud-only');
    expect(coord.replica.getParent(uniqueUuid)).toBe('c-work');
    // 没有普通文件夹被挂到本地「其他书签」根下，账号根直接子节点未翻倍
    expect(coord.replica.getChildren(OTHER_BOOKMARKS_UUID)).toHaveLength(0);
    expect(coord.replica.getChildren(ACCOUNT_BOOKMARKS_BAR_UUID)).toHaveLength(2);
    await coord.flushPush();

    // 投影：云端独有项落到同一个 3729 里，不会新建 4802 之类的第二文件夹。
    await reverseApply(chrome, coord, bridge, { fallbackRootTitle: FALLBACK_TITLE });
    expect(await treeNodeIds(chrome, '6')).toEqual(['3729']);
    const otherRoot = (await chrome.getTree())[0].children!.find((n) => n.id === '6')!;
    const fallbackNode = otherRoot.children![0];
    const workNode = fallbackNode.children!.find((n) => n.title === '工作')!;
    expect(workNode.children!.map((n) => n.title).sort()).toEqual(['云端独有', '本地独有']);
    expect(coord.replica.getChildren(TRASH_NODE_ID)).toHaveLength(0);
    expect(coord.replica.getChildren(OTHER_BOOKMARKS_UUID)).toHaveLength(0);

    // 第二轮：重新加载持久化映射/fallback（模拟 SW 重启），再拉再捕获再投影。
    const idmapAfterRound1 = bridge.snapshot();
    const fallbackAfterRound1 = bridge.fallbackSnapshot();
    expect(fallbackAfterRound1[ACCOUNT_BOOKMARKS_BAR_UUID]).toBe('3729');
    const round2Bridge = await rehydrateBridge(chrome, idmapAfterRound1, fallbackAfterRound1);
    const round2Coord = await newDevice(transport, key, 'dev-reinstalled');
    const round2 = await reconcileLegacyFallbackRoots(chrome, round2Coord, round2Bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
      previousReview: [],
    });
    expect(round2.adopted).toEqual([]);
    expect(round2.review).toEqual([]);
    expect(round2.skippedFolderIds).toEqual([]);
    expect(await captureLocalTree(chrome, round2Coord, round2Bridge, '0')).toBe(0);
    expect(round2Coord.pendingPushCount).toBe(0);
    await reverseApply(chrome, round2Coord, round2Bridge, { fallbackRootTitle: FALLBACK_TITLE });
    expect(await treeNodeIds(chrome, '6')).toEqual(['3729']);
    expect(await treeNodeIds(chrome, '3729')).toEqual(
      expect.arrayContaining(['l-work', 'l-example']),
    );
    expect(await treeNodeIds(chrome, 'l-work')).toEqual(expect.arrayContaining(['l-unique']));
    expect(round2Coord.replica.getChildren(OTHER_BOOKMARKS_UUID)).toHaveLength(0);
    expect(round2Coord.replica.getChildren(ACCOUNT_BOOKMARKS_BAR_UUID)).toHaveLength(2);
    expect(round2Coord.replica.getChildren(TRASH_NODE_ID)).toHaveLength(0);
    // 未误删/未乱删本机节点
    expect(chromeState.removed).toEqual([]);
  });
});

describe('旧回退文件夹：歧义/低置信可恢复提示与下轮防重复', () => {
  it('多候选歧义：不认领、不上传、不删除，落盘 review 后第二轮继续跳过且不重复建回退', async () => {
    const { transport, key, cloud } = await makeCloud();
    cloud.createNodeWithId('c-a', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'A', url: 'https://a' });
    cloud.createNodeWithId('c-b', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'B', url: 'https://b' });
    await cloud.flushPush();

    const chromeState = makeChrome([
      folder('3729', '账号书签栏', [
        bookmark('l-a1', 'A', 'https://a'),
        bookmark('l-b1', 'B', 'https://b'),
      ]),
      folder('3730', '账号书签栏', [
        bookmark('l-a2', 'A', 'https://a'),
        bookmark('l-b2', 'B', 'https://b'),
      ]),
    ]);
    const chrome = chromeState.api;
    const bridge = await freshBridge(chrome);
    const coord = await newDevice(transport, key, 'dev-ambig');

    const res = await reconcileLegacyFallbackRoots(chrome, coord, bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
    });
    expect(res.adopted).toEqual([]);
    expect(res.review).toHaveLength(2);
    expect(res.review.every((r) => r.reason === 'ambiguous')).toBe(true);
    expect(res.review.map((r) => r.folderId).sort()).toEqual(['3729', '3730']);
    expect(res.skippedFolderIds.sort()).toEqual(['3729', '3730']);
    expect(bridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBeNull();
    expect(bridge.toUuid('3729')).toBeNull();
    expect(bridge.toUuid('3730')).toBeNull();

    // 捕获整棵跳过：零 op，不把任一候选当普通目录上传。
    expect(await captureLocalTree(chrome, coord, bridge, '0', new Set(res.skippedFolderIds))).toBe(
      0,
    );
    expect(coord.pendingPushCount).toBe(0);
    expect(coord.replica.getChildren(OTHER_BOOKMARKS_UUID)).toHaveLength(0);
    expect(coord.replica.getChildren(ACCOUNT_BOOKMARKS_BAR_UUID)).toHaveLength(2);

    // 投影会为云端账号根恢复一个独立回退文件夹（不改/不删旧候选）。
    await reverseApply(chrome, coord, bridge, { fallbackRootTitle: FALLBACK_TITLE });
    const round1Folders = await treeNodeIds(chrome, '6');
    expect(round1Folders).toHaveLength(3);
    expect(round1Folders).toEqual(expect.arrayContaining(['3729', '3730']));
    expect(chromeState.removed).toEqual([]);
    expect(coord.replica.getChildren(OTHER_BOOKMARKS_UUID)).toHaveLength(0);
    expect(coord.replica.getChildren(TRASH_NODE_ID)).toHaveLength(0);

    // 第二轮：持久化 idmap/fallback + review 重载。此时账号根已有新回退，
    // 若没有遗留 review 跳过，3729/3730 会被当普通目录上传 —— 必须继续跳过。
    const round2Bridge = await rehydrateBridge(
      chrome,
      bridge.snapshot(),
      bridge.fallbackSnapshot(),
    );
    const round2Coord = await newDevice(transport, key, 'dev-ambig');
    const round2 = await reconcileLegacyFallbackRoots(chrome, round2Coord, round2Bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
      previousReview: res.review,
    });
    expect(round2.adopted).toEqual([]);
    expect(round2.skippedFolderIds.sort()).toEqual(['3729', '3730']);
    expect(round2.review).toHaveLength(2);
    expect(
      await captureLocalTree(
        chrome,
        round2Coord,
        round2Bridge,
        '0',
        new Set(round2.skippedFolderIds),
      ),
    ).toBe(0);
    expect(round2Coord.pendingPushCount).toBe(0);
    await reverseApply(chrome, round2Coord, round2Bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
    });
    expect(await treeNodeIds(chrome, '6')).toEqual(round1Folders); // 没多建第三个
    expect(round2Coord.replica.getChildren(OTHER_BOOKMARKS_UUID)).toHaveLength(0);
    expect(round2Coord.replica.getChildren(ACCOUNT_BOOKMARKS_BAR_UUID)).toHaveLength(2);
    expect(chromeState.removed).toEqual([]);

    // 用户重命名其中一个候选 → 该候选解除暂缓（可恢复），另一个仍暂缓。
    await chrome.update('3729', { title: '我的旧文件夹' });
    const round3 = await reconcileLegacyFallbackRoots(chrome, round2Coord, round2Bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
      previousReview: round2.review,
    });
    expect(round3.skippedFolderIds).toEqual(['3730']);
    expect(round3.review.map((r) => r.folderId)).toEqual(['3730']);
  });

  it('80% 边界可达阈值；重复项按多重集计数（[A,A,B] vs [A,B,B] 不是 100%）', async () => {
    // 5 个直接子项重合 4 个 → 4/5 = 0.8，达到阈值，唯一可靠可复用。
    const boundary = await makeCloud();
    for (const name of ['A', 'B', 'C', 'D', 'E']) {
      boundary.cloud.createNodeWithId('c-' + name, ACCOUNT_BOOKMARKS_BAR_UUID, {
        title: name,
        url: `https://${name.toLowerCase()}`,
      });
    }
    await boundary.cloud.flushPush();
    const boundaryChrome = makeChrome([
      folder('3729', '账号书签栏', [
        bookmark('l-a', 'A', 'https://a'),
        bookmark('l-b', 'B', 'https://b'),
        bookmark('l-c', 'C', 'https://c'),
        bookmark('l-d', 'D', 'https://d'),
        bookmark('l-x', 'X', 'https://x'),
      ]),
    ]).api;
    const boundaryBridge = await freshBridge(boundaryChrome);
    const boundaryCoord = await newDevice(boundary.transport, boundary.key, 'dev-boundary');
    const okRes = await reconcileLegacyFallbackRoots(
      boundaryChrome,
      boundaryCoord,
      boundaryBridge,
      {
        fallbackRootTitle: FALLBACK_TITLE,
      },
    );
    expect(okRes.adopted).toHaveLength(1);
    expect(okRes.adopted[0].overlapRatio).toBeCloseTo(0.8);
    expect(boundaryBridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBe('3729');

    // 多重集：本地 [A,A,B] vs 云端 [A,B,B] 交集只有 2/3（集合去重会误判 100%）。
    const dup = await makeCloud();
    dup.cloud.createNodeWithId('c-a1', ACCOUNT_BOOKMARKS_BAR_UUID, {
      title: 'A',
      url: 'https://a',
    });
    dup.cloud.createNodeWithId('c-b1', ACCOUNT_BOOKMARKS_BAR_UUID, {
      title: 'B',
      url: 'https://b',
    });
    dup.cloud.createNodeWithId('c-b2', ACCOUNT_BOOKMARKS_BAR_UUID, {
      title: 'B',
      url: 'https://b',
    });
    await dup.cloud.flushPush();
    const dupChrome = makeChrome([
      folder('3729', '账号书签栏', [
        bookmark('l-a1', 'A', 'https://a'),
        bookmark('l-a2', 'A', 'https://a'),
        bookmark('l-b1', 'B', 'https://b'),
      ]),
    ]).api;
    const dupBridge = await freshBridge(dupChrome);
    const dupCoord = await newDevice(dup.transport, dup.key, 'dev-multiset');
    const dupRes = await reconcileLegacyFallbackRoots(dupChrome, dupCoord, dupBridge, {
      fallbackRootTitle: FALLBACK_TITLE,
    });
    expect(dupRes.adopted).toEqual([]);
    expect(dupRes.review).toHaveLength(1);
    expect(dupRes.review[0].reason).toBe('low_confidence');
    expect(dupBridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBeNull();
  });

  it('低置信（部分直接子内容重合但 <80%）：不误认、暂缓捕获且不删数据', async () => {
    const { transport, key, cloud } = await makeCloud();
    for (const name of ['A', 'B', 'C', 'D', 'E']) {
      cloud.createNodeWithId('c-' + name, ACCOUNT_BOOKMARKS_BAR_UUID, {
        title: name,
        url: `https://${name.toLowerCase()}`,
      });
    }
    await cloud.flushPush();

    const chromeState = makeChrome([
      folder('3729', '账号书签栏', [
        bookmark('l-a', 'A', 'https://a'), // 仅 1/5 重合
        bookmark('l-x1', 'X1', 'https://x1'),
        bookmark('l-x2', 'X2', 'https://x2'),
        bookmark('l-x3', 'X3', 'https://x3'),
        bookmark('l-x4', 'X4', 'https://x4'),
      ]),
    ]);
    const chrome = chromeState.api;
    const bridge = await freshBridge(chrome);
    const coord = await newDevice(transport, key, 'dev-low');

    const res = await reconcileLegacyFallbackRoots(chrome, coord, bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
    });
    expect(res.adopted).toEqual([]);
    expect(res.review).toHaveLength(1);
    expect(res.review[0]).toMatchObject({
      folderId: '3729',
      reason: 'low_confidence',
      landingUuid: ACCOUNT_BOOKMARKS_BAR_UUID,
    });
    expect(res.skippedFolderIds).toEqual(['3729']);
    expect(bridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBeNull();

    expect(await captureLocalTree(chrome, coord, bridge, '0', new Set(res.skippedFolderIds))).toBe(
      0,
    );
    expect(coord.pendingPushCount).toBe(0);
    expect(coord.replica.getChildren(OTHER_BOOKMARKS_UUID)).toHaveLength(0);
    expect(coord.replica.getChildren(ACCOUNT_BOOKMARKS_BAR_UUID)).toHaveLength(5);
    expect(await treeNodeIds(chrome, '6')).toEqual(['3729']); // 原文件夹仍在
    expect(chromeState.removed).toEqual([]);
  });
});

describe('旧回退文件夹：反例与兼容边界', () => {
  it('普通同名（直接子内容零重合）→ 不误认，按普通文件夹正常捕获', async () => {
    const { transport, key, cloud } = await makeCloud();
    cloud.createNodeWithId('c-a', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'A', url: 'https://a' });
    cloud.createNodeWithId('c-b', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'B', url: 'https://b' });
    await cloud.flushPush();

    const chrome = makeChrome([
      folder('3729', '账号书签栏', [
        bookmark('x1', 'X1', 'https://x1'),
        bookmark('x2', 'X2', 'https://x2'),
      ]),
    ]).api;
    const bridge = await freshBridge(chrome);
    const coord = await newDevice(transport, key, 'dev-ordinary');

    const res = await reconcileLegacyFallbackRoots(chrome, coord, bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
    });
    expect(res.adopted).toEqual([]);
    expect(res.review).toEqual([]);
    expect(res.skippedFolderIds).toEqual([]);
    expect(bridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBeNull();

    const captured = await captureLocalTree(chrome, coord, bridge, '0');
    expect(captured).toBe(3); // 普通文件夹 + 两条子书签
    expect(bridge.toUuid('3729')).not.toBeNull();
    expect(bridge.toUuid('3729')).not.toBe(ACCOUNT_BOOKMARKS_BAR_UUID);
    expect(coord.replica.getParent(bridge.toUuid('3729')!)).toBe(OTHER_BOOKMARKS_UUID);
    expect(coord.replica.getChildren(OTHER_BOOKMARKS_UUID)).toHaveLength(1);
  });

  it('已有映射（哪怕形状相似）→ 不覆盖，不写 fallback', async () => {
    const { transport, key, cloud } = await makeCloud();
    cloud.createNodeWithId('c-a', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'A', url: 'https://a' });
    await cloud.flushPush();
    cloud.createNodeWithId('existing-folder', OTHER_BOOKMARKS_UUID, { title: '账号书签栏' });
    await cloud.flushPush();

    const chrome = makeChrome([
      folder('3729', '账号书签栏', [bookmark('l-a', 'A', 'https://a')]),
    ]).api;
    const bridge = await freshBridge(chrome);
    const coord = await newDevice(transport, key, 'dev-mapped');
    bridge.map('3729', 'existing-folder');

    const res = await reconcileLegacyFallbackRoots(chrome, coord, bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
    });
    expect(res.adopted).toEqual([]);
    expect(res.review).toEqual([]);
    expect(res.skippedFolderIds).toEqual([]);
    expect(bridge.toUuid('3729')).toBe('existing-folder');
    expect(bridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBeNull();
  });

  it('云端普通同名文件夹存在 → 不当成账号根，走普通内容认领', async () => {
    const { transport, key, cloud } = await makeCloud();
    cloud.createNodeWithId('c-a', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'A', url: 'https://a' });
    cloud.createNodeWithId('c-b', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'B', url: 'https://b' });
    // 云端「其他书签」下有一个普通同名文件夹
    cloud.createNodeWithId('c-ordinary', OTHER_BOOKMARKS_UUID, { title: '账号书签栏' });
    await cloud.flushPush();

    const chrome = makeChrome([
      folder('3729', '账号书签栏', [
        bookmark('l-a', 'A', 'https://a'),
        bookmark('l-b', 'B', 'https://b'),
      ]),
    ]).api;
    const bridge = await freshBridge(chrome);
    const coord = await newDevice(transport, key, 'dev-cloud-ordinary');

    const res = await reconcileLegacyFallbackRoots(chrome, coord, bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
    });
    expect(res.adopted).toEqual([]);
    expect(res.review).toEqual([]);
    expect(res.skippedFolderIds).toEqual([]);
    expect(bridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBeNull();

    // 普通内容认领：3729 认领云端普通文件夹（而不是账号根），账号根不被误映射。
    await captureLocalTree(chrome, coord, bridge, '0');
    expect(bridge.toUuid('3729')).toBe('c-ordinary');
    expect(bridge.toChromeId(ACCOUNT_BOOKMARKS_BAR_UUID)).toBeNull();
    // 账号根直接子节点不因捕获而多出普通文件夹节点
    expect(
      coord.replica.getChildren(OTHER_BOOKMARKS_UUID).filter((n) => n.id !== 'c-ordinary'),
    ).toHaveLength(0);
  });

  it('原生账号根在场 → 不认领、不写 fallback', async () => {
    const { transport, key, cloud } = await makeCloud();
    cloud.createNodeWithId('c-a', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'A', url: 'https://a' });
    await cloud.flushPush();

    const chrome = makeChrome(
      [folder('3729', '账号书签栏', [bookmark('l-a', 'A', 'https://a')])],
      [
        {
          id: '8',
          title: '账号书签栏',
          folderType: 'bookmarks-bar',
          syncing: true,
          children: [bookmark('acc-a', 'A', 'https://a')],
        },
      ],
    ).api;
    const bridge = await freshBridge(chrome);
    expect(bridge.toChromeId(ACCOUNT_BOOKMARKS_BAR_UUID)).toBe('8');
    const coord = await newDevice(transport, key, 'dev-native');

    const res = await reconcileLegacyFallbackRoots(chrome, coord, bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
    });
    expect(res.adopted).toEqual([]);
    expect(res.review).toEqual([]);
    expect(res.skippedFolderIds).toEqual([]);
    expect(bridge.toChromeId(ACCOUNT_BOOKMARKS_BAR_UUID)).toBe('8');
    expect(bridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBeNull();
    expect(bridge.toUuid('3729')).toBeNull();
  });

  it('扫描作用域不包含宿主根（多空间/容器根）→ 不误认；包含时正常认领', async () => {
    const { transport, key, cloud } = await makeCloud();
    cloud.createNodeWithId('c-a', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'A', url: 'https://a' });
    await cloud.flushPush();

    const chrome = makeChrome([
      folder('3729', '账号书签栏', [bookmark('l-a', 'A', 'https://a')]),
    ]).api;
    const bridge = await freshBridge(chrome);
    const coord = await newDevice(transport, key, 'dev-scope');

    const outside = await reconcileLegacyFallbackRoots(chrome, coord, bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
      rootChromeId: '5', // 只看书签栏子树，宿主「其他书签」6 不在其中
    });
    expect(outside.adopted).toEqual([]);
    expect(outside.review).toEqual([]);
    expect(outside.skippedFolderIds).toEqual([]);
    expect(bridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBeNull();

    const inside = await reconcileLegacyFallbackRoots(chrome, coord, bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
      rootChromeId: '0',
    });
    expect(inside.adopted).toHaveLength(1);
    expect(bridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBe('3729');
  });
});

describe('已有 fallback 下 claimable 不得重复认领同一 uuid', () => {
  it('回退子树的未映射重复节点不会抢走已映射的 live 节点 uuid，两轮不翻转', async () => {
    const coord = new SyncCoordinator({
      spaceId: SPACE,
      deviceId: 'dev-claim',
      transport: new MemoryOpLogTransport(),
      key: await generateKey(),
    });
    const U1 = '11111111-0000-4000-8000-0000000000a1';
    coord.createNodeWithId(U1, ACCOUNT_BOOKMARKS_BAR_UUID, {
      title: 'A',
      url: 'https://a',
    });

    const chrome = makeChrome([
      folder('999', '账号书签栏', [
        bookmark('f1', 'A', 'https://a'),
        bookmark('f2', 'A', 'https://a'), // 用户新增的同内容重复项（未映射）
      ]),
    ]).api;
    const res = resolveRoots(await chrome.getTree(), false);
    const bridge = new IdBridge(undefined, { roots: res.pairs });
    bridge.markFallback(ACCOUNT_BOOKMARKS_BAR_UUID, '999');
    bridge.map('999', ACCOUNT_BOOKMARKS_BAR_UUID);
    bridge.map('f1', U1); // f1 已映射；f2 未映射

    const captured = await captureLocalTree(chrome, coord, bridge, '0');
    expect(captured).toBe(1); // f2 必须新建自己的节点，不能抢 U1
    expect(bridge.toUuid('f1')).toBe(U1);
    const f2Uuid = bridge.toUuid('f2');
    expect(f2Uuid).toBeTruthy();
    expect(f2Uuid).not.toBe(U1);
    expect(coord.replica.getChildren(ACCOUNT_BOOKMARKS_BAR_UUID)).toHaveLength(2);

    // 第二轮稳定：不再来回改写映射、不再产生新 op
    expect(await captureLocalTree(chrome, coord, bridge, '0')).toBe(0);
    expect(bridge.toUuid('f1')).toBe(U1);
    expect(bridge.toUuid('f2')).toBe(f2Uuid);
    expect(coord.replica.getChildren(ACCOUNT_BOOKMARKS_BAR_UUID)).toHaveLength(2);
  });
});

describe('旧回退文件夹：验收收紧（首次恢复门槛/弱证据/异常/歧义保护）', () => {
  it('已有其它用户映射（非首次恢复）→ 不启用新识别、不额外读树', async () => {
    const { transport, key, cloud } = await makeCloud();
    cloud.createNodeWithId('c-a', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'A', url: 'https://a' });
    cloud.createNodeWithId('c-b', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'B', url: 'https://b' });
    cloud.createNodeWithId('c-other', OTHER_BOOKMARKS_UUID, { title: '我的文件夹' });
    await cloud.flushPush();

    const chrome = makeChrome([
      folder('3729', '账号书签栏', [
        bookmark('l-a', 'A', 'https://a'),
        bookmark('l-b', 'B', 'https://b'),
      ]),
      folder('888', '我的文件夹', []),
    ]).api;
    const bridge = await freshBridge(chrome);
    const coord = await newDevice(transport, key, 'dev-existing-map');
    bridge.map('888', 'c-other');
    expect(bridge.hasUserMappings()).toBe(true);

    let getTreeCalls = 0;
    const origGetTree = chrome.getTree;
    chrome.getTree = async () => {
      getTreeCalls++;
      return origGetTree();
    };
    const res = await reconcileLegacyFallbackRoots(chrome, coord, bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
    });
    expect(res).toEqual({ adopted: [], skippedFolderIds: [], review: [] });
    expect(getTreeCalls).toBe(0);
    expect(bridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBeNull();
    expect(bridge.toUuid('3729')).toBeNull();
  });

  it('正常轮次早退：已有 fallback 且无遗留 review 时不调用 getTree', async () => {
    const { transport, key, cloud } = await makeCloud();
    cloud.createNodeWithId('c-a', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'A', url: 'https://a' });
    await cloud.flushPush();
    const chrome = makeChrome([folder('3729', '账号书签栏', [])]).api;
    const bridge = await freshBridge(chrome);
    const coord = await newDevice(transport, key, 'dev-normal-round');
    bridge.markFallback(ACCOUNT_BOOKMARKS_BAR_UUID, '3729');
    bridge.map('3729', ACCOUNT_BOOKMARKS_BAR_UUID);
    let getTreeCalls = 0;
    chrome.getTree = async () => {
      getTreeCalls++;
      throw new Error('normal round should not read tree');
    };
    const res = await reconcileLegacyFallbackRoots(chrome, coord, bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
    });
    expect(res).toEqual({ adopted: [], skippedFolderIds: [], review: [] });
    expect(getTreeCalls).toBe(0);
  });

  it('非首次恢复但已有 review → 继续跳过保护，重命名后才解除', async () => {
    const { transport, key, cloud } = await makeCloud();
    cloud.createNodeWithId('c-a', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'A', url: 'https://a' });
    cloud.createNodeWithId('c-b', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'B', url: 'https://b' });
    cloud.createNodeWithId('c-other', OTHER_BOOKMARKS_UUID, { title: '我的文件夹' });
    await cloud.flushPush();

    const chrome = makeChrome([
      folder('3729', '账号书签栏', [
        bookmark('l-a', 'A', 'https://a'),
        bookmark('l-b', 'B', 'https://b'),
      ]),
      folder('888', '我的文件夹', []),
    ]).api;
    const bridge = await freshBridge(chrome);
    const coord = await newDevice(transport, key, 'dev-review-persist');
    bridge.map('888', 'c-other'); // 已有其它用户映射，非首次恢复
    const previousReview = [
      {
        folderId: '3729',
        title: '账号书签栏',
        reason: 'ambiguous' as const,
        landingUuid: ACCOUNT_BOOKMARKS_BAR_UUID,
        overlapRatio: 1,
      },
    ];
    const round1 = await reconcileLegacyFallbackRoots(chrome, coord, bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
      previousReview,
    });
    expect(round1.adopted).toEqual([]);
    expect(round1.skippedFolderIds).toEqual(['3729']);
    expect(round1.review).toEqual(previousReview);
    expect(
      await captureLocalTree(chrome, coord, bridge, '0', new Set(round1.skippedFolderIds)),
    ).toBe(0);

    await chrome.update('3729', { title: '我的旧文件夹' });
    const round2 = await reconcileLegacyFallbackRoots(chrome, coord, bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
      previousReview: round1.review,
    });
    expect(round2).toEqual({ adopted: [], skippedFolderIds: [], review: [] });
    // 解除暂缓后按普通目录正常捕获（重命名 = 作为普通目录上传）
    expect(await captureLocalTree(chrome, coord, bridge, '0')).toBe(3);
    expect(bridge.toUuid('3729')).toBeTruthy();
  });

  it('replica 不完整 → 禁止新识别/不读树；已有 review 仍只跳过不认领', async () => {
    const { transport, key, cloud } = await makeCloud();
    cloud.createNodeWithId('c-a', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'A', url: 'https://a' });
    await cloud.flushPush();

    const chrome = makeChrome([
      folder('3729', '账号书签栏', [bookmark('l-a', 'A', 'https://a')]),
    ]).api;
    const bridge = await freshBridge(chrome);
    const coord = await newDevice(transport, key, 'dev-incomplete');
    let getTreeCalls = 0;
    const origGetTree = chrome.getTree;
    chrome.getTree = async () => {
      getTreeCalls++;
      return origGetTree();
    };
    const res = await reconcileLegacyFallbackRoots(chrome, coord, bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
      replicaIncomplete: true,
    });
    expect(res).toEqual({ adopted: [], skippedFolderIds: [], review: [] });
    expect(getTreeCalls).toBe(0);
    expect(bridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBeNull();

    // 已有 review 时在非完整 replica 下仍不认领，只继续保护
    const protectedRes = await reconcileLegacyFallbackRoots(chrome, coord, bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
      replicaIncomplete: true,
      previousReview: [
        {
          folderId: '3729',
          title: '账号书签栏',
          reason: 'low_confidence',
          landingUuid: ACCOUNT_BOOKMARKS_BAR_UUID,
          overlapRatio: 0.5,
        },
      ],
    });
    expect(protectedRes.adopted).toEqual([]);
    expect(protectedRes.skippedFolderIds).toEqual(['3729']);
    expect(protectedRes.review).toHaveLength(1);
    expect(bridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBeNull();
  });

  it('弱证据：仅一个同名子文件夹（高度重合）也不自动认领，转 low_confidence review', async () => {
    const { transport, key, cloud } = await makeCloud();
    cloud.createNodeWithId('c-work', ACCOUNT_BOOKMARKS_BAR_UUID, { title: '工作' });
    await cloud.flushPush();

    const chrome = makeChrome([
      folder('3729', '账号书签栏', [folder('l-work', '工作', [bookmark('l-x', 'X', 'https://x')])]),
    ]).api;
    const bridge = await freshBridge(chrome);
    const coord = await newDevice(transport, key, 'dev-weak-single');
    const res = await reconcileLegacyFallbackRoots(chrome, coord, bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
    });
    expect(res.adopted).toEqual([]);
    expect(res.review).toEqual([
      expect.objectContaining({ folderId: '3729', reason: 'low_confidence', overlapRatio: 1 }),
    ]);
    expect(res.skippedFolderIds).toEqual(['3729']);
    expect(bridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBeNull();
  });

  it('弱证据：重复同名子文件夹（无书签佐证）也不自动认领', async () => {
    const { transport, key, cloud } = await makeCloud();
    cloud.createNodeWithId('c-w1', ACCOUNT_BOOKMARKS_BAR_UUID, { title: '工作' });
    cloud.createNodeWithId('c-w2', ACCOUNT_BOOKMARKS_BAR_UUID, { title: '工作' });
    await cloud.flushPush();

    const chrome = makeChrome([
      folder('3729', '账号书签栏', [folder('l-w1', '工作'), folder('l-w2', '工作')]),
    ]).api;
    const bridge = await freshBridge(chrome);
    const coord = await newDevice(transport, key, 'dev-weak-dup');
    const res = await reconcileLegacyFallbackRoots(chrome, coord, bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
    });
    expect(res.adopted).toEqual([]);
    expect(res.review).toEqual([
      expect.objectContaining({ folderId: '3729', reason: 'low_confidence', overlapRatio: 1 }),
    ]);
    expect(res.skippedFolderIds).toEqual(['3729']);
    expect(bridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBeNull();
  });

  it('标题精确匹配：不 trim，也不泛用恢复标题', async () => {
    const { transport, key, cloud } = await makeCloud();
    cloud.createNodeWithId('c-a', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'A', url: 'https://a' });
    await cloud.flushPush();

    const trailing = makeChrome([
      folder('3729', '账号书签栏 ', [bookmark('l-a', 'A', 'https://a')]),
    ]).api;
    const trailingBridge = await freshBridge(trailing);
    const trailingCoord = await newDevice(transport, key, 'dev-title-trim');
    const r1 = await reconcileLegacyFallbackRoots(trailing, trailingCoord, trailingBridge, {
      fallbackRootTitle: FALLBACK_TITLE,
    });
    expect(r1.adopted).toEqual([]);
    expect(r1.review).toEqual([]);
    expect(trailingBridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBeNull();

    const generic = makeChrome([
      folder('3729', FALLBACK_TITLE, [bookmark('l-a', 'A', 'https://a')]),
    ]).api;
    const genericBridge = await freshBridge(generic);
    const genericCoord = await newDevice(transport, key, 'dev-title-generic');
    const r2 = await reconcileLegacyFallbackRoots(generic, genericCoord, genericBridge, {
      fallbackRootTitle: FALLBACK_TITLE,
    });
    expect(r2.adopted).toEqual([]);
    expect(r2.review).toEqual([]);
    expect(genericBridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBeNull();
  });

  it('云端同名普通文件夹 + 本地多个同名高重合候选 → 歧义保护，不全部放行上传', async () => {
    const { transport, key, cloud } = await makeCloud();
    cloud.createNodeWithId('c-a', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'A', url: 'https://a' });
    cloud.createNodeWithId('c-b', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'B', url: 'https://b' });
    cloud.createNodeWithId('c-ordinary', OTHER_BOOKMARKS_UUID, { title: '账号书签栏' });
    await cloud.flushPush();

    const chrome = makeChrome([
      folder('3729', '账号书签栏', [
        bookmark('l-a1', 'A', 'https://a'),
        bookmark('l-b1', 'B', 'https://b'),
      ]),
      folder('3730', '账号书签栏', [
        bookmark('l-a2', 'A', 'https://a'),
        bookmark('l-b2', 'B', 'https://b'),
      ]),
    ]).api;
    const bridge = await freshBridge(chrome);
    const coord = await newDevice(transport, key, 'dev-cloud-ordinary-multi');
    const res = await reconcileLegacyFallbackRoots(chrome, coord, bridge, {
      fallbackRootTitle: FALLBACK_TITLE,
    });
    expect(res.adopted).toEqual([]);
    expect(res.review.map((r) => r.folderId).sort()).toEqual(['3729', '3730']);
    expect(res.review.every((r) => r.reason === 'ambiguous')).toBe(true);
    expect(res.skippedFolderIds.sort()).toEqual(['3729', '3730']);
    expect(bridge.fallbackFor(ACCOUNT_BOOKMARKS_BAR_UUID)).toBeNull();
    expect(await captureLocalTree(chrome, coord, bridge, '0', new Set(res.skippedFolderIds))).toBe(
      0,
    );
    expect(coord.pendingPushCount).toBe(0);
  });

  it('读树异常向上抛出（识别与已有 review 的 prune 都不把异常当空）', async () => {
    const { transport, key, cloud } = await makeCloud();
    cloud.createNodeWithId('c-a', ACCOUNT_BOOKMARKS_BAR_UUID, { title: 'A', url: 'https://a' });
    await cloud.flushPush();

    const chrome = makeChrome([
      folder('3729', '账号书签栏', [bookmark('l-a', 'A', 'https://a')]),
    ]).api;
    const bridge = await freshBridge(chrome);
    const coord = await newDevice(transport, key, 'dev-tree-error');
    chrome.getTree = async () => {
      throw new Error('getTree failed');
    };
    await expect(
      reconcileLegacyFallbackRoots(chrome, coord, bridge, {
        fallbackRootTitle: FALLBACK_TITLE,
      }),
    ).rejects.toThrow('getTree failed');

    // 非首次恢复 + 已有 review：prune 读树失败同样抛出
    bridge.map('3729', ACCOUNT_BOOKMARKS_BAR_UUID);
    await expect(
      reconcileLegacyFallbackRoots(chrome, coord, bridge, {
        fallbackRootTitle: FALLBACK_TITLE,
        previousReview: [
          {
            folderId: '3729',
            title: '账号书签栏',
            reason: 'ambiguous',
            landingUuid: ACCOUNT_BOOKMARKS_BAR_UUID,
            overlapRatio: 1,
          },
        ],
      }),
    ).rejects.toThrow('getTree failed');
  });
});
