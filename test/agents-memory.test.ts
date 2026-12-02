import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock child_process.spawn so /save tests can assert extraction launches
// without running a real `pi` subprocess.
const { spawnCalls } = vi.hoisted(() => ({ spawnCalls: [] as unknown[][] }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    spawn: (...args: unknown[]) => {
      spawnCalls.push(args);
      return { pid: 4321, unref: () => {}, on: () => {} };
    },
  };
});

import agentsMemory, {
  buildExtractionPrompt,
  checkConsolidationDue,
  composeContext,
  createProject,
  DEFAULT_SAVE_THRESHOLD,
  detectStack,
  extractField,
  filterConversation,
  findProject,
  MESSAGE_CUSTOM_TYPE,
  RULES,
  readFileSafe,
  readJson,
  SAVE_ENTRY_TYPE,
  SAVE_ENV_KEY,
  STACK_MARKERS,
} from "../extensions/agents-memory.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

beforeEach(() => {
  spawnCalls.length = 0;
});

// --- Scaffold helpers ---

function scaffoldMemoryDir(dir: string): string {
  const memDir = join(dir, "agents-memory");
  for (const sub of ["projects", "stacks", "teams", "global", "hooks/.state", "commands"]) {
    mkdirSync(join(memDir, sub), { recursive: true });
  }
  writeFileSync(join(memDir, "config.json"), '{"auto_save_threshold": 10}\n');
  writeFileSync(
    join(memDir, "global", "preferences.md"),
    "# Preferences\n\n- Conventional commits\n",
  );
  return memDir;
}

function scaffoldProject(memDir: string, name: string): string {
  const dir = join(memDir, "projects", name);
  mkdirSync(join(dir, "logs"), { recursive: true });
  writeFileSync(join(dir, "index.md"), `# ${name}\n\n- Stack: python\n- Team: backend\n`);
  writeFileSync(
    join(dir, "latest-sessions.md"),
    "# Latest sessions\n\n## 2026-11-09\n\nRefactored auth module.\n",
  );
  writeFileSync(join(dir, "open-threads.md"), "# Open threads\n\n- Finish migration\n");
  return dir;
}

// --- readFileSafe ---

describe("readFileSafe", () => {
  it("reads existing file", () => {
    const dir = makeTempDir("am-read-");
    const f = join(dir, "test.md");
    writeFileSync(f, "  hello  ");
    expect(readFileSafe(f)).toBe("hello");
  });

  it("returns empty for missing file", () => {
    expect(readFileSafe("/nonexistent/file.md")).toBe("");
  });
});

// --- readJson ---

describe("readJson", () => {
  it("parses valid JSON", () => {
    const dir = makeTempDir("am-json-");
    const f = join(dir, "data.json");
    writeFileSync(f, '{"key": "value"}');
    expect(readJson(f)).toEqual({ key: "value" });
  });

  it("returns empty object for invalid JSON", () => {
    const dir = makeTempDir("am-badjson-");
    const f = join(dir, "bad.json");
    writeFileSync(f, "{not valid");
    expect(readJson(f)).toEqual({});
  });

  it("returns empty object for missing file", () => {
    expect(readJson("/nonexistent/file.json")).toEqual({});
  });
});

// --- detectStack ---

describe("detectStack", () => {
  it("detects python from pyproject.toml", () => {
    const dir = makeTempDir("am-stack-");
    writeFileSync(join(dir, "pyproject.toml"), "");
    expect(detectStack(dir)).toBe("python");
  });

  it("detects typescript from tsconfig.json", () => {
    const dir = makeTempDir("am-stack-");
    writeFileSync(join(dir, "tsconfig.json"), "");
    expect(detectStack(dir)).toBe("typescript");
  });

  it("returns empty for unknown stack", () => {
    const dir = makeTempDir("am-stack-");
    expect(detectStack(dir)).toBe("");
  });
});

// --- extractField ---

describe("extractField", () => {
  const index = "# my-project\n\n- Stack: python (3.12)\n- Team: backend\n";

  it("extracts stack (strips annotations)", () => {
    expect(extractField(index, "Stack")).toBe("python");
  });

  it("normalizes stack to lowercase", () => {
    const idx = "# buddy\n\n- Stack: TypeScript (Tauri v2, Svelte 5)\n";
    expect(extractField(idx, "Stack")).toBe("typescript");
  });

  it("keeps only the first path segment of a free-text stack", () => {
    const idx = "# buddy\n\n- Stack: TypeScript/Markdown memory tooling\n";
    expect(extractField(idx, "Stack")).toBe("typescript");
  });

  it("extracts team", () => {
    expect(extractField(index, "Team")).toBe("backend");
  });

  it("returns empty for missing field", () => {
    expect(extractField(index, "Missing")).toBe("");
  });
});

