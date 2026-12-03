// Lightweight file-backed live trace store shared between the server plugin
// (`src/index.ts`) and TUI plugin (`src/tui.tsx`).
//
// Needed because OpenCode 2.x Code Mode (`execute`) replaces child tools'
// `context.progress` with a no-op (`() => Effect.void`), so nested `agy` calls
// inside `execute` cannot stream progress through `part.state.metadata`.

import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface AgyTraceToolCall {
  readonly id: string;
  readonly title: string;
  readonly kind?: string;
  readonly status?: string;
  readonly detail?: string;
}

export interface AgyTracePlanEntry {
  readonly content: string;
  readonly status?: string;
  readonly priority?: string;
}

export type AgyTraceStatus =
  | "streaming"
  | "running"
  | "completed"
  | "error"
  | "cancelled";

export type AgyCancelSource = "opencode" | "job_tool" | "tui" | "steer";

export interface AgyTraceRun {
  readonly id: string;
  readonly status: AgyTraceStatus;
  readonly background?: boolean;
  readonly queued?: boolean;
  readonly cancelSource?: AgyCancelSource | string;
  readonly prompt: string;
  readonly agySessionId?: string;
  readonly model?: string;
  readonly cwd?: string;
  readonly startedAt: number;
  readonly completedAt?: number;
  readonly updatedAt: number;
  readonly currentActivity?: string;
  readonly toolCallCount: number;
  readonly toolCalls: readonly AgyTraceToolCall[];
  readonly plan: readonly AgyTracePlanEntry[];
  readonly latestThought?: string;
  readonly latestText?: string;
  readonly charsReceived: number;
  readonly errorMessage?: string;
}

export type AgyRunControlAction = "cancel" | "background";

export interface AgyRunControlRequest {
  readonly id: string;
  readonly runId: string;
  readonly action: AgyRunControlAction;
  readonly requestedAt: number;
}

const MAX_RUNS_PER_SESSION = 100;
let tmpSeq = 0;

export function trimSessionTraces(
  runs: readonly AgyTraceRun[],
  maxRuns: number = MAX_RUNS_PER_SESSION,
): AgyTraceRun[] {
  if (runs.length <= maxRuns) return [...runs];
  const active: AgyTraceRun[] = [];
  const settled: AgyTraceRun[] = [];
  for (const run of runs) {
    if (run.status === "running" || run.status === "streaming") {
      active.push(run);
    } else {
      settled.push(run);
    }
  }
  if (active.length >= maxRuns) {
    return active.slice(-maxRuns);
  }
  const keepSettledCount = maxRuns - active.length;
  const activeSessionIds = new Set(
    active.map((r) => r.agySessionId).filter((s): s is string => Boolean(s)),
  );
  settled.sort((a, b) => {
    const aPinned =
      a.agySessionId && activeSessionIds.has(a.agySessionId) ? 1 : 0;
    const bPinned =
      b.agySessionId && activeSessionIds.has(b.agySessionId) ? 1 : 0;
    if (aPinned !== bPinned) return aPinned - bPinned;
    const aTime = a.completedAt ?? a.updatedAt ?? a.startedAt;
    const bTime = b.completedAt ?? b.updatedAt ?? b.startedAt;
    return aTime - bTime;
  });
  const keptSettledIds = new Set(
    settled.slice(-keepSettledCount).map((r) => r.id),
  );
  return runs.filter(
    (r) =>
      r.status === "running" ||
      r.status === "streaming" ||
      keptSettledIds.has(r.id),
  );
}

export function defaultTraceDir(): string {
  return path.join(tmpdir(), "opencode-agy-acp-traces");
}

function sanitizeSessionId(sessionID: string): string {
  const clean = sessionID.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128);
  return clean || "default";
}

export function traceFilePath(
  sessionID: string,
  dir: string = defaultTraceDir(),
): string {
  return path.join(dir, `${sanitizeSessionId(sessionID)}.json`);
}

export function controlFilePath(
  sessionID: string,
  dir: string = defaultTraceDir(),
): string {
  return path.join(dir, `${sanitizeSessionId(sessionID)}.ctl.json`);
}

