import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  PAID_TOOLS,
  MAX_WRAPUP_FETCHES,
  MAX_WRAPUP_HOPS,
  RESEARCH_DEADLINE_MS,
  TOOL_ARGS_MAX_CHARS,
  parseFinal,
  runAgent,
  type AgentDeps,
  type AssistantMsg,
  type ChatMessage,
  type ToolCall,
} from "../src/index.js";
import { noteFindingsTool, type AgentTool } from "@fretchen/notes";

/** Trimmed replay of a real failed run's notes (see the $comment in the fixture). */
const FIXTURE_NOTES = (
  JSON.parse(readFileSync(new URL("./fixtures/wrapup-notes-2026-12-11.json", import.meta.url), "utf8")) as {
    notes: { claim: string; source_url?: string }[];
  }
).notes;

/** The test finding: the generic shape the loop's finding tool commits. */
interface TestFinding {
  title: string;
  url: string;
  date: string;
  weakness: string;
  summary: string;
  [k: string]: unknown;
}

/** A minimal finding tool (the loop only needs its name for menus, logging and the nudge). */
const findingTool: AgentTool = {
  type: "function",
  function: {
    name: "report_finding",
    description: "Commit verified findings — up to 3 per call, never deferred.",
    parameters: {
      type: "object",
      properties: { findings: { type: "array", maxItems: 3, items: { type: "object" } } },
      required: ["findings"],
    },
  },
};

const assistant = (content: string | null, toolCalls?: ToolCall[]): AssistantMsg => ({
  role: "assistant",
  content,
  ...(toolCalls ? { tool_calls: toolCalls } : {}),
});

const call = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({
  id,
  function: { name, arguments: JSON.stringify(args) },
});

interface DepsOverrides {
  chat?: AgentDeps["chat"];
  execTool?: AgentDeps["execTool"];
  spendCapped?: () => boolean;
  clock?: () => number;
}

/** Deps with scripted chat responses, consumed in order; records what chat was asked. */
function makeDeps(responses: AssistantMsg[], overrides: DepsOverrides = {}) {
  const seen: { messages: ChatMessage[]; tools: unknown }[] = [];
  let i = 0;
  const deps: AgentDeps = {
    taskMessage: "test task message",
    systemPrompt: "test system prompt",
    clock: overrides.clock,
    spendCapped: overrides.spendCapped ?? (() => false),
    execTool:
      overrides.execTool ??
      (async () => JSON.stringify({ status: "ok", results: [{ title: "page", url: "https://example.org" }] })),
    chat:
      overrides.chat ??
      (async (messages, tools) => {
        seen.push({ messages: messages.map((m) => ({ ...m })), tools });
        const next = responses[i++];
        if (!next) {
          throw new Error(`scripted chat exhausted at ${i}`);
        }
        return next;
      }),
  };
  return { deps, seen };
}

const finalAnswer = JSON.stringify({ narrative: "Nothing new." });

/** The test finding validator: the generic shape gate, in miniature. */
const validateFindingCall = (args: unknown): TestFinding => {
  const f = args as TestFinding;
  if (!f.title || !f.url || !f.date || !f.weakness || !f.summary) {
    throw new Error("finding is missing required field(s)");
  }
  return f;
};

const validFinding = (title: string): TestFinding => ({
  title,
  url: `https://nvd.nist.gov/vuln/detail/${title}`,
  date: "2026-11-20",
  weakness: "identity",
  summary: "A factual assessment.",
});

/** One hop that asks for several searches — the model can spend the tool budget faster than hops. */
const searches = (hop: number, n: number): AssistantMsg =>
  assistant(
    null,
    Array.from({ length: n }, (_, k) => call(`t${hop}-${k}`, "search_web", { q: `q${hop}-${k}` })),
  );

const findingDeps = (responses: AssistantMsg[], overrides: DepsOverrides = {}) => {
  const { deps, seen } = makeDeps(responses, overrides);
  return {
    deps: {
      ...deps,
      findingTool,
      validateFindingCall,
    } as AgentDeps,
    seen,
  };
};

describe("parseFinal", () => {
  it("parses strict JSON", () => {
    expect(parseFinal(finalAnswer).narrative).toBe("Nothing new.");
  });

  it("tolerates code fences defensively", () => {
    expect(parseFinal("```json\n" + finalAnswer + "\n```").narrative).toBe("Nothing new.");
  });
});

