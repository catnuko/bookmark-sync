import { describe, it, expect } from 'vitest';
import {
  MemoryOpLogTransport,
  SyncCoordinator,
  captureLocalEvents,
  captureLocalTree,
  reverseApply,
  IdBridge,
  type ChromeBookmarksAPI,
  type ChromeTreeNode,
} from '../src/sync/index.js';
import { encryptJson, decryptJson } from '../src/sync/opCrypto.js';
import {
  generateKey,
  ROOT_UUID,
  BOOKMARKS_BAR_UUID,
  OTHER_BOOKMARKS_UUID,
  MENU_UUID,
  TRASH_NODE_ID,
} from '../src/crdt/index.js';

const SPACE = 'cccccccc-0000-4000-8000-333333333333';
const CHROMIUM_ROOTS: Array<[string, string]> = [
  ['0', ROOT_UUID],
  ['1', BOOKMARKS_BAR_UUID],
  ['2', OTHER_BOOKMARKS_UUID],
];

function makeEventBus(initialTree: ChromeTreeNode[] = []) {
  const listeners: Record<string, Array<(...args: any[]) => void>> = {};
  const removedIds: string[] = [];
  const chrome: ChromeBookmarksAPI = {
    getTree: async () => initialTree,
    get: async () => [],
    create: async (p) => ({ id: 'new', title: p.title ?? '', parentId: p.parentId, url: p.url }),
    move: async (id, p) => ({ id, title: '', parentId: p.parentId }),
    update: async (id, c) => ({ id, title: c.title ?? '' }),
    remove: async () => {},
    removeTree: async (id) => {
      removedIds.push(id);
      for (const fn of listeners.removed ?? []) {
        fn(id, { removedNode: { id, title: '' } });
      }
    },
    getChildren: async () => [],
    onCreated: { addListener: (fn: any) => void (listeners.created ??= []).push(fn) },
    onChanged: { addListener: (fn: any) => void (listeners.changed ??= []).push(fn) },
    onMoved: { addListener: (fn: any) => void (listeners.moved ??= []).push(fn) },
    onRemoved: { addListener: (fn: any) => void (listeners.removed ??= []).push(fn) },
  };
  return { chrome, listeners, removedIds };
}

