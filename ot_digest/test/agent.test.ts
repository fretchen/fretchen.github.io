import { describe, it, expect, vi } from "vitest";
import {
  MAX_HOPS,
  MAX_TOOL_CALLS,
  PAID_TOOLS,
  markListingUrls,
  parseFinal,
  runAgent,
  type AgentDeps,
  type AssistantMsg,
  type ChatMessage,
  type ToolCall,
} from "../agent.js";
import { fiConfig, otConfig } from "../digest-config.js";
import { noteFindingsTool } from "@fretchen/notes";
import type { DigestFinding } from "../store.js";

const today = "2026-11-28";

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
  execPaid?: AgentDeps["execPaid"];
  spendCapped?: () => boolean;
}

/** Deps with scripted chat responses, consumed in order; records what chat was asked. */
function makeDeps(responses: AssistantMsg[], overrides: DepsOverrides = {}) {
  const seen: { messages: ChatMessage[]; tools: unknown }[] = [];
  let i = 0;
  const deps: AgentDeps = {
    today,
    systemPrompt: "test system prompt",
    spendCapped: overrides.spendCapped ?? (() => false),
    execPaid:
      overrides.execPaid ??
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

/** The test finding validator: the generic shape gate digest.ts wires, in miniature. */
const validateFindingCall = (args: unknown): DigestFinding => {
  const f = args as DigestFinding;
  if (!f.title || !f.url || !f.date || !f.weakness || !f.summary) {
    throw new Error("finding is missing required field(s)");
  }
  return f;
};

const validFinding = (title: string): DigestFinding =>
  ({
    title,
    source: "NVD",
    url: `https://nvd.nist.gov/vuln/detail/${title}`,
    date: "2026-11-20",
    weakness: "identity",
    fleetScenario: "unclear",
    summary: "A factual assessment.",
  }) as DigestFinding;

/** One hop that asks for several searches — the model can spend the tool budget faster than hops. */
const searches = (hop: number, n: number): AssistantMsg =>
  assistant(
    null,
    Array.from({ length: n }, (_, k) => call(`t${hop}-${k}`, "search_web", { q: `q${hop}-${k}` })),
  );

describe("parseFinal", () => {
  it("parses strict JSON", () => {
    expect(parseFinal(finalAnswer).narrative).toBe("Nothing new.");
  });

  it("tolerates code fences defensively", () => {
    expect(parseFinal("```json\n" + finalAnswer + "\n```").narrative).toBe("Nothing new.");
  });
});

describe("listing-URL gate", () => {
  it("recognizes index pages, normalized", () => {
    expect(markListingUrls([{ url: "https://www.forescout.com/blog/" } as never], otConfig.listingUrls)).toBe(1);
    expect(
      markListingUrls(
        [
          {
            url: "https://www.forescout.com/blog/the-security-risks-of-internet-exposed-solar-power-systems/",
          } as never,
        ],
        otConfig.listingUrls,
      ),
    ).toBe(0);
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

  it("runs paid tool calls and replays their results to the model", async () => {
    const execPaid = vi.fn(async () => JSON.stringify({ status: "ok", results: [] }));
    const { deps, seen } = makeDeps(
      [assistant(null, [call("t1", "search_web", { q: "solar inverter CVE" })]), assistant(finalAnswer)],
      {
        execPaid,
      },
    );
    const run = await runAgent(deps);
    expect(execPaid).toHaveBeenCalledTimes(1);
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

  it("cuts the paid tools off the menu once the tool budget is spent, and answers a stray call instead of running it", async () => {
    const execPaid = vi.fn(async () => JSON.stringify({ status: "ok" }));
    // 6 hops x 4 calls spends MAX_TOOL_CALLS; hop 7 is cut off and answers a stray call; hop 8 answers.
    const responses = [
      searches(1, 4),
      searches(2, 4),
      searches(3, 4),
      searches(4, 4),
      searches(5, 4),
      searches(6, 4),
      searches(7, 1),
      assistant(finalAnswer),
    ];
    const { deps, seen } = makeDeps(responses, { execPaid });
    const run = await runAgent(deps);
    expect(execPaid).toHaveBeenCalledTimes(MAX_TOOL_CALLS);
    expect(run.status).toBe("incomplete");
    expect(run.stoppedAt).toBe("tool-cap");
    // the hop after cut-off offered only the free notepad
    expect((seen[6].tools as { function: { name: string } }[]).map((t) => t.function.name)).toEqual(["note_findings"]);
    // the stray paid call was answered with the budget-exhausted hint, not executed
    const offResult = seen[7].messages.find((m) => m.role === "tool" && m.content?.includes("budget exhausted"));
    expect(offResult).toBeTruthy();
  });

  it("stops at the spend cap with a no-tools wrap-up hop", async () => {
    const { deps, seen } = makeDeps([assistant(finalAnswer)]);
    const run = await runAgent({ ...deps, spendCapped: () => true });
    expect(run.status).toBe("incomplete");
    expect(run.stoppedAt).toBe("spend-cap");
    expect(seen[0].tools).toBeUndefined(); // the wrap-up hop offers no tools at all
    const last = seen[0].messages.at(-1)!;
    expect(last.role).toBe("user");
    expect(last.content).toContain("Answer NOW");
  });

  it("wraps up after max hops", async () => {
    const responses = Array.from({ length: MAX_HOPS + 1 }, (_, i) =>
      i === MAX_HOPS ? assistant(finalAnswer) : searches(i, 1),
    );
    const { deps } = makeDeps(responses);
    const run = await runAgent(deps);
    expect(run.status).toBe("incomplete");
    expect(run.stoppedAt).toBe("max-hops");
  });

  it("floors a wrap-up that hits the 40 s bound twice, keeping the notes", async () => {
    const noteCall = call("n1", "note_findings", { findings: [{ claim: "a claim", status: "open" }] });
    let capped = false;
    let hop = 0;
    const failing: AgentDeps = {
      today,
      systemPrompt: "test system prompt",
      spendCapped: () => capped,
      execPaid: async () => JSON.stringify({ status: "ok" }),
      // hop 1 takes a note and trips the cap; the wrap-up hop fails on the
      // twin's 40 s bound (the digest-level chat retries once — both attempts miss it)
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
    expect(run.digest.narrative).toContain("40-second limit");
    expect(run.notes).toEqual([{ claim: "a claim" }]);
  });

  it("floors a wrap-up whose seller call fails upstream (520), keeping the notes", async () => {
    const noteCall = call("n1", "note_findings", { findings: [{ claim: "a claim", status: "open" }] });
    let capped = false;
    let hop = 0;
    const deps: AgentDeps = {
      today,
      systemPrompt: "test system prompt",
      spendCapped: () => capped,
      execPaid: async () => JSON.stringify({ status: "ok" }),
      // hop 1 takes a note and trips the cap; the wrap-up hop fails on the seller's upstream
      // ("Could not reach Mistral: 520") — nothing settles, and the run must still end in an artifact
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
    expect(run.digest.narrative).toContain("seller side");
    expect(run.notes).toEqual([{ claim: "a claim" }]);
  });

  it("floors a non-JSON final answer instead of throwing, keeping the notes", async () => {
    const noteCall = call("n1", "note_findings", { findings: [{ claim: "a claim", status: "open" }] });
    const { deps } = makeDeps([assistant(null, [noteCall]), assistant("Nothing new — summary in prose.")]);
    const run = await runAgent(deps);
    expect(run.status).toBe("incomplete");
    expect(run.stoppedAt).toBe("unparseable-answer");
    expect(run.findings).toEqual([]);
    expect(run.digest.narrative).toContain("not valid JSON");
    expect(run.notes).toEqual([{ claim: "a claim" }]);
  });

  it("floors a wrap-up that answers in prose, keeping the notes", async () => {
    const noteCall = call("n1", "note_findings", { findings: [{ claim: "a claim", status: "open" }] });
    let capped = false;
    let hop = 0;
    const deps: AgentDeps = {
      today,
      systemPrompt: "test system prompt",
      spendCapped: () => capped,
      execPaid: async () => JSON.stringify({ status: "ok" }),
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
    expect(run.digest.narrative).toContain("not valid JSON");
    expect(run.notes).toEqual([{ claim: "a claim" }]);
  });
});

describe("report_finding tool", () => {
  const findingDeps = (responses: AssistantMsg[], overrides: DepsOverrides = {}) => {
    const { deps, seen } = makeDeps(responses, overrides);
    return {
      deps: {
        ...deps,
        findingTool: otConfig.findingTool,
        validateFindingCall,
      } as AgentDeps,
      seen,
    };
  };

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
    const parsed = JSON.parse(r1!.content!) as { status: string; reason?: string };
    expect(parsed.status).toBe("invalid");
    expect(parsed.reason).toContain("missing required field");
  });

  it("tolerates malformed call arguments (not JSON) as invalid, not a crash", async () => {
    const bad: ToolCall = { id: "r1", function: { name: "report_finding", arguments: "{not json" } };
    const { deps } = findingDeps([assistant(null, [bad]), assistant(finalAnswer)]);
    const run = await runAgent(deps);
    expect(run.findings).toEqual([]);
    expect(run.status).toBe("complete");
  });

  it("stays on the free menu once the paid budget is cut", async () => {
    const execPaid = vi.fn(async () => JSON.stringify({ status: "ok" }));
    // 6 hops x 4 calls spend MAX_TOOL_CALLS; hop 7 is cut off but may still report a finding
    const responses = [
      ...Array.from({ length: 6 }, (_, i) => searches(i + 1, 4)),
      assistant(null, [call("r1", "report_finding", validFinding("CVE-2026-1") as never)]),
      assistant(finalAnswer),
    ];
    const { deps, seen } = findingDeps(responses, { execPaid });
    const run = await runAgent(deps);
    expect(execPaid).toHaveBeenCalledTimes(MAX_TOOL_CALLS);
    expect(run.status).toBe("incomplete");
    expect(run.stoppedAt).toBe("tool-cap");
    expect((seen[6].tools as { function: { name: string } }[]).map((t) => t.function.name)).toEqual([
      "note_findings",
      "report_finding",
    ]);
    expect(run.findings).toEqual([validFinding("CVE-2026-1")]);
  });

  it("keeps reported findings through every floor", async () => {
    const reported = validFinding("CVE-2026-1");
    let capped = false;
    let hop = 0;
    const deps: AgentDeps = {
      today,
      systemPrompt: "test system prompt",
      spendCapped: () => capped,
      execPaid: async () => JSON.stringify({ status: "ok" }),
      findingTool: otConfig.findingTool,
      // the reported finding trips the cap, so the next iteration is the wrap-up — whose
      // chat throws the twin's 40 s bound on both attempts (the digest-level retry)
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
});

describe("tool-menu byte budget", () => {
  // The llm seller caps the serialized tools array (bunny_js/src/llm_schemas.ts
  // MAX_TOOLS_BYTES); the menu the loop actually sends is measured here, never guessed.
  const MAX_TOOLS_BYTES = 8192;

  it("every digest's full tool menu fits the seller's byte cap", () => {
    for (const config of [otConfig, fiConfig]) {
      const menu = [...PAID_TOOLS, noteFindingsTool, config.findingTool];
      const bytes = JSON.stringify(menu).length;
      expect(bytes, `${config.id} menu is ${bytes} bytes`).toBeLessThanOrEqual(MAX_TOOLS_BYTES);
    }
  });
});
