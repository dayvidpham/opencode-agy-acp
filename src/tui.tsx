/** @jsxImportSource @opentui/solid */
// OpenCode 2.0 TUI plugin for `opencode-agy-acp`.
//
// Renders live-streaming `agy acp` steps from the per-session trace store:
// 1. `prompt.footer.status`: compact single-line live indicator (0 extra vertical height).
// 2. `session.panel`: scrollable, collapsible full step trace (`/agy-trace`) with
//    live backgrounding (`b`) and cancellation (`x`) controls.

import { Plugin } from "@opencode/plugin/tui";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
  type Accessor,
} from "solid-js";
import type { AgyPlanEntry, AgyToolCallSummary } from "./index.ts";
import {
  cancelUnclaimedTraceRuns,
  collapseConsecutiveSteps,
  computeTurnsDurationMs,
  consolidateRunsBySession,
  getSessionTraceMtime,
  groupAndSortRuns,
  mergeTraceAndMessageRuns,
  readSessionTraces,
  requestRunControls,
  type AgyConsolidatedSession,
  type AgyTraceGroupKey,
  type AgyTraceRun,
  type AgyTraceStatus,
} from "./trace.ts";

const PANEL_NAME = "agy-trace";
const RECENT_STEPS_LIMIT = 15;
const SETTLED_TURN_STEPS_LIMIT = 5;
const STALE_ZOMBIE_MS = 15_000;

interface AgyTurnView {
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
  readonly toolCalls: readonly AgyToolCallSummary[];
  readonly plan: readonly AgyPlanEntry[];
  readonly latestThought?: string;
  readonly latestText?: string;
  readonly charsReceived: number;
  readonly errorMessage?: string;
}

type AgyRunView = AgyConsolidatedSession<AgyTurnView>;

interface IndexedAgyRunView {
  readonly run: AgyRunView;
  readonly flatIndex: number;
}

