import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import {
  AcpClient,
  buildDefaultAcpArgs,
  buildScrubbedEnv,
  type AcpProcessLike,
  type AcpSpawner,
} from "../src/acp.ts";
import {
  buildAgyCommandPrompt,
  createAgyAcpPlugin,
  parseFrontmatterMarkdown,
  type OpenCodeCommandInvocationLike,
  type OpenCodePluginContextLike,
  type OpenCodeToolContextLike,
  type OpenCodeToolResult,
} from "../src/index.ts";
import {
  classifyAgyError,
  formatAgyErrorResult,
  scrubSecrets,
} from "../src/errors.ts";
import type { OpenCodePermissionAssertInput } from "../src/permissions.ts";
import {
  cancelUnclaimedTraceRuns,
  collapseConsecutiveSteps,
  computeTurnsDurationMs,
  consolidateRunsBySession,
  groupAndSortRuns,
  mergeTraceAndMessageRuns,
  readSessionTraces,
  requestRunControl,
  requestRunControls,
  trimSessionTraces,
  writeSessionTraces,
  type AgyTraceRun,
} from "../src/trace.ts";

interface MockAcpController {
  readonly spawner: AcpSpawner;
  readonly received: Array<Record<string, unknown>>;
  readonly spawnedEnv: () => Record<string, string> | undefined;
  send(msg: Record<string, unknown>): void;
  exit(code?: number): void;
}

function createMockAcpServer(
  onMessage: (
    msg: Record<string, unknown>,
    send: (reply: Record<string, unknown>) => void,
  ) => void | Promise<void>,
): MockAcpController {
  const received: Array<Record<string, unknown>> = [];
  let lastEnv: Record<string, string> | undefined;
  let lastSend: ((msg: Record<string, unknown>) => void) | undefined;
  let lastExit: ((code?: number) => void) | undefined;
  const encoder = new TextEncoder();

  const spawnOne = (): AcpProcessLike => {
    let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
    let stderrController!: ReadableStreamDefaultController<Uint8Array>;
    let resolveExit!: (code: number) => void;
    let exitCode: number | null = null;

    const stdout = new ReadableStream<Uint8Array>({
      start(c) {
        stdoutController = c;
      },
    });

    const stderr = new ReadableStream<Uint8Array>({
      start(c) {
        stderrController = c;
      },
    });

    const exited = new Promise<number>((resolve) => {
      resolveExit = resolve;
    });

    const send = (msg: Record<string, unknown>) => {
      stdoutController.enqueue(encoder.encode(JSON.stringify(msg) + "\n"));
    };

    const exit = (code = 0) => {
      if (exitCode !== null) return;
      exitCode = code;
      try {
        stdoutController.close();
      } catch {}
      try {
        stderrController.close();
      } catch {}
      resolveExit(code);
    };

    lastSend = send;
    lastExit = exit;

    let stdinBuf = "";
    return {
      stdin: {
        write(chunk) {
          stdinBuf +=
            typeof chunk === "string"
              ? chunk
              : new TextDecoder().decode(chunk);
          let idx = stdinBuf.indexOf("\n");
          while (idx !== -1) {
            const line = stdinBuf.slice(0, idx).trim();
            stdinBuf = stdinBuf.slice(idx + 1);
            if (line) {
              const parsed = JSON.parse(line) as Record<string, unknown>;
              received.push(parsed);
              void onMessage(parsed, send);
            }
            idx = stdinBuf.indexOf("\n");
          }
          return typeof chunk === "string" ? chunk.length : chunk.byteLength;
        },
        end() {
          exit(0);
        },
      },
      stdout,
      stderr,
      exited,
      get exitCode() {
        return exitCode;
      },
      kill() {
        exit(0);
      },
    };
  };

  return {
    spawner: (opts) => {
      lastEnv = opts.env;
      return spawnOne();
    },
    received,
    spawnedEnv: () => lastEnv,
    send: (msg) => lastSend?.(msg),
    exit: (code = 0) => lastExit?.(code),
  };
}