describe("runAgent", () => {
  it("ends complete after a one-hop final answer", async () => {
    const { deps, seen } = makeDeps([assistant(finalAnswer)]);
    const run = await runAgent(deps);
    expect(run.status).toBe("complete");
    expect(run.stoppedAt).toBe("done");
    // tools must be offered as an array, never [] (tools: [] is NOT "no tools")
    expect(Array.isArray(seen[0].tools)).toBe(true);
    expect((seen[0].tools as { function: { name: string } }[]).map((t) => t.function.name)).toEqual([
      "search_web",
      "fetch_url",
      "note_findings",
    ]);
  });

  it("sends the caller's task message as the first user message", async () => {
    const { deps, seen } = makeDeps([assistant(finalAnswer)]);
    await runAgent(deps);
    expect(seen[0].messages[0]).toEqual({ role: "system", content: "test system prompt" });
    expect(seen[0].messages[1]).toEqual({ role: "user", content: "test task message" });
  });

  it("runs paid tool calls and replays their results to the model", async () => {
    const execTool = vi.fn(async () => JSON.stringify({ status: "ok", results: [] }));
    const { deps, seen } = makeDeps(
      [assistant(null, [call("t1", "search_web", { q: "solar inverter CVE" })]), assistant(finalAnswer)],
      {
        execTool,
      },
    );
    const run = await runAgent(deps);
    expect(execTool).toHaveBeenCalledTimes(1);
    expect(run.status).toBe("complete");
    // the second hop saw the first call's result as a tool message
    const toolMsg = seen[1].messages.find((m) => m.role === "tool" && m.tool_call_id === "t1");
    expect(toolMsg).toBeTruthy();
    expect(JSON.parse(toolMsg!.content!)).toEqual({ status: "ok", results: [] });
  });

  it("compacts a paid result two hops after it arrived", async () => {
    const { deps, seen } = makeDeps([searches(1, 1), searches(2, 1), searches(3, 1), assistant(finalAnswer)]);
    await runAgent(deps);
    const tools = seen[3].messages.filter((m) => m.role === "tool");
    expect(tools).toHaveLength(3);
    // t1 (hop 1) and t2 (hop 2) are stubs by hop 4; t3 (hop 3) is still raw for its one visible hop
    const compacted = tools.filter((m) => {
      const parsed = JSON.parse(m.content!) as { compacted?: boolean };
      return parsed.compacted === true;
    });
    expect(compacted).toHaveLength(2);
  });

  it("does not compact or cap-check a free domain tool (isPaidTool false)", async () => {
    let capped = false;
    const execTool = vi.fn(async (tc: ToolCall) => {
      if (tc.function.name === "search_web") {
        capped = true; // the paid search burns the last budget
      }
      return JSON.stringify({ status: "ok", rows: 3 });
    });
    const { deps, seen } = makeDeps(
      [
        assistant(null, [call("a1", "read_analytics", {})]),
        assistant(null, [call("s1", "search_web", { q: "paid" })]),
        assistant(finalAnswer),
      ],
      { execTool, spendCapped: () => capped },
    );
    const freeTool: AgentTool = {
      type: "function",
      function: { name: "read_analytics", parameters: { type: "object", properties: {} } },
    };
    const run = await runAgent({
      ...deps,
      freeTools: [freeTool],
      isPaidTool: (tc) => tc.function.name !== "read_analytics",
    });
    expect(execTool).toHaveBeenCalledTimes(2); // the free tool ran AND the paid search ran
    // offered on the menu, and its result replayed raw (free results are never compacted)
    expect((seen[0].tools as { function: { name: string } }[]).map((t) => t.function.name)).toContain("read_analytics");
    const toolMsg = seen[1].messages.find((m) => m.role === "tool" && m.tool_call_id === "a1");
    expect(JSON.parse(toolMsg!.content!)).toEqual({ status: "ok", rows: 3 });
    // the cap still ends research at the next loop top
    expect(run.status).toBe("incomplete");
    expect(run.stoppedAt).toBe("spend-cap");
  });

  it("checks the spend cap per paid call, not per step", async () => {
    const execTool = vi.fn(async () => {
      capped = true; // the first search burns the last budget
      return JSON.stringify({ status: "ok" });
    });
    let capped = false;
    const { deps } = makeDeps(
      [
        assistant(null, [call("s1", "search_web", { q: "a" }), call("s2", "search_web", { q: "b" })]),
        assistant(finalAnswer),
      ],
      {
        execTool: execTool as unknown as AgentDeps["execTool"],
        spendCapped: () => capped,
      },
    );
    const run = await runAgent(deps);
    expect(execTool).toHaveBeenCalledTimes(1); // s1 ran; s2 was answered off, never executed
    // the loop-top guard fires next step; the wrap-up consumes the scripted final answer
    expect(run.status).toBe("incomplete");
    expect(run.stoppedAt).toBe("spend-cap");
    expect(run.answer.narrative).toBe("Nothing new.");
  });

  it("records noted findings and answers the notepad as a free tool", async () => {
    const { deps, seen } = makeDeps([
      assistant(null, [
        call("n1", "note_findings", {
          findings: [
            {
              claim: "Sungrow CVE published 2026-10-07.",
              source_url: "https://nvd.nist.gov/vuln/detail/CVE-1",
              status: "answered",
            },
          ],
        }),
      ]),
      assistant(finalAnswer),
    ]);
    const run = await runAgent(deps);
    expect(run.notes).toEqual([
      { claim: "Sungrow CVE published 2026-10-07.", source_url: "https://nvd.nist.gov/vuln/detail/CVE-1" },
    ]);
    const noteResult = seen[1].messages.find((m) => m.role === "tool" && m.tool_call_id === "n1");
    expect(JSON.parse(noteResult!.content!)).toEqual({ status: "ok", recorded: 1 });
  });

  it("ends at the spend cap: a FRESH wrap-up conversation, degenerating to one hop", async () => {
    const { deps, seen } = makeDeps([assistant(finalAnswer)], { spendCapped: () => true });
    const run = await runAgent(deps);
    expect(run.status).toBe("incomplete");
    expect(run.stoppedAt).toBe("spend-cap");
    // fresh conversation: system + framing user message only — no research transcript
    expect(seen[0].messages).toHaveLength(2);
    expect(seen[0].messages[0].role).toBe("system");
    expect(seen[0].messages[1].content ?? "").toContain("Research notes:");
    // the wrap-up menu: notepad + fetch (verification) — search_web is NOT offered
    expect((seen[0].tools as { function: { name: string } }[]).map((t) => t.function.name)).toEqual([
      "note_findings",
      "fetch_url",
    ]);
    // nothing to commit: the wrap-up answer IS the final answer — one hop
    expect(seen).toHaveLength(1);
  });

  it("ends research at the wall-clock deadline and wraps up", async () => {
    let now = 0;
    const responses = [searches(1, 1), assistant(finalAnswer)];
    let i = 0;
    const { deps } = makeDeps([], {
      clock: () => now,
      chat: async () => {
        const next = responses[i++];
        if (i === 1) {
          now = RESEARCH_DEADLINE_MS + 1; // the research step consumed the whole deadline
        }
        return next;
      },
    });
    const run = await runAgent(deps);
    expect(run.status).toBe("incomplete");
    expect(run.stoppedAt).toBe("deadline");
    expect(run.findings).toEqual([]);
  });

  it("honors a custom research deadline", async () => {
    let now = 0;
    const responses = [searches(1, 1), assistant(finalAnswer)];
    let i = 0;
    const { deps } = makeDeps([], {
      clock: () => now,
      chat: async () => {
        const next = responses[i++];
        if (i === 1) {
          now = 1001; // past a 1 s custom deadline, far under the 8 min default
        }
        return next;
      },
    });
    const run = await runAgent({ ...deps, researchDeadlineMs: 1000 });
    expect(run.status).toBe("incomplete");
    expect(run.stoppedAt).toBe("deadline");
  });

  it("floors a wrap-up that hits the 40 s bound twice, keeping the notes", async () => {
    const noteCall = call("n1", "note_findings", { findings: [{ claim: "a claim", status: "open" }] });
    let capped = false;
    let hop = 0;
    const failing: AgentDeps = {
      taskMessage: "test task message",
      systemPrompt: "test system prompt",
      spendCapped: () => capped,
      execTool: async () => JSON.stringify({ status: "ok" }),
      // hop 1 takes a note and trips the cap; the wrap-up hop fails on the
      // seller's 40 s bound (the agent-level chat retries once — both attempts miss it)
      chat: async () => {
        hop++;
        if (hop === 1) {
          capped = true;
          return assistant(null, [noteCall]);
        }
        throw new Error('llm seller HTTP 500: {"error":"LLM completion exceeded the twin\'s 40 s bound"}');
      },
    };
    const run = await runAgent(failing);
    expect(run.status).toBe("incomplete");
    expect(run.stoppedAt).toBe("wrap-up-timeout");
    expect(run.findings).toEqual([]);
    expect(run.answer.narrative).toContain("40-second limit");
    expect(run.notes).toEqual([{ claim: "a claim" }]);
  });

  it("uses the caller's wrap-up failure floor when supplied", async () => {
    const noteCall = call("n1", "note_findings", { findings: [{ claim: "a claim", status: "open" }] });
    let capped = false;
    let hop = 0;
    const deps: AgentDeps = {
      taskMessage: "test task message",
      systemPrompt: "test system prompt",
      spendCapped: () => capped,
      execTool: async () => JSON.stringify({ status: "ok" }),
      chat: async () => {
        hop++;
        if (hop === 1) {
          capped = true;
          return assistant(null, [noteCall]);
        }
        throw new Error("seller exploded");
      },
      onWrapUpFailure: (err) => ({
        answer: { narrative: `custom floor: ${String((err as Error).message)}` },
        stoppedAt: "wrap-up-failed",
      }),
    };
    const run = await runAgent(deps);
    expect(run.stoppedAt).toBe("wrap-up-failed");
    expect(run.answer.narrative).toBe("custom floor: seller exploded");
    expect(run.notes).toEqual([{ claim: "a claim" }]);
  });

  it("floors a wrap-up whose seller call fails upstream (520), keeping the notes", async () => {
    const noteCall = call("n1", "note_findings", { findings: [{ claim: "a claim", status: "open" }] });
    let capped = false;
    let hop = 0;
    const deps: AgentDeps = {
      taskMessage: "test task message",
      systemPrompt: "test system prompt",
      spendCapped: () => capped,
      execTool: async () => JSON.stringify({ status: "ok" }),
      // hop 1 takes a note and trips the cap; the wrap-up hop fails on the seller's upstream
      // ("Could not reach Mistral: 520") — nothing settles, and the run must still end in a result
      chat: async () => {
        hop++;
        if (hop === 1) {
          capped = true;
          return assistant(null, [noteCall]);
        }
        throw new Error('llm seller HTTP 500: {"error":"Could not reach Mistral: 520 "}');
      },
    };
    const run = await runAgent(deps);
    expect(run.status).toBe("incomplete");
    expect(run.stoppedAt).toBe("wrap-up-failed");
    expect(run.findings).toEqual([]);
    expect(run.answer.narrative).toContain("seller side");
    expect(run.notes).toEqual([{ claim: "a claim" }]);
  });

  it("floors a non-JSON final answer after ONE strict retry hop, keeping the notes", async () => {
    const noteCall = call("n1", "note_findings", { findings: [{ claim: "a claim", status: "open" }] });
    // prose, then prose again on the retry — the floor fires only after the retry
    const { deps, seen } = makeDeps([
      assistant(null, [noteCall]),
      assistant("Nothing new — summary in prose."),
      assistant("still prose, sorry"),
    ]);
    const run = await runAgent(deps);
    expect(run.status).toBe("incomplete");
    expect(run.stoppedAt).toBe("unparseable-answer");
    expect(run.findings).toEqual([]);
    expect(run.answer.narrative).toContain("not valid JSON");
    expect(run.notes).toEqual([{ claim: "a claim" }]);
    // the retry hop carried the strict JSON-only instruction and no tools
    const retry = seen.at(-1);
    expect(retry?.tools).toBeUndefined();
    expect(String(retry?.messages.at(-1)?.content)).toMatch(/not valid JSON/);
  });

  it("recovers with one retry hop when the second answer is valid JSON", async () => {
    const { deps, seen } = makeDeps([
      assistant("All seed CVEs reviewed, here is the chronology…"), // prose first
      assistant(JSON.stringify({ narrative: "Chronology as JSON." })), // retry succeeds
    ]);
    const run = await runAgent(deps);
    expect(run.status).toBe("complete");
    expect(run.stoppedAt).toBe("done");
    expect(run.answer.narrative).toBe("Chronology as JSON.");
    expect(seen).toHaveLength(2); // one retry hop happened
  });

  it("skips the retry hop when the spend cap is already reached", async () => {
    // hop 1 answers in prose AND trips the cap — the retry must not run past the cap
    let capped = false;
    let chats = 0;
    const deps: AgentDeps = {
      taskMessage: "test task message",
      systemPrompt: "test system prompt",
      spendCapped: () => capped,
      execTool: async () => JSON.stringify({ status: "ok" }),
      chat: async () => {
        chats++;
        capped = true;
        return assistant("prose answer");
      },
    };
    const run = await runAgent(deps);
    expect(run.stoppedAt).toBe("unparseable-answer");
    expect(chats).toBe(1); // no retry past the cap
  });

  it("uses the caller's unparseable floor when supplied", async () => {
    const { deps } = makeDeps([assistant("prose, not JSON"), assistant("still prose")]);
    const run = await runAgent({
      ...deps,
      unparseableFloor: (err) => ({
        narrative: `custom unparseable floor: ${String((err as Error).message).slice(0, 20)}`,
      }),
    });
    expect(run.stoppedAt).toBe("unparseable-answer");
    expect(run.answer.narrative).toContain("custom unparseable floor");
  });

  it("floors a wrap-up that answers in prose, keeping the notes", async () => {
    const noteCall = call("n1", "note_findings", { findings: [{ claim: "a claim", status: "open" }] });
    let capped = false;
    let hop = 0;
    const deps: AgentDeps = {
      taskMessage: "test task message",
      systemPrompt: "test system prompt",
      spendCapped: () => capped,
      execTool: async () => JSON.stringify({ status: "ok" }),
      // hop 1 takes a note and trips the cap; the wrap-up hop answers in prose, not JSON
      chat: async () => {
        hop++;
        if (hop === 1) {
          capped = true;
          return assistant(null, [noteCall]);
        }
        return assistant("Nothing new — summary in prose.");
      },
    };
    const run = await runAgent(deps);
    expect(run.status).toBe("incomplete");
    expect(run.stoppedAt).toBe("unparseable-answer");
    expect(run.answer.narrative).toContain("not valid JSON");
    expect(run.notes).toEqual([{ claim: "a claim" }]);
  });
});