export function writeSessionTraces(
  sessionID: string,
  runs: readonly AgyTraceRun[],
  dir: string = defaultTraceDir(),
): void {
  try {
    mkdirSync(dir, { recursive: true });
    const file = traceFilePath(sessionID, dir);
    const trimmed = trimSessionTraces(runs, MAX_RUNS_PER_SESSION);
    const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, runs: trimmed }), "utf8");
    renameSync(tmp, file);
  } catch {
    // Tracing must never break tool execution.
  }
}

export function getSessionTraceMtime(
  sessionID: string,
  dir: string = defaultTraceDir(),
): number {
  try {
    return statSync(traceFilePath(sessionID, dir)).mtimeMs;
  } catch {
    return 0;
  }
}

export function readSessionTraces(
  sessionID: string,
  dir: string = defaultTraceDir(),
): AgyTraceRun[] {
  try {
    const raw = readFileSync(traceFilePath(sessionID, dir), "utf8");
    const parsed = JSON.parse(raw) as { runs?: unknown };
    if (!Array.isArray(parsed?.runs)) return [];
    return parsed.runs as AgyTraceRun[];
  } catch {
    return [];
  }
}

export function getSessionControlMtime(
  sessionID: string,
  dir: string = defaultTraceDir(),
): number {
  try {
    return statSync(controlFilePath(sessionID, dir)).mtimeMs;
  } catch {
    return 0;
  }
}

export function requestRunControls(
  sessionID: string,
  runIds: readonly string[],
  action: AgyRunControlAction,
  dir: string = defaultTraceDir(),
): void {
  const uniqueIds = Array.from(
    new Set(runIds.map((id) => id.trim()).filter(Boolean)),
  );
  if (!sessionID || uniqueIds.length === 0) return;
  try {
    mkdirSync(dir, { recursive: true });
    const file = controlFilePath(sessionID, dir);
    const now = Date.now();
    let existing: AgyRunControlRequest[] = [];
    try {
      const raw = readFileSync(file, "utf8");
      const parsed = JSON.parse(raw) as { requests?: unknown };
      if (Array.isArray(parsed?.requests)) {
        existing = (parsed.requests as AgyRunControlRequest[]).filter(
          (req) =>
            req &&
            typeof req.runId === "string" &&
            (req.action === "cancel" || req.action === "background") &&
            typeof req.requestedAt === "number" &&
            now - req.requestedAt < 30_000,
        );
      }
    } catch {
      // No existing control file yet.
    }
    for (const runId of uniqueIds) {
      existing.push({
        id: `${process.pid}-${now}-${++tmpSeq}`,
        runId,
        action,
        requestedAt: now,
      });
    }
    const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, requests: existing }), "utf8");
    renameSync(tmp, file);
  } catch {
    // Control signaling is best-effort and must never crash the TUI.
  }
}

export function requestRunControl(
  sessionID: string,
  runId: string,
  action: AgyRunControlAction,
  dir: string = defaultTraceDir(),
): void {
  requestRunControls(sessionID, [runId], action, dir);
}

export function consumeSessionControlRequests(
  sessionID: string,
  shouldClaim: (req: AgyRunControlRequest) => boolean,
  dir: string = defaultTraceDir(),
): { readonly claimed: AgyRunControlRequest[]; readonly remainingMtime: number } {
  if (!sessionID) return { claimed: [], remainingMtime: 0 };
  const file = controlFilePath(sessionID, dir);
  const claim = `${file}.${process.pid}.${++tmpSeq}.claim`;
  try {
    renameSync(file, claim);
  } catch {
    return { claimed: [], remainingMtime: 0 };
  }

  let valid: AgyRunControlRequest[] = [];
  const now = Date.now();
  try {
    const raw = readFileSync(claim, "utf8");
    const parsed = JSON.parse(raw) as { requests?: unknown };
    if (Array.isArray(parsed?.requests)) {
      valid = (parsed.requests as AgyRunControlRequest[]).filter(
        (req) =>
          req &&
          typeof req.runId === "string" &&
          (req.action === "cancel" || req.action === "background") &&
          (typeof req.requestedAt !== "number" || now - req.requestedAt < 30_000),
      );
    }
  } catch {
    valid = [];
  } finally {
    try {
      rmSync(claim, { force: true });
    } catch {
      // ignore
    }
  }

  const claimed: AgyRunControlRequest[] = [];
  const unclaimed: AgyRunControlRequest[] = [];
  for (const req of valid) {
    if (shouldClaim(req)) {
      claimed.push(req);
    } else {
      unclaimed.push(req);
    }
  }

  if (unclaimed.length > 0) {
    try {
      let concurrent: AgyRunControlRequest[] = [];
      try {
        const raw = readFileSync(file, "utf8");
        const parsed = JSON.parse(raw) as { requests?: unknown };
        if (Array.isArray(parsed?.requests)) {
          concurrent = parsed.requests as AgyRunControlRequest[];
        }
      } catch {
        // No new control file written concurrently.
      }
      const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
      writeFileSync(
        tmp,
        JSON.stringify({ version: 1, requests: [...unclaimed, ...concurrent] }),
        "utf8",
      );
      renameSync(tmp, file);
    } catch {
      // ignore
    }
    return {
      claimed,
      remainingMtime: getSessionControlMtime(sessionID, dir),
    };
  }

  return { claimed, remainingMtime: getSessionControlMtime(sessionID, dir) };
}