interface IndexedAgyRunGroup {
  readonly key: AgyTraceGroupKey;
  readonly label: string;
  readonly runs: readonly IndexedAgyRunView[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRunningStatus(status: AgyTraceStatus): boolean {
  return status === "running" || status === "streaming";
}

function parseToolCalls(value: unknown): AgyToolCallSummary[] {
  if (!Array.isArray(value)) return [];
  const out: AgyToolCallSummary[] = [];
  for (const item of value) {
    const rec = asRecord(item);
    if (!rec) continue;
    const title = asString(rec.title);
    if (!title) continue;
    out.push({
      id: asString(rec.id) ?? `tc-${out.length + 1}`,
      title,
      kind: asString(rec.kind),
      status: asString(rec.status),
      detail: asString(rec.detail),
    });
  }
  return out;
}

function parsePlan(value: unknown): AgyPlanEntry[] {
  if (!Array.isArray(value)) return [];
  const out: AgyPlanEntry[] = [];
  for (const item of value) {
    const rec = asRecord(item);
    const content = asString(rec?.content);
    if (!content) continue;
    out.push({
      content,
      status: asString(rec?.status),
      priority: asString(rec?.priority),
    });
  }
  return out;
}

function extractAgyRunsFromMessages(messages: readonly unknown[]): AgyTurnView[] {
  const runs: AgyTurnView[] = [];
  for (const rawMessage of messages) {
    const msg = asRecord(rawMessage);
    if (msg?.type !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const rawPart of msg.content) {
      const part = asRecord(rawPart);
      if (part?.type !== "tool") continue;
      const state = asRecord(part.state);
      const status = state?.status;
      if (
        status !== "streaming" &&
        status !== "running" &&
        status !== "completed" &&
        status !== "error"
      ) {
        continue;
      }

      if (part.name === "agy") {
        const input = asRecord(state?.input);
        const meta = asRecord(state?.metadata) ?? {};
        const toolCalls = parseToolCalls(meta.toolCalls);
        const plan = parsePlan(meta.plan);
        const errorObj = asRecord(state?.error);
        const background =
          meta.background === true || input?.background === true;
        const queued = meta.queued === true && status === "running";
        const cancelSource = asString(meta.cancelSource);
        const effectivePartStatus: AgyTraceStatus =
          meta.cancelled === true
            ? "cancelled"
            : meta.error === true
              ? "error"
              : status;

        runs.push({
          id: asString(meta.jobId) ?? asString(part.id) ?? `agy-${runs.length + 1}`,
          status: effectivePartStatus,
          ...(background ? { background: true } : {}),
          ...(queued ? { queued: true } : {}),
          ...(cancelSource ? { cancelSource } : {}),
          prompt: asString(input?.prompt) ?? "",
          agySessionId: asString(meta.agySessionId) ?? asString(input?.session_id),
          model: asString(meta.model) ?? asString(input?.model),
          startedAt: asNumber(meta.startedAt),
          completedAt: asNumber(meta.completedAt),
          currentActivity: asString(meta.currentActivity),
          toolCallCount: asNumber(meta.toolCallCount) ?? toolCalls.length,
          toolCalls,
          plan,
          latestThought: asString(meta.latestThought),
          latestText: asString(meta.latestText),
          charsReceived: asNumber(meta.charsReceived) ?? 0,
          errorMessage: asString(errorObj?.message),
        });
        continue;
      }

      // Code Mode (`execute`) nests `agy` calls inside `state.metadata.toolCalls`.
      if (part.name === "execute") {
        const meta = asRecord(state?.metadata);
        const nested = Array.isArray(meta?.toolCalls) ? meta.toolCalls : [];
        let idx = 0;
        for (const rawCall of nested) {
          const call = asRecord(rawCall);
          if (call?.tool !== "agy") continue;
          idx += 1;
          const callStatus: AgyTraceStatus =
            call.status === "running" ||
            call.status === "completed" ||
            call.status === "error"
              ? call.status
              : status;
          const callInput = asRecord(call.input);
          runs.push({
            id: `${asString(part.id) ?? "exec"}:agy:${idx}`,
            status: callStatus,
            ...(callInput?.background === true ? { background: true } : {}),
            prompt: asString(callInput?.prompt) ?? "",
            agySessionId: asString(callInput?.session_id),
            model: asString(callInput?.model),
            toolCallCount: 0,
            toolCalls: [],
            plan: [],
            charsReceived: 0,
          });
        }
      }
    }
  }
  return runs;
}

function isSessionStatusIdle(status: unknown): boolean {
  if (status === "idle") return true;
  if (typeof status === "object" && status !== null) {
    return (status as { type?: unknown }).type === "idle";
  }
  return false;
}

function mergeAgyRuns(
  traceRuns: readonly AgyTraceRun[],
  messageRuns: readonly AgyTurnView[],
  sessionIdle: boolean,
  nowMs: number,
): AgyRunView[] {
  // Active server runs refresh `updatedAt` via a 2.5s heartbeat even when the
  // parent OpenCode session is idle (e.g. detached background runs). Only age
  // out genuinely orphaned entries if the server crashed without `finally`.
  const mergedTurns = mergeTraceAndMessageRuns(traceRuns, messageRuns, {
    sessionIdle,
    now: nowMs,
    staleZombieMs: STALE_ZOMBIE_MS,
    fromTraceRun: (run, effectiveStatus) => ({
      ...run,
      status: effectiveStatus,
    }),
  });
  return consolidateRunsBySession(mergedTurns);
}

function useSessionAgyRuns(
  sessionID: Accessor<string>,
  messages: Accessor<readonly unknown[]>,
  sessionStatus: Accessor<unknown>,
): Accessor<AgyRunView[]> {
  const [traceRuns, setTraceRuns] = createSignal<AgyTraceRun[]>([]);
  const [clockNow, setClockNow] = createSignal(Date.now());

  createEffect(() => {
    const sid = sessionID();
    let lastMtime = -1;
    let lastClockTick = Date.now();
    const refresh = () => {
      const mtime = getSessionTraceMtime(sid);
      if (mtime !== lastMtime) {
        lastMtime = mtime;
        const loaded = mtime > 0 ? readSessionTraces(sid) : [];
        setTraceRuns(loaded);
        lastClockTick = Date.now();
        setClockNow(lastClockTick);
        return;
      }
      // Advance `clockNow` every ~2s only while an un-aged running trace entry
      // exists so crashed runs age out cleanly even when `mtime` stops changing.
      const now = Date.now();
      if (now - lastClockTick >= 2_000) {
        const hasLiveUnaged = traceRuns().some(
          (r) =>
            (r.status === "running" || r.status === "streaming") &&
            now - r.updatedAt <= STALE_ZOMBIE_MS + 2_500,
        );
        if (hasLiveUnaged) {
          lastClockTick = now;
          setClockNow(now);
        }
      }
    };
    refresh();
    const timer = setInterval(refresh, 250);
    onCleanup(() => clearInterval(timer));
  });

  return createMemo(() =>
    mergeAgyRuns(
      traceRuns(),
      extractAgyRunsFromMessages(messages()),
      isSessionStatusIdle(sessionStatus()),
      clockNow(),
    ),
  );
}

function formatDurationMs(durationMs: number | undefined): string {
  if (durationMs === undefined) return "";
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}m ${secs}s`;
}

function shortId(id: string | undefined): string {
  if (!id) return "";
  return id.length > 10 ? id.slice(0, 8) : id;
}

function truncateLine(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, Math.max(1, maxChars - 1)) + "…";
}

function planIcon(status: string | undefined): string {
  const st = (status ?? "").toLowerCase();
  if (st === "completed" || st === "done") return "✓";
  if (st === "in_progress" || st === "running") return "●";
  return "○";
}

export default Plugin.define({
  id: "dayvidpham.opencode-agy-acp",
  setup(ctx) {
    const togglePanel = () => {
      if (ctx.ui.panel.current()?.name === PANEL_NAME) {
        ctx.ui.panel.close();
      } else {
        ctx.ui.panel.open(PANEL_NAME, { presentation: "panel" });
      }
    };

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "agy.trace.toggle",
          title: "Toggle agy trace panel",
          description: "Open or close the live Antigravity (agy) step trace panel",
          group: "Antigravity",
          palette: true,
          slash: { name: "agy-trace" },
          run: togglePanel,
        },
      ],
    }));

    const disposeFooterStatus = ctx.ui.slot({
      prepend: "prompt.footer.status",
      render(input) {
        const allRuns = useSessionAgyRuns(
          () => input.sessionID ?? "",
          () => (input.sessionID ? ctx.data.session.message.list(input.sessionID) : []),
          () => (input.sessionID ? ctx.data.session.status(input.sessionID) : "idle"),
        );
        const runningRuns = createMemo(() =>
          allRuns().filter((run) => isRunningStatus(run.status)),
        );
        const [hovered, setHovered] = createSignal(false);

        const summary = createMemo(() => {
          const active = runningRuns();
          if (active.length === 0) return "";
          const bgCount = active.filter((r) => r.background).length;
          if (active.length === 1) {
            const run = active[0]!;
            const bgTag = run.background ? " bg" : "";
            const steps =
              run.toolCallCount > 0
                ? ` (${run.toolCallCount} ${run.toolCallCount === 1 ? "step" : "steps"})`
                : "";
            return `◈ 1 agy${bgTag}${steps} · `;
          }
          const totalSteps = active.reduce((acc, r) => acc + r.toolCallCount, 0);
          const details: string[] = [];
          if (bgCount > 0) details.push(`${bgCount} bg`);
          if (totalSteps > 0) details.push(`${totalSteps} steps`);
          return `◈ ${active.length} agy${details.length > 0 ? ` (${details.join(" · ")})` : ""} · `;
        });

        return (
          <Show when={input.mode === "normal" && runningRuns().length > 0}>
            <box
              flexShrink={0}
              onMouseOver={() => setHovered(true)}
              onMouseOut={() => setHovered(false)}
              onMouseUp={() => ctx.ui.panel.open(PANEL_NAME, { presentation: "panel" })}
            >
              <text
                fg={hovered() ? ctx.theme.text.base : ctx.theme.text.muted}
                wrapMode="none"
              >
                {summary()}
              </text>
            </box>
          </Show>
        );
      },
    });

    const disposePanel = ctx.ui.slot({
      append: "session.panel",
      render(input) {
        const isActivePanel = createMemo(() => input.name === PANEL_NAME);
        const isCompactHeader = createMemo(() => {
          const w = input.width;
          if (typeof w === "number" && w > 1) return w < 84;
          return input.presentation === "panel";
        });
        const isNarrowControls = createMemo(() => {
          const w = input.width;
          return typeof w === "number" && w > 1 && w < 56;
        });
        const focused = createMemo(
          () =>
            isActivePanel() &&
            (input.presentation === "fullscreen" || input.focused === true),
        );
        const sessionRuns = useSessionAgyRuns(
          () => input.sessionID,
          () => ctx.data.session.message.list(input.sessionID),
          () => ctx.data.session.status(input.sessionID),
        );
        const rawGroupedRuns = createMemo(() => groupAndSortRuns(sessionRuns()));
        const groupedRuns = createMemo<IndexedAgyRunGroup[]>(() => {
          let flatIndex = 0;
          return rawGroupedRuns().map((group) => ({
            key: group.key,
            label: group.label,
            runs: group.runs.map((run) => ({
              run,
              flatIndex: flatIndex++,
            })),
          }));
        });
        const allRuns = createMemo(() =>
          groupedRuns().flatMap((group) => group.runs.map((entry) => entry.run)),
        );
        const hasRunning = createMemo(() =>
          allRuns().some((r) => isRunningStatus(r.status)),
        );

        // Explicit user collapse/expand overrides keyed by run.id.
        // Default: running runs are expanded, settled runs are collapsed.
        const [overrides, setOverrides] = createSignal<Record<string, boolean>>({});
        const [showAllStepsByRun, setShowAllStepsByRun] = createSignal<
          Record<string, boolean>
        >({});
        const [pendingControl, setPendingControl] = createSignal<
          Record<string, "cancelling" | "backgrounding">
        >({});
        const [selectedRunId, setSelectedRunId] = createSignal<
          string | undefined
        >(undefined);
        const selectedIndex = createMemo(() => {
          const runs = allRuns();
          if (runs.length === 0) return 0;
          const id = selectedRunId();
          if (id) {
            const idx = runs.findIndex((r) => r.id === id);
            if (idx !== -1) return idx;
          }
          return 0;
        });

        createEffect(() => {
          const runs = allRuns();

          // Clear optimistic control badges once the trace reflects the state change.
          const pending = pendingControl();
          let changed = false;
          const next = { ...pending };
          for (const run of runs) {
            const cur = next[run.id];
            if (!cur) continue;
            if (
              !isRunningStatus(run.status) ||
              (cur === "backgrounding" && run.background)
            ) {
              delete next[run.id];
              changed = true;
            }
          }
          if (changed) setPendingControl(next);
        });

        const isExpanded = (run: AgyRunView): boolean => {
          const override = overrides()[run.id];
          if (override !== undefined) return override;
          return isRunningStatus(run.status);
        };

        const toggleRun = (run: AgyRunView) => {
          const next = !isExpanded(run);
          setOverrides((prev) => ({ ...prev, [run.id]: next }));
        };

        const toggleAllSteps = (runId: string) => {
          setShowAllStepsByRun((prev) => ({ ...prev, [runId]: !prev[runId] }));
        };

        const setAllExpanded = (expanded: boolean) => {
          const next: Record<string, boolean> = {};
          for (const run of allRuns()) {
            next[run.id] = expanded;
          }
          setOverrides(next);
        };

        const cancelRun = (run: AgyRunView | undefined) => {
          if (!run || !isRunningStatus(run.status)) return;
          const sid = input.sessionID;
          const targetIds =
            run.controlTargetIds.length > 0 ? run.controlTargetIds : [run.id];
          setPendingControl((prev) => ({ ...prev, [run.id]: "cancelling" }));
          requestRunControls(sid, targetIds, "cancel");
          // If no active server loop claims the cancel request (e.g. an orphaned
          // run after an OpenCode restart when `activeRuns.size === 0`), mark it
          // cancelled directly in the trace file once one heartbeat window passes.
          const fallbackTimer = setTimeout(() => {
            cancelUnclaimedTraceRuns(sid, targetIds, 3_500);
          }, 3_600);
          fallbackTimer.unref?.();
        };

        const backgroundRun = (run: AgyRunView | undefined) => {
          if (!run || !isRunningStatus(run.status) || run.background) return;
          const targetIds =
            run.controlTargetIds.length > 0 ? run.controlTargetIds : [run.id];
          setPendingControl((prev) => ({ ...prev, [run.id]: "backgrounding" }));
          requestRunControls(input.sessionID, targetIds, "background");
        };

        const moveSelection = (delta: number) => {
          const runs = allRuns();
          const count = runs.length;
          if (count === 0) return;
          const nextIdx = (selectedIndex() + delta + count) % count;
          setSelectedRunId(runs[nextIdx]?.id);
        };

        let scroll:
          | {
              scrollBy?: (delta: number) => void;
              scrollTo?: (y: number) => void;
              scrollHeight?: number;
            }
          | undefined;

        const [now, setNow] = createSignal(Date.now());
        createEffect(() => {
          if (!hasRunning()) return;
          setNow(Date.now());
          const timer = setInterval(() => setNow(Date.now()), 1000);
          onCleanup(() => clearInterval(timer));
        });

        ctx.keymap.layer(() => ({
          enabled: () => focused(),
          priority: 10,
          commands: [
            {
              bind: "f",
              title: "Toggle fullscreen",
              group: "Antigravity",
              run: () => input.toggleFullscreen(),
            },
            {
              bind: "q",
              title: "Close agy trace panel",
              group: "Antigravity",
              run: () => input.close(),
            },
            {
              bind: "escape",
              title: "Close agy trace panel",
              group: "Antigravity",
              run: () => input.close(),
            },
            {
              bind: "tab",
              title: "Next trajectory",
              group: "Antigravity",
              run: () => moveSelection(1),
            },
            {
              bind: "shift+tab",
              title: "Previous trajectory",
              group: "Antigravity",
              run: () => moveSelection(-1),
            },
            {
              bind: "return",
              title: "Toggle selected trajectory",
              group: "Antigravity",
              run: () => {
                const run = allRuns()[selectedIndex()];
                if (run) toggleRun(run);
              },
            },
            {
              bind: "space",
              title: "Toggle selected trajectory",
              group: "Antigravity",
              run: () => {
                const run = allRuns()[selectedIndex()];
                if (run) toggleRun(run);
              },
            },
            {
              bind: "x",
              title: "Cancel selected running trajectory",
              group: "Antigravity",
              run: () => cancelRun(allRuns()[selectedIndex()]),
            },
            {
              bind: "b",
              title: "Move selected trajectory to background",
              group: "Antigravity",
              run: () => backgroundRun(allRuns()[selectedIndex()]),
            },
            {
              bind: "c",
              title: "Collapse all trajectories",
              group: "Antigravity",
              run: () => setAllExpanded(false),
            },
            {
              bind: "e",
              title: "Expand all trajectories",
              group: "Antigravity",
              run: () => setAllExpanded(true),
            },
            {
              bind: "s",
              title: "Toggle all steps on selected trajectory",
              group: "Antigravity",
              run: () => {
                const run = allRuns()[selectedIndex()];
                if (run) toggleAllSteps(run.id);
              },
            },
            {
              bind: "j",
              title: "Scroll down",
              group: "Antigravity",
              run: () => scroll?.scrollBy?.(2),
            },
            {
              bind: "down",
              title: "Scroll down",
              group: "Antigravity",
              run: () => scroll?.scrollBy?.(2),
            },
            {
              bind: "k",
              title: "Scroll up",
              group: "Antigravity",
              run: () => scroll?.scrollBy?.(-2),
            },
            {
              bind: "up",
              title: "Scroll up",
              group: "Antigravity",
              run: () => scroll?.scrollBy?.(-2),
            },
            {
              bind: "pagedown",
              title: "Page down",
              group: "Antigravity",
              run: () => scroll?.scrollBy?.(12),
            },
            {
              bind: "ctrl+d",
              title: "Page down",
              group: "Antigravity",
              run: () => scroll?.scrollBy?.(12),
            },
            {
              bind: "pageup",
              title: "Page up",
              group: "Antigravity",
              run: () => scroll?.scrollBy?.(-12),
            },
            {
              bind: "ctrl+u",
              title: "Page up",
              group: "Antigravity",
              run: () => scroll?.scrollBy?.(-12),
            },
            {
              bind: "g",
              title: "Scroll to top",
              group: "Antigravity",
              run: () => scroll?.scrollTo?.(0),
            },
            {
              bind: "shift+g",
              title: "Scroll to bottom",
              group: "Antigravity",
              run: () => scroll?.scrollTo?.(scroll?.scrollHeight ?? 999_999),
            },
          ],
        }));

        return (
          <Show when={isActivePanel()}>
            <box
              flexDirection="column"
              flexGrow={1}
              minWidth={0}
              paddingLeft={2}
              paddingRight={2}
              paddingTop={1}
              paddingBottom={1}
              gap={1}
              onMouseUp={() => input.focus()}
            >
              <box
                flexDirection="row"
                flexWrap="wrap"
                justifyContent="space-between"
                columnGap={isCompactHeader() ? 1 : 2}
                rowGap={0}
                flexShrink={0}
              >
                <text fg={ctx.theme.text.base} wrapMode="none" flexShrink={0}>
                  {`◈ agy trace (${allRuns().length} ${allRuns().length === 1 ? "run" : "runs"})`}
                </text>
                <box
                  flexDirection="row"
                  flexWrap="wrap"
                  columnGap={isCompactHeader() ? 1 : 2}
                  rowGap={0}
                  flexShrink={0}
                >
                  <text
                    fg={ctx.theme.text.muted}
                    wrapMode="none"
                    flexShrink={0}
                    onMouseUp={() => setAllExpanded(true)}
                  >
                    {isCompactHeader() ? "[e all]" : "[e expand]"}
                  </text>
                  <text
                    fg={ctx.theme.text.muted}
                    wrapMode="none"
                    flexShrink={0}
                    onMouseUp={() => setAllExpanded(false)}
                  >
                    {isCompactHeader() ? "[c none]" : "[c collapse]"}
                  </text>
                  <text
                    fg={ctx.theme.text.muted}
                    wrapMode="none"
                    flexShrink={0}
                    onMouseUp={() => input.toggleFullscreen()}
                  >
                    {input.presentation === "fullscreen"
                      ? "[f split]"
                      : isCompactHeader()
                        ? "[f full]"
                        : "[f fullscreen]"}
                  </text>
                  <text
                    fg={ctx.theme.text.muted}
                    wrapMode="none"
                    flexShrink={0}
                    onMouseUp={() => input.close()}
                  >
                    {isCompactHeader() ? "[q close]" : "[q/esc close]"}
                  </text>
                </box>
              </box>

              <Show
                when={allRuns().length > 0}
                fallback={
                  <text fg={ctx.theme.text.muted}>
                    No agy runs in this session yet.
                  </text>
                }
              >
                <scrollbox
                  flexGrow={1}
                  minWidth={0}
                  ref={(el: unknown) => {
                    scroll = el as typeof scroll;
                  }}
                >
                  <box flexDirection="column" gap={1} minWidth={0}>
                    <For each={groupedRuns()}>
                      {(group) => (
                        <box flexDirection="column" gap={1} minWidth={0}>
                          <text
                            fg={
                              group.key === "running"
                                ? ctx.theme.text.base
                                : group.key === "interrupted"
                                  ? ctx.theme.text.feedback.warning.base
                                  : ctx.theme.text.muted
                            }
                            wrapMode="none"
                            truncate
                          >
                            {`${group.label} (${group.runs.length})`}
                          </text>
                          <For each={group.runs}>
                            {(entry) => {
                              const run = entry.run;
                              const duration = createMemo(() =>
                                formatDurationMs(
                                  computeTurnsDurationMs(run.turns, now()),
                                ),
                              );
                              const expanded = createMemo(() => isExpanded(run));
                              const selected = createMemo(
                                () => entry.flatIndex === selectedIndex(),
                              );
                              const pending = createMemo(() => pendingControl()[run.id]);
                              const statusGlyph = createMemo(() =>
                                isRunningStatus(run.status)
                                  ? run.queued
                                    ? "◌"
                                    : "●"
                                  : run.status === "completed"
                                    ? "✓"
                                    : run.status === "cancelled"
                                      ? "⊘"
                                      : "✗",
                              );
                              const statusLabel = createMemo(() => {
                                const p = pending();
                                if (p === "cancelling") return "cancelling…";
                                if (p === "backgrounding") return "backgrounding…";
                                const base =
                                  isRunningStatus(run.status) && run.queued
                                    ? "queued"
                                    : run.status === "cancelled" &&
                                        run.cancelSource === "steer"
                                      ? "steered"
                                      : run.status;
                                return run.background ? `${base} (bg)` : base;
                              });
                              const renderTurnSteps = (
                                toolCalls: readonly AgyToolCallSummary[],
                                stepLimit: number,
                                indent = "",
                              ) => {
                                const collapsed = createMemo(() =>
                                  collapseConsecutiveSteps(toolCalls),
                                );
                                const showingAll = createMemo(() =>
                                  Boolean(showAllStepsByRun()[run.id]),
                                );
                                const hiddenEntries = createMemo(() =>
                                  showingAll()
                                    ? []
                                    : collapsed().slice(
                                        0,
                                        Math.max(0, collapsed().length - stepLimit),
                                      ),
                                );
                                const hiddenStepCount = createMemo(() =>
                                  hiddenEntries().reduce(
                                    (sum, item) => sum + item.count,
                                    0,
                                  ),
                                );
                                const visibleSteps = createMemo(() =>
                                  showingAll()
                                    ? collapsed()
                                    : collapsed().slice(-stepLimit),
                                );
                                const hasMore = createMemo(
                                  () => collapsed().length > stepLimit,
                                );
                                return (
                                  <box flexDirection="column">
                                    <text fg={ctx.theme.text.base}>
                                      {hiddenStepCount() > 0
                                        ? `${indent}Steps (latest ${stepLimit} of ${collapsed().length}${collapsed().length < toolCalls.length ? ` · ${toolCalls.length} total` : ""} · newest at bottom)`
                                        : `${indent}Steps (${toolCalls.length} · newest at bottom)`}
                                    </text>
                                    <Show when={hasMore()}>
                                      <text
                                        fg={ctx.theme.text.muted}
                                        onMouseUp={() => toggleAllSteps(run.id)}
                                      >
                                        {hiddenStepCount() > 0
                                          ? `${indent}  ... [show ${hiddenStepCount()} earlier ${hiddenStepCount() === 1 ? "step" : "steps"}] ...`
                                          : `${indent}  ... [show latest ${stepLimit} only] ...`}
                                      </text>
                                    </Show>
                                    <For each={visibleSteps()}>
                                      {(stepEntry) => (
                                        <text
                                          fg={
                                            stepEntry.isError
                                              ? ctx.theme.text.feedback.error.base
                                              : ctx.theme.text.muted
                                          }
                                          wrapMode="word"
                                        >
                                          {`${indent}  ${stepEntry.icon} ${stepEntry.text}${stepEntry.count > 1 ? ` (×${stepEntry.count})` : ""}`}
                                        </text>
                                      )}
                                    </For>
                                  </box>
                                );
                              };
                              return (
                                <box
                                  flexDirection="column"
                                  border={["left"]}
                                  borderColor={
                                    selected() ? ctx.theme.text.base : ctx.theme.border.base
                                  }
                                  backgroundColor={ctx.theme.background.raised.base}
                                  paddingLeft={2}
                                  paddingRight={2}
                                  paddingTop={1}
                                  paddingBottom={1}
                                  gap={expanded() ? 1 : 0}
                                >
                                  <box flexDirection="column">
                                    <box
                                      flexDirection="row"
                                      justifyContent="space-between"
                                      gap={1}
                                    >
                                      <box
                                        flexGrow={1}
                                        flexShrink={1}
                                        minWidth={0}
                                        onMouseUp={() => {
                                          setSelectedRunId(run.id);
                                          toggleRun(run);
                                        }}
                                      >
                                        <text
                                          fg={
                                            run.status === "error"
                                              ? ctx.theme.text.feedback.error.base
                                              : run.status === "cancelled"
                                                ? ctx.theme.text.feedback.warning.base
                                                : ctx.theme.text.base
                                          }
                                          wrapMode="none"
                                          truncate
                                        >
                                          {`${expanded() ? "▾" : "▸"} ${statusGlyph()} ${statusLabel()}${run.model ? ` · ${run.model}` : ""}${run.turns.length > 1 ? ` · ${run.turns.length} turns` : ""}${duration() ? ` · ${duration()}` : ""}${run.toolCallCount > 0 ? ` · ${run.toolCallCount} ${run.toolCallCount === 1 ? "step" : "steps"}` : ""}${run.agySessionId ? ` · ${shortId(run.agySessionId)}` : ""}`}
                                        </text>
                                      </box>
                                      <Show when={isRunningStatus(run.status)}>
                                        <box flexDirection="row" gap={1} flexShrink={0}>
                                          <Show when={!run.background && !pending()}>
                                            <text
                                              fg={ctx.theme.text.muted}
                                              wrapMode="none"
                                              flexShrink={0}
                                              onMouseUp={() => {
                                                setSelectedRunId(run.id);
                                                backgroundRun(run);
                                              }}
                                            >
                                              [b bg]
                                            </text>
                                          </Show>
                                          <Show when={pending() !== "cancelling"}>
                                            <text
                                              fg={ctx.theme.text.feedback.warning.base}
                                              wrapMode="none"
                                              flexShrink={0}
                                              onMouseUp={() => {
                                                setSelectedRunId(run.id);
                                                cancelRun(run);
                                              }}
                                            >
                                              {isNarrowControls() ? "[x]" : "[x cancel]"}
                                            </text>
                                          </Show>
                                        </box>
                                      </Show>
                                    </box>
                                    <Show when={!expanded() && run.prompt}>
                                      <box
                                        onMouseUp={() => {
                                          setSelectedRunId(run.id);
                                          toggleRun(run);
                                        }}
                                      >
                                        <text fg={ctx.theme.text.muted} wrapMode="none" truncate>
                                          {`${run.turns.length > 1 ? `  [${run.turns.length}/${run.turns.length}] ` : "  "}${truncateLine(run.prompt, 120)}`}
                                        </text>
                                      </box>
                                    </Show>
                                  </box>

                            <Show when={expanded()}>
                              <Show
                                when={run.turns.length > 1}
                                fallback={
                                  <box flexDirection="column" gap={1}>
                                    <box flexDirection="column">
                                      <Show when={run.background}>
                                        <text fg={ctx.theme.text.muted} wrapMode="none" truncate>
                                          {`job_id: ${run.turns[0]?.id ?? run.id}`}
                                        </text>
                                      </Show>
                                      <Show when={run.agySessionId}>
                                        {(sid) => (
                                          <text fg={ctx.theme.text.muted} wrapMode="none" truncate>
                                            {`session_id: ${sid()}`}
                                          </text>
                                        )}
                                      </Show>
                                      <Show when={run.prompt}>
                                        <text fg={ctx.theme.text.muted} wrapMode="word">
                                          {`prompt: ${truncateLine(run.prompt, 240)}`}
                                        </text>
                                      </Show>
                                    </box>

                                    <Show when={run.plan.length > 0}>
                                      <box flexDirection="column">
                                        <text fg={ctx.theme.text.base}>Plan</text>
                                        <For each={run.plan}>
                                          {(planEntry) => (
                                            <text fg={ctx.theme.text.muted} wrapMode="word">
                                              {`  ${planIcon(planEntry.status)} ${planEntry.content}`}
                                            </text>
                                          )}
                                        </For>
                                      </box>
                                    </Show>

                                    <Show
                                      when={run.toolCalls.length > 0}
                                      fallback={
                                        <Show when={!isRunningStatus(run.status)}>
                                          <text fg={ctx.theme.text.muted}>
                                            (no step trace recorded for this run)
                                          </text>
                                        </Show>
                                      }
                                    >
                                      {renderTurnSteps(run.toolCalls, RECENT_STEPS_LIMIT)}
                                    </Show>

                                    <Show when={run.latestThought}>
                                      {(thought) => (
                                        <text fg={ctx.theme.text.muted} wrapMode="word">
                                          {`thought: ${thought()}`}
                                        </text>
                                      )}
                                    </Show>

                                    <Show when={run.latestText && isRunningStatus(run.status)}>
                                      <text fg={ctx.theme.text.base} wrapMode="word">
                                        {`output: ${run.latestText}`}
                                      </text>
                                    </Show>

                                    <Show when={run.errorMessage && run.status === "error"}>
                                      {(err) => (
                                        <text
                                          fg={ctx.theme.text.feedback.error.base}
                                          wrapMode="word"
                                        >
                                          {`error: ${err()}`}
                                        </text>
                                      )}
                                    </Show>
                                  </box>
                                }
                              >
                                <box flexDirection="column" gap={1}>
                                  <Show when={run.agySessionId}>
                                    {(sid) => (
                                      <text fg={ctx.theme.text.muted} wrapMode="none" truncate>
                                        {`session_id: ${sid()}`}
                                      </text>
                                    )}
                                  </Show>

                                  <For each={run.turns}>
                                    {(turn, turnIdx) => {
                                      const turnRunning = createMemo(() =>
                                        isRunningStatus(turn.status),
                                      );
                                      const turnDuration = createMemo(() =>
                                        formatDurationMs(
                                          computeTurnsDurationMs([turn], now()),
                                        ),
                                      );
                                      const turnGlyph = createMemo(() =>
                                        turnRunning()
                                          ? turn.queued
                                            ? "◌"
                                            : "●"
                                          : turn.status === "completed"
                                            ? "✓"
                                            : turn.status === "cancelled"
                                              ? "⊘"
                                              : "✗",
                                      );
                                      const turnStatusText = createMemo(() => {
                                        const base =
                                          turnRunning() && turn.queued
                                            ? "queued"
                                            : turn.status === "cancelled" &&
                                                turn.cancelSource === "steer"
                                              ? "steered"
                                              : turn.status;
                                        return turn.background
                                          ? `${base} (bg)`
                                          : base;
                                      });
                                      const isLatestTurn = createMemo(
                                        () => turnIdx() === run.turns.length - 1,
                                      );
                                      return (
                                        <box flexDirection="column">
                                          <text
                                            fg={
                                              turn.status === "error"
                                                ? ctx.theme.text.feedback.error.base
                                                : turn.status === "cancelled" &&
                                                    turn.cancelSource !== "steer"
                                                  ? ctx.theme.text.feedback.warning.base
                                                  : turnRunning()
                                                    ? ctx.theme.text.base
                                                    : ctx.theme.text.muted
                                            }
                                            wrapMode="none"
                                            truncate
                                          >
                                            {`Prompt ${turnIdx() + 1} · ${turnGlyph()} ${turnStatusText()}${turnDuration() ? ` · ${turnDuration()}` : ""}${turn.toolCallCount > 0 ? ` · ${turn.toolCallCount} ${turn.toolCallCount === 1 ? "step" : "steps"}` : ""}${turn.background && turnRunning() ? ` · job=${shortId(turn.id)}` : ""}`}
                                          </text>

                                          <Show when={turn.prompt}>
                                            <text fg={ctx.theme.text.muted} wrapMode="word">
                                              {`  ${truncateLine(turn.prompt, 240)}`}
                                            </text>
                                          </Show>

                                          <Show
                                            when={
                                              turn.plan.length > 0 &&
                                              (turnRunning() || isLatestTurn())
                                            }
                                          >
                                            <box flexDirection="column">
                                              <text fg={ctx.theme.text.base}>
                                                {"  Plan"}
                                              </text>
                                              <For each={turn.plan}>
                                                {(planEntry) => (
                                                  <text
                                                    fg={ctx.theme.text.muted}
                                                    wrapMode="word"
                                                  >
                                                    {`    ${planIcon(planEntry.status)} ${planEntry.content}`}
                                                  </text>
                                                )}
                                              </For>
                                            </box>
                                          </Show>

                                          <Show when={turn.toolCalls.length > 0}>
                                            {renderTurnSteps(
                                              turn.toolCalls,
                                              turnRunning() || isLatestTurn()
                                                ? RECENT_STEPS_LIMIT
                                                : SETTLED_TURN_STEPS_LIMIT,
                                              "  ",
                                            )}
                                          </Show>

                                          <Show when={turn.latestThought && turnRunning()}>
                                            {(thought) => (
                                              <text
                                                fg={ctx.theme.text.muted}
                                                wrapMode="word"
                                              >
                                                {`  thought: ${thought()}`}
                                              </text>
                                            )}
                                          </Show>

                                          <Show when={turn.latestText && turnRunning()}>
                                            <text
                                              fg={ctx.theme.text.base}
                                              wrapMode="word"
                                            >
                                              {`  output: ${turn.latestText}`}
                                            </text>
                                          </Show>

                                          <Show
                                            when={
                                              turn.errorMessage &&
                                              turn.status === "error"
                                            }
                                          >
                                            {(err) => (
                                              <text
                                                fg={
                                                  ctx.theme.text.feedback.error.base
                                                }
                                                wrapMode="word"
                                              >
                                                {`  error: ${err()}`}
                                              </text>
                                            )}
                                          </Show>
                                        </box>
                                      );
                                    }}
                                  </For>
                                </box>
                              </Show>
                            </Show>
                                </box>
                              );
                            }}
                          </For>
                        </box>
                      )}
                    </For>
                  </box>
                </scrollbox>
              </Show>

              <text fg={ctx.theme.text.muted} flexShrink={0} wrapMode="none" truncate>
                tab select · enter toggle · b background · x cancel · s all steps · e/c expand/collapse · j/k scroll
              </text>
            </box>
          </Show>
        );
      },
    });

    return () => {
      disposeFooterStatus();
      disposePanel();
    };
  },
});