describe("finding tool", () => {
  it("answers malformed note_findings arguments with invalid, not a crash", async () => {
    const bad: ToolCall = { id: "n1", function: { name: "note_findings", arguments: "{not json" } };
    const { deps } = findingDeps([assistant(null, [bad]), assistant(finalAnswer)]);
    const run = await runAgent(deps);
    expect(run.notes).toEqual([]);
    expect(run.status).toBe("complete");
  });

  it("calls deps.onFinding for every accepted commit (the WAL hook)", async () => {
    const onFinding = vi.fn(async (_f: TestFinding) => {});
    const { deps } = findingDeps([
      assistant(null, [call("r1", "report_finding", validFinding("CVE-2026-1") as never)]),
      assistant(null, [call("r2", "report_finding", validFinding("CVE-2026-2") as never)]),
      assistant(finalAnswer),
    ]);
    await runAgent({ ...deps, onFinding });
    expect(onFinding).toHaveBeenCalledTimes(2);
    expect(onFinding.mock.calls.map((c) => (c[0] as TestFinding).title)).toEqual([
      validFinding("CVE-2026-1").title,
      validFinding("CVE-2026-2").title,
    ]);
  });

  it("rides every tools menu alongside the notepad", async () => {
    const { deps, seen } = findingDeps([assistant(finalAnswer)]);
    await runAgent(deps);
    expect((seen[0].tools as { function: { name: string } }[]).map((t) => t.function.name)).toEqual([
      "search_web",
      "fetch_url",
      "note_findings",
      "report_finding",
    ]);
  });

  it("logs every tool call with its outcome — free calls are invisible in the paid log", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { deps } = findingDeps([
        assistant(null, [
          call("n1", "note_findings", { findings: [{ claim: "a claim", status: "open" }] }),
          call("r1", "report_finding", validFinding("CVE-2026-1") as never),
          call("r2", "report_finding", { title: "broken" } as never),
        ]),
        assistant(finalAnswer),
      ]);
      await runAgent(deps);
      const lines = log.mock.calls.map((c) => String(c[0]));
      expect(lines.some((l) => l.includes("note_findings ok recorded=1"))).toBe(true);
      expect(lines.some((l) => l.includes("report_finding ok recorded=1") && l.includes("CVE-2026-1"))).toBe(true);
      expect(lines.some((l) => l.includes("report_finding invalid") && l.includes("missing required field"))).toBe(
        true,
      );
    } finally {
      log.mockRestore();
    }
  });

  it("accumulates findings in report order and answers each call with the counter", async () => {
    const first = validFinding("CVE-2026-1");
    const second = validFinding("CVE-2026-2");
    const { deps, seen } = findingDeps([
      assistant(null, [call("r1", "report_finding", first as never)]),
      assistant(null, [call("r2", "report_finding", second as never)]),
      assistant(finalAnswer),
    ]);
    const run = await runAgent(deps);
    expect(run.status).toBe("complete");
    expect(run.findings).toEqual([first, second]); // report order
    const r1 = seen[1].messages.find((m) => m.role === "tool" && m.tool_call_id === "r1");
    const r2 = seen[2].messages.find((m) => m.role === "tool" && m.tool_call_id === "r2");
    expect(JSON.parse(r1!.content!)).toEqual({ status: "ok", recorded: 1 });
    expect(JSON.parse(r2!.content!)).toEqual({ status: "ok", recorded: 2 });
  });

  it("feeds an invalid call back with the reason and does not accumulate it", async () => {
    const good = validFinding("CVE-2026-1");
    const { deps, seen } = findingDeps([
      assistant(null, [call("r1", "report_finding", { title: "no url" } as never)]),
      assistant(null, [call("r2", "report_finding", good as never)]),
      assistant(finalAnswer),
    ]);
    const run = await runAgent(deps);
    expect(run.findings).toEqual([good]);
    const r1 = seen[1].messages.find((m) => m.role === "tool" && m.tool_call_id === "r1");
    const parsed = JSON.parse(r1!.content!) as { status: string; reasons?: string[] };
    expect(parsed.status).toBe("invalid");
    expect(parsed.reasons?.[0]).toContain("missing required field");
  });

  it("tolerates malformed call arguments (not JSON) as invalid, not a crash", async () => {
    const bad: ToolCall = { id: "r1", function: { name: "report_finding", arguments: "{not json" } };
    const { deps } = findingDeps([assistant(null, [bad]), assistant(finalAnswer)]);
    const run = await runAgent(deps);
    expect(run.findings).toEqual([]);
    expect(run.status).toBe("complete");
  });

  it("commits findings the model deferred: the wrap-up safety net accumulates finding-tool calls", async () => {
    // the observed failure case: research found things, the model never committed them
    const { deps, seen } = findingDeps(
      [assistant(null, [call("r1", "report_finding", validFinding("CVE-2026-1") as never)]), assistant(finalAnswer)],
      { spendCapped: () => true },
    );
    const run = await runAgent(deps);
    expect(run.status).toBe("incomplete");
    expect(run.stoppedAt).toBe("spend-cap");
    expect(run.findings).toEqual([validFinding("CVE-2026-1")]); // committed in the wrap-up, not lost
    // the wrap-up menu carries the free tools + fetch; the framing message carries the notes
    expect((seen[0].tools as { function: { name: string } }[]).map((t) => t.function.name)).toEqual([
      "note_findings",
      "fetch_url",
      "report_finding",
    ]);
    expect(seen[0].messages[1].content ?? "").toContain("(none)"); // no notes, no committed findings yet
    // the second hop is another wrap-up hop (natural termination came there)
    expect(seen).toHaveLength(2);
  });

  it("uses the caller's wrap-up message when supplied", async () => {
    const { deps, seen } = findingDeps([assistant(finalAnswer)], { spendCapped: () => true });
    await runAgent({
      ...deps,
      wrapUpMessage: (ctx) => `CUSTOM WRAP-UP (${ctx.reason}) notes=${ctx.notes} committed=${ctx.committed}`,
    });
    expect(seen[0].messages[1].content).toBe("CUSTOM WRAP-UP (spend-cap) notes=(none) committed=(none)");
  });

  it("executes fetch_url in the wrap-up but answers search_web with off", async () => {
    const execTool = vi.fn(async (_tc: ToolCall) => JSON.stringify({ status: "ok" }));
    const { deps, seen } = findingDeps(
      [
        assistant(null, [
          call("s1", "search_web", { q: "x" }),
          call("f1", "fetch_url", { url: "https://example.org/advisory" }),
        ]),
        assistant(finalAnswer),
      ],
      { execTool, spendCapped: () => true },
    );
    await runAgent(deps);
    // verification pays, discovery does not run
    expect(execTool).toHaveBeenCalledTimes(1);
    expect(execTool.mock.calls[0][0].function.name).toBe("fetch_url");
    const offResult = seen[1].messages.find((m) => m.role === "tool" && m.tool_call_id === "s1");
    expect(JSON.parse(offResult!.content!)).toMatchObject({ status: "off" });
    const fetchResult = seen[1].messages.find((m) => m.role === "tool" && m.tool_call_id === "f1");
    expect(fetchResult!.content).toContain("ok");
  });

  it("forces a final narrative hop when the wrap-up keeps committing past the hop limit", async () => {
    // every wrap-up hop carries tool calls — after MAX_WRAPUP_HOPS, one tool-less hop closes
    const responses = Array.from({ length: MAX_WRAPUP_HOPS }, (_, i) =>
      assistant(null, [call(`r${i}`, "report_finding", validFinding(`CVE-2026-${i}`) as never)]),
    );
    responses.push(assistant(finalAnswer));
    const { deps, seen } = findingDeps(responses, { spendCapped: () => true });
    const run = await runAgent(deps);
    expect(run.findings).toHaveLength(MAX_WRAPUP_HOPS);
    // MAX_WRAPUP_HOPS menu hops + the forced tool-less final hop
    expect(seen).toHaveLength(MAX_WRAPUP_HOPS + 1);
    expect(seen[MAX_WRAPUP_HOPS].tools).toBeUndefined();
    const last = seen[MAX_WRAPUP_HOPS].messages.at(-1)!;
    expect(last.content).toContain("Answer NOW");
    expect(run.stoppedAt).toBe("spend-cap");
  });

  it("replays a real failed run's notes through the fresh wrap-up (fixture)", async () => {
    // the documented failure: 37 real notes, everything deferred, single big-completion
    // wrap-up hit the 40 s bound. The fresh wrap-up gets the notes as data and works small:
    // one scripted commit hop, then the narrative — no timeout possible in this shape.
    const responses = [
      assistant(null, [call("r1", "report_finding", validFinding("CVE-2026-1") as never)]),
      assistant(finalAnswer),
    ];
    let capped = false;
    let hop = 0;
    const deps: AgentDeps = {
      taskMessage: "test task message",
      systemPrompt: "test system prompt",
      spendCapped: () => capped,
      execTool: async () => JSON.stringify({ status: "ok" }),
      findingTool,
      validateFindingCall,
      // research: one hop that notes the fixture notes verbatim, then the cap fires
      chat: async () => {
        hop++;
        if (hop === 1) {
          return assistant(
            null,
            FIXTURE_NOTES.slice(0, 3).map((n, i) =>
              call(`n${i}`, "note_findings", {
                findings: [{ claim: n.claim, source_url: n.source_url, status: "answered" }],
              }),
            ),
          );
        }
        capped = true;
        return responses[hop - 2] as AssistantMsg;
      },
    };
    const run = await runAgent(deps);
    expect(run.notes).toHaveLength(3);
    expect(run.findings).toEqual([validFinding("CVE-2026-1")]); // the safety net committed from the notes
    expect(run.answer.narrative).toBe("Nothing new.");
    expect(run.status).toBe("incomplete");
  });

  it("keeps reported findings through every floor", async () => {
    const reported = validFinding("CVE-2026-1");
    let capped = false;
    let hop = 0;
    const deps: AgentDeps = {
      taskMessage: "test task message",
      systemPrompt: "test system prompt",
      spendCapped: () => capped,
      execTool: async () => JSON.stringify({ status: "ok" }),
      findingTool,
      // the reported finding trips the cap, so the next iteration is the wrap-up — whose
      // chat throws the seller's 40 s bound on both attempts (the agent-level retry)
      validateFindingCall: (args) => {
        const f = validateFindingCall(args);
        capped = true;
        return f;
      },
      chat: async () => {
        hop++;
        if (hop === 1) {
          return assistant(null, [call("r1", "report_finding", reported as never)]);
        }
        throw new Error('llm seller HTTP 500: {"error":"LLM completion exceeded the twin\'s 40 s bound"}');
      },
    };
    const run = await runAgent(deps);
    expect(run.status).toBe("incomplete");
    expect(run.stoppedAt).toBe("wrap-up-timeout");
    expect(run.findings).toEqual([reported]); // the wrap-up only ever owed the narrative
  });

  it("floors a hard seller error mid-research instead of crashing — notes and commits kept", async () => {
    const noteCall = call("n1", "note_findings", { findings: [{ claim: "a claim", status: "open" }] });
    const reported = validFinding("CVE-2026-9");
    let hop = 0;
    const deps: AgentDeps = {
      taskMessage: "test task message",
      systemPrompt: "test system prompt",
      spendCapped: () => false,
      execTool: async () => JSON.stringify({ status: "ok" }),
      findingTool,
      validateFindingCall: (args) => validateFindingCall(args),
      chat: async () => {
        hop++;
        if (hop === 1) {
          return assistant(null, [noteCall, call("r1", "report_finding", reported as never)]);
        }
        throw new Error("llm seller HTTP 400: messages too large");
      },
    };
    const run = await runAgent(deps);
    expect(run.status).toBe("incomplete");
    expect(run.stoppedAt).toBe("wrap-up-failed");
    expect(run.answer.narrative).toContain("messages too large");
    expect(run.notes).toEqual([{ claim: "a claim" }]);
    expect(run.findings).toEqual([reported]);
  });

  it("floors when the final-answer retry hop fails on the seller side", async () => {
    let hop = 0;
    const deps: AgentDeps = {
      taskMessage: "test task message",
      systemPrompt: "test system prompt",
      spendCapped: () => false,
      execTool: async () => JSON.stringify({ status: "ok" }),
      chat: async () => {
        hop++;
        if (hop === 1) return assistant("just prose, not JSON");
        throw new Error("llm seller HTTP 500: upstream boom");
      },
    };
    const run = await runAgent(deps);
    expect(run.status).toBe("incomplete");
    expect(run.stoppedAt).toBe("wrap-up-failed");
    expect(run.answer.narrative).toContain("upstream boom");
  });

  it("rejects an oversized note_findings call and feeds the size reason back", async () => {
    const bigCall: ToolCall = {
      id: "n1",
      function: {
        name: "note_findings",
        arguments: JSON.stringify({ findings: [{ claim: "x".repeat(TOOL_ARGS_MAX_CHARS), status: "open" }] }),
      },
    };
    const { deps, seen } = makeDeps([assistant(null, [bigCall]), assistant(finalAnswer)]);
    const run = await runAgent(deps);
    expect(run.notes).toEqual([]); // not recorded
    const toolMsg = seen[1].messages.find((m) => m.role === "tool" && m.tool_call_id === "n1");
    const parsed = JSON.parse(toolMsg!.content!) as { status: string; reason: string };
    expect(parsed.status).toBe("invalid");
    expect(parsed.reason).toContain("too large");
    expect(parsed.reason).toContain(String(TOOL_ARGS_MAX_CHARS));
  });

  it("skipResearch: formulates from the given state with NO research hop (wrap-up only, search off)", async () => {
    const notes = [{ claim: "a claim", status: "open" as const }];
    const reported = validFinding("CVE-2026-1");
    let toolsSeen: unknown;
    const deps: AgentDeps = {
      taskMessage: "never sent",
      systemPrompt: "test system prompt",
      spendCapped: () => false,
      execTool: async () => JSON.stringify({ status: "ok" }),
      findingTool,
      validateFindingCall: (args) => validateFindingCall(args),
      skipResearch: { notes: notes as never, findings: [reported] },
      chat: async (_messages, tools) => {
        toolsSeen = tools; // the wrap-up menu: notepad + fetch_url + finding tool, NO search_web
        return assistant(JSON.stringify({ narrative: "re-narrated from state" }));
      },
    };
    const run = await runAgent(deps);
    expect(run.status).toBe("complete");
    expect(run.stoppedAt).toBe("done");
    expect(run.answer.narrative).toBe("re-narrated from state");
    expect(run.findings).toEqual([reported]); // the stored commits ride along
    expect(run.notes).toEqual(notes);
    const names = (toolsSeen as { function: { name: string } }[]).map((t) => t.function.name);
    expect(names).toContain("report_finding");
    expect(names).not.toContain("search_web");
  });
});