export function takeSessionControlRequests(
  sessionID: string,
  dir: string = defaultTraceDir(),
): AgyRunControlRequest[] {
  return consumeSessionControlRequests(sessionID, () => true, dir).claimed;
}

export function matchesControlTarget(
  run: { readonly id: string; readonly agySessionId?: string },
  targetId: string,
): boolean {
  if (run.id === targetId) return true;
  if (targetId.startsWith("session:")) {
    const sid = targetId.slice("session:".length);
    return Boolean(sid && run.agySessionId === sid);
  }
  return false;
}

/**
 * Fallback cleanup for orphaned trace runs whose server worker exited (e.g.
 * across an OpenCode restart) when no live heartbeat has updated them.
 */
export function cancelUnclaimedTraceRuns(
  sessionID: string,
  targetIds: readonly string[],
  staleAfterMs: number = 3_500,
  dir: string = defaultTraceDir(),
): boolean {
  if (!sessionID || targetIds.length === 0) return false;
  const now = Date.now();
  const runs = readSessionTraces(sessionID, dir);
  if (runs.length === 0) return false;

  let changed = false;
  const updated = runs.map((run) => {
    const isRunning = run.status === "running" || run.status === "streaming";
    if (!isRunning) return run;
    if (now - run.updatedAt < staleAfterMs) return run;
    if (!targetIds.some((tid) => matchesControlTarget(run, tid))) return run;
    changed = true;
    return {
      ...run,
      status: "cancelled" as const,
      cancelSource: "tui" as const,
      completedAt: run.completedAt ?? run.updatedAt ?? now,
      updatedAt: now,
    };
  });

  if (changed) {
    writeSessionTraces(sessionID, updated, dir);
    consumeSessionControlRequests(
      sessionID,
      (req) => targetIds.includes(req.runId),
      dir,
    );
  }
  return changed;
}

export interface CollapsedTraceStep {
  readonly step: AgyTraceToolCall;
  readonly icon: string;
  readonly text: string;
  readonly isError: boolean;
  readonly count: number;
}

export function stepIcon(status: string | undefined): string {
  const st = (status ?? "").toLowerCase();
  if (st === "completed" || st === "done") return "✓";
  if (st === "failed" || st === "error" || st === "cancelled") return "✗";
  return "›";
}

export function isStepError(status: string | undefined): boolean {
  const st = (status ?? "").toLowerCase();
  return st === "failed" || st === "error" || st === "cancelled";
}

export function formatStepText(step: AgyTraceToolCall): string {
  const title = step.title.replace(/\s+/g, " ").trim();
  const detail = step.detail?.replace(/\s+/g, " ").trim();
  if (!detail || detail === title) return title;
  const prefix = detail.endsWith("…") ? detail.slice(0, -1).trim() : detail;
  if (prefix.length > 0 && title.startsWith(prefix)) return title;
  return `${title} — ${detail}`;
}

export function collapseConsecutiveSteps(
  steps: readonly AgyTraceToolCall[],
): CollapsedTraceStep[] {
  const out: CollapsedTraceStep[] = [];
  for (const step of steps) {
    const icon = stepIcon(step.status);
    const text = formatStepText(step);
    const isError = isStepError(step.status);
    const prev = out[out.length - 1];
    if (prev && prev.icon === icon && prev.text === text && prev.isError === isError) {
      out[out.length - 1] = { ...prev, count: prev.count + 1 };
    } else {
      out.push({ step, icon, text, isError, count: 1 });
    }
  }
  return out;
}