describe("buildScrubbedEnv", () => {
  test("keeps safe runtime vars and strips unrelated API keys", () => {
    const scrubbed = buildScrubbedEnv({
      PATH: "/usr/bin",
      HOME: "/home/tester",
      XDG_CONFIG_HOME: "/home/tester/.config",
      AGY_PROFILE: "default",
      OPENAI_API_KEY: "sk-secret",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
    });

    expect(scrubbed.PATH).toBe("/usr/bin");
    expect(scrubbed.HOME).toBe("/home/tester");
    expect(scrubbed.XDG_CONFIG_HOME).toBe("/home/tester/.config");
    expect(scrubbed.AGY_PROFILE).toBe("default");
    expect(scrubbed.OPENAI_API_KEY).toBeUndefined();
    expect(scrubbed.ANTHROPIC_API_KEY).toBeUndefined();
    expect(scrubbed.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });

  test("buildDefaultAcpArgs appends --add-dir /nix and /run/current-system on Linux NixOS hosts", () => {
    expect(
      buildDefaultAcpArgs({
        platform: "linux",
        pathExists: (p) => p === "/nix/store" || p === "/run/current-system",
      }),
    ).toEqual([
      "acp",
      "--add-dir",
      "/nix",
      "--add-dir",
      "/run/current-system",
    ]);

    expect(
      buildDefaultAcpArgs({
        platform: "linux",
        pathExists: () => false,
      }),
    ).toEqual(["acp"]);

    expect(
      buildDefaultAcpArgs({
        platform: "darwin",
        pathExists: () => true,
      }),
    ).toEqual(["acp"]);
  });
});

describe("opencode-agy-acp plugin", () => {
  test("runs initialize -> session/new -> session/prompt and bridges allow permission", async () => {
    const permissionAsserts: OpenCodePermissionAssertInput[] = [];
    let permissionReply: Record<string, unknown> | undefined;

    const mock = createMockAcpServer((msg, send) => {
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === "session/new") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { sessionId: "agy-sess-1" },
        });
      } else if (msg.method === "session/prompt") {
        // Ask client for permission before finishing the prompt
        send({
          jsonrpc: "2.0",
          id: 99,
          method: "session/request_permission",
          params: {
            sessionId: "agy-sess-1",
            toolCall: {
              toolCallId: "tc-1",
              title: "Edit src/app.ts",
              kind: "edit",
              locations: [{ path: "src/app.ts" }],
            },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
        });
        // Hold prompt id so we resolve once permission reply arrives
        pendingPromptId = msg.id as number;
      } else if (msg.id === 99 && msg.result) {
        permissionReply = msg;
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-sess-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Edited src/app.ts successfully." },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: pendingPromptId,
          result: { stopReason: "end_turn" },
        });
      }
    });
    let pendingPromptId = 0;

    let registeredExecute!: (
      input: unknown,
      ctx: {
        sessionID: string;
        agent?: string;
        messageID?: string;
        id?: string;
        signal?: AbortSignal;
        progress?: (update: Readonly<Record<string, unknown>>) => Promise<void>;
      },
    ) => Promise<{
      content?: string;
      metadata?: Readonly<Record<string, unknown>>;
    }>;

    const fakeCtx: OpenCodePluginContextLike = {
      location: { directory: "/tmp/workspace" },
      permission: {
        assert: async (input) => {
          permissionAsserts.push(input);
        },
      },
      tool: {
        transform: async (fn) => {
          fn({
            add: (tool) => {
              if (tool.name === "agy") registeredExecute = tool.execute;
            },
          });
          return { dispose: async () => {} };
        },
      },
    };

    const plugin = createAgyAcpPlugin({ spawn: mock.spawner });
    const dispose = await plugin.setup(fakeCtx);

    const progressEvents: Array<Readonly<Record<string, unknown>>> = [];
    const result = await registeredExecute(
      { prompt: "Update src/app.ts" },
      {
        sessionID: "oc-sess-1",
        agent: "build",
        messageID: "msg-1",
        id: "call-1",
        progress: async (u) => {
          progressEvents.push(u);
        },
      },
    );

    expect(result.content).toBe(
      "Edited src/app.ts successfully.\n\n[agy_session_id: agy-sess-1]",
    );
    expect(result.metadata?.agySessionId).toBe("agy-sess-1");
    expect(result.metadata?.stopReason).toBe("end_turn");
    expect(permissionAsserts.length).toBe(1);
    expect(permissionAsserts[0]?.action).toBe("edit");
    expect(permissionAsserts[0]?.resources).toEqual(["src/app.ts"]);
    expect(permissionReply?.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    expect(progressEvents.length).toBeGreaterThan(0);

    await dispose();
  });

  test("maps OpenCode permission denial to ACP reject_once", async () => {
    let permissionReply: Record<string, unknown> | undefined;
    let pendingPromptId = 0;

    const mock = createMockAcpServer((msg, send) => {
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === "session/new") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { sessionId: "agy-sess-deny" },
        });
      } else if (msg.method === "session/prompt") {
        pendingPromptId = msg.id as number;
        send({
          jsonrpc: "2.0",
          id: 55,
          method: "session/request_permission",
          params: {
            sessionId: "agy-sess-deny",
            toolCall: {
              toolCallId: "tc-rm",
              title: "Run rm -rf /tmp/foo",
              kind: "execute",
              rawInput: { command: "rm -rf /tmp/foo" },
            },
            options: [
              { optionId: "allow_once", kind: "allow_once" },
              { optionId: "reject_once", kind: "reject_once" },
            ],
          },
        });
      } else if (msg.id === 55 && msg.result) {
        permissionReply = msg;
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-sess-deny",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Skipped command after denial." },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: pendingPromptId,
          result: { stopReason: "end_turn" },
        });
      }
    });

    let registeredExecute!: (
      input: unknown,
      ctx: { sessionID: string },
    ) => Promise<{ content?: string }>;

    const fakeCtx: OpenCodePluginContextLike = {
      location: { directory: "/tmp/workspace" },
      permission: {
        assert: async () => {
          throw new Error("Permission denied by rule");
        },
      },
      tool: {
        transform: async (fn) => {
          fn({
            add: (tool) => {
              if (tool.name === "agy") registeredExecute = tool.execute;
            },
          });
          return { dispose: async () => {} };
        },
      },
    };

    const plugin = createAgyAcpPlugin({ spawn: mock.spawner });
    const dispose = await plugin.setup(fakeCtx);
    const result = await registeredExecute(
      { prompt: "Clean /tmp/foo" },
      { sessionID: "oc-sess-2" },
    );

    expect(result.content).toBe(
      "Skipped command after denial.\n\n[agy_session_id: agy-sess-deny]",
    );
    expect(permissionReply?.result).toEqual({
      outcome: { outcome: "selected", optionId: "reject_once" },
    });

    await dispose();
  });

  test("replies -32601 to unknown server RPC requests so agent does not hang", async () => {
    let unknownReply: Record<string, unknown> | undefined;
    const mock = createMockAcpServer((msg, send) => {
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        send({
          jsonrpc: "2.0",
          id: 777,
          method: "fs/read_text_file",
          params: { path: "README.md" },
        });
      } else if (msg.id === 777) {
        unknownReply = msg;
      }
    });

    const client = new AcpClient({ spawn: mock.spawner });
    await client.ensureStarted();
    await new Promise((r) => setTimeout(r, 20));

    expect((unknownReply?.error as Record<string, unknown>)?.code).toBe(-32601);
    await client.close();
  });

  test("handles real agy acp 1.5.9 wire payloads (string id, allow/deny optionIds, args, usage)", async () => {
    const permissionAsserts: OpenCodePermissionAssertInput[] = [];
    let permissionReply: Record<string, unknown> | undefined;
    let pendingPromptId = 0;

    const mock = createMockAcpServer((msg, send) => {
      if (msg.method === "initialize") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
            agentInfo: { name: "Antigravity ACP Server", version: "1.5.9" },
          },
        });
      } else if (msg.method === "session/new") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            sessionId: "230f98dd-cc2e-419b-aefa-abc1d0677987",
            models: { currentModelId: "gemini-4-neon-high", availableModels: [] },
          },
        });
      } else if (msg.method === "session/prompt") {
        pendingPromptId = msg.id as number;
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "230f98dd-cc2e-419b-aefa-abc1d0677987",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "call_1",
              name: "run_command",
              status: "pending",
              kind: "execute",
              title: "echo agy-probe-ok",
              args: { CommandLine: "echo agy-probe-ok", BypassSandbox: true },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: "1",
          method: "session/request_permission",
          params: {
            sessionId: "230f98dd-cc2e-419b-aefa-abc1d0677987",
            toolCall: {
              sessionUpdate: "tool_call",
              toolCallId: "call_1",
              name: "run_command",
              args: { CommandLine: "echo agy-probe-ok", BypassSandbox: true },
              status: "pending",
              kind: "execute",
              title: "echo agy-probe-ok",
              rawInput: { CommandLine: "echo agy-probe-ok", BypassSandbox: true },
            },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          },
        });
      } else if (msg.id === "1" && msg.result) {
        permissionReply = msg;
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "230f98dd-cc2e-419b-aefa-abc1d0677987",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "call_1",
              name: "run_command",
              status: "completed",
              kind: "execute",
              title: "echo agy-probe-ok",
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "230f98dd-cc2e-419b-aefa-abc1d0677987",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "agy-probe-ok" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: pendingPromptId,
          result: {
            stopReason: "end_turn",
            usage: { inputTokens: 100, outputTokens: 12, totalTokens: 112 },
          },
        });
      }
    });

    let registeredExecute!: (
      input: unknown,
      ctx: { sessionID: string },
    ) => Promise<{
      content?: string;
      metadata?: Readonly<Record<string, unknown>>;
    }>;

    const fakeCtx: OpenCodePluginContextLike = {
      location: { directory: "/tmp/workspace" },
      permission: {
        assert: async (input) => {
          permissionAsserts.push(input);
        },
      },
      tool: {
        transform: async (fn) => {
          fn({
            add: (tool) => {
              if (tool.name === "agy") registeredExecute = tool.execute;
            },
          });
          return { dispose: async () => {} };
        },
      },
    };

    const plugin = createAgyAcpPlugin({ spawn: mock.spawner });
    const dispose = await plugin.setup(fakeCtx);
    const result = await registeredExecute(
      { prompt: "Run echo agy-probe-ok" },
      { sessionID: "oc-sess-wire" },
    );

    expect(result.content).toBe(
      "agy-probe-ok\n\n[agy_session_id: 230f98dd-cc2e-419b-aefa-abc1d0677987]",
    );
    expect(permissionAsserts[0]?.action).toBe("bash");
    expect(permissionAsserts[0]?.resources).toEqual(["echo agy-probe-ok"]);
    expect(permissionAsserts[0]?.metadata?.name).toBe("run_command");
    expect(permissionReply?.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow" },
    });
    expect(result.metadata?.usage).toEqual({
      inputTokens: 100,
      outputTokens: 12,
      totalTokens: 112,
    });
    expect(result.metadata?.toolCalls).toEqual([
      {
        id: "call_1",
        title: "echo agy-probe-ok",
        kind: "execute",
        status: "completed",
      },
    ]);

    await dispose();
  });

  test("starts fresh agy sessions by default, explicitly resumes session_id via session/load, and fails loudly on bad session_id", async () => {
    let newSessionCount = 0;
    const loadedSessions: string[] = [];

    const mock = createMockAcpServer((msg, send) => {
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === "session/new") {
        newSessionCount += 1;
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { sessionId: `agy-fresh-${newSessionCount}` },
        });
      } else if (msg.method === "session/load") {
        const params = msg.params as { sessionId: string };
        loadedSessions.push(params.sessionId);
        if (params.sessionId === "bad-session-id") {
          send({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message: "Session not found" },
          });
        } else {
          send({ jsonrpc: "2.0", id: msg.id, result: {} });
        }
      } else if (msg.method === "session/prompt") {
        const params = msg.params as { sessionId: string };
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `reply:${params.sessionId}` },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn" },
        });
      }
    });

    let registeredExecute!: (
      input: unknown,
      ctx: { sessionID: string },
    ) => Promise<{
      content?: string;
      metadata?: Readonly<Record<string, unknown>>;
    }>;

    const fakeCtx: OpenCodePluginContextLike = {
      location: { directory: "/tmp/workspace" },
      permission: { assert: async () => {} },
      tool: {
        transform: async (fn) => {
          fn({
            add: (tool) => {
              if (tool.name === "agy") registeredExecute = tool.execute;
            },
          });
          return { dispose: async () => {} };
        },
      },
    };

    const plugin = createAgyAcpPlugin({ spawn: mock.spawner });
    const dispose = await plugin.setup(fakeCtx);

    const first = await registeredExecute({ prompt: "one" }, { sessionID: "oc-1" });
    const second = await registeredExecute({ prompt: "two" }, { sessionID: "oc-1" });
    const resumed = await registeredExecute(
      { prompt: "three", session_id: "agy-fresh-1" },
      { sessionID: "oc-1" },
    );
    const bad = await registeredExecute(
      { prompt: "four", session_id: "bad-session-id" },
      { sessionID: "oc-1" },
    );

    expect(first.metadata?.agySessionId).toBe("agy-fresh-1");
    expect(second.metadata?.agySessionId).toBe("agy-fresh-2");
    expect(resumed.metadata?.agySessionId).toBe("agy-fresh-1");
    expect(loadedSessions).toEqual(["agy-fresh-1", "bad-session-id"]);
    expect(newSessionCount).toBe(2);
    expect(bad.metadata?.code).toBe("SESSION_LOAD_FAILED");
    expect(bad.content).toContain("AGY_ERROR [SESSION_LOAD_FAILED]");

    await dispose();
  });

  test("runs multiple agy calls concurrently and streams rich step progress", async () => {
    let sessionSeq = 0;
    const pendingPrompts: Array<{
      id: number | string;
      sessionId: string;
      send: (reply: Record<string, unknown>) => void;
    }> = [];

    const mock = createMockAcpServer((msg, send) => {
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === "session/new") {
        sessionSeq += 1;
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { sessionId: `agy-par-${sessionSeq}` },
        });
      } else if (msg.method === "session/prompt") {
        const params = msg.params as { sessionId: string };
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "plan",
              entries: [
                { content: "Inspect files", status: "in_progress" },
                { content: "Run tests", status: "pending" },
              ],
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-read-1",
              title: "Read file",
              kind: "read",
              status: "in_progress",
              locations: [{ path: "src/index.ts" }],
            },
          },
        });
        pendingPrompts.push({
          id: msg.id as number | string,
          sessionId: params.sessionId,
          send,
        });
        // Only resolve once BOTH concurrent prompts are in flight simultaneously!
        if (pendingPrompts.length === 2) {
          for (const item of pendingPrompts) {
            item.send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: item.sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: `done:${item.sessionId}` },
                },
              },
            });
            item.send({
              jsonrpc: "2.0",
              id: item.id,
              result: { stopReason: "end_turn" },
            });
          }
        }
      }
    });

    let registeredExecute!: (
      input: unknown,
      ctx: {
        sessionID: string;
        progress?: (u: Readonly<Record<string, unknown>>) => Promise<void>;
      },
    ) => Promise<{
      content?: string;
      metadata?: Readonly<Record<string, unknown>>;
    }>;

    const fakeCtx: OpenCodePluginContextLike = {
      location: { directory: "/tmp/workspace" },
      permission: { assert: async () => {} },
      tool: {
        transform: async (fn) => {
          fn({
            add: (tool) => {
              if (tool.name === "agy") registeredExecute = tool.execute;
            },
          });
          return { dispose: async () => {} };
        },
      },
    };

    const plugin = createAgyAcpPlugin({ spawn: mock.spawner });
    const dispose = await plugin.setup(fakeCtx);

    const progress1: Array<Readonly<Record<string, unknown>>> = [];
    const [r1, r2] = await Promise.all([
      registeredExecute(
        { prompt: "task 1" },
        { sessionID: "oc-par", progress: async (u) => { progress1.push(u); } },
      ),
      registeredExecute({ prompt: "task 2" }, { sessionID: "oc-par" }),
    ]);

    expect(r1.metadata?.agySessionId).toBe("agy-par-1");
    expect(r2.metadata?.agySessionId).toBe("agy-par-2");
    const lastProgress = progress1[progress1.length - 1];
    expect(lastProgress?.toolCalls).toEqual([
      {
        id: "tc-read-1",
        title: "Read file",
        kind: "read",
        status: "in_progress",
        detail: "src/index.ts",
      },
    ]);
    expect(lastProgress?.plan).toEqual([
      { content: "Inspect files", status: "in_progress", priority: undefined },
      { content: "Run tests", status: "pending", priority: undefined },
    ]);

    await dispose();
  });

  test("forwards AbortSignal to ACP session/cancel", async () => {
    const cancelledSessions: string[] = [];
    let pendingPromptId = 0;

    const mock = createMockAcpServer((msg, send) => {
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === "session/new") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { sessionId: "agy-cancel-1" },
        });
      } else if (msg.method === "session/prompt") {
        pendingPromptId = msg.id as number;
      } else if (msg.method === "session/cancel") {
        const params = msg.params as { sessionId: string };
        cancelledSessions.push(params.sessionId);
        send({
          jsonrpc: "2.0",
          id: pendingPromptId,
          error: { code: -32800, message: "Request cancelled" },
        });
      }
    });

    let registeredExecute!: (
      input: unknown,
      ctx: { sessionID: string; signal?: AbortSignal },
    ) => Promise<{ content?: string }>;

    const fakeCtx: OpenCodePluginContextLike = {
      location: { directory: "/tmp/workspace" },
      permission: { assert: async () => {} },
      tool: {
        transform: async (fn) => {
          fn({
            add: (tool) => {
              if (tool.name === "agy") registeredExecute = tool.execute;
            },
          });
          return { dispose: async () => {} };
        },
      },
    };

    const plugin = createAgyAcpPlugin({ spawn: mock.spawner });
    const dispose = await plugin.setup(fakeCtx);

    const controller = new AbortController();
    const turnPromise = registeredExecute(
      { prompt: "long running task" },
      { sessionID: "oc-cancel", signal: controller.signal },
    );

    await new Promise((r) => setTimeout(r, 15));
    controller.abort();

    await expect(turnPromise).rejects.toThrow("AGY_ACP_CANCELLED");
    expect(cancelledSessions).toEqual(["agy-cancel-1"]);

    await dispose();
  });

  test("returns structured AGY_ERROR [INVALID_ARGUMENT] on empty prompt", async () => {
    let registeredExecute!: (
      input: unknown,
      ctx: { sessionID: string },
    ) => Promise<{
      content?: string;
      metadata?: Readonly<Record<string, unknown>>;
    }>;

    const fakeCtx: OpenCodePluginContextLike = {
      location: { directory: "/tmp/workspace" },
      permission: { assert: async () => {} },
      tool: {
        transform: async (fn) => {
          fn({
            add: (tool) => {
              if (tool.name === "agy") registeredExecute = tool.execute;
            },
          });
          return { dispose: async () => {} };
        },
      },
    };

    const plugin = createAgyAcpPlugin();
    const dispose = await plugin.setup(fakeCtx);
    const res = await registeredExecute({ prompt: "   " }, { sessionID: "oc-empty" });

    expect(res.content).toContain("AGY_ERROR [INVALID_ARGUMENT]");
    expect(res.metadata?.error).toBe(true);
    expect(res.metadata?.code).toBe("INVALID_ARGUMENT");

    await dispose();
  });

  test("registers /agy command and opencode-agy-acp skill on OpenCode 2.x context", async () => {
    const commands: Array<{
      name: string;
      description?: string;
      execute: (input: OpenCodeCommandInvocationLike) => Promise<void>;
    }> = [];
    const skills = new Map<string, Record<string, unknown>>();
    const prompted: Array<Record<string, unknown>> = [];
    let disposedCount = 0;

    const fakeCtx: OpenCodePluginContextLike = {
      location: { directory: "/tmp/workspace" },
      permission: { assert: async () => {} },
      tool: {
        transform: async () => ({
          dispose: async () => {
            disposedCount += 1;
          },
        }),
      },
      command: {
        transform: async (fn) => {
          fn({
            add: (cmd) => {
              commands.push(cmd);
            },
          });
          return {
            dispose: async () => {
              disposedCount += 1;
            },
          };
        },
      },
      skill: {
        transform: async (fn) => {
          fn({
            get: (id) => skills.get(id),
            add: (skill) => {
              skills.set(skill.id, { ...skill });
            },
            update: (id, updater) => {
              const cur = skills.get(id);
              if (cur) updater(cur);
            },
          });
          return {
            dispose: async () => {
              disposedCount += 1;
            },
          };
        },
      },
      session: {
        prompt: async (input) => {
          prompted.push(input as unknown as Record<string, unknown>);
        },
      },
    };

    const plugin = createAgyAcpPlugin();
    const dispose = await plugin.setup(fakeCtx);

    expect(commands.length).toBe(1);
    expect(commands[0]?.name).toBe("agy");
    await commands[0]!.execute({
      sessionID: "oc-cmd-1",
      prompt: { text: "Review src/acp.ts", files: [{ uri: "file:///tmp/a.ts" }] },
      delivery: "steer",
    });

    expect(prompted.length).toBe(1);
    expect(prompted[0]?.sessionID).toBe("oc-cmd-1");
    expect(String(prompted[0]?.text)).toContain("Review src/acp.ts");
    expect(String(prompted[0]?.text)).toContain("gemini-4");
    expect(String(prompted[0]?.text)).toContain("gemini-4-carbon-{low|medium|high}");
    expect(String(prompted[0]?.text)).toContain("/goal");
    expect(String(prompted[0]?.text)).toContain("/worker");
    expect(String(prompted[0]?.text)).not.toContain("never a leading");
    expect(String(prompted[0]?.text)).not.toContain("flash-3.8");
    expect(String(prompted[0]?.text)).not.toContain("argon");
    expect(prompted[0]?.delivery).toBe("steer");

    const skill = skills.get("opencode-agy-acp");
    expect(skill).toBeDefined();
    expect(skill?.name).toBe("opencode-agy-acp");
    expect(String(skill?.content)).not.toContain("---\nname:");
    expect(String(skill?.content)).toContain("gemini-4-{neon|hydrogen}-{low|medium|high|xhigh}");
    expect(String(skill?.content)).toContain("gemini-4-carbon-{low|medium|high}");
    expect(String(skill?.content)).toContain("A leading `/` is an `agy` command, not plain text");
    expect(String(skill?.content)).toContain("Do not nudge interim status replies");
    expect(String(skill?.content)).not.toContain("natively keeps `session/prompt` open");
    expect(String(skill?.content)).not.toContain("flash-3.8");
    expect(String(skill?.content)).not.toContain("argon");

    await dispose();
    expect(disposedCount).toBe(3);
  });

  test("runs agy in background, bridges session-level permissions, survives foreground signal abort, and wakes via ctx.session.synthetic", async () => {
    const traceDir = mkdtempSync(path.join(tmpdir(), "agy-bg-test-"));
    const permissionAsserts: OpenCodePermissionAssertInput[] = [];
    const syntheticNotices: Array<Record<string, unknown>> = [];
    let finishPrompt!: () => void;
    let resolvePromptReceived!: () => void;
    const promptReceived = new Promise<void>((resolve) => {
      resolvePromptReceived = resolve;
    });

    const mock = createMockAcpServer((msg, send) => {
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === "session/new") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { sessionId: "agy-bg-sess-1" },
        });
      } else if (msg.method === "session/set_model") {
        send({ jsonrpc: "2.0", id: msg.id, result: {} });
      } else if (msg.method === "session/prompt") {
        const promptId = msg.id as number;
        pendingPromptId = promptId;
        finishPrompt = () => {
          send({
            jsonrpc: "2.0",
            id: 401,
            method: "session/request_permission",
            params: {
              sessionId: "agy-bg-sess-1",
              toolCall: {
                toolCallId: "tc-bg-edit",
                title: "Edit src/bg.ts",
                kind: "edit",
                locations: [{ path: "src/bg.ts" }],
              },
              options: [
                { optionId: "allow_once", kind: "allow_once" },
                { optionId: "reject_once", kind: "reject_once" },
              ],
            },
          });
        };
        resolvePromptReceived();
      } else if (msg.id === 401 && msg.result) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-bg-sess-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Background refactor complete." },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: pendingPromptId,
          result: { stopReason: "end_turn" },
        });
      }
    });
    let pendingPromptId = 0;

    const toolsMap = new Map<
      string,
      (input: unknown, ctx: OpenCodeToolContextLike) => Promise<OpenCodeToolResult>
    >();

    let resolveSynthetic!: () => void;
    const syntheticCalled = new Promise<void>((resolve) => {
      resolveSynthetic = resolve;
    });

    const fakeCtx: OpenCodePluginContextLike = {
      location: { directory: "/tmp/workspace" },
      permission: {
        assert: async (input) => {
          permissionAsserts.push(input);
        },
      },
      tool: {
        transform: async (fn) => {
          fn({
            add: (tool) => {
              toolsMap.set(tool.name, tool.execute);
            },
          });
          return { dispose: async () => {} };
        },
      },
      session: {
        synthetic: async (input) => {
          syntheticNotices.push(input as unknown as Record<string, unknown>);
          resolveSynthetic();
        },
      },
    };

    try {
      const plugin = createAgyAcpPlugin({ spawn: mock.spawner, traceDir });
      const dispose = await plugin.setup(fakeCtx);

      const agyExec = toolsMap.get("agy")!;
      const agyJobExec = toolsMap.get("agy_job")!;
      expect(agyExec).toBeDefined();
      expect(agyJobExec).toBeDefined();

      const fgAbort = new AbortController();
      const launchRes = await agyExec(
        { prompt: "Refactor src/bg.ts", background: true, model: "gemini-4-neon-medium" },
        {
          sessionID: "oc-bg-1",
          agent: "build",
          messageID: "msg-launch",
          id: "call-bg-1",
          signal: fgAbort.signal,
        },
      );

      expect(launchRes.metadata?.background).toBe(true);
      expect(launchRes.metadata?.status).toBe("running");
      expect(launchRes.metadata?.jobId).toBe("call-bg-1");
      expect(launchRes.metadata?.agySessionId).toBe("agy-bg-sess-1");
      expect(launchRes.content).toContain("[agy_job_id: call-bg-1]");
      expect(launchRes.content).toContain("[agy_session_id: agy-bg-sess-1]");

      // Aborting the original foreground call's signal AFTER detachment must NOT
      // cancel the background `agy` run!
      fgAbort.abort();

      const listRes = await agyJobExec({ action: "list" }, { sessionID: "oc-bg-1" });
      expect(listRes.content).toContain("call-bg-1 [running · bg");

      // Trigger background permission request + completion
      await promptReceived;
      finishPrompt();
      await syntheticCalled;

      expect(permissionAsserts.length).toBe(1);
      expect(permissionAsserts[0]?.action).toBe("edit");
      // Detached background permission check must omit completed foreground `source`
      expect(permissionAsserts[0]?.source).toBeUndefined();

      expect(syntheticNotices.length).toBe(1);
      expect(syntheticNotices[0]?.sessionID).toBe("oc-bg-1");
      expect(syntheticNotices[0]?.delivery).toBe("queue");
      expect(syntheticNotices[0]?.resume).toBe(true);
      expect(String(syntheticNotices[0]?.text)).toContain("Background refactor complete.");
      expect(String(syntheticNotices[0]?.text)).toContain("[agy_session_id: agy-bg-sess-1]");

      const traces = readSessionTraces("oc-bg-1", traceDir);
      expect(traces[0]?.status).toBe("completed");
      expect(traces[0]?.background).toBe(true);

      await dispose();
    } finally {
      rmSync(traceDir, { recursive: true, force: true });
    }
  });

  test("supports wait_ms auto-backgrounding, agy_job wait deduplication, wait signal isolation, and agy_job cancel", async () => {
    let sessionSeq = 0;
    const cancelledSessions: string[] = [];
    const pendingBySession = new Map<
      string,
      { id: number | string; send: (reply: Record<string, unknown>) => void }
    >();

    const mock = createMockAcpServer((msg, send) => {
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === "session/new") {
        sessionSeq += 1;
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { sessionId: `agy-wait-${sessionSeq}` },
        });
      } else if (msg.method === "session/prompt") {
        const params = msg.params as { sessionId: string };
        pendingBySession.set(params.sessionId, {
          id: msg.id as number | string,
          send,
        });
      } else if (msg.method === "session/cancel") {
        const params = msg.params as { sessionId: string };
        cancelledSessions.push(params.sessionId);
        const pending = pendingBySession.get(params.sessionId);
        if (pending) {
          pending.send({
            jsonrpc: "2.0",
            id: pending.id,
            error: { code: -32800, message: "Cancelled" },
          });
        }
      }
    });

    const syntheticNotices: Array<Record<string, unknown>> = [];
    const toolsMap = new Map<
      string,
      (input: unknown, ctx: OpenCodeToolContextLike) => Promise<OpenCodeToolResult>
    >();

    const fakeCtx: OpenCodePluginContextLike = {
      location: { directory: "/tmp/workspace" },
      permission: { assert: async () => {} },
      tool: {
        transform: async (fn) => {
          fn({
            add: (tool) => {
              toolsMap.set(tool.name, tool.execute);
            },
          });
          return { dispose: async () => {} };
        },
      },
      session: {
        synthetic: async (input) => {
          syntheticNotices.push(input as unknown as Record<string, unknown>);
        },
      },
    };

    const plugin = createAgyAcpPlugin({ spawn: mock.spawner, traceDir: false });
    const dispose = await plugin.setup(fakeCtx);
    const agyExec = toolsMap.get("agy")!;
    const agyJobExec = toolsMap.get("agy_job")!;

    // 1. Slow call with wait_ms=20 detaches into background automatically
    const detached = await agyExec(
      { prompt: "Slow audit", wait_ms: 20 },
      { sessionID: "oc-wait-sess", id: "job-wait-1" },
    );
    expect(detached.metadata?.background).toBe(true);
    expect(detached.metadata?.detachedReason).toBe("wait_ms");
    expect(detached.metadata?.jobId).toBe("job-wait-1");

    // 2. Aborting `agy_job({ action: "wait" })` stops waiting WITHOUT killing the job
    const waitAbort = new AbortController();
    const abortedWait = agyJobExec(
      { action: "wait", job_id: "job-wait-1" },
      { sessionID: "oc-wait-sess", signal: waitAbort.signal },
    );
    setTimeout(() => waitAbort.abort(), 10);
    await expect(abortedWait).rejects.toThrow("AGY_WAIT_ABORTED");
    expect(cancelledSessions).toEqual([]);

    // 3. Active `agy_job({ action: "wait" })` receives completion directly and
    //    suppresses a duplicate `ctx.session.synthetic` message
    const waitPromise = agyJobExec(
      { action: "wait", job_id: "job-wait-1" },
      { sessionID: "oc-wait-sess" },
    );
    const pending1 = pendingBySession.get("agy-wait-1")!;
    pending1.send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "agy-wait-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Audit finished." },
        },
      },
    });
    pending1.send({
      jsonrpc: "2.0",
      id: pending1.id,
      result: { stopReason: "end_turn" },
    });

    const waitedRes = await waitPromise;
    expect(waitedRes.content).toContain("Audit finished.");
    expect(waitedRes.metadata?.status).toBe("completed");
    expect(syntheticNotices.length).toBe(0);

    // 4. `agy_job({ action: "cancel" })` sends ACP `session/cancel` cleanly
    const toCancel = await agyExec(
      { prompt: "Long build", background: true },
      { sessionID: "oc-wait-sess", id: "job-cancel-2" },
    );
    expect(toCancel.metadata?.agySessionId).toBe("agy-wait-2");

    const cancelRes = await agyJobExec(
      { action: "cancel", job_id: "job-cancel-2" },
      { sessionID: "oc-wait-sess" },
    );
    expect(cancelRes.content).toContain("Cancelled 1 `agy` job");
    expect(cancelRes.metadata?.cancelledJobIds).toEqual(["job-cancel-2"]);
    expect(cancelledSessions).toEqual(["agy-wait-2"]);
    expect(syntheticNotices.length).toBe(0);

    await dispose();
  });

  test("handles TUI requestRunControl for mid-flight backgrounding ('b') and cancellation ('x')", async () => {
    const traceDir = mkdtempSync(path.join(tmpdir(), "agy-ctl-test-"));
    const cancelledSessions: string[] = [];
    let pendingPromptId = 0;

    const mock = createMockAcpServer((msg, send) => {
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === "session/new") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { sessionId: "agy-ctl-1" },
        });
      } else if (msg.method === "session/prompt") {
        pendingPromptId = msg.id as number;
      } else if (msg.method === "session/cancel") {
        const params = msg.params as { sessionId: string };
        cancelledSessions.push(params.sessionId);
        send({
          jsonrpc: "2.0",
          id: pendingPromptId,
          error: { code: -32800, message: "Cancelled" },
        });
      }
    });

    const syntheticNotices: Array<Record<string, unknown>> = [];
    const toolsMap = new Map<
      string,
      (input: unknown, ctx: OpenCodeToolContextLike) => Promise<OpenCodeToolResult>
    >();

    const fakeCtx: OpenCodePluginContextLike = {
      location: { directory: "/tmp/workspace" },
      permission: { assert: async () => {} },
      tool: {
        transform: async (fn) => {
          fn({
            add: (tool) => {
              toolsMap.set(tool.name, tool.execute);
            },
          });
          return { dispose: async () => {} };
        },
      },
      session: {
        synthetic: async (input) => {
          syntheticNotices.push(input as unknown as Record<string, unknown>);
        },
      },
    };

    try {
      const plugin = createAgyAcpPlugin({ spawn: mock.spawner, traceDir });
      const dispose = await plugin.setup(fakeCtx);
      const agyExec = toolsMap.get("agy")!;
      const agyJobExec = toolsMap.get("agy_job")!;

      // Start a blocking foreground `agy` call
      const fgPromise = agyExec(
        { prompt: "Deep repo analysis" },
        { sessionID: "oc-ctl", id: "run-ctl-1" },
      );

      // Wait briefly for ACP session setup, then press `b` from TUI to detach!
      await new Promise((r) => setTimeout(r, 25));
      requestRunControl("oc-ctl", "run-ctl-1", "background", traceDir);

      const detachedRes = await fgPromise;
      expect(detachedRes.metadata?.background).toBe(true);
      expect(detachedRes.metadata?.detachedReason).toBe("tui");

      // Now press `x` from TUI to cancel the detached background run!
      requestRunControl("oc-ctl", "run-ctl-1", "cancel", traceDir);

      const waitCancelled = await agyJobExec(
        { action: "wait", job_id: "run-ctl-1", timeout_ms: 2_000 },
        { sessionID: "oc-ctl" },
      );
      expect(waitCancelled.metadata?.status).toBe("cancelled");
      expect(cancelledSessions).toEqual(["agy-ctl-1"]);

      const traces = readSessionTraces("oc-ctl", traceDir);
      expect(traces[0]?.status).toBe("cancelled");
      expect(traces[0]?.background).toBe(true);

      await dispose();
    } finally {
      rmSync(traceDir, { recursive: true, force: true });
    }
  });

  test("holds ACP session open across post-prompt background run_command wakeup and follow-up tool calls without premature completion", async () => {
    const permissionAsserts: OpenCodePermissionAssertInput[] = [];
    const syntheticNotices: Array<Record<string, unknown>> = [];
    let finishBgMakeCheck!: () => void;
    let resolvePromptReceived!: () => void;
    const promptReceived = new Promise<void>((resolve) => {
      resolvePromptReceived = resolve;
    });

    const mock = createMockAcpServer((msg, send) => {
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === "session/new") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { sessionId: "agy-wakeup-1" },
        });
      } else if (msg.method === "session/prompt") {
        // Turn 1: `make check` backgrounds (`status: "in_progress"`), `agy` emits
        // an interim status line, and `session/prompt` resolves early!
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-wakeup-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "call_make_check",
              name: "run_command",
              kind: "execute",
              status: "in_progress",
              title: "make check",
              args: { CommandLine: "make check", WaitMsBeforeAsync: 5000 },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-wakeup-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Running make check…" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn" },
        });

        finishBgMakeCheck = () => {
          // Background `make check` finishes AFTER `session/prompt` resolved!
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "agy-wakeup-1",
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "call_make_check",
                name: "run_command",
                kind: "execute",
                status: "completed",
                title: "make check",
              },
            },
          });
          // Reactive wakeup LLM step 1: calls `git commit` (with usage_update right before tool_call!)
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "agy-wakeup-1",
              update: { sessionUpdate: "usage_update", used: 12000, size: 1048576 },
            },
          });
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "agy-wakeup-1",
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "call_git_commit",
                name: "run_command",
                kind: "execute",
                status: "pending",
                title: "git commit -m 'fix'",
                args: { CommandLine: "git commit -m 'fix'" },
              },
            },
          });
          send({
            jsonrpc: "2.0",
            id: "perm_commit",
            method: "session/request_permission",
            params: {
              sessionId: "agy-wakeup-1",
              toolCall: {
                toolCallId: "call_git_commit",
                name: "run_command",
                kind: "execute",
                title: "git commit -m 'fix'",
                args: { CommandLine: "git commit -m 'fix'" },
              },
              options: [
                { optionId: "allow", kind: "allow_once" },
                { optionId: "deny", kind: "reject_once" },
              ],
            },
          });
        };
        resolvePromptReceived();
      } else if (msg.id === "perm_commit" && msg.result) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-wakeup-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "call_git_commit",
              name: "run_command",
              kind: "execute",
              status: "completed",
              title: "git commit -m 'fix'",
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-wakeup-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "\n\nChecks passed and committed a89320a.",
              },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-wakeup-1",
            update: { sessionUpdate: "usage_update", used: 12450, size: 1048576 },
          },
        });
      }
    });

    let resolveSynthetic!: () => void;
    const syntheticDone = new Promise<void>((resolve) => {
      resolveSynthetic = resolve;
    });

    const toolsMap = new Map<
      string,
      (input: unknown, ctx: OpenCodeToolContextLike) => Promise<OpenCodeToolResult>
    >();

    const fakeCtx: OpenCodePluginContextLike = {
      location: { directory: "/tmp/workspace" },
      permission: {
        assert: async (req) => {
          permissionAsserts.push(req);
        },
      },
      tool: {
        transform: async (fn) => {
          fn({
            add: (tool) => {
              toolsMap.set(tool.name, tool.execute);
            },
          });
          return { dispose: async () => {} };
        },
      },
      session: {
        synthetic: async (input) => {
          syntheticNotices.push(input as unknown as Record<string, unknown>);
          resolveSynthetic();
        },
      },
    };

    const plugin = createAgyAcpPlugin({
      spawn: mock.spawner,
      traceDir: false,
      postPromptSettleMs: 25,
    });
    const dispose = await plugin.setup(fakeCtx);
    const agyExec = toolsMap.get("agy")!;
    const agyJobExec = toolsMap.get("agy_job")!;

    await agyExec(
      { prompt: "Run make check and commit", background: true },
      { sessionID: "oc-wakeup", id: "job-wakeup-1" },
    );

    await promptReceived;
    await new Promise((r) => setTimeout(r, 40));

    // Must NOT have fired a premature completion notice on "Running make check…"
    expect(syntheticNotices.length).toBe(0);
    const midStatus = await agyJobExec(
      { action: "status", job_id: "job-wakeup-1" },
      { sessionID: "oc-wakeup" },
    );
    expect(midStatus.metadata?.status).toBe("running");

    // Now finish `make check` -> triggers `git commit` permission + final wakeup text
    finishBgMakeCheck();
    await syntheticDone;

    expect(permissionAsserts.length).toBe(1);
    expect(permissionAsserts[0]?.resources).toEqual(["git commit -m 'fix'"]);
    expect(syntheticNotices.length).toBe(1);
    const finalNotice = String(syntheticNotices[0]?.text);
    expect(finalNotice).toContain("Running make check…");
    expect(finalNotice).toContain("Checks passed and committed a89320a.");
    expect(finalNotice).toContain("[agy_session_id: agy-wakeup-1]");

    await dispose();
  });

  test("does not hold session open on IsDaemon: true run_command", async () => {
    const mock = createMockAcpServer((msg, send) => {
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === "session/new") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { sessionId: "agy-daemon-1" },
        });
      } else if (msg.method === "session/prompt") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-daemon-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "call_daemon",
              name: "run_command",
              kind: "execute",
              status: "in_progress",
              title: "bun run dev",
              args: { CommandLine: "bun run dev", IsDaemon: true },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-daemon-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Dev server started." },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn" },
        });
      }
    });

    let agyExec!: (
      input: unknown,
      ctx: OpenCodeToolContextLike,
    ) => Promise<OpenCodeToolResult>;

    const fakeCtx: OpenCodePluginContextLike = {
      location: { directory: "/tmp/workspace" },
      permission: { assert: async () => {} },
      tool: {
        transform: async (fn) => {
          fn({
            add: (tool) => {
              if (tool.name === "agy") agyExec = tool.execute;
            },
          });
          return { dispose: async () => {} };
        },
      },
    };

    const plugin = createAgyAcpPlugin({ spawn: mock.spawner, traceDir: false });
    const dispose = await plugin.setup(fakeCtx);

    const res = await agyExec(
      { prompt: "Start dev server", timeout_ms: 1_000 },
      { sessionID: "oc-daemon" },
    );
    expect(res.content).toContain("Dev server started.");
    expect(res.metadata?.stopReason).toBe("end_turn");

    await dispose();
  });
});