// --- findProject ---

describe("findProject", () => {
  it("finds existing project", () => {
    const dir = makeTempDir("am-find-");
    const memDir = scaffoldMemoryDir(dir);
    scaffoldProject(memDir, "my-api");
    expect(findProject(memDir, "my-api")).toBe(join(memDir, "projects", "my-api"));
  });

  it("returns null for missing project", () => {
    const dir = makeTempDir("am-find-");
    const memDir = scaffoldMemoryDir(dir);
    expect(findProject(memDir, "nonexistent")).toBeNull();
  });
});

// --- createProject ---

describe("createProject", () => {
  it("creates project directory with scaffold files", () => {
    const dir = makeTempDir("am-create-");
    const memDir = scaffoldMemoryDir(dir);
    const workspace = makeTempDir("am-ws-");
    writeFileSync(join(workspace, "pyproject.toml"), "");

    const projectDir = createProject(memDir, "new-api", workspace);

    expect(readFileSafe(join(projectDir, "index.md"))).toContain("# new-api");
    expect(readFileSafe(join(projectDir, "index.md"))).toContain("Stack: python");
    expect(readFileSafe(join(projectDir, "latest-sessions.md"))).toContain("Latest sessions");
    expect(readFileSafe(join(projectDir, "open-threads.md"))).toContain("Open threads");
    expect(readFileSafe(join(projectDir, "logs", "index.md"))).toContain("Session logs");
  });

  it("updates projects/index.md", () => {
    const dir = makeTempDir("am-create-");
    const memDir = scaffoldMemoryDir(dir);
    writeFileSync(join(memDir, "projects", "index.md"), "# Projects\n\n");
    const workspace = makeTempDir("am-ws-");

    createProject(memDir, "new-api", workspace);

    const index = readFileSafe(join(memDir, "projects", "index.md"));
    expect(index).toContain("new-api");
  });

  it("does not duplicate entry in projects/index.md", () => {
    const dir = makeTempDir("am-create-");
    const memDir = scaffoldMemoryDir(dir);
    writeFileSync(
      join(memDir, "projects", "index.md"),
      "# Projects\n\n- projects/new-api/index.md\n",
    );
    const workspace = makeTempDir("am-ws-");

    createProject(memDir, "new-api", workspace);

    const index = readFileSync(join(memDir, "projects", "index.md"), "utf-8");
    const matches = index.match(/new-api/g);
    expect(matches?.length).toBe(1);
  });
});

// --- composeContext ---

describe("composeContext", () => {
  it("composes context from all scopes", () => {
    const dir = makeTempDir("am-compose-");
    const memDir = scaffoldMemoryDir(dir);
    const projectDir = scaffoldProject(memDir, "my-api");

    mkdirSync(join(memDir, "stacks", "python"), { recursive: true });
    writeFileSync(join(memDir, "stacks", "python", "index.md"), "# Python\n\nUse ruff.\n");
    mkdirSync(join(memDir, "teams", "backend"), { recursive: true });
    writeFileSync(join(memDir, "teams", "backend", "index.md"), "# Backend\n\n1 approval.\n");

    const ctx = composeContext(memDir, projectDir, "my-api");

    expect(ctx).toContain("Agent Memory");
    expect(ctx).toContain("# my-api");
    expect(ctx).toContain("Refactored auth module");
    expect(ctx).toContain("Finish migration");
    expect(ctx).toContain("Use ruff");
    expect(ctx).toContain("1 approval");
    expect(ctx).toContain("Conventional commits");
  });

  it("skips missing scopes gracefully", () => {
    const dir = makeTempDir("am-compose-");
    const memDir = scaffoldMemoryDir(dir);
    const projectDir = scaffoldProject(memDir, "my-api");

    const ctx = composeContext(memDir, projectDir, "my-api");

    expect(ctx).toContain("Agent Memory");
    expect(ctx).toContain("# my-api");
    expect(ctx).not.toContain("undefined");
  });

  it("excludes latest-sessions with placeholder text", () => {
    const dir = makeTempDir("am-compose-");
    const memDir = scaffoldMemoryDir(dir);
    const projectDir = join(memDir, "projects", "fresh");
    mkdirSync(join(projectDir, "logs"), { recursive: true });
    writeFileSync(join(projectDir, "index.md"), "# fresh\n\n");
    writeFileSync(
      join(projectDir, "latest-sessions.md"),
      "# Latest sessions\n\n(No sessions recorded yet. Use /save when done.)\n",
    );
    writeFileSync(join(projectDir, "open-threads.md"), "# Open threads\n\n(None yet.)\n");

    const ctx = composeContext(memDir, projectDir, "fresh");

    expect(ctx).not.toContain("No sessions recorded");
    expect(ctx).not.toContain("(None");
  });
});

