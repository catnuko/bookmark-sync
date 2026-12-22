// Browser/Node-neutral UUID: WebCrypto randomUUID exists in Chrome MV3 and
// Node 19+. We deliberately avoid `node:crypto` so the same code bundles for
// the extension service worker.
const randomUUID = (): string => globalThis.crypto.randomUUID();

import type { CrdtState, Edge, Metadata, MoveOp, Timestamp } from './types.js';
import { ROOT_NODE_ID, TRASH_NODE_ID } from './types.js';
import { apply_op, emptyState, logMoveToOp } from './moveCrdt.js';
import { ancestor } from './tree.js';
import { cmpTimestamp } from './timestamp.js';
import {
  ROOT_UUID,
  BOOKMARKS_BAR_UUID,
  OTHER_BOOKMARKS_UUID,
  MOBILE_UUID,
  MENU_UUID,
  ACCOUNT_BOOKMARKS_BAR_UUID,
  ACCOUNT_OTHER_BOOKMARKS_UUID,
  ACCOUNT_MOBILE_UUID,
} from './storage/index.js';

const ROOT_REPLICA_ID = '00000000-0000-4000-8000-00000000dead';

export class Replica {
  readonly replicaId: string;
  counter: number;
  state: CrdtState;

  /**
   * Phase 4 GC watermark for peer-to-peer full-log replay (`receiveOp`).
   */
  gcWatermark: Timestamp | null = null;

  /**
   * Per-node latest timestamp folded into the last applied snapshot.
   * Allows `receivePulledOp` (server cursor `id > after_op_id`) to accept
   * late-arriving offline ops whose Lamport clock happens to sit below
   * `gcWatermark` without letting stale ops overwrite newer snapshot state.
   */
  private baselineNodeT: Map<string, Timestamp> = new Map();

  private treeVersion = 0;
  private ancestorCache: Map<string, boolean> = new Map();

  constructor(replicaId: string) {
    this.replicaId = replicaId;
    this.counter = 0;
    this.state = emptyState();
  }

  ensureRoots(): void {
    const ts = (counter: number): Timestamp => ({ counter, replicaId: ROOT_REPLICA_ID });
    const roots: Array<[string, string, Metadata]> = [
      [ROOT_UUID, ROOT_NODE_ID, { title: '__root__' }],
      [BOOKMARKS_BAR_UUID, ROOT_UUID, { title: '书签栏' }],
      [OTHER_BOOKMARKS_UUID, ROOT_UUID, { title: '其他书签' }],
      [MOBILE_UUID, ROOT_UUID, { title: '移动设备书签' }],
      [MENU_UUID, ROOT_UUID, { title: '书签菜单' }],
      [ACCOUNT_BOOKMARKS_BAR_UUID, ROOT_UUID, { title: '账号书签栏' }],
      [ACCOUNT_OTHER_BOOKMARKS_UUID, ROOT_UUID, { title: '账号其他书签' }],
      [ACCOUNT_MOBILE_UUID, ROOT_UUID, { title: '账号移动设备书签' }],
    ];
    let added = false;
    roots.forEach(([id, parent, meta], i) => {
      if (this.state.tree.has(id)) return;
      const op: MoveOp = { t: ts(i + 1), p: parent, m: meta, c: id };
      this.state = apply_op(op, this.state);
      added = true;
    });
    if (!added) return;
    this.counter = Math.max(this.counter, roots.length);
    this.bumpVersion();
  }

  private bumpVersion(): void {
    this.treeVersion++;
    this.ancestorCache.clear();
  }

  private nextTimestamp() {
    this.counter += 1;
    return { counter: this.counter, replicaId: this.replicaId };
  }

  createNode(parentId: string, meta: Metadata): string {
    const newId = randomUUID();
    const op: MoveOp = {
      t: this.nextTimestamp(),
      p: parentId,
      m: meta,
      c: newId,
    };
    this.state = apply_op(op, this.state);
    this.bumpVersion();
    return newId;
  }

  createNodeWithId(explicitId: string, parentId: string, meta: Metadata): string {
    const op: MoveOp = {
      t: this.nextTimestamp(),
      p: parentId,
      m: meta,
      c: explicitId,
    };
    this.state = apply_op(op, this.state);
    this.bumpVersion();
    return explicitId;
  }

  moveNode(nodeId: string, newParentId: string, meta?: Metadata): void {
    const current = this.state.tree.get(nodeId);
    const m = meta ?? current?.meta ?? {};
    const op: MoveOp = {
      t: this.nextTimestamp(),
      p: newParentId,
      m,
      c: nodeId,
    };
    this.state = apply_op(op, this.state);
    this.bumpVersion();
  }

  deleteNode(nodeId: string): void {
    const current = this.state.tree.get(nodeId);
    const m = current?.meta ?? {};
    const op: MoveOp = {
      t: this.nextTimestamp(),
      p: TRASH_NODE_ID,
      m,
      c: nodeId,
    };
    this.state = apply_op(op, this.state);
    this.bumpVersion();
  }

  /**
   * Apply a remote operation in un-cursorized peer-to-peer mode.
   * Skips ops with `t <= gcWatermark`.
   */
  receiveOp(op: MoveOp): void {
    if (this.gcWatermark && cmpTimestamp(op.t, this.gcWatermark) <= 0) {
      return;
    }
    if (op.t.counter > this.counter) {
      this.counter = op.t.counter;
    }
    this.state = apply_op(op, this.state);
    this.bumpVersion();
  }

