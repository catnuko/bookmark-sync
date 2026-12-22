import { describe, it, expect } from 'vitest';
import {
  Replica,
  ROOT_NODE_ID,
  TRASH_NODE_ID,
  apply_op,
  emptyState,
  generateKey,
  exportKey,
  importKey,
} from '../src/crdt/index.js';
import { positionBetween, evenPositions } from '../src/crdt/fractionalIndex.js';
import { MemoryOpLogTransport, SyncCoordinator } from '../src/sync/index.js';

const SPACE = 'bbbbbbbb-0000-4000-8000-222222222222';

describe('Batch 2 CRDT 与同步核心回归', () => {
  it('apply_op 迭代实现：12,000 节点 + 乱序旧 op 不栈溢出、不 OOM 且保持严格顺序语义', () => {
    let state = emptyState();
    for (let i = 1; i <= 12000; i++) {
      state = apply_op(
        {
          t: { counter: i + 10, replicaId: 'R1' },
          p: ROOT_NODE_ID,
          m: { title: `bm-${i}` },
          c: `n-${i}`,
        },
        state,
      );
    }
    // 插入一条比全部 12,000 条都旧的乱序 op（旧递归实现会克隆 24,000 次 12,000 节点 Map 触发 2GB OOM）
    const next = apply_op(
      {
        t: { counter: 1, replicaId: 'R0' },
        p: ROOT_NODE_ID,
        m: { title: 'early' },
        c: 'n-early',
      },
      state,
    );
    expect(next.log.length).toBe(12001);
    expect(next.tree.get('n-early')?.parent).toBe(ROOT_NODE_ID);
    expect(next.tree.get('n-12000')?.meta.title).toBe('bm-12000');
    // 原 state 保持不可变
    expect(state.tree.has('n-early')).toBe(false);
  });

  it('fractionalIndex：前缀紧邻场景（如 "V" 与 "V01"/"V07"）绝不产生顺序反转，且不生成尾随 0', () => {
    for (const b of ['V01', 'V07', 'V001', 'B05', '01']) {
      const a = b.startsWith('V') ? 'V' : b.startsWith('B') ? 'B' : null;
      const mid = positionBetween(a, b);
      if (a !== null) expect(a < mid).toBe(true);
      expect(mid < b).toBe(true);
      expect(mid.endsWith('0')).toBe(false);
    }

    // 连续 100 次头部插入严格递减、无碰撞、无尾随 0
    let head = positionBetween(null, null);
    for (let i = 0; i < 100; i++) {
      const prev = positionBetween(null, head);
      expect(prev < head).toBe(true);
      expect(prev.endsWith('0')).toBe(false);
      head = prev;
    }

    // evenPositions 支持超 3844 条大文件夹且无碰撞、无尾随 0
    const large = evenPositions(5000);
    expect(large.length).toBe(5000);
    for (let i = 0; i < large.length; i++) {
      expect(large[i].endsWith('0')).toBe(false);
      if (i > 0) expect(large[i - 1] < large[i]).toBe(true);
    }
  });

  it('GC 水位修复：离线设备低 Lamport 计数器的 op 在 GC 快照之后补推，其他设备绝不误丢', async () => {
    const t = new MemoryOpLogTransport(2);
    const key = await generateKey();
    const A = new SyncCoordinator({ spaceId: SPACE, deviceId: 'A', transport: t, key });
    const B = new SyncCoordinator({
      spaceId: SPACE,
      deviceId: 'B',
      transport: t,
      key: await importKey(await exportKey(key)),
    });
    const OfflineX = new SyncCoordinator({
      spaceId: SPACE,
      deviceId: 'X',
      transport: t,
      key: await importKey(await exportKey(key)),
    });

    // OfflineX 离线期间（counter 很低 = 9）新建了书签
    const offlineBm = OfflineX.createNode(ROOT_NODE_ID, {
      title: 'offline-created',
      url: 'https://offline.test',
    });

    // 与此同时 A 在线产生多条高 counter op，B 拉取并触发 GC（快照水位远高于 OfflineX 的 counter）
    for (let i = 0; i < 5; i++) A.createNode(ROOT_NODE_ID, { title: `online-${i}` });
    await A.flushPush();
    await B.pullWithSnapshot(false);
    const gc = await B.maybeGc();
    expect(gc.gced).toBe(true);

    // OfflineX 恢复联网补推离线 op（服务端分配 id > snap.after_op_id）
    expect(await OfflineX.flushPush()).toBe(1);

    // B（已持有快照水位）与全新设备 C（刚从快照重建）都能收到 offlineBm，绝不丢失
    const pullB = await B.pullWithSnapshot(false);
    expect(pullB.applied).toBe(1);
    expect(B.replica.getParent(offlineBm)).toBe(ROOT_NODE_ID);

    const C = new SyncCoordinator({
      spaceId: SPACE,
      deviceId: 'C',
      transport: t,
      key: await importKey(await exportKey(key)),
    });
    await C.pullWithSnapshot(false);
    expect(C.replica.getParent(offlineBm)).toBe(ROOT_NODE_ID);
  });

  it('pullWithSnapshot 重建快照时保留热态 SW 尚未推送的 pendingPush 本地改动', async () => {
    const t = new MemoryOpLogTransport(2);
    const key = await generateKey();
    const A = new SyncCoordinator({ spaceId: SPACE, deviceId: 'A', transport: t, key });
    const B = new SyncCoordinator({
      spaceId: SPACE,
      deviceId: 'B',
      transport: t,
      key: await importKey(await exportKey(key)),
    });

    // A 推 3 条并完成 GC（生成快照）
    for (let i = 0; i < 3; i++) A.createNode(ROOT_NODE_ID, { title: `a-${i}` });
    await A.flushPush();
    await A.maybeGc();

    // B 处于热态，用户在 pull 前新建了一条本地书签（在 pendingPush 中，尚未 flushPush）
    const warmLocal = B.createNode(ROOT_NODE_ID, { title: 'warm-local', url: 'https://warm.test' });
    expect(B.pendingPushCount).toBe(1);

    // B 拉取时命中快照重建：warmLocal 必须仍在 B.replica 可见树中，不能被快照抹掉
    await B.pullWithSnapshot(false);
    expect(B.replica.getParent(warmLocal)).toBe(ROOT_NODE_ID);
  });

  it('flushPush 成功后清理 restoredOps：解除永久冷重放且避免跨快照删除复活', async () => {
    const t = new MemoryOpLogTransport(2);
    const key = await generateKey();
    const A = new SyncCoordinator({ spaceId: SPACE, deviceId: 'A', transport: t, key });
    const B = new SyncCoordinator({
      spaceId: SPACE,
      deviceId: 'B',
      transport: t,
      key: await importKey(await exportKey(key)),
    });

    // 模拟 A 从 outbox 恢复了一条本地新建 op
    const r = new Replica('A');
    r.ensureRoots();
    const restoredId = r.createNode(ROOT_NODE_ID, { title: 'from-outbox' });
    const op = r.getOps().find((o) => o.c === restoredId)!;
    A.restoreOutbox([{ seq: op.t.counter, op }]);
    expect(A.needsColdReplay).toBe(true);

    // A 先拉取基线再推送成功 → restoredOps 必须清空，needsColdReplay 归位 false
    await A.pullWithSnapshot(true);
    await A.flushPush();
    expect(A.needsColdReplay).toBe(false);

    // 随后 B 拉取并删除 restoredId，且触发 GC 快照
    await B.pullWithSnapshot(false);
    B.deleteNode(restoredId);
    B.createNode(ROOT_NODE_ID, { title: 'pad1' });
    B.createNode(ROOT_NODE_ID, { title: 'pad2' });
    await B.flushPush();
    await B.maybeGc();

    // A 再次通过快照同步：已删节点 restoredId 绝不能被残留的 restoredOps 复活
    await A.pullWithSnapshot(true);
    expect(A.replica.getParent(restoredId)).toBe(TRASH_NODE_ID);
  });
});