describe("errors and markdown helpers", () => {
  test("classifies structured AGY_ERROR codes and scrubs secrets", () => {
    expect(classifyAgyError(new Error("AGY_ACP_TIMEOUT: prompt exceeded 1000ms"))).toBe("TIMEOUT");
    expect(classifyAgyError(new Error("spawn agy ENOENT"))).toBe("AGY_NOT_FOUND");
    expect(classifyAgyError(new Error("401 Unauthenticated"))).toBe("AUTH_REQUIRED");
    expect(classifyAgyError(new Error("429 RESOURCE_EXHAUSTED quota"))).toBe("QUOTA_EXHAUSTED");
    expect(classifyAgyError(new Error("Unknown model foo"))).toBe("MODEL_NOT_FOUND");
    expect(classifyAgyError(new Error("something else"))).toBe("AGY_FAILED");

    const timeoutRes = formatAgyErrorResult(
      new Error("AGY_ACP_TIMEOUT: prompt exceeded 60000ms (session_id=s-1)"),
      { agySessionId: "s-1", timeoutMs: 60_000, partialOutput: "halfway done" },
    );
    expect(timeoutRes.content).toContain("AGY_ERROR [TIMEOUT]");
    expect(timeoutRes.content).toContain('session_id="s-1"');
    expect(timeoutRes.metadata.suggestedNextTimeoutMs).toBe(30 * 60 * 1000);
    expect(timeoutRes.metadata.timedOut).toBe(true);

    expect(scrubSecrets("Authorization: Bearer ya29.supersecretvalue123456")).toBe(
      "Authorization: Bearer [REDACTED]",
    );
  });

  test("parses frontmatter markdown and substitutes $ARGUMENTS", () => {
    const parsed = parseFrontmatterMarkdown("---\ndescription: Test cmd\n---\nRun $ARGUMENTS");
    expect(parsed.frontmatter.description).toBe("Test cmd");
    expect(buildAgyCommandPrompt(parsed.body, "fix tests")).toBe("Run fix tests");
  });

  test("collapses consecutive identical trace steps while preserving order and status changes", () => {
    const collapsed = collapseConsecutiveSteps([
      { id: "1", title: "pnpm test", status: "completed" },
      { id: "2", title: "Run manage_task", status: "completed" },
      { id: "3", title: "Run manage_task", status: "completed" },
      { id: "4", title: "Run manage_task", status: "completed" },
      { id: "5", title: "Run manage_task", status: "in_progress" },
      { id: "6", title: "pnpm build", status: "in_progress" },
      { id: "7", title: "Run manage_task", status: "completed" },
    ]);

    expect(collapsed.map((c) => `${c.icon} ${c.text}${c.count > 1 ? ` (×${c.count})` : ""}`)).toEqual([
      "✓ pnpm test",
      "✓ Run manage_task (×3)",
      "› Run manage_task",
      "› pnpm build",
      "✓ Run manage_task",
    ]);
  });

  test("groups runs into Running, Recently interrupted, and Recently completed sorted by completedAt desc", () => {
    const groups = groupAndSortRuns([
      // Started early in bg (t=100), still running
      { id: "run-bg-old", status: "running" as const, startedAt: 100, updatedAt: 950 },
      // Started later (t=200), completed early (t=300)
      { id: "done-early", status: "completed" as const, startedAt: 200, completedAt: 300 },
      // Started early (t=150), completed late (t=850) — must rank ABOVE done-early!
      { id: "done-late", status: "completed" as const, startedAt: 150, completedAt: 850 },
      // Interrupted runs (cancelled + error), ordered by completedAt desc
      { id: "err-older", status: "error" as const, startedAt: 250, completedAt: 400 },
      { id: "cancel-newer", status: "cancelled" as const, startedAt: 180, completedAt: 700 },
      // Newer active streaming run (t=600) — must rank at top of Running
      { id: "run-fg-new", status: "streaming" as const, startedAt: 600, updatedAt: 610 },
    ]);

    expect(groups.map((g) => ({ key: g.key, label: g.label, ids: g.runs.map((r) => r.id) }))).toEqual([
      {
        key: "running",
        label: "Running",
        ids: ["run-fg-new", "run-bg-old"],
      },
      {
        key: "interrupted",
        label: "Recently interrupted",
        ids: ["cancel-newer", "err-older"],
      },
      {
        key: "completed",
        label: "Recently completed",
        ids: ["done-late", "done-early"],
      },
    ]);
  });

  test("preserves chronological order when older message runs are evicted from trace store and retains active runs on trim", () => {
    const makeTrace = (
      id: string,
      status: AgyTraceRun["status"],
      startedAt: number,
      completedAt?: number,
    ): AgyTraceRun => ({
      id,
      status,
      prompt: `prompt-${id}`,
      startedAt,
      completedAt,
      updatedAt: completedAt ?? startedAt + 5,
      toolCallCount: 1,
      toolCalls: [],
      plan: [],
      charsReceived: 0,
    });

    // Long-lived active background run started first, followed by 5 settled runs;
    // trimming to maxRuns=3 must keep the active run + 2 most recently completed runs.
    const trimmed = trimSessionTraces(
      [
        makeTrace("bg-active", "running", 100),
        makeTrace("s1", "completed", 200, 250),
        makeTrace("s2", "completed", 300, 900),
        makeTrace("s3", "completed", 400, 450),
        makeTrace("s4", "completed", 500, 800),
      ],
      3,
    );
    expect(trimmed.map((r) => r.id)).toEqual(["bg-active", "s2", "s4"]);

    // Simulate evicted ancient message-only runs (no timestamps) + newer trace runs:
    // ancient runs must appear at the bottom of Recently completed, never above active or newer runs.
    const merged = mergeTraceAndMessageRuns(
      trimmed,
      [
        { id: "ancient-1", status: "completed" as const, prompt: "old 1" },
        { id: "ancient-2", status: "completed" as const, prompt: "old 2" },
        { id: "bg-active", status: "completed" as const, prompt: "prompt-bg-active", startedAt: 100 },
        { id: "s2", status: "completed" as const, prompt: "prompt-s2", startedAt: 300, completedAt: 900 },
        { id: "s4", status: "completed" as const, prompt: "prompt-s4", startedAt: 500, completedAt: 800 },
      ],
      {
        sessionIdle: false,
        now: 1_000,
        fromTraceRun: (run, effectiveStatus) => ({
          id: run.id,
          status: effectiveStatus,
          prompt: run.prompt,
          startedAt: run.startedAt,
          completedAt: run.completedAt,
          updatedAt: run.updatedAt,
        }),
      },
    );

    const grouped = groupAndSortRuns(merged);
    expect(grouped.map((g) => ({ key: g.key, ids: g.runs.map((r) => r.id) }))).toEqual([
      { key: "running", ids: ["bg-active"] },
      { key: "completed", ids: ["s2", "s4", "ancient-2", "ancient-1"] },
    ]);
  });

  test("consolidates multi-turn runs sharing agySessionId into one chronological trajectory and computes active duration without idle inflation", () => {
    const turns: AgyTraceRun[] = [
      {
        id: "call-1",
        status: "cancelled",
        cancelSource: "steer",
        background: true,
        prompt: "Initial worker brief",
        agySessionId: "90c4cf47-1111-2222-3333-444444444444",
        model: "gemini-4-neon-medium",
        startedAt: 1_000,
        completedAt: 61_000,
        updatedAt: 61_000,
        toolCallCount: 12,
        toolCalls: [{ id: "tc-1", title: "Read file", status: "completed" }],
        plan: [],
        charsReceived: 100,
      },
      {
        id: "call-2",
        status: "cancelled",
        cancelSource: "steer",
        background: true,
        prompt: "Owner correction: use 50",
        agySessionId: "90c4cf47-1111-2222-3333-444444444444",
        startedAt: 62_000,
        completedAt: 75_000,
        updatedAt: 75_000,
        toolCallCount: 3,
        toolCalls: [{ id: "tc-2", title: "Edit config", status: "completed" }],
        plan: [],
        charsReceived: 40,
      },
      {
        id: "call-3",
        status: "running",
        background: true,
        prompt: "Owner correction again: use 25",
        agySessionId: "90c4cf47-1111-2222-3333-444444444444",
        startedAt: 100_000, // 25s idle gap between call-2 and call-3
        updatedAt: 110_000,
        currentActivity: "Running tests",
        toolCallCount: 5,
        toolCalls: [{ id: "tc-3", title: "pytest", status: "in_progress" }],
        plan: [{ content: "Verify 25 iterations", status: "in_progress" }],
        charsReceived: 20,
      },
      {
        id: "unrelated-call",
        status: "completed",
        prompt: "Separate session task",
        agySessionId: "aaaa1111-bbbb-cccc-dddd-eeeeeeeeeeee",
        startedAt: 2_000,
        completedAt: 8_000,
        updatedAt: 8_000,
        toolCallCount: 2,
        toolCalls: [],
        plan: [],
        charsReceived: 50,
      },
    ];

    const consolidated = consolidateRunsBySession(turns);
    expect(consolidated.length).toBe(2);

    const mainSession = consolidated[0]!;
    expect(mainSession.id).toBe("session:90c4cf47-1111-2222-3333-444444444444");
    expect(mainSession.status).toBe("running");
    expect(mainSession.background).toBe(true);
    // Model carries forward from call-1 even when call-2/call-3 omitted `model`
    expect(mainSession.model).toBe("gemini-4-neon-medium");
    expect(mainSession.prompt).toBe("Owner correction again: use 25");
    expect(mainSession.toolCallCount).toBe(20);
    expect(mainSession.turns.map((t) => t.id)).toEqual(["call-1", "call-2", "call-3"]);
    expect(mainSession.controlTargetIds).toEqual([
      "session:90c4cf47-1111-2222-3333-444444444444",
      "call-3",
    ]);

    // Active runtime at now=120_000: (61s - 1s) + (75s - 62s) + (120s - 100s) = 60s + 13s + 20s = 93s
    // (excludes the 1s and 25s gaps between turns)
    expect(computeTurnsDurationMs(mainSession.turns, 120_000)).toBe(93_000);

    // Once call-3 finishes as completed, the overall session status is completed (not cancelled!)
    const settledConsolidated = consolidateRunsBySession([
      turns[0]!,
      turns[1]!,
      { ...turns[2]!, status: "completed", completedAt: 130_000, updatedAt: 130_000 },
    ]);
    expect(settledConsolidated.length).toBe(1);
    expect(settledConsolidated[0]?.status).toBe("completed");
    expect(settledConsolidated[0]?.completedAt).toBe(130_000);
  });

  test("steers an active session_id by default without parallel subprocesses or duplicate synthetic wakeups", async () => {
    const traceDir = mkdtempSync(path.join(tmpdir(), "agy-steer-test-"));
    const syntheticNotices: Array<Record<string, unknown>> = [];
    let activeProcs = 0;
    let maxConcurrentProcs = 0;
    const cancelledTurns: number[] = [];
    const promptsSeen: string[] = [];

    let turnCounter = 0;
    const turnStartedResolvers = new Map<number, () => void>();
    const waitTurnPrompt = (n: number) =>
      new Promise<void>((resolve) => {
        if (promptsSeen.length >= n) {
          resolve();
          return;
        }
        turnStartedResolvers.set(n, resolve);
      });

    let finishTurn3!: () => void;
    let resolveSyntheticDone!: () => void;
    const syntheticDone = new Promise<void>((resolve) => {
      resolveSyntheticDone = resolve;
    });

    const spawner: AcpSpawner = () => {
      activeProcs += 1;
      if (activeProcs > maxConcurrentProcs) maxConcurrentProcs = activeProcs;

      let currentTurn = 0;
      let pendingPromptId: number | string = 0;
      const singleMock = createMockAcpServer((msg, send) => {
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new") {
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: { sessionId: "90c4cf47-steer" },
          });
        } else if (msg.method === "session/load") {
          send({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else if (msg.method === "session/set_model") {
          send({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else if (msg.method === "session/prompt") {
          turnCounter += 1;
          currentTurn = turnCounter;
          pendingPromptId = msg.id as number | string;
          const p = msg.params as { prompt: Array<{ text: string }> };
          promptsSeen.push(p.prompt[0]?.text ?? "");
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "90c4cf47-steer",
              update: {
                sessionUpdate: "tool_call",
                toolCallId: `tc-${currentTurn}`,
                title: `step-${currentTurn}`,
                status: "completed",
              },
            },
          });
          if (currentTurn === 3) {
            finishTurn3 = () => {
              send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "90c4cf47-steer",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Applied 25 iterations." },
                  },
                },
              });
              send({
                jsonrpc: "2.0",
                id: pendingPromptId,
                result: { stopReason: "end_turn" },
              });
            };
          }
          turnStartedResolvers.get(currentTurn)?.();
        } else if (msg.method === "session/cancel") {
          cancelledTurns.push(currentTurn);
          // Exercise both JSON-RPC error (-32800) and ACP-spec `{ stopReason: "cancelled" }`!
          if (currentTurn === 1) {
            send({
              jsonrpc: "2.0",
              id: pendingPromptId,
              error: { code: -32800, message: "Cancelled" },
            });
          } else {
            send({
              jsonrpc: "2.0",
              id: pendingPromptId,
              result: { stopReason: "cancelled" },
            });
          }
        }
      });

      const proc = singleMock.spawner({ cmd: ["agy", "acp"], env: {} });
      void proc.exited.then(() => {
        activeProcs -= 1;
      });
      return proc;
    };

    const toolsMap = new Map<
      string,
      (input: unknown, ctx: OpenCodeToolContextLike) => Promise<OpenCodeToolResult>
    >();

    const fakeCtx: OpenCodePluginContextLike = {
      location: { directory: "/tmp/workspace" },
      permission: { assert: async () => {} },
      tool: {
        transform: async (fn) => {
          fn({
            add: (tool) => {
              toolsMap.set(tool.name, tool.execute);
            },
          });
          return { dispose: async () => {} };
        },
      },
      session: {
        synthetic: async (input) => {
          syntheticNotices.push(input as unknown as Record<string, unknown>);
          if ((input as { resume?: boolean }).resume === true) {
            resolveSyntheticDone();
          }
        },
      },
    };

    try {
      const plugin = createAgyAcpPlugin({ spawn: spawner, traceDir });
      const dispose = await plugin.setup(fakeCtx);
      const agyExec = toolsMap.get("agy")!;

      // 1. Launch initial background worker
      const r1 = await agyExec(
        {
          prompt: "Worker initial brief",
          model: "gemini-4-neon-medium",
          background: true,
        },
        { sessionID: "oc-steer", id: "call-1" },
      );
      expect(r1.metadata?.agySessionId).toBe("90c4cf47-steer");
      await waitTurnPrompt(1);

      // 2. Mid-flight steer #1 ("maybe every 50?")
      const r2 = await agyExec(
        {
          session_id: "90c4cf47-steer",
          prompt: "Correction 1: use 50",
          background: true,
        },
        { sessionID: "oc-steer", id: "call-2" },
      );
      expect(r2.metadata?.sessionDelivery).toBe("steer");
      await waitTurnPrompt(2);
      expect(cancelledTurns).toEqual([1]);
      expect(syntheticNotices.length).toBe(0);

      // 3. Mid-flight steer #2 ("actually every 25!")
      const r3 = await agyExec(
        {
          session_id: "90c4cf47-steer",
          prompt: "Correction 2: use 25",
          background: true,
        },
        { sessionID: "oc-steer", id: "call-3" },
      );
      expect(r3.metadata?.sessionDelivery).toBe("steer");
      await waitTurnPrompt(3);
      expect(cancelledTurns).toEqual([1, 2]);
      expect(syntheticNotices.length).toBe(0);

      // Never spawned parallel subprocesses against the same session!
      expect(maxConcurrentProcs).toBe(1);

      // Finish turn 3 -> exactly ONE synthetic wakeup delivered!
      finishTurn3();
      await syntheticDone;

      expect(promptsSeen).toEqual([
        "Worker initial brief",
        "Correction 1: use 50",
        "Correction 2: use 25",
      ]);
      expect(syntheticNotices.length).toBe(1);
      expect(syntheticNotices[0]?.resume).toBe(true);
      expect(String(syntheticNotices[0]?.text)).toContain("Applied 25 iterations.");

      const consolidated = consolidateRunsBySession(
        readSessionTraces("oc-steer", traceDir),
      );
      expect(consolidated.length).toBe(1);
      expect(consolidated[0]?.status).toBe("completed");
      expect(consolidated[0]?.turns.length).toBe(3);
      expect(consolidated[0]?.toolCallCount).toBe(3);

      await dispose();
    } finally {
      rmSync(traceDir, { recursive: true, force: true });
    }
  });

  test("queues follow-up prompts sequentially when delivery is 'queue' and cancels entire session from TUI", async () => {
    const traceDir = mkdtempSync(path.join(tmpdir(), "agy-queue-test-"));
    const syntheticNotices: Array<Record<string, unknown>> = [];
    let activeProcs = 0;
    let maxConcurrentProcs = 0;
    let turnCounter = 0;
    let finishTurn1!: () => void;
    let finishTurn2!: () => void;
    const turnStarted = new Map<number, () => void>();
    const waitTurn = (n: number) =>
      new Promise<void>((resolve) => {
        if (turnCounter >= n) {
          resolve();
          return;
        }
        turnStarted.set(n, resolve);
      });

    let resolveFinalSynthetic!: () => void;
    const finalSynthetic = new Promise<void>((resolve) => {
      resolveFinalSynthetic = resolve;
    });

    const spawner: AcpSpawner = () => {
      activeProcs += 1;
      if (activeProcs > maxConcurrentProcs) maxConcurrentProcs = activeProcs;
      const singleMock = createMockAcpServer((msg, send) => {
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new") {
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: { sessionId: "agy-queue-sess" },
          });
        } else if (msg.method === "session/load") {
          send({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else if (msg.method === "session/prompt") {
          turnCounter += 1;
          const t = turnCounter;
          const id = msg.id;
          if (t === 1) {
            finishTurn1 = () => {
              send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "agy-queue-sess",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Step 1 done." },
                  },
                },
              });
              send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
            };
          } else if (t === 2) {
            finishTurn2 = () => {
              send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "agy-queue-sess",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Step 2 done." },
                  },
                },
              });
              send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
            };
          }
          pendingId = id;
          turnStarted.get(t)?.();
        } else if (msg.method === "session/cancel") {
          send({
            jsonrpc: "2.0",
            id: pendingId,
            result: { stopReason: "cancelled" },
          });
        }
      });
      let pendingId: unknown = 0;
      const proc = singleMock.spawner({ cmd: ["agy", "acp"], env: {} });
      void proc.exited.then(() => {
        activeProcs -= 1;
      });
      return proc;
    };

    const toolsMap = new Map<
      string,
      (input: unknown, ctx: OpenCodeToolContextLike) => Promise<OpenCodeToolResult>
    >();

    const fakeCtx: OpenCodePluginContextLike = {
      location: { directory: "/tmp/workspace" },
      permission: { assert: async () => {} },
      tool: {
        transform: async (fn) => {
          fn({
            add: (tool) => {
              toolsMap.set(tool.name, tool.execute);
            },
          });
          return { dispose: async () => {} };
        },
      },
      session: {
        synthetic: async (input) => {
          syntheticNotices.push(input as unknown as Record<string, unknown>);
          if ((input as { resume?: boolean }).resume === true) {
            resolveFinalSynthetic();
          }
        },
      },
    };

    try {
      const plugin = createAgyAcpPlugin({ spawn: spawner, traceDir });
      const dispose = await plugin.setup(fakeCtx);
      const agyExec = toolsMap.get("agy")!;

      await agyExec(
        { prompt: "Step 1", background: true },
        { sessionID: "oc-queue", id: "q-1" },
      );
      await waitTurn(1);

      const q2 = await agyExec(
        {
          session_id: "agy-queue-sess",
          prompt: "Step 2",
          delivery: "queue",
          background: true,
        },
        { sessionID: "oc-queue", id: "q-2" },
      );
      expect(q2.metadata?.sessionDelivery).toBe("queue");
      expect(q2.metadata?.queued).toBe(true);
      expect(turnCounter).toBe(1); // Step 2 has NOT started while Step 1 is running!

      finishTurn1();
      await waitTurn(2);
      expect(maxConcurrentProcs).toBe(1);
      // Turn 1 recorded passively (`resume: false`) without waking OpenCode early
      expect(syntheticNotices.length).toBe(1);
      expect(syntheticNotices[0]?.resume).toBe(false);
      expect(String(syntheticNotices[0]?.text)).toContain("Step 1 done.");

      finishTurn2();
      await finalSynthetic;
      expect(syntheticNotices.length).toBe(2);
      expect(syntheticNotices[1]?.resume).toBe(true);
      expect(String(syntheticNotices[1]?.text)).toContain("Step 2 done.");

      // Now enqueue two more turns (q-3 running + q-4 queued) and cancel the whole session via TUI `session:<id>`
      const agyJobExec = toolsMap.get("agy_job")!;
      await agyExec(
        { session_id: "agy-queue-sess", prompt: "Step 3", background: true },
        { sessionID: "oc-queue", id: "q-3" },
      );
      await waitTurn(3);
      await agyExec(
        {
          session_id: "agy-queue-sess",
          prompt: "Step 4",
          delivery: "queue",
          background: true,
        },
        { sessionID: "oc-queue", id: "q-4" },
      );

      requestRunControl("oc-queue", "session:agy-queue-sess", "cancel", traceDir);

      const waitAfterCancel = await agyJobExec(
        { action: "wait", job_id: "agy-queue-sess", timeout_ms: 2_000 },
        { sessionID: "oc-queue" },
      );
      expect(waitAfterCancel.metadata?.status).toBe("cancelled");

      const listAfter = await agyJobExec(
        { action: "list" },
        { sessionID: "oc-queue" },
      );
      expect(listAfter.content).toContain("q-3 [cancelled");
      expect(listAfter.content).toContain("q-4 [cancelled");

      await dispose();
    } finally {
      rmSync(traceDir, { recursive: true, force: true });
    }
  });

  test("ages out zombie running traces even when sessionIdle is false, cleans up orphaned trace cancels, and preserves control requests across hot-reloaded plugin instances", async () => {
    const traceDir = mkdtempSync(path.join(tmpdir(), "agy-zombie-test-"));
    try {
      // 1. Even when `sessionIdle` is false (another run is active), a dead trace
      //    entry with no heartbeat (`now - updatedAt > staleZombieMs`) must age out
      //    to `error` with `completedAt` frozen at `updatedAt` instead of ticking forever.
      const deadTrace: AgyTraceRun = {
        id: "dead-bg-1",
        status: "running",
        background: true,
        prompt: "Old run from before restart",
        agySessionId: "dead-sess-1",
        startedAt: 1_000,
        updatedAt: 5_000,
        toolCallCount: 8,
        toolCalls: [],
        plan: [],
        charsReceived: 0,
      };
      const liveTrace: AgyTraceRun = {
        id: "live-bg-2",
        status: "running",
        background: true,
        prompt: "Active run right now",
        agySessionId: "live-sess-2",
        startedAt: 95_000,
        updatedAt: 99_500,
        toolCallCount: 3,
        toolCalls: [],
        plan: [],
        charsReceived: 0,
      };

      const mergedBusy = mergeTraceAndMessageRuns(
        [deadTrace, liveTrace],
        [],
        {
          sessionIdle: false,
          now: 100_000,
          staleZombieMs: 15_000,
          fromTraceRun: (r, effectiveStatus) => ({
            ...r,
            status: effectiveStatus,
          }),
        },
      );
      const consolidated = consolidateRunsBySession(mergedBusy);
      const deadSession = consolidated.find((c) => c.agySessionId === "dead-sess-1")!;
      const liveSession = consolidated.find((c) => c.agySessionId === "live-sess-2")!;
      expect(deadSession.status).toBe("error");
      expect(deadSession.completedAt).toBe(5_000);
      expect(computeTurnsDurationMs(deadSession.turns, 100_000)).toBe(4_000);
      expect(liveSession.status).toBe("running");

      // 2. Fallback orphan cancel marks unclaimed trace runs cancelled on disk
      //    when no server polling loop is active (`activeRuns.size === 0`).
      const oldNow = Date.now() - 10_000;
      writeSessionTraces(
        "oc-orphan",
        [
          {
            ...deadTrace,
            startedAt: oldNow - 5_000,
            updatedAt: oldNow,
          },
        ],
        traceDir,
      );
      requestRunControls(
        "oc-orphan",
        ["session:dead-sess-1", "dead-bg-1"],
        "cancel",
        traceDir,
      );
      expect(
        cancelUnclaimedTraceRuns(
          "oc-orphan",
          ["session:dead-sess-1", "dead-bg-1"],
          3_500,
          traceDir,
        ),
      ).toBe(true);
      const afterOrphanCancel = readSessionTraces("oc-orphan", traceDir);
      expect(afterOrphanCancel[0]?.status).toBe("cancelled");
      expect(afterOrphanCancel[0]?.cancelSource).toBe("tui");

      // 3. Two concurrent plugin instances sharing `traceDir` (simulating hot-reload):
      //    Instance #2 must NOT swallow a cancel request meant for Instance #1's live job,
      //    and wedged subprocesses ignoring SIGTERM still escalate to SIGKILL cleanly.
      let killSignals1: Array<number | NodeJS.Signals | undefined> = [];
      const makeSpawner = (sessionId: string, ignoreSigterm = false): AcpSpawner => {
        return () => {
          let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
          let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
          let resolveExit!: (code: number) => void;
          let exitCode: number | null = null;
          let pendingId: unknown = 0;
          const enc = new TextEncoder();

          const stdout = new ReadableStream<Uint8Array>({
            start(c) {
              stdoutCtrl = c;
            },
          });
          const stderr = new ReadableStream<Uint8Array>({
            start(c) {
              stderrCtrl = c;
            },
          });
          const exited = new Promise<number>((r) => {
            resolveExit = r;
          });
          const send = (msg: Record<string, unknown>) => {
            try {
              stdoutCtrl.enqueue(enc.encode(JSON.stringify(msg) + "\n"));
            } catch {}
          };
          const doExit = (code = 0) => {
            if (exitCode !== null) return;
            exitCode = code;
            try {
              stdoutCtrl.close();
            } catch {}
            try {
              stderrCtrl.close();
            } catch {}
            resolveExit(code);
          };

          let buf = "";
          return {
            stdin: {
              write(chunk) {
                buf +=
                  typeof chunk === "string"
                    ? chunk
                    : new TextDecoder().decode(chunk);
                let nl = buf.indexOf("\n");
                while (nl !== -1) {
                  const line = buf.slice(0, nl).trim();
                  buf = buf.slice(nl + 1);
                  if (line) {
                    const msg = JSON.parse(line) as Record<string, unknown>;
                    if (msg.method === "initialize") {
                      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
                    } else if (msg.method === "session/new") {
                      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
                    } else if (msg.method === "session/prompt") {
                      pendingId = msg.id;
                    } else if (msg.method === "session/cancel") {
                      send({
                        jsonrpc: "2.0",
                        id: pendingId,
                        result: { stopReason: "cancelled" },
                      });
                    }
                  }
                  nl = buf.indexOf("\n");
                }
                return typeof chunk === "string" ? chunk.length : chunk.byteLength;
              },
              end() {
                if (!ignoreSigterm) doExit(0);
              },
            },
            stdout,
            stderr,
            exited,
            get exitCode() {
              return exitCode;
            },
            kill(sig) {
              if (ignoreSigterm) {
                killSignals1.push(sig);
                if (sig === "SIGKILL") doExit(137);
                return;
              }
              doExit(0);
            },
          };
        };
      };

      const makeCtx = () => {
        const tools = new Map<
          string,
          (input: unknown, ctx: OpenCodeToolContextLike) => Promise<OpenCodeToolResult>
        >();
        const ctx: OpenCodePluginContextLike = {
          location: { directory: "/tmp/workspace" },
          permission: { assert: async () => {} },
          tool: {
            transform: async (fn) => {
              fn({
                add: (t) => tools.set(t.name, t.execute),
              });
              return { dispose: async () => {} };
            },
          },
        };
        return { ctx, tools };
      };

      const inst1 = makeCtx();
      const inst2 = makeCtx();
      const p1 = createAgyAcpPlugin({
        spawn: makeSpawner("hot-sess-1", true),
        traceDir,
        closeGraceMs: 40,
      });
      const p2 = createAgyAcpPlugin({
        spawn: makeSpawner("hot-sess-2", false),
        traceDir,
        closeGraceMs: 40,
      });

      const d1 = await p1.setup(inst1.ctx);
      const d2 = await p2.setup(inst2.ctx);

      await inst1.tools.get("agy")!(
        { prompt: "Old instance bg job", background: true },
        { sessionID: "oc-hot", id: "job-inst-1" },
      );
      await inst2.tools.get("agy")!(
        { prompt: "New instance bg job", background: true },
        { sessionID: "oc-hot", id: "job-inst-2" },
      );

      // Cancel Instance #1's job via TUI control file while Instance #2 is also polling `oc-hot`!
      requestRunControls(
        "oc-hot",
        ["session:hot-sess-1", "job-inst-1"],
        "cancel",
        traceDir,
      );

      const waited1 = await inst1.tools.get("agy_job")!(
        { action: "wait", job_id: "job-inst-1", timeout_ms: 2_000 },
        { sessionID: "oc-hot" },
      );
      expect(waited1.metadata?.status).toBe("cancelled");
      // Verify SIGTERM -> SIGKILL escalation worked even though subprocess ignored SIGTERM!
      expect(killSignals1).toContain("SIGTERM");
      expect(killSignals1).toContain("SIGKILL");

      // Cancel Instance #2's job cleanly to wrap up
      await inst2.tools.get("agy_job")!(
        { action: "cancel", job_id: "job-inst-2" },
        { sessionID: "oc-hot" },
      );

      await d1();
      await d2();
    } finally {
      rmSync(traceDir, { recursive: true, force: true });
    }
  });
});
