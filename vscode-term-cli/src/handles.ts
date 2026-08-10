/**
 * Stable `kind:N` handle refs, matching cmux `Wire/ControlHandleRegistry.swift`.
 *
 * The cmux CLI accepts a UUID, a ref like `workspace:2`, or a list index
 * anywhere it takes a handle, and resolves refs/indexes by listing. So every
 * object we report needs both a UUID-shaped id and a ref, and ordinals must
 * never be reused once handed out.
 */

import { randomUUID } from 'node:crypto';

export type HandleKind = 'window' | 'workspace' | 'pane' | 'surface';

const HANDLE_KINDS: readonly HandleKind[] = ['window', 'workspace', 'pane', 'surface'];

export interface ResolvedHandle {
  readonly kind: HandleKind;
  readonly id: string;
}

export class HandleRegistry {
  private readonly nextOrdinal = new Map<HandleKind, number>(
    HANDLE_KINDS.map((kind) => [kind, 1])
  );
  private readonly refById = new Map<string, string>();
  private readonly handleByRef = new Map<string, ResolvedHandle>();
  private readonly handleById = new Map<string, ResolvedHandle>();

  /** Returns the ref for an object, minting `kind:ordinal` on first sight. */
  ensureRef(kind: HandleKind, id: string | undefined): string | null {
    if (id === undefined) {
      return null;
    }
    const key = `${kind}|${id}`;
    const existing = this.refById.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const ordinal = this.nextOrdinal.get(kind) ?? 1;
    const ref = `${kind}:${ordinal}`;
    this.nextOrdinal.set(kind, ordinal + 1);
    this.refById.set(key, ref);
    this.handleByRef.set(ref, { kind, id });
    this.handleById.set(id, { kind, id });
    return ref;
  }

  /** Forgets an object's ref. Ordinals are never reused, as in cmux. */
  forget(kind: HandleKind, id: string): void {
    const key = `${kind}|${id}`;
    const ref = this.refById.get(key);
    if (ref !== undefined) {
      this.handleByRef.delete(ref);
    }
    this.refById.delete(key);
    this.handleById.delete(id);
  }

  /**
   * Resolves a handle the CLI may pass: a minted ref (`surface:3`), a `tab:N`
   * alias for a surface ref, or a raw id we previously handed out.
   */
  resolve(handle: string | undefined): ResolvedHandle | undefined {
    if (handle === undefined) {
      return undefined;
    }
    const trimmed = handle.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    const direct = this.handleByRef.get(trimmed);
    if (direct !== undefined) {
      return direct;
    }
    const lowered = trimmed.toLowerCase();
    if (lowered.startsWith('tab:')) {
      const aliased = this.handleByRef.get(`surface:${lowered.slice('tab:'.length)}`);
      if (aliased !== undefined) {
        return aliased;
      }
    }
    return this.handleById.get(trimmed);
  }
}

/** A fresh UUID; ids we report have to satisfy the CLI's `isUUID` check. */
export function newId(): string {
  return randomUUID();
}
