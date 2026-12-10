import { and, asc, eq } from "drizzle-orm";
import type { Database } from "@rusttools/db";
import { rustEntities, switchScheduledJobs } from "@rusttools/db";
import type { RustPlusManager } from "@rusttools/rustplus-client";
import { generateId } from "./ids.js";
import { getSwitchState } from "./vending.js";

/**
 * Timed switch reverts.
 *
 * A row in switch_scheduled_jobs is the source of truth. It is deleted only
 * after the revert was sent, when the entity is gone, or when the job is
 * cancelled. A failed send keeps the row: while the server is still live it is
 * retried a few times, otherwise the next connection restore picks it up.
 * Every execution goes through runSwitchRevertJob, which re-reads the row, so
 * a timer, a retry and a restore can never send the same revert twice and a
 * cancelled job cannot be resurrected.
 */

/** Retry delays while the target server stays live. After these the row waits for a restore. */
const RETRY_DELAYS_MS = [5_000, 15_000, 45_000];
/** setTimeout overflows (and fires immediately) beyond this. */
const MAX_TIMER_MS = 2 ** 31 - 1;

interface RunEntry {
  controller: AbortController;
  /** Known once the job row is loaded. */
  serverId: string | null;
}

const inflight = new Map<string, Promise<void>>();
const runs = new Map<string, RunEntry>();
const failures = new Map<string, number>();
/** Job ids being cancelled: no execution may start until their rows are gone. */
const cancelling = new Set<string>();
const restoreRuns = new Map<string, { again: boolean; promise: Promise<void> }>();
const restoreHolds = new Map<string, number>();

function switchRevertJobId(jobId: string): string {
  return `switch-revert-${jobId}`;
}

/** True when a revert for this server may be sent right now. */
function canSend(rustPlus: RustPlusManager, serverId: string): boolean {
  if ((restoreHolds.get(serverId) ?? 0) > 0) return false;
  const status = rustPlus.getStatus();
  return status.connected && status.activeServerId === serverId;
}

/**
 * Block reverts for a server until the returned release runs. Bootstrap holds
 * it from before connecting until the wipe check finished: `connectionRestored`
 * fires inside connect, before the server is active and before a wipe could
 * have deleted these jobs. In-flight attempts for the server are aborted; their
 * rows stay and the explicit restore after the hold re-runs them.
 */
export function holdSwitchRestore(serverId: string): () => void {
  restoreHolds.set(serverId, (restoreHolds.get(serverId) ?? 0) + 1);
  for (const entry of runs.values()) {
    if (entry.serverId === serverId) entry.controller.abort(new Error("Switch restore held"));
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (restoreHolds.get(serverId) ?? 1) - 1;
    if (left > 0) restoreHolds.set(serverId, left);
    else restoreHolds.delete(serverId);
  };
}

function armRevertTimer(
  db: Database,
  rustPlus: RustPlusManager,
  jobId: string,
  runAtMs: number,
): void {
  rustPlus.jobScheduler.scheduleOnce({
    id: switchRevertJobId(jobId),
    runAt: Math.min(runAtMs, Date.now() + MAX_TIMER_MS),
    run: () => runSwitchRevertJob(db, rustPlus, jobId),
  });
}

function scheduleRetry(
  db: Database,
  rustPlus: RustPlusManager,
  jobId: string,
  serverId: string,
  err: unknown,
): void {
  const count = failures.get(jobId) ?? 0;
  const delay = RETRY_DELAYS_MS[count];
  console.warn(
    `[SwitchScheduler] Revert ${jobId} failed (attempt ${count + 1}):`,
    err instanceof Error ? err.message : err,
  );
  if (delay === undefined || !canSend(rustPlus, serverId)) {
    // Cap reached or server gone: keep the row; the next restore starts afresh.
    failures.delete(jobId);
    return;
  }
  failures.set(jobId, count + 1);
  armRevertTimer(db, rustPlus, jobId, Date.now() + delay);
}

async function attemptSwitchRevert(
  db: Database,
  rustPlus: RustPlusManager,
  jobId: string,
  entry: RunEntry,
): Promise<void> {
  const { signal } = entry.controller;
  // Any pending retry/restore timer for this job is redundant now.
  rustPlus.jobScheduler.cancelDelayed(switchRevertJobId(jobId));

  const [job] = await db
    .select()
    .from(switchScheduledJobs)
    .where(eq(switchScheduledJobs.id, jobId))
    .limit(1);
  if (!job) {
    failures.delete(jobId);
    return;
  }
  entry.serverId = job.serverId;

  if (job.runAt.getTime() > Date.now()) {
    // Timer was clamped or fired early.
    armRevertTimer(db, rustPlus, jobId, job.runAt.getTime());
    return;
  }

  const [entity] = await db
    .select({ entityId: rustEntities.entityId, serverId: rustEntities.serverId })
    .from(rustEntities)
    .where(eq(rustEntities.id, job.entityId))
    .limit(1);
  if (!entity || entity.serverId !== job.serverId) {
    failures.delete(jobId);
    await db.delete(switchScheduledJobs).where(eq(switchScheduledJobs.id, jobId));
    return;
  }

  // Not live (offline, another server active, or bootstrap still checking for a
  // wipe): keep the row; connectionRestored / activation restores it.
  if (signal.aborted || !canSend(rustPlus, job.serverId)) return;

  try {
    await rustPlus.toggleSwitch(entity.entityId, job.revertValue, {
      serverId: job.serverId,
      signal,
    });
  } catch (err) {
    if (signal.aborted) return;
    scheduleRetry(db, rustPlus, jobId, job.serverId, err);
    return;
  }

  failures.delete(jobId);
  await db.delete(switchScheduledJobs).where(eq(switchScheduledJobs.id, jobId));
}