// --- filterConversation ---

describe("filterConversation", () => {
  it("extracts user and assistant text", () => {
    const entries = [
      { type: "message", message: { role: "user", content: "How do I fix this?" } },
      { type: "message", message: { role: "assistant", content: "Try updating the config." } },
    ];
    const result = filterConversation(entries);
    expect(result).toBe("USER: How do I fix this?\n\nAGENT: Try updating the config.");
  });

  it("handles array content blocks", () => {
    const entries = [
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Here is the fix." },
            { type: "tool_use", text: "ignored" },
            { type: "text", text: "And a follow-up." },
          ],
        },
      },
    ];
    const result = filterConversation(entries);
    expect(result).toBe("AGENT: Here is the fix.\n\nAGENT: And a follow-up.");
  });

  it("skips non-user/assistant roles and entry types", () => {
    const entries = [
      { type: "message", message: { role: "system", content: "system prompt" } },
      { type: "message", message: { role: "user", content: "hello" } },
      { type: "message", message: { role: "toolResult", content: "tool output" } },
      { type: "custom_message", customType: "agents-memory", content: "injected" },
    ];
    expect(filterConversation(entries)).toBe("USER: hello");
  });

  it("skips empty content", () => {
    const entries = [
      { type: "message", message: { role: "user", content: "" } },
      { type: "message", message: { role: "user", content: "  " } },
      { type: "message", message: { role: "user", content: "actual content" } },
    ];
    expect(filterConversation(entries)).toBe("USER: actual content");
  });

  it("returns empty string for no conversation", () => {
    expect(filterConversation([])).toBe("");
  });
});

// --- buildExtractionPrompt ---

describe("buildExtractionPrompt", () => {
  it("includes project name and conversation", () => {
    const prompt = buildExtractionPrompt(
      "/mem",
      "/mem/projects/my-api",
      "my-api",
      "USER: hello\n\nAGENT: hi",
    );
    expect(prompt).toContain("my-api");
    expect(prompt).toContain("USER: hello");
    expect(prompt).toContain("git commit");
    expect(prompt).toContain("auto-save: my-api");
  });

  it("uses fallback instructions when save.md is missing", () => {
    const prompt = buildExtractionPrompt(
      "/nonexistent",
      "/nonexistent/projects/x",
      "x",
      "USER: test",
    );
    expect(prompt).toContain("Extract decisions");
  });
});

// --- checkConsolidationDue ---

function writeConsolidationState(memDir: string, state: Record<string, unknown>): void {
  const stateFile = join(memDir, "hooks", ".state", "consolidate.json");
  writeFileSync(stateFile, JSON.stringify(state));
}

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

describe("checkConsolidationDue", () => {
  it("returns daily when no state file exists", () => {
    const dir = makeTempDir("am-consol-");
    const memDir = scaffoldMemoryDir(dir);
    expect(checkConsolidationDue(memDir)).toBe("daily");
  });

  it("returns null when all cycles ran today", () => {
    const dir = makeTempDir("am-consol-");
    const memDir = scaffoldMemoryDir(dir);
    writeConsolidationState(memDir, {
      last_run: daysAgo(0),
      last_weekly: daysAgo(0),
      last_monthly: daysAgo(0),
    });
    expect(checkConsolidationDue(memDir)).toBeNull();
  });

  it("returns daily when last run is yesterday", () => {
    const dir = makeTempDir("am-consol-");
    const memDir = scaffoldMemoryDir(dir);
    writeConsolidationState(memDir, {
      last_run: daysAgo(1),
      last_weekly: daysAgo(1),
      last_monthly: daysAgo(1),
    });
    expect(checkConsolidationDue(memDir)).toBe("daily");
  });

  it("returns weekly when 8 days old", () => {
    const dir = makeTempDir("am-consol-");
    const memDir = scaffoldMemoryDir(dir);
    writeConsolidationState(memDir, {
      last_run: daysAgo(8),
      last_weekly: daysAgo(8),
      last_monthly: daysAgo(8),
    });
    expect(checkConsolidationDue(memDir)).toBe("weekly");
  });

  it("returns monthly when 30 days old", () => {
    const dir = makeTempDir("am-consol-");
    const memDir = scaffoldMemoryDir(dir);
    writeConsolidationState(memDir, {
      last_run: daysAgo(30),
      last_weekly: daysAgo(30),
      last_monthly: daysAgo(30),
    });
    expect(checkConsolidationDue(memDir)).toBe("monthly");
  });

  it("returns weekly even when daily ran today (per-cycle clocks)", () => {
    // The core bug: daily runs reset last_run, but weekly must still fire.
    const dir = makeTempDir("am-consol-");
    const memDir = scaffoldMemoryDir(dir);
    writeConsolidationState(memDir, {
      last_run: daysAgo(0),
      last_weekly: daysAgo(8),
      last_monthly: daysAgo(8),
    });
    expect(checkConsolidationDue(memDir)).toBe("weekly");
  });

  it("returns monthly taking precedence over weekly and daily", () => {
    const dir = makeTempDir("am-consol-");
    const memDir = scaffoldMemoryDir(dir);
    writeConsolidationState(memDir, {
      last_run: daysAgo(0),
      last_weekly: daysAgo(10),
      last_monthly: daysAgo(30),
    });
    expect(checkConsolidationDue(memDir)).toBe("monthly");
  });

  it("treats missing per-cycle fields as never run (overdue)", () => {
    // Backwards compatibility: old state files only have last_run.
    const dir = makeTempDir("am-consol-");
    const memDir = scaffoldMemoryDir(dir);
    writeConsolidationState(memDir, { last_run: daysAgo(0) });
    expect(["weekly", "monthly"]).toContain(checkConsolidationDue(memDir));
  });
});