describe("batched finding tool", () => {
  it("accepts the batched findings shape (up to 3) in one call", async () => {
    const batch = { findings: [validFinding("CVE-2026-1"), validFinding("CVE-2026-2")] };
    const { deps, seen } = findingDeps([
      assistant(null, [call("r1", "report_finding", batch as never)]),
      assistant(finalAnswer),
    ]);
    const run = await runAgent(deps);
    expect(run.findings).toHaveLength(2);
    const r1 = seen[1].messages.find((m) => m.role === "tool" && m.tool_call_id === "r1");
    expect(JSON.parse(r1!.content!)).toEqual({ status: "ok", recorded: 2 });
  });

  it("still accepts a single finding object without the array (defensive shape)", async () => {
    const { deps } = findingDeps([
      assistant(null, [call("r1", "report_finding", validFinding("CVE-2026-1") as never)]),
      assistant(finalAnswer),
    ]);
    const run = await runAgent(deps);
    expect(run.findings).toEqual([validFinding("CVE-2026-1")]);
  });

  it("commits the valid part of a mixed batch and reports the rejection count", async () => {
    const batch = { findings: [validFinding("CVE-2026-1"), { title: "broken" }] };
    const { deps, seen } = findingDeps([
      assistant(null, [call("r1", "report_finding", batch as never)]),
      assistant(finalAnswer),
    ]);
    const run = await runAgent(deps);
    expect(run.findings).toEqual([validFinding("CVE-2026-1")]);
    const r1 = seen[1].messages.find((m) => m.role === "tool" && m.tool_call_id === "r1");
    const parsed = JSON.parse(r1!.content!) as { status: string; recorded: number; rejected: number };
    expect(parsed).toMatchObject({ status: "ok", recorded: 1, rejected: 1 });
  });

  it("answers an all-invalid batch with the reasons", async () => {
    const batch = { findings: [{ title: "broken one" }, { title: "broken two" }] };
    const { deps, seen } = findingDeps([
      assistant(null, [call("r1", "report_finding", batch as never)]),
      assistant(finalAnswer),
    ]);
    const run = await runAgent(deps);
    expect(run.findings).toEqual([]);
    const r1 = seen[1].messages.find((m) => m.role === "tool" && m.tool_call_id === "r1");
    const parsed = JSON.parse(r1!.content!) as { status: string; reasons?: string[] };
    expect(parsed.status).toBe("invalid");
    expect(parsed.reasons).toHaveLength(2);
  });

  it("nudges every 3rd step while notes exist and no finding was committed", async () => {
    // steps 1-2 take notes; step 3 top injects the nudge; the model then commits
    const responses = [
      assistant(null, [call("n1", "note_findings", { findings: [{ claim: "a", status: "open" }] })]),
      assistant(null, [call("n2", "note_findings", { findings: [{ claim: "b", status: "open" }] })]),
      assistant(null, [call("r1", "report_finding", validFinding("CVE-2026-1") as never)]),
      assistant(finalAnswer),
    ];
    const { deps, seen } = findingDeps(responses);
    const run = await runAgent(deps);
    const nudge = seen[2].messages.find((m) => m.role === "user" && (m.content ?? "").includes("committed none"));
    expect(nudge).toBeTruthy();
    expect(nudge!.content).toContain("You have noted 2 findings");
    expect(run.findings).toEqual([validFinding("CVE-2026-1")]); // the nudge did its job
  });

  it("answers wrap-up fetches past the verification budget with off, not executed", async () => {
    const execTool = vi.fn(async (_tc: ToolCall) => JSON.stringify({ raw: "page text" }));
    // one hop with 12 fetch calls: the first MAX_WRAPUP_FETCHES run, the rest are answered off
    const calls = Array.from({ length: 12 }, (_, i) => call(`f${i}`, "fetch_url", { url: `https://example.org/${i}` }));
    const { deps, seen } = findingDeps([assistant(null, calls), assistant(finalAnswer)], {
      execTool,
      spendCapped: () => true,
    });
    await runAgent(deps);
    expect(execTool).toHaveBeenCalledTimes(MAX_WRAPUP_FETCHES);
    const off = seen[1].messages.filter(
      (m) => m.role === "tool" && (m.content ?? "").includes("verification budget is exhausted"),
    );
    expect(off).toHaveLength(2);
  });

  it("compacts wrap-up fetch results after the hop that used them", async () => {
    const execTool = vi.fn(async (_tc: ToolCall) => JSON.stringify({ raw: "page text" }));
    const { deps, seen } = findingDeps(
      [
        assistant(null, [call("f1", "fetch_url", { url: "https://example.org/a" })]),
        assistant(null, [
          call("r1", "report_finding", validFinding("CVE-2026-1") as never),
          call("f2", "fetch_url", { url: "https://example.org/b" }),
        ]),
        assistant(finalAnswer),
      ],
      { execTool, spendCapped: () => true },
    );
    const run = await runAgent(deps);
    expect(run.findings).toEqual([validFinding("CVE-2026-1")]);
    // at hop 3: the hop-1 fetch is a stub, the hop-2 fetch is still raw for its one visible hop
    const f1 = seen[2].messages.find((m) => m.role === "tool" && m.tool_call_id === "f1");
    const f2 = seen[2].messages.find((m) => m.role === "tool" && m.tool_call_id === "f2");
    expect(JSON.parse(f1!.content!)).toMatchObject({ compacted: true });
    expect(JSON.parse(f2!.content!)).not.toMatchObject({ compacted: true });
  });

  it("logs batched report_finding with the finding titles", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const batch = { findings: [validFinding("CVE-2026-1"), validFinding("CVE-2026-2")] };
      const { deps } = findingDeps([
        assistant(null, [call("r1", "report_finding", batch as never)]),
        assistant(finalAnswer),
      ]);
      await runAgent(deps);
      const line = log.mock.calls.map((c) => String(c[0])).find((l) => l.includes("report_finding ok recorded=2"));
      expect(line).toBeTruthy();
      expect(line).toContain("CVE-2026-1");
      expect(line).toContain("CVE-2026-2");
    } finally {
      log.mockRestore();
    }
  });

  it("does not nudge once a finding was committed", async () => {
    const responses = [
      assistant(null, [call("r1", "report_finding", validFinding("CVE-2026-1") as never)]),
      searches(2, 1),
      searches(3, 1),
      searches(4, 1),
      assistant(finalAnswer),
    ];
    const { deps, seen } = findingDeps(responses);
    await runAgent(deps);
    for (const call of seen) {
      const nudge = call.messages.find((m) => m.role === "user" && (m.content ?? "").includes("committed none"));
      expect(nudge).toBeUndefined();
    }
  });
});

describe("tool-menu byte budget", () => {
  // The llm seller caps the serialized tools array (bunny_js/src/llm_schemas.ts
  // MAX_TOOLS_BYTES); the menu the loop actually sends is measured here, never guessed.
  const MAX_TOOLS_BYTES = 8192;

  it("the kit's default menu (paid tools + notepad) fits the seller's byte cap", () => {
    const menu = [...PAID_TOOLS, noteFindingsTool];
    const bytes = JSON.stringify(menu).length;
    expect(bytes, `default menu is ${bytes} bytes`).toBeLessThanOrEqual(MAX_TOOLS_BYTES);
  });
});