/** The only executor: timers, retries and restores all land here. */
function runSwitchRevertJob(
  db: Database,
  rustPlus: RustPlusManager,
  jobId: string,
): Promise<void> {
  if (cancelling.has(jobId)) return Promise.resolve();

  const existing = inflight.get(jobId);
  if (existing) {
    if (!runs.get(jobId)?.controller.signal.aborted) return existing;
    // An aborted attempt must not swallow this request.
    return existing.then(() => runSwitchRevertJob(db, rustPlus, jobId));
  }

  const entry: RunEntry = { controller: new AbortController(), serverId: null };
  runs.set(jobId, entry);
  const run: Promise<void> = attemptSwitchRevert(db, rustPlus, jobId, entry)
    .catch((err) => {
      console.error(`[SwitchScheduler] Revert ${jobId} errored:`, err);
    })
    .finally(() => {
      if (inflight.get(jobId) === run) inflight.delete(jobId);
      if (runs.get(jobId) === entry) runs.delete(jobId);
    });
  inflight.set(jobId, run);
  return run;
}

export async function cancelSwitchRevertJobs(
  db: Database,
  rustPlus: RustPlusManager,
  filter: { serverId?: string; entityDbId?: string },
): Promise<number> {
  const conditions = [];
  if (filter.entityDbId) conditions.push(eq(switchScheduledJobs.entityId, filter.entityDbId));
  if (filter.serverId) conditions.push(eq(switchScheduledJobs.serverId, filter.serverId));
  if (conditions.length === 0) return 0;

  const jobs = await db
    .select({ id: switchScheduledJobs.id })
    .from(switchScheduledJobs)
    .where(conditions.length === 1 ? conditions[0]! : and(...conditions));

  // Stop everything synchronously first so nothing can start or retry while the
  // rows are being deleted.
  for (const job of jobs) {
    cancelling.add(job.id);
    runs.get(job.id)?.controller.abort(new Error("Switch revert cancelled"));
    rustPlus.jobScheduler.cancelDelayed(switchRevertJobId(job.id));
    failures.delete(job.id);
  }
  try {
    for (const job of jobs) {
      await db.delete(switchScheduledJobs).where(eq(switchScheduledJobs.id, job.id));
    }
  } finally {
    for (const job of jobs) cancelling.delete(job.id);
  }

  return jobs.length;
}

export async function scheduleSwitchRevert(
  db: Database,
  rustPlus: RustPlusManager,
  opts: {
    serverId: string;
    entityDbId: string;
    rustEntityId: number;
    revertValue: boolean;
    delaySeconds: number;
  },
): Promise<void> {
  const runAt = new Date(Date.now() + opts.delaySeconds * 1000);
  const jobId = generateId();

  await db.insert(switchScheduledJobs).values({
    id: jobId,
    serverId: opts.serverId,
    entityId: opts.entityDbId,
    revertValue: opts.revertValue,
    runAt,
    createdAt: new Date(),
  });

  armRevertTimer(db, rustPlus, jobId, runAt.getTime());
}

async function restoreOnce(
  db: Database,
  rustPlus: RustPlusManager,
  serverId: string,
): Promise<void> {
  // One ordered query: arm the future jobs first (cheap), then send overdue
  // ones oldest-first.
  const rows = await db
    .select()
    .from(switchScheduledJobs)
    .where(eq(switchScheduledJobs.serverId, serverId))
    .orderBy(asc(switchScheduledJobs.runAt));

  const now = Date.now();
  const overdue: string[] = [];
  for (const row of rows) {
    if (cancelling.has(row.id)) continue;
    if (row.runAt.getTime() > now) {
      armRevertTimer(db, rustPlus, row.id, row.runAt.getTime());
    } else {
      overdue.push(row.id);
    }
  }

  for (const jobId of overdue) {
    if (!canSend(rustPlus, serverId)) return;
    failures.delete(jobId);
    await runSwitchRevertJob(db, rustPlus, jobId);
  }
}

/**
 * Arm future reverts and send overdue ones for a server. Only sends while the
 * server is the live active connection and no bootstrap hold is in place, so
 * calling it early is safe: overdue rows just stay for the next call.
 * Concurrent calls for a server coalesce into at most one follow-up pass.
 */
export function restorePendingSwitchJobs(
  db: Database,
  rustPlus: RustPlusManager,
  serverId: string,
): Promise<void> {
  const existing = restoreRuns.get(serverId);
  if (existing) {
    existing.again = true;
    return existing.promise;
  }

  const state: { again: boolean; promise: Promise<void> } = {
    again: false,
    promise: Promise.resolve(),
  };
  state.promise = (async () => {
    try {
      do {
        state.again = false;
        await restoreOnce(db, rustPlus, serverId);
      } while (state.again);
    } finally {
      restoreRuns.delete(serverId);
    }
  })();
  restoreRuns.set(serverId, state);
  return state.promise;
}

export async function readSwitchStatusLabel(
  rustPlus: RustPlusManager,
  entityId: number,
): Promise<string> {
  const state = await getSwitchState(rustPlus, entityId);
  if (state === null) return "unknown";
  return state ? "on" : "off";
}
