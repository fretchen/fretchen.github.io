/**
 * makeWebExec: the paid web tools' executor — seller URL construction, spend recording,
 * result truncation, and the never-crash error answers.
 */
import { describe, it, expect, vi } from "vitest";
import { makeWebExec, PAID_TOOLS, TOOL_RESULT_CHARS, type PaidFetch } from "../src/index.js";
import type { ToolCall } from "../src/index.js";

const call = (name: string, args: Record<string, unknown>): ToolCall => ({
  id: "t1",
  function: { name, arguments: JSON.stringify(args) },
});

const ok = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

describe("makeWebExec", () => {
  it("calls <seller>/search?q= for search_web and records the spend", async () => {
    const fetchWithPayment = vi.fn<Parameters<PaidFetch>, ReturnType<PaidFetch>>(async () => ok({ results: [] }));
    const ledger = { record: vi.fn() };
    const exec = makeWebExec({ fetchWithPayment, sellerUrl: "https://web-agent.example", ledger });
    const out = await exec(call("search_web", { q: "solar CVE 2026" }));
    expect(fetchWithPayment).toHaveBeenCalledWith("https://web-agent.example/search?q=solar%20CVE%202026");
    expect(JSON.parse(out)).toEqual({ results: [] });
    expect(ledger.record).toHaveBeenCalledTimes(1);
    expect(ledger.record.mock.calls[0][0]).toContain("search_web");
  });

  it("calls <seller>/fetch?url= for fetch_url", async () => {
    const fetchWithPayment = vi.fn<Parameters<PaidFetch>, ReturnType<PaidFetch>>(async () => ok({ text: "page" }));
    const exec = makeWebExec({ fetchWithPayment, sellerUrl: "https://web-agent.example" });
    await exec(call("fetch_url", { url: "https://example.org/a?b=c" }));
    expect(fetchWithPayment).toHaveBeenCalledWith(
      "https://web-agent.example/fetch?url=https%3A%2F%2Fexample.org%2Fa%3Fb%3Dc",
    );
  });

  it("truncates the result to TOOL_RESULT_CHARS (overridable)", async () => {
    const fetchWithPayment = vi.fn<Parameters<PaidFetch>, ReturnType<PaidFetch>>(async () =>
      ok({ text: "x".repeat(TOOL_RESULT_CHARS + 100) }),
    );
    const exec = makeWebExec({ fetchWithPayment, sellerUrl: "https://web-agent.example" });
    const out = await exec(call("fetch_url", { url: "https://example.org" }));
    expect(out.length).toBe(TOOL_RESULT_CHARS);
    const short = makeWebExec({ fetchWithPayment, sellerUrl: "https://web-agent.example", toolResultChars: 10 });
    expect((await short(call("fetch_url", { url: "https://example.org" }))).length).toBe(10);
  });

  it("never touches the ledger for failed calls (a 402/5xx settled nothing)", async () => {
    // The 2027-01-01 accounting bug: record ran before the ok check (see sellers.test.ts).
    const ledger = { record: vi.fn() };
    const exec = makeWebExec({
      fetchWithPayment: vi.fn<Parameters<PaidFetch>, ReturnType<PaidFetch>>(
        async () =>
          new Response(JSON.stringify({ error: "invalid_batch_settlement_evm_cumulative_amount_mismatch" }), {
            status: 402,
          }),
      ),
      sellerUrl: "https://web-agent.example",
      ledger,
    });
    const out = await exec(call("search_web", { q: "x" }));
    expect(JSON.parse(out).error).toContain("HTTP 402");
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it("answers a non-ok seller response as an error tool result, never throws", async () => {
    const fetchWithPayment = vi.fn<Parameters<PaidFetch>, ReturnType<PaidFetch>>(
      async () => new Response("boom", { status: 500 }),
    );
    const ledger = { record: vi.fn() };
    const exec = makeWebExec({ fetchWithPayment, sellerUrl: "https://web-agent.example", ledger });
    const out = await exec(call("search_web", { q: "x" }));
    expect(JSON.parse(out).error).toContain("HTTP 500");
    expect(ledger.record).not.toHaveBeenCalled(); // a 500 settles nothing — no charge to record
  });

  it("answers malformed arguments and unknown tools as tool results, never throws", async () => {
    const fetchWithPayment = vi.fn<Parameters<PaidFetch>, ReturnType<PaidFetch>>(async () => ok({}));
    const exec = makeWebExec({ fetchWithPayment, sellerUrl: "https://web-agent.example" });
    const bad: ToolCall = { id: "t1", function: { name: "search_web", arguments: "{not json" } };
    expect(JSON.parse(await exec(bad))).toMatchObject({ error: expect.stringContaining("malformed arguments") });
    expect(JSON.parse(await exec(call("other_tool", {})))).toMatchObject({ error: "unknown tool other_tool" });
    expect(fetchWithPayment).not.toHaveBeenCalled();
  });

  it("exposes the paid tool menu (search_web, fetch_url)", () => {
    expect(PAID_TOOLS.map((t) => t.function.name)).toEqual(["search_web", "fetch_url"]);
  });
});