describe('Batch 3 浏览器适配与门禁体验回归', () => {
  it('Firefox onChanged 仅修改标题（不含 url 字段）时保留原书签 URL，不退化为空文件夹', async () => {
    const coord = new SyncCoordinator({
      spaceId: SPACE,
      deviceId: 'ff-dev',
      transport: new MemoryOpLogTransport(),
      key: await generateKey(),
    });
    const bridge = new IdBridge(undefined, { roots: CHROMIUM_ROOTS });
    const { chrome, listeners } = makeEventBus();
    captureLocalEvents(chrome, coord, bridge);

    for (const fn of listeners.created ?? []) {
      await fn('bm-1', {
        id: 'bm-1',
        parentId: '1',
        index: 0,
        title: 'Old Title',
        url: 'https://mozilla.org',
      });
    }
    const uuid = bridge.toUuid('bm-1')!;
    expect(coord.replica.getNodeMeta(uuid)?.url).toBe('https://mozilla.org');

    // Firefox 仅改标题：changeInfo = { title: 'New Title' }（url 为 undefined）
    for (const fn of listeners.changed ?? []) {
      await fn('bm-1', { title: 'New Title' });
    }
    expect(coord.replica.getNodeMeta(uuid)?.title).toBe('New Title');
    expect(coord.replica.getNodeMeta(uuid)?.url).toBe('https://mozilla.org');
  });

  it('Firefox 分隔符（type="separator"）在 onCreated 与 captureLocalTree 中均被忽略，不生成空文件夹', async () => {
    const tree: ChromeTreeNode[] = [
      {
        id: '0',
        title: '',
        children: [
          {
            id: '1',
            title: 'Toolbar',
            children: [
              { id: 'sep-1', parentId: '1', title: '', type: 'separator' },
              {
                id: 'real-1',
                parentId: '1',
                title: 'MDN',
                url: 'https://developer.mozilla.org',
                type: 'bookmark',
              },
            ],
          },
        ],
      },
    ];
    const coord = new SyncCoordinator({
      spaceId: SPACE,
      deviceId: 'ff-sep',
      transport: new MemoryOpLogTransport(),
      key: await generateKey(),
    });
    const bridge = new IdBridge(undefined, { roots: CHROMIUM_ROOTS });
    const { chrome, listeners } = makeEventBus(tree);
    captureLocalEvents(chrome, coord, bridge);

    const captured = await captureLocalTree(chrome, coord, bridge, '0');
    expect(captured).toBe(1);
    expect(bridge.toUuid('sep-1')).toBeNull();
    expect(bridge.toUuid('real-1')).not.toBeNull();

    for (const fn of listeners.created ?? []) {
      await fn('sep-2', { id: 'sep-2', parentId: '1', index: 1, title: '', type: 'separator' });
    }
    expect(bridge.toUuid('sep-2')).toBeNull();
  });

  it('removeTrashedNodes 删除不可达子树后自动回收 IdBridge 映射（防 idmap 永久泄漏），且不发墓碑', async () => {
    const tree: ChromeTreeNode[] = [
      {
        id: '0',
        title: '',
        children: [
          {
            id: '1',
            title: 'Bar',
            children: [
              {
                id: 'f-dead',
                parentId: '1',
                title: 'DeletedFolder',
                children: [
                  {
                    id: 'c-dead',
                    parentId: 'f-dead',
                    title: 'Child',
                    url: 'https://dead.test',
                  },
                ],
              },
            ],
          },
        ],
      },
    ];
    const coord = new SyncCoordinator({
      spaceId: SPACE,
      deviceId: 'gc-map',
      transport: new MemoryOpLogTransport(),
      key: await generateKey(),
    });
    const bridge = new IdBridge(undefined, { roots: CHROMIUM_ROOTS });
    bridge.map('f-dead', '11111111-1111-4111-8111-aaaaaaaaaaaa');
    bridge.map('c-dead', '22222222-2222-4222-8222-bbbbbbbbbbbb');

    const { chrome } = makeEventBus(tree);
    const guard = captureLocalEvents(chrome, coord, bridge);
    guard.suppressed.value = true;
    await reverseApply(chrome, coord, bridge);
    guard.suppressed.value = false;
    await new Promise((r) => setTimeout(r, 0));

    expect(bridge.toUuid('f-dead')).toBeNull();
    expect(bridge.toUuid('c-dead')).toBeNull();
    expect(coord.replica.getParent('11111111-1111-4111-8111-aaaaaaaaaaaa')).not.toBe(TRASH_NODE_ID);
  });

  it('suppressed 期间删除「书签菜单」容器：保留 removedNode 子树信息并在抑制解除后完整墓碑子节点', async () => {
    const coord = new SyncCoordinator({
      spaceId: SPACE,
      deviceId: 'menu-supp',
      transport: new MemoryOpLogTransport(),
      key: await generateKey(),
    });
    const bridge = new IdBridge(undefined, { roots: CHROMIUM_ROOTS });
    bridge.map('dyn-menu', MENU_UUID);
    const itemUuid = coord.createNode(MENU_UUID, {
      title: 'MenuBm',
      url: 'https://menu.example',
    });
    bridge.map('m-child-1', itemUuid);

    const { chrome, listeners } = makeEventBus();
    const guard = captureLocalEvents(chrome, coord, bridge);

    guard.suppressed.value = true;
    for (const fn of listeners.removed ?? []) {
      fn('dyn-menu', {
        removedNode: {
          id: 'dyn-menu',
          title: '书签菜单',
          children: [{ id: 'm-child-1', title: 'MenuBm', url: 'https://menu.example' }],
        },
      });
    }
    guard.suppressed.value = false;
    await new Promise((r) => setTimeout(r, 0));

    expect(coord.replica.getParent(itemUuid)).toBe(TRASH_NODE_ID);
  });

  it('encryptJson/decryptJson 快照加密包络可用于口令校验（兼容 verifyPassphrase 快照兜底）', async () => {
    const rightKey = await generateKey();
    const wrongKey = await generateKey();
    const env = await encryptJson({ w: null, nodes: {} }, rightKey, SPACE);
    expect(env.iv).toBeTruthy();
    await expect(decryptJson(env, wrongKey, SPACE)).rejects.toThrow();
    await expect(decryptJson(env, rightKey, SPACE)).resolves.toEqual({ w: null, nodes: {} });
  });
});