export type AgyTraceGroupKey = "running" | "interrupted" | "completed";

export interface AgySortableRun {
  readonly id: string;
  readonly status: AgyTraceStatus;
  readonly startedAt?: number;
  readonly completedAt?: number;
  readonly updatedAt?: number;
}

export interface AgyTraceGroup<T extends AgySortableRun> {
  readonly key: AgyTraceGroupKey;
  readonly label: string;
  readonly runs: T[];
}

export function traceGroupKey(status: AgyTraceStatus): AgyTraceGroupKey {
  if (status === "running" || status === "streaming") return "running";
  if (status === "cancelled" || status === "error") return "interrupted";
  return "completed";
}

export function groupAndSortRuns<T extends AgySortableRun>(
  runs: readonly T[],
): AgyTraceGroup<T>[] {
  const indexed = runs.map((run, seq) => ({ run, seq }));

  const running: Array<{ run: T; seq: number }> = [];
  const interrupted: Array<{ run: T; seq: number }> = [];
  const completed: Array<{ run: T; seq: number }> = [];

  for (const item of indexed) {
    const key = traceGroupKey(item.run.status);
    if (key === "running") running.push(item);
    else if (key === "interrupted") interrupted.push(item);
    else completed.push(item);
  }

  // Running: most recently started at top (stable while streaming; fallback seq desc).
  running.sort((a, b) => {
    const aStart = a.run.startedAt ?? 0;
    const bStart = b.run.startedAt ?? 0;
    if (bStart !== aStart) return bStart - aStart;
    return b.seq - a.seq;
  });

  // Settled (interrupted & completed): most recently completed at top.
  const compareSettled = (
    a: { run: T; seq: number },
    b: { run: T; seq: number },
  ): number => {
    const aEnd = a.run.completedAt ?? a.run.updatedAt ?? a.run.startedAt ?? 0;
    const bEnd = b.run.completedAt ?? b.run.updatedAt ?? b.run.startedAt ?? 0;
    if (bEnd !== aEnd) return bEnd - aEnd;
    const aStart = a.run.startedAt ?? 0;
    const bStart = b.run.startedAt ?? 0;
    if (bStart !== aStart) return bStart - aStart;
    return b.seq - a.seq;
  };

  interrupted.sort(compareSettled);
  completed.sort(compareSettled);

  const groups: AgyTraceGroup<T>[] = [
    { key: "running", label: "Running", runs: running.map((x) => x.run) },
    {
      key: "interrupted",
      label: "Recently interrupted",
      runs: interrupted.map((x) => x.run),
    },
    {
      key: "completed",
      label: "Recently completed",
      runs: completed.map((x) => x.run),
    },
  ];

  return groups.filter((g) => g.runs.length > 0);
}

export interface AgyMergeableRun extends AgySortableRun {
  readonly prompt: string;
}

