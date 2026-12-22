import type { CrdtState, LogMove, Metadata, MoveOp, Timestamp } from './types.js';
import { cmpTimestamp } from './timestamp.js';
import { ancestor, get_parent } from './tree.js';

/**
 * Pure functions implementing the Move-CRDT core (§3.3-3.4, Fig.4 lines 22-46).
 *
 * Conventions:
 *  - The tree Map is treated as immutable across exported calls: each function
 *    returns a NEW Map without mutating the caller's `state.tree` or `state.log`.
 *  - Inside `apply_op`, out-of-order undo/apply/redo mutates a single freshly
 *    cloned working Map iteratively instead of recursing + cloning per step,
 *    keeping stack usage O(1) and memory O(N) even on 10k+ bookmark trees.
 *  - log is ordered by timestamp DESCENDING (head = newest).
 */

/** Result of do_op: the LogMove to append, and the (possibly unchanged) tree. */
export interface DoOpResult {
  logMove: LogMove;
  tree: CrdtState['tree'];
}

/** Mutate `workTree` in place for a single MoveOp and return its LogMove. */
function applyInPlace(
  op: MoveOp,
  workTree: Map<string, { parent: string; meta: Metadata }>,
): LogMove {
  const oldParent = get_parent(workTree, op.c);
  const wouldCycle = ancestor(workTree, op.c, op.p) || op.c === op.p;
  if (!wouldCycle) {
    workTree.delete(op.c);
    workTree.set(op.c, { parent: op.p, meta: op.m });
  }
  return {
    t: op.t,
    oldParent,
    newParent: op.p,
    m: op.m,
    c: op.c,
  };
}

/** Mutate `workTree` in place to revert a previously applied LogMove. */
function undoInPlace(
  logMove: LogMove,
  workTree: Map<string, { parent: string; meta: Metadata }>,
): void {
  workTree.delete(logMove.c);
  if (logMove.oldParent !== null) {
    workTree.set(logMove.c, {
      parent: logMove.oldParent.p,
      meta: logMove.oldParent.m,
    });
  }
}

/**
 * do_op (Fig.4 lines 26-29): actually apply one Move to a tree projection.
 */
export function do_op(op: MoveOp, tree: CrdtState['tree']): DoOpResult {
  const oldParent = get_parent(tree, op.c);

  // §3.3, Fig.4 line 28: refuse if moving c under its own descendant
  // (would create a cycle) or moving c onto itself.
  const wouldCycle = ancestor(tree, op.c, op.p) || op.c === op.p;

  if (wouldCycle) {
    const logMove: LogMove = {
      t: op.t,
      oldParent,
      newParent: op.p,
      m: op.m,
      c: op.c,
    };
    return { logMove, tree };
  }

  const newTree = new Map(tree);
  newTree.delete(op.c);
  newTree.set(op.c, { parent: op.p, meta: op.m });

  const logMove: LogMove = {
    t: op.t,
    oldParent,
    newParent: op.p,
    m: op.m,
    c: op.c,
  };
  return { logMove, tree: newTree };
}

/**
 * undo_op (Fig.4 lines 31-33): revert a previously applied LogMove.
 */
export function undo_op(logMove: LogMove, tree: CrdtState['tree']): CrdtState['tree'] {
  const newTree = new Map(tree);
  undoInPlace(logMove, newTree);
  return newTree;
}

/**
 * redo_op (Fig.4 lines 35-36): re-apply a LogMove after an undo.
 */
export function redo_op(logMove: LogMove, state: CrdtState): CrdtState {
  const op: MoveOp = {
    t: logMove.t,
    p: logMove.newParent,
    m: logMove.m,
    c: logMove.c,
  };
  const { logMove: newLogMove, tree: newTree } = do_op(op, state.tree);
  return { log: [newLogMove, ...state.log], tree: newTree };
}

/**
 * apply_op (Fig.4 lines 38-46): handles out-of-order arrival iteratively.
 *
 * Fast path (op >= head): single `do_op` + prepend.
 * Out-of-order path (op < head): binary-search insertion slot `k`, clone
 * `state.tree` ONCE, undo `log[0..k-1]` in place, apply `op` in place, and
 * redo `log[k-1..0]` in place into a single pre-sized log array.
 * Avoids recursive call-stack overflow and O(K * N) heap churn (2GB V8 OOM).
 */
export function apply_op(op: MoveOp, state: CrdtState): CrdtState {
  const len = state.log.length;
  if (len === 0) {
    const { logMove, tree } = do_op(op, state.tree);
    return { log: [logMove], tree };
  }

  const head = state.log[0];
  if (cmpTimestamp(op.t, head.t) >= 0) {
    const { logMove, tree } = do_op(op, state.tree);
    return { log: [logMove, ...state.log], tree };
  }

  // Binary search smallest k in [1..len] such that k === len || op.t >= log[k].t
  let lo = 1;
  let hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cmpTimestamp(op.t, state.log[mid].t) < 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const k = lo;

  const workTree = new Map(state.tree);
  for (let i = 0; i < k; i++) {
    undoInPlace(state.log[i], workTree);
  }

  const opMove = applyInPlace(op, workTree);
  const redone: LogMove[] = [];
  for (let i = k - 1; i >= 0; i--) {
    const lm = state.log[i];
    redone.push(applyInPlace({ t: lm.t, p: lm.newParent, m: lm.m, c: lm.c }, workTree));
  }
  redone.reverse();

  return { log: [...redone, opMove, ...state.log.slice(k)], tree: workTree };
}

/** Build an empty CRDT state. */
export function emptyState(): CrdtState {
  return { log: [], tree: new Map() };
}

/** Helper: reconstruct a MoveOp from a LogMove (for export / testing). */
export function logMoveToOp(lm: LogMove): MoveOp {
  return { t: lm.t, p: lm.newParent, m: lm.m, c: lm.c };
}

/** Re-export for callers that need the Timestamp type from this module. */
export type { CrdtState, LogMove, Metadata, MoveOp, Timestamp };
