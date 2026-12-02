import type { BbPluginApi } from "@get-bb/plugin-sdk";

export interface ThreadReloadRow {
  readonly threadId: string;
  readonly epoch: number;
  readonly dirtyReason: string | null;
  readonly dirtyAt: number | null;
  readonly lastReloadedAt: number | null;
  readonly consumedEpoch: number;
}

type DbHandle = ReturnType<BbPluginApi["storage"]["database"]>;

interface RawReloadRow {
  thread_id: string;
  epoch: number;
  dirty_reason: string | null;
  dirty_at: number | null;
  last_reloaded_at: number | null;
  consumed_epoch: number;
}

function mapRow(raw: RawReloadRow): ThreadReloadRow {
  return {
    threadId: raw.thread_id,
    epoch: raw.epoch,
    dirtyReason: raw.dirty_reason,
    dirtyAt: raw.dirty_at,
    lastReloadedAt: raw.last_reloaded_at,
    consumedEpoch: raw.consumed_epoch,
  };
}

export class ThreadReloadStore {
  private readonly db: DbHandle;
  private readonly servedEpoch = new Map<string, number>();

  constructor(bb: BbPluginApi) {
    this.db = bb.storage.database();
    bb.storage.migrate(this.db, [
      `CREATE TABLE IF NOT EXISTS thread_reload_state (
        thread_id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL DEFAULT 0,
        dirty_reason TEXT,
        dirty_at INTEGER,
        last_reloaded_at INTEGER,
        consumed_epoch INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE INDEX IF NOT EXISTS idx_thread_reload_dirty
       ON thread_reload_state (dirty_at)
       WHERE dirty_at IS NOT NULL`,
    ]);
  }

  get(threadId: string): ThreadReloadRow | null {
    const row = this.db
      .prepare(
        `SELECT thread_id, epoch, dirty_reason, dirty_at, last_reloaded_at, consumed_epoch
         FROM thread_reload_state WHERE thread_id = ?`,
      )
      .get(threadId) as RawReloadRow | undefined;
    return row ? mapRow(row) : null;
  }

  getMany(threadIds: readonly string[]): Map<string, ThreadReloadRow> {
    const out = new Map<string, ThreadReloadRow>();
    if (threadIds.length === 0) return out;
    const placeholders = threadIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT thread_id, epoch, dirty_reason, dirty_at, last_reloaded_at, consumed_epoch
         FROM thread_reload_state
         WHERE thread_id IN (${placeholders})`,
      )
      .all(...threadIds) as RawReloadRow[];
    for (const row of rows) {
      out.set(row.thread_id, mapRow(row));
    }
    return out;
  }

  listDirty(): ThreadReloadRow[] {
    const rows = this.db
      .prepare(
        `SELECT thread_id, epoch, dirty_reason, dirty_at, last_reloaded_at, consumed_epoch
         FROM thread_reload_state
         WHERE dirty_at IS NOT NULL
         ORDER BY dirty_at DESC`,
      )
      .all() as RawReloadRow[];
    return rows.map(mapRow);
  }

  markDirty(threadId: string, reason: string, now = Date.now()): ThreadReloadRow {
    this.db
      .prepare(
        `INSERT INTO thread_reload_state (thread_id, epoch, dirty_reason, dirty_at, last_reloaded_at, consumed_epoch)
         VALUES (?, 0, ?, ?, NULL, 0)
         ON CONFLICT(thread_id) DO UPDATE SET
           dirty_reason = excluded.dirty_reason,
           dirty_at = excluded.dirty_at`,
      )
      .run(threadId, reason, now);
    return this.get(threadId)!;
  }

  incrementEpoch(threadId: string, now = Date.now()): ThreadReloadRow {
    this.db
      .prepare(
        `INSERT INTO thread_reload_state (thread_id, epoch, dirty_reason, dirty_at, last_reloaded_at, consumed_epoch)
         VALUES (?, 1, NULL, NULL, ?, 0)
         ON CONFLICT(thread_id) DO UPDATE SET
           epoch = thread_reload_state.epoch + 1,
           dirty_reason = NULL,
           dirty_at = NULL,
           last_reloaded_at = excluded.last_reloaded_at`,
      )
      .run(threadId, now);
    return this.get(threadId)!;
  }

  markEnvServed(threadId: string, epoch: number): void {
    this.servedEpoch.set(threadId, epoch);
  }

  /**
   * Called on `thread.active` / `thread.idle` to record that an incremented
   * epoch was actually picked up by a turn, clearing any residual dirty marker
   * left prior to that reload without erasing a newer toggle's dirty marker.
   */
  markTurnObserved(threadId: string): boolean {
    const row = this.get(threadId);
    if (!row) return false;
    const served = this.servedEpoch.get(threadId);
    if (served === undefined && row.epoch <= row.consumedEpoch) {
      return false;
    }
    const targetConsumed = Math.max(row.consumedEpoch, served ?? row.epoch);
    if (targetConsumed <= row.consumedEpoch && row.dirtyAt === null) {
      return false;
    }
    if (targetConsumed > row.consumedEpoch) {
      this.db
        .prepare(
          `UPDATE thread_reload_state
           SET consumed_epoch = ?
           WHERE thread_id = ?`,
        )
        .run(targetConsumed, threadId);
      return true;
    }
    return false;
  }

  delete(threadId: string): void {
    this.servedEpoch.delete(threadId);
    this.db
      .prepare(`DELETE FROM thread_reload_state WHERE thread_id = ?`)
      .run(threadId);
  }

  clearServedMemory(): void {
    this.servedEpoch.clear();
  }
}