export function mergeTraceAndMessageRuns<T extends AgyMergeableRun>(
  traceRuns: readonly AgyTraceRun[],
  messageRuns: readonly T[],
  options: {
    readonly sessionIdle?: boolean;
    readonly now?: number;
    readonly staleZombieMs?: number;
    readonly fromTraceRun: (
      run: AgyTraceRun,
      effectiveStatus: AgyTraceStatus,
    ) => T;
  },
): T[] {
  const sessionIdle = options.sessionIdle ?? false;
  const now = options.now ?? Date.now();
  const staleZombieMs = options.staleZombieMs ?? 15_000;

  const traceById = new Map<string, T>();
  const tracePrompts = new Set<string>();

  const MAX_MESSAGE_RUN_AGE_MS = 4 * 60 * 60 * 1000;

  for (const run of traceRuns) {
    const isRunning = run.status === "running" || run.status === "streaming";
    // Every live server run (foreground or background) refreshes `updatedAt` via
    // a 2.5s heartbeat regardless of whether the parent OpenCode session is idle
    // or busy. Any running trace entry with no heartbeat past `staleZombieMs` is
    // an orphaned run from a prior server process / crash.
    const isStaleZombie = isRunning && now - run.updatedAt > staleZombieMs;
    const effectiveStatus: AgyTraceStatus = isStaleZombie ? "error" : run.status;
    const normalizedRun: AgyTraceRun = isStaleZombie
      ? {
          ...run,
          status: "error",
          completedAt: run.completedAt ?? run.updatedAt,
          errorMessage:
            run.errorMessage ??
            "Interrupted (OpenCode restarted or worker exited before completion).",
        }
      : run;
    traceById.set(run.id, options.fromTraceRun(normalizedRun, effectiveStatus));
    if (run.prompt) tracePrompts.add(run.prompt);
  }

  const out: T[] = [];
  const emittedIds = new Set<string>();

  for (const msgRun of messageRuns) {
    if (emittedIds.has(msgRun.id)) continue;
    const traced = traceById.get(msgRun.id);
    if (traced) {
      out.push(traced);
      emittedIds.add(msgRun.id);
      continue;
    }
    if (
      msgRun.id.includes(":agy:") &&
      msgRun.prompt &&
      tracePrompts.has(msgRun.prompt)
    ) {
      continue;
    }
    const msgIsRunning =
      msgRun.status === "running" || msgRun.status === "streaming";
    const msgIsStale =
      msgIsRunning &&
      (sessionIdle ||
        (msgRun.startedAt !== undefined &&
          now - msgRun.startedAt > MAX_MESSAGE_RUN_AGE_MS));
    out.push(
      msgIsStale
        ? {
            ...msgRun,
            status: "error" as const,
            completedAt:
              msgRun.completedAt ?? msgRun.updatedAt ?? msgRun.startedAt,
          }
        : msgRun,
    );
    emittedIds.add(msgRun.id);
  }

  for (const [id, traced] of traceById.entries()) {
    if (emittedIds.has(id)) continue;
    out.push(traced);
    emittedIds.add(id);
  }

  return out;
}

export interface AgyConsolidatableRun {
  readonly id: string;
  readonly status: AgyTraceStatus;
  readonly background?: boolean;
  readonly queued?: boolean;
  readonly cancelSource?: string;
  readonly prompt: string;
  readonly agySessionId?: string;
  readonly model?: string;
  readonly startedAt?: number;
  readonly completedAt?: number;
  readonly updatedAt?: number;
  readonly currentActivity?: string;
  readonly toolCallCount: number;
  readonly toolCalls: readonly AgyTraceToolCall[];
  readonly plan: readonly AgyTracePlanEntry[];
  readonly latestThought?: string;
  readonly latestText?: string;
  readonly charsReceived: number;
  readonly errorMessage?: string;
}

export interface AgyConsolidatedSession<
  T extends AgyConsolidatableRun = AgyConsolidatableRun,
> extends AgyConsolidatableRun {
  readonly turns: readonly T[];
  readonly controlTargetIds: readonly string[];
}