  /**
   * Apply an operation pulled from the server op_log with global `id > afterId`.
   *
   * Unlike `receiveOp`, server-cursorized rows arriving after a GC snapshot are
   * guaranteed NOT to have been folded into that snapshot — e.g. an offline
   * device whose local Lamport counter was smaller than `gcWatermark` when it
   * created/moved/deleted bookmarks offline and pushed after reconnect.
   * Dropping `op.t <= gcWatermark` would silently lose all offline changes.
   * Instead, we only skip if the snapshot already holds a strictly newer (or
   * equal) per-node timestamp `baseT >= op.t` for `op.c`.
   */
  receivePulledOp(op: MoveOp): void {
    if (op.t.counter > this.counter) {
      this.counter = op.t.counter;
    }
    const baseT = this.baselineNodeT.get(op.c);
    if (baseT && cmpTimestamp(op.t, baseT) <= 0) {
      return;
    }
    this.state = apply_op(op, this.state);
    this.bumpVersion();
  }

  /**
   * Same as receiveOp, but bypasses the gcWatermark guard (outbox / unpushed
   * local ops replay after snapshot rebuild).
   */
  receiveLocalOp(op: MoveOp): void {
    if (op.t.counter > this.counter) {
      this.counter = op.t.counter;
    }
    const baseT = this.baselineNodeT.get(op.c);
    if (baseT && cmpTimestamp(op.t, baseT) <= 0) {
      return;
    }
    this.state = apply_op(op, this.state);
    this.bumpVersion();
  }

  getOps(): MoveOp[] {
    return [...this.state.log].sort((a, b) => cmpTimestamp(a.t, b.t)).map(logMoveToOp);
  }

  getParent(childId: string): string | null {
    return this.state.tree.get(childId)?.parent ?? null;
  }

  getChildren(parentId: string): Array<{ id: string; meta: Metadata }> {
    const out: Array<{ id: string; meta: Metadata }> = [];
    for (const [child, { parent, meta }] of this.state.tree) {
      if (parent === parentId) out.push({ id: child, meta });
    }
    return out;
  }

  getNodeMeta(nodeId: string): Metadata | null {
    return this.state.tree.get(nodeId)?.meta ?? null;
  }

  isAncestor(anc: string, desc: string): boolean {
    const key = `${anc}||${desc}`;
    const cached = this.ancestorCache.get(key);
    if (cached !== undefined) return cached;
    const result = ancestor(this.state.tree, anc, desc);
    this.ancestorCache.set(key, result);
    return result;
  }

  getVisibleTree(): Edge[] {
    const children: Map<string, string[]> = new Map();
    for (const [child, { parent }] of this.state.tree) {
      const arr = children.get(parent);
      if (arr) arr.push(child);
      else children.set(parent, [child]);
    }

    const visible = new Set<string>();
    const queue: string[] = [ROOT_NODE_ID];
    while (queue.length > 0) {
      const cur = queue.pop()!;
      const kids = children.get(cur);
      if (!kids) continue;
      for (const k of kids) {
        if (visible.has(k)) continue;
        visible.add(k);
        queue.push(k);
      }
    }

    const out: Edge[] = [];
    for (const child of visible) {
      const entry = this.state.tree.get(child)!;
      out.push({ parent: entry.parent, meta: entry.meta, child });
    }
    return out;
  }

  isBare(): boolean {
    const PROTECTED = new Set([
      ROOT_UUID,
      BOOKMARKS_BAR_UUID,
      OTHER_BOOKMARKS_UUID,
      MOBILE_UUID,
      MENU_UUID,
      ACCOUNT_BOOKMARKS_BAR_UUID,
      ACCOUNT_OTHER_BOOKMARKS_UUID,
      ACCOUNT_MOBILE_UUID,
    ]);
    return this.getVisibleTree().every((e) => PROTECTED.has(e.child));
  }

  // ── GC snapshot (Phase 4) ────────────────────────────────────────────────

  exportSnapshot(): SnapshotData {
    const latestNodeT = new Map<string, Timestamp>(this.baselineNodeT);
    // state.log is descending (head = newest): first hit per child is its max t.
    const seenInLog = new Set<string>();
    for (const lm of this.state.log) {
      if (seenInLog.has(lm.c)) continue;
      seenInLog.add(lm.c);
      const prev = latestNodeT.get(lm.c);
      if (!prev || cmpTimestamp(lm.t, prev) > 0) {
        latestNodeT.set(lm.c, lm.t);
      }
    }

    const nodes: Record<string, { parent: string; meta: Metadata; t?: Timestamp }> = {};
    for (const [child, { parent, meta }] of this.state.tree) {
      const nt = latestNodeT.get(child);
      nodes[child] = nt ? { parent, meta, t: nt } : { parent, meta };
    }
    let w: Timestamp | null = this.gcWatermark;
    for (const lm of this.state.log) {
      if (!w || cmpTimestamp(lm.t, w) > 0) w = lm.t;
    }
    return { w, nodes };
  }

  applySnapshot(snap: SnapshotData): void {
    const tree = new Map<string, { parent: string; meta: Metadata }>();
    const nodeT = new Map<string, Timestamp>();
    for (const [child, v] of Object.entries(snap?.nodes ?? {})) {
      tree.set(child, { parent: v.parent, meta: v.meta ?? {} });
      if (v.t) nodeT.set(child, v.t);
    }
    this.state = { log: [], tree };
    this.baselineNodeT = nodeT;
    this.gcWatermark = snap?.w ?? null;
    this.counter = Math.max(this.counter, (snap?.w?.counter ?? 0) + 1);
    this.ensureRoots();
    this.bumpVersion();
  }
}

/** Snapshot payload (see Replica.exportSnapshot / applySnapshot). */
export interface SnapshotData {
  w: Timestamp | null;
  nodes: Record<string, { parent: string; meta: Metadata; t?: Timestamp }>;
}

export { ROOT_NODE_ID, TRASH_NODE_ID };