// --- Extension integration (mock Pi) ---

describe("agentsMemory extension", () => {
  function createMockPi() {
    const handlers: Record<string, (...args: any[]) => any> = {};
    const commands: Record<string, { description?: string; handler: (...args: any[]) => any }> = {};
    const appendedEntries: { customType: string; data?: unknown }[] = [];
    const entryRenderers: Record<string, (...args: any[]) => any> = {};
    return {
      pi: {
        on(event: string, handler: (...args: unknown[]) => unknown) {
          handlers[event] = handler;
        },
        registerCommand(name: string, options: { handler: (...args: unknown[]) => unknown }) {
          commands[name] = options as { handler: (...args: any[]) => any };
        },
        appendEntry(customType: string, data?: unknown) {
          appendedEntries.push({ customType, data });
        },
        registerEntryRenderer(customType: string, renderer: (...args: unknown[]) => unknown) {
          entryRenderers[customType] = renderer;
        },
      } as any,
      handlers,
      commands,
      appendedEntries,
      entryRenderers,
    };
  }

  function mockCtx(cwd: string, entries: any[] = []) {
    const notifications: { message: string; level: string }[] = [];
    return {
      cwd,
      notifications,
      sessionManager: {
        getEntries: () => entries,
      },
      ui: {
        notify: (message: string, level: string) => {
          notifications.push({ message, level });
        },
      },
    };
  }

  it("skips initialization when AGENT_MEMORY_SAVE is set", () => {
    const original = process.env[SAVE_ENV_KEY];
    process.env[SAVE_ENV_KEY] = "1";
    try {
      const { pi, handlers } = createMockPi();
      agentsMemory(pi);
      expect(Object.keys(handlers)).toHaveLength(0);
    } finally {
      if (original !== undefined) {
        process.env[SAVE_ENV_KEY] = original;
      } else {
        delete process.env[SAVE_ENV_KEY];
      }
    }
  });

  it("injects context message on first before_agent_start", async () => {
    const dir = makeTempDir("am-ext-");
    const memDir = scaffoldMemoryDir(dir);
    scaffoldProject(memDir, "test-project");

    const original = process.env.AGENT_MEMORY_DIR;
    process.env.AGENT_MEMORY_DIR = memDir;
    try {
      const { pi, handlers } = createMockPi();
      agentsMemory(pi);

      await handlers.session_start({}, mockCtx(join(dir, "test-project")));

      const first = await handlers.before_agent_start({ systemPrompt: "base" });
      expect(first).toBeDefined();
      expect(first.message.customType).toBe(MESSAGE_CUSTOM_TYPE);
      expect(first.message.content).toContain("Agent Memory");
      expect(first.message.display).toBe(false);

      const second = await handlers.before_agent_start({ systemPrompt: "base" });
      expect(second).toBeUndefined();
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
    }
  });

  it("skips context injection for projects with .skip file", async () => {
    const dir = makeTempDir("am-ext-");
    const memDir = scaffoldMemoryDir(dir);
    const projectDir = scaffoldProject(memDir, "skipped-project");
    writeFileSync(join(projectDir, ".skip"), "");

    const original = process.env.AGENT_MEMORY_DIR;
    process.env.AGENT_MEMORY_DIR = memDir;
    try {
      const { pi, handlers } = createMockPi();
      agentsMemory(pi);

      await handlers.session_start({}, mockCtx(join(dir, "skipped-project")));

      const result = await handlers.before_agent_start({ systemPrompt: "base" });
      expect(result).toBeUndefined();
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
    }
  });

  it("creates new project on first encounter", async () => {
    const dir = makeTempDir("am-ext-");
    const memDir = scaffoldMemoryDir(dir);
    const workspace = join(dir, "brand-new");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "pyproject.toml"), "");

    const original = process.env.AGENT_MEMORY_DIR;
    process.env.AGENT_MEMORY_DIR = memDir;
    try {
      const { pi, handlers } = createMockPi();
      agentsMemory(pi);

      await handlers.session_start({}, mockCtx(workspace));

      const result = await handlers.before_agent_start({ systemPrompt: "base" });
      expect(result?.message?.content).toContain("brand-new");
      expect(result?.message?.content).toContain("auto-detected");

      const indexContent = readFileSafe(join(memDir, "projects", "brand-new", "index.md"));
      expect(indexContent).toContain("Stack: python");
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
    }
  });

  it("agent_end increments counter but does not save below threshold", async () => {
    const dir = makeTempDir("am-ext-");
    const memDir = scaffoldMemoryDir(dir);
    scaffoldProject(memDir, "test-project");

    const original = process.env.AGENT_MEMORY_DIR;
    process.env.AGENT_MEMORY_DIR = memDir;
    try {
      const { pi, handlers } = createMockPi();
      agentsMemory(pi);

      const entries = [{ type: "message", message: { role: "user", content: "hello" } }];
      const ctx = mockCtx(join(dir, "test-project"), entries);

      await handlers.session_start({}, ctx);

      // agent_end below threshold should not crash or spawn
      await handlers.agent_end({}, ctx);
      // No assertion on spawn — just verifying it doesn't error
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
    }
  });

  it("session_shutdown with reason quit triggers save attempt", async () => {
    const dir = makeTempDir("am-ext-");
    const memDir = scaffoldMemoryDir(dir);
    scaffoldProject(memDir, "test-project");

    const original = process.env.AGENT_MEMORY_DIR;
    process.env.AGENT_MEMORY_DIR = memDir;
    try {
      const { pi, handlers } = createMockPi();
      agentsMemory(pi);

      const entries = [{ type: "message", message: { role: "user", content: "hello" } }];
      const ctx = mockCtx(join(dir, "test-project"), entries);

      await handlers.session_start({}, ctx);

      // session_shutdown with reason "quit" should attempt save (will fail to
      // spawn pi but should not error)
      await handlers.session_shutdown({ reason: "quit" }, ctx);
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
    }
  });

  it("session_shutdown with reason reload does not save", async () => {
    const dir = makeTempDir("am-ext-");
    const memDir = scaffoldMemoryDir(dir);
    scaffoldProject(memDir, "test-project");

    const original = process.env.AGENT_MEMORY_DIR;
    process.env.AGENT_MEMORY_DIR = memDir;
    try {
      const { pi, handlers } = createMockPi();
      agentsMemory(pi);

      const entries = [{ type: "message", message: { role: "user", content: "hello" } }];
      const ctx = mockCtx(join(dir, "test-project"), entries);

      await handlers.session_start({}, ctx);

      // reason "reload" should not trigger save — no error expected
      await handlers.session_shutdown({ reason: "reload" }, ctx);
      expect(spawnCalls).toHaveLength(0);
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
    }
  });

  // --- /save command ---

  it("registers a /save command with description", () => {
    const dir = makeTempDir("am-save-");
    const memDir = scaffoldMemoryDir(dir);
    scaffoldProject(memDir, "test-project");

    const original = process.env.AGENT_MEMORY_DIR;
    process.env.AGENT_MEMORY_DIR = memDir;
    try {
      const { pi, commands, handlers } = createMockPi();
      agentsMemory(pi);

      expect(commands.save).toBeDefined();
      expect(typeof commands.save.handler).toBe("function");
      expect(commands.save.description).toMatch(/persist|save|memory/i);
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
    }
  });

  it("does not register /save inside extraction subprocesses", () => {
    const original = process.env[SAVE_ENV_KEY];
    process.env[SAVE_ENV_KEY] = "1";
    try {
      const { pi, commands, handlers } = createMockPi();
      agentsMemory(pi);
      expect(commands.save).toBeUndefined();
      expect(Object.keys(handlers)).toHaveLength(0);
    } finally {
      if (original !== undefined) {
        process.env[SAVE_ENV_KEY] = original;
      } else {
        delete process.env[SAVE_ENV_KEY];
      }
    }
  });

  it("/save launches extraction with the conversation and save instructions", async () => {
    const dir = makeTempDir("am-save-");
    const memDir = scaffoldMemoryDir(dir);
    scaffoldProject(memDir, "test-project");

    const original = process.env.AGENT_MEMORY_DIR;
    const originalOrcaSession = process.env.ORCA_AGENT_SESSION_ID;
    process.env.AGENT_MEMORY_DIR = memDir;
    delete process.env.ORCA_AGENT_SESSION_ID;
    try {
      const { pi, commands, handlers } = createMockPi();
      agentsMemory(pi);

      const entries = [
        { type: "message", message: { role: "user", content: "we switched to ruff" } },
        { type: "message", message: { role: "assistant", content: "done, updated configs" } },
      ];
      const ctx = mockCtx(join(dir, "test-project"), entries);

      await handlers.session_start({}, ctx);
      await commands.save.handler("", ctx);

      expect(spawnCalls).toHaveLength(1);
      const [cmd, args, options] = spawnCalls[0] as [string, string[], Record<string, any>];
      expect(cmd).toBe("pi");
      expect(args[0]).toBe("-p");
      expect(args[1]).toContain("we switched to ruff");
      expect(args[1]).toContain("test-project");
      expect(options.cwd).toBe(memDir);
      expect(options.env[SAVE_ENV_KEY]).toBe("1");

      // Lock file written so concurrent saves are deduplicated
      const lock = join(memDir, "hooks", ".state", "test-project.lock");
      expect(readFileSafe(lock)).toContain("4321");

      // User got feedback
      expect(ctx.notifications.length).toBeGreaterThan(0);
      expect(ctx.notifications[0].message).toMatch(/saved|memory/i);
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
      if (originalOrcaSession !== undefined) {
        process.env.ORCA_AGENT_SESSION_ID = originalOrcaSession;
      } else {
        delete process.env.ORCA_AGENT_SESSION_ID;
      }
    }
  });

  it("registers an entry renderer for save feedback", () => {
    const dir = makeTempDir("am-entry-");
    const memDir = scaffoldMemoryDir(dir);
    scaffoldProject(memDir, "test-project");

    const original = process.env.AGENT_MEMORY_DIR;
    process.env.AGENT_MEMORY_DIR = memDir;
    try {
      const { pi, entryRenderers } = createMockPi();
      agentsMemory(pi);

      expect(typeof entryRenderers[SAVE_ENTRY_TYPE]).toBe("function");
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
    }
  });

  it("renders save feedback entries as a single text line", () => {
    const dir = makeTempDir("am-entry-");
    const memDir = scaffoldMemoryDir(dir);
    scaffoldProject(memDir, "test-project");

    const original = process.env.AGENT_MEMORY_DIR;
    process.env.AGENT_MEMORY_DIR = memDir;
    try {
      const { pi, entryRenderers } = createMockPi();
      agentsMemory(pi);

      const component = entryRenderers[SAVE_ENTRY_TYPE](
        { data: { project: "test-project", trigger: "manual", savedAt: "2026-11-30T02:00:00Z" } },
        { expanded: false },
        {},
      );
      const lines = component.render(80);
      expect(Array.isArray(lines)).toBe(true);
      expect(lines.length).toBe(1);
      expect(lines[0]).toContain("test-project");
      expect(lines[0]).toContain("manual");
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
    }
  });

  it("/save success appends a save feedback entry (not LLM context)", async () => {
    const dir = makeTempDir("am-entry-");
    const memDir = scaffoldMemoryDir(dir);
    scaffoldProject(memDir, "test-project");

    const original = process.env.AGENT_MEMORY_DIR;
    process.env.AGENT_MEMORY_DIR = memDir;
    try {
      const { pi, commands, handlers, appendedEntries } = createMockPi();
      agentsMemory(pi);

      const entries = [
        { type: "message", message: { role: "user", content: "we switched to ruff" } },
      ];
      const ctx = mockCtx(join(dir, "test-project"), entries);

      await handlers.session_start({}, ctx);
      spawnCalls.length = 0;
      await commands.save.handler("", ctx);

      expect(appendedEntries).toHaveLength(1);
      expect(appendedEntries[0].customType).toBe(SAVE_ENTRY_TYPE);
      expect(appendedEntries[0].data).toMatchObject({
        project: "test-project",
        trigger: "manual",
      });
      expect(typeof (appendedEntries[0].data as any).savedAt).toBe("string");
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
    }
  });

  it("/save success posts feedback to the Orca chat via orchestration send", async () => {
    const dir = makeTempDir("am-entry-");
    const memDir = scaffoldMemoryDir(dir);
    scaffoldProject(memDir, "test-project");

    const original = process.env.AGENT_MEMORY_DIR;
    const originalOrcaSession = process.env.ORCA_AGENT_SESSION_ID;
    process.env.AGENT_MEMORY_DIR = memDir;
    process.env.ORCA_AGENT_SESSION_ID = "test-orca-session";
    try {
      const { pi, commands, handlers } = createMockPi();
      agentsMemory(pi);

      const entries = [
        { type: "message", message: { role: "user", content: "we switched to ruff" } },
      ];
      const ctx = mockCtx(join(dir, "test-project"), entries);

      await handlers.session_start({}, ctx);
      spawnCalls.length = 0;
      await commands.save.handler("", ctx);

      // One spawn for extraction, one for the Orca mail notification.
      const orcaCall = spawnCalls.find(
        (args) => (args[1] as string[])[0] === "orchestration",
      ) as unknown[];
      expect(orcaCall).toBeDefined();
      const [cmd, args, options] = orcaCall as [string, string[], Record<string, any>];
      expect(cmd).toBeTruthy();
      expect(args).toContain("--to");
      expect(args).toContain("orca_session_id:test-orca-session");
      const bodyIndex = args.indexOf("--body");
      expect(args[bodyIndex + 1]).toContain("test-project");
      expect(args[bodyIndex + 1]).toContain("manual");
      expect(options.stdio).toBe("ignore");
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
      if (originalOrcaSession !== undefined) {
        process.env.ORCA_AGENT_SESSION_ID = originalOrcaSession;
      } else {
        delete process.env.ORCA_AGENT_SESSION_ID;
      }
    }
  });

  it("/save outside Orca does not spawn an orchestration send", async () => {
    const dir = makeTempDir("am-entry-");
    const memDir = scaffoldMemoryDir(dir);
    scaffoldProject(memDir, "test-project");

    const original = process.env.AGENT_MEMORY_DIR;
    const originalOrcaSession = process.env.ORCA_AGENT_SESSION_ID;
    process.env.AGENT_MEMORY_DIR = memDir;
    delete process.env.ORCA_AGENT_SESSION_ID;
    try {
      const { pi, commands, handlers } = createMockPi();
      agentsMemory(pi);

      const entries = [
        { type: "message", message: { role: "user", content: "we switched to ruff" } },
      ];
      const ctx = mockCtx(join(dir, "test-project"), entries);

      await handlers.session_start({}, ctx);
      spawnCalls.length = 0;
      await commands.save.handler("", ctx);

      // Only the extraction child, no Orca mail.
      for (const args of spawnCalls) {
        expect((args[1] as string[])[0]).not.toBe("orchestration");
      }
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
      if (originalOrcaSession !== undefined) {
        process.env.ORCA_AGENT_SESSION_ID = originalOrcaSession;
      } else {
        delete process.env.ORCA_AGENT_SESSION_ID;
      }
    }
  });

  it("/save blocked by a live lock sends a visible display message", async () => {
    const dir = makeTempDir("am-lock-");
    const memDir = scaffoldMemoryDir(dir);
    scaffoldProject(memDir, "test-project");
    // Live lock: our own pid is guaranteed alive, so launchExtraction bails.
    const lock = join(memDir, "hooks", ".state", "test-project.lock");
    writeFileSync(lock, `${JSON.stringify({ pid: process.pid })}\n`);

    const original = process.env.AGENT_MEMORY_DIR;
    const originalOrcaSession = process.env.ORCA_AGENT_SESSION_ID;
    process.env.AGENT_MEMORY_DIR = memDir;
    process.env.ORCA_AGENT_SESSION_ID = "test-orca-session";
    try {
      const { pi, commands, handlers, appendedEntries } = createMockPi();
      agentsMemory(pi);

      const entries = [
        { type: "message", message: { role: "user", content: "we switched to ruff" } },
      ];
      const ctx = mockCtx(join(dir, "test-project"), entries);

      await handlers.session_start({}, ctx);
      spawnCalls.length = 0;
      await commands.save.handler("", ctx);

      // No extraction child (pi -p) may launch while the lock is live.
      for (const args of spawnCalls) {
        expect((args[1] as string[])[0]).not.toBe("-p");
      }
      expect(appendedEntries).toHaveLength(0);
      // Failure feedback must be visible in Orca too, not just a toast.
      const orcaCall = spawnCalls.find(
        (args) => (args[1] as string[])[0] === "orchestration",
      ) as unknown[];
      const bodyIndex = orcaCall
        ? ((orcaCall[1] as string[]).indexOf("--body") as number)
        : -1;
      expect(bodyIndex).toBeGreaterThanOrEqual(0);
      expect((orcaCall[1] as string[])[bodyIndex + 1]).toContain("already running");
      expect(ctx.notifications[0].message).toContain("already running");
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
      if (originalOrcaSession !== undefined) {
        process.env.ORCA_AGENT_SESSION_ID = originalOrcaSession;
      } else {
        delete process.env.ORCA_AGENT_SESSION_ID;
      }
    }
  });

  it("filterConversation excludes save feedback custom messages", () => {
    const entries = [
      { type: "message", message: { role: "user", content: "hello" } },
      {
        type: "custom_message",
        customType: SAVE_ENTRY_TYPE,
        content: "💾 agents-memory: saved test-project (manual)",
      },
    ];
    expect(filterConversation(entries as any)).toBe("USER: hello");
  });

  it("auto-save on shutdown appends an entry with the shutdown trigger", async () => {
    const dir = makeTempDir("am-entry-");
    const memDir = scaffoldMemoryDir(dir);
    scaffoldProject(memDir, "test-project");

    const original = process.env.AGENT_MEMORY_DIR;
    process.env.AGENT_MEMORY_DIR = memDir;
    try {
      const { pi, handlers, appendedEntries } = createMockPi();
      agentsMemory(pi);

      const entries = [{ type: "message", message: { role: "user", content: "hello" } }];
      const ctx = mockCtx(join(dir, "test-project"), entries);

      await handlers.session_start({}, ctx);
      await handlers.session_shutdown({ reason: "quit" }, ctx);

      expect(appendedEntries).toHaveLength(1);
      expect(appendedEntries[0].data).toMatchObject({ trigger: "shutdown" });
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
    }
  });

  it("failed or skipped saves do not append a feedback entry", async () => {
    const dir = makeTempDir("am-entry-");
    const memDir = scaffoldMemoryDir(dir);
    scaffoldProject(memDir, "test-project");

    const original = process.env.AGENT_MEMORY_DIR;
    process.env.AGENT_MEMORY_DIR = memDir;
    try {
      const { pi, commands, handlers, appendedEntries } = createMockPi();
      agentsMemory(pi);

      // Nothing to save: no conversation entries
      const ctx = mockCtx(join(dir, "test-project"), []);
      await handlers.session_start({}, ctx);
      await commands.save.handler("", ctx);

      expect(appendedEntries).toHaveLength(0);
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
    }
  });

  it("/save with no conversation notifies and does not spawn", async () => {
    const dir = makeTempDir("am-save-");
    const memDir = scaffoldMemoryDir(dir);
    scaffoldProject(memDir, "test-project");

    const original = process.env.AGENT_MEMORY_DIR;
    process.env.AGENT_MEMORY_DIR = memDir;
    try {
      const { pi, commands, handlers } = createMockPi();
      agentsMemory(pi);

      const ctx = mockCtx(join(dir, "test-project"), []);
      await handlers.session_start({}, ctx);
      await commands.save.handler("", ctx);

      expect(spawnCalls).toHaveLength(0);
      expect(ctx.notifications[0].message).toMatch(/nothing/i);
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
    }
  });

  it("/save on a skipped or unknown project notifies and does not spawn", async () => {
    const dir = makeTempDir("am-save-");
    const memDir = scaffoldMemoryDir(dir);
    const projectDir = scaffoldProject(memDir, "skipped-project");
    writeFileSync(join(projectDir, ".skip"), "");

    const original = process.env.AGENT_MEMORY_DIR;
    process.env.AGENT_MEMORY_DIR = memDir;
    try {
      const { pi, commands, handlers } = createMockPi();
      agentsMemory(pi);

      const ctx = mockCtx(join(dir, "skipped-project"), [
        { type: "message", message: { role: "user", content: "hello" } },
      ]);
      await handlers.session_start({}, ctx);
      await commands.save.handler("", ctx);

      expect(spawnCalls).toHaveLength(0);
      expect(ctx.notifications[0].message).toMatch(/no .*memory|not enabled/i);
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
    }
  });

  it("/save before session_start notifies and does not spawn", async () => {
    const dir = makeTempDir("am-save-");
    const memDir = scaffoldMemoryDir(dir);
    scaffoldProject(memDir, "test-project");

    const original = process.env.AGENT_MEMORY_DIR;
    process.env.AGENT_MEMORY_DIR = memDir;
    try {
      const { pi, commands, handlers } = createMockPi();
      agentsMemory(pi);

      const ctx = mockCtx(join(dir, "test-project"), [
        { type: "message", message: { role: "user", content: "hello" } },
      ]);
      // No session_start fired — projectDir not resolved yet
      await commands.save.handler("", ctx);

      expect(spawnCalls).toHaveLength(0);
      expect(ctx.notifications[0].message).toMatch(/no .*memory|not enabled/i);
    } finally {
      if (original !== undefined) {
        process.env.AGENT_MEMORY_DIR = original;
      } else {
        delete process.env.AGENT_MEMORY_DIR;
      }
    }
  });
});