export function computeTurnsDurationMs(
  turns: readonly {
    readonly status: AgyTraceStatus;
    readonly queued?: boolean;
    readonly startedAt?: number;
    readonly completedAt?: number;
    readonly updatedAt?: number;
  }[],
  nowMs: number,
): number | undefined {
  const intervals: Array<[number, number]> = [];
  for (const turn of turns) {
    if (turn.startedAt === undefined) continue;
    const isRunning = turn.status === "running" || turn.status === "streaming";
    if (isRunning && turn.queued) continue;
    const end = isRunning
      ? Math.max(turn.startedAt, nowMs)
      : Math.max(
          turn.startedAt,
          turn.completedAt ?? turn.updatedAt ?? turn.startedAt,
        );
    intervals.push([turn.startedAt, end]);
  }
  if (intervals.length === 0) {
    const firstStart = turns.find((t) => t.startedAt !== undefined)?.startedAt;
    return firstStart !== undefined ? Math.max(0, nowMs - firstStart) : undefined;
  }
  intervals.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [curStart, curEnd] = intervals[0]!;
  for (let i = 1; i < intervals.length; i++) {
    const [s, e] = intervals[i]!;
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  total += curEnd - curStart;
  return total;
}

/**
 * Consolidates per-invocation `agy` runs that share the same `agySessionId`
 * into a single session trajectory containing ordered chronological `turns`.
 * Runs without `agySessionId` remain standalone single-turn trajectories.
 */
export function consolidateRunsBySession<T extends AgyConsolidatableRun>(
  runs: readonly T[],
): Array<AgyConsolidatedSession<T>> {
  const buckets = new Map<
    string,
    { sessionId?: string; items: Array<{ run: T; seq: number }> }
  >();

  runs.forEach((run, seq) => {
    const sid = run.agySessionId?.trim();
    const key = sid ? `session:${sid}` : `run:${run.id}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { sessionId: sid || undefined, items: [] };
      buckets.set(key, bucket);
    }
    bucket.items.push({ run, seq });
  });

  const out: Array<AgyConsolidatedSession<T>> = [];

  for (const [, bucket] of buckets.entries()) {
    const { sessionId, items } = bucket;
    const orderedItems = [...items].sort((a, b) => {
      if (
        a.run.startedAt !== undefined &&
        b.run.startedAt !== undefined &&
        a.run.startedAt !== b.startedAt
      ) {
        return a.run.startedAt - b.run.startedAt;
      }
      return a.seq - b.seq;
    });

    const turns = orderedItems.map((x) => x.run);
    const activeTurns = turns.filter(
      (t) => t.status === "running" || t.status === "streaming",
    );
    const primaryActive =
      activeTurns.find((t) => !t.queued) ?? activeTurns[0];
    const latestTurn = turns[turns.length - 1]!;
    const displayTurn = primaryActive ?? latestTurn;

    const status: AgyTraceStatus =
      activeTurns.length > 0
        ? activeTurns.some((t) => t.status === "running")
          ? "running"
          : "streaming"
        : latestTurn.status;

    const background =
      activeTurns.length > 0
        ? activeTurns.every((t) => t.background === true)
        : latestTurn.background;

    const queued =
      activeTurns.length > 0 && activeTurns.every((t) => t.queued === true);

    const cancelSource =
      activeTurns.length > 0 ? undefined : latestTurn.cancelSource;

    let model: string | undefined;
    for (let i = turns.length - 1; i >= 0; i--) {
      const m = turns[i]?.model?.trim();
      if (m) {
        model = m;
        break;
      }
    }

    const startedAt = primaryActive
      ? primaryActive.startedAt
      : turns.find((t) => t.startedAt !== undefined)?.startedAt;

    let completedAt: number | undefined;
    if (activeTurns.length === 0) {
      for (const t of turns) {
        const end = t.completedAt ?? t.updatedAt ?? t.startedAt;
        if (end !== undefined && (completedAt === undefined || end > completedAt)) {
          completedAt = end;
        }
      }
    }

    let updatedAt: number | undefined;
    for (const t of turns) {
      const u = t.updatedAt ?? t.completedAt ?? t.startedAt;
      if (u !== undefined && (updatedAt === undefined || u > updatedAt)) {
        updatedAt = u;
      }
    }

    const plan =
      displayTurn.plan.length > 0
        ? displayTurn.plan
        : ([...turns].reverse().find((t) => t.plan.length > 0)?.plan ?? []);

    const controlTargetIds =
      activeTurns.length > 0
        ? Array.from(
            new Set([
              ...(sessionId ? [`session:${sessionId}`] : []),
              ...activeTurns.map((t) => t.id),
            ]),
          )
        : [];

    out.push({
      id: sessionId ? `session:${sessionId}` : latestTurn.id,
      status,
      ...(background ? { background: true } : {}),
      ...(queued ? { queued: true } : {}),
      ...(cancelSource ? { cancelSource } : {}),
      prompt: latestTurn.prompt,
      ...(sessionId ? { agySessionId: sessionId } : {}),
      ...(model ? { model } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(completedAt !== undefined ? { completedAt } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(displayTurn.currentActivity
        ? { currentActivity: displayTurn.currentActivity }
        : {}),
      toolCallCount: turns.reduce((sum, t) => sum + t.toolCallCount, 0),
      toolCalls: turns.flatMap((t) => t.toolCalls),
      plan,
      ...(displayTurn.latestThought
        ? { latestThought: displayTurn.latestThought }
        : {}),
      ...(displayTurn.latestText
        ? { latestText: displayTurn.latestText }
        : {}),
      charsReceived: turns.reduce((sum, t) => sum + t.charsReceived, 0),
      ...(status === "error" && latestTurn.errorMessage
        ? { errorMessage: latestTurn.errorMessage }
        : {}),
      turns,
      controlTargetIds,
    });
  }

  return out;
}
