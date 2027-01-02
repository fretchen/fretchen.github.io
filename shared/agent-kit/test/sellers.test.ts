/**
 * The shared seller client behavior: the 402 self-healing wrapper (channel_busy backoff,
 * stale-record reset-once) and the metered chat hop (one free 5xx retry, 402 error mapping).
 * The texts are pinned — ot_digest's runDigest tests assert the same messages.
 */
import { describe, expect, it, vi } from "vitest";
import { StoreChannelStorage, NETWORK } from "../src/buyer.js";
import { CHANNEL_BUSY_WAITS_MS, makeLlmChat, wrapSellerFetch } from "../src/sellers.js";

const USDC = { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6, symbol: "USDC" } as never;

function fakeBuyer(responses: () => Promise<Response>) {
  const storage = new StoreChannelStorage(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { get: async () => null, put: async () => {}, delete: async () => {}, list: async () => [] } as any,
    USDC.address,
    "channels/",
  );
  return {
    fetchWithPayment: vi.fn(responses) as never,
    address: "0xbuyer",
    token: USDC,
    storage,
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "x-payment-response": JSON.stringify({ amount: "1000" }) } });

describe("wrapSellerFetch", () => {
  it("passes a clean response through", async () => {
    const buyer = fakeBuyer(async () => json({ ok: true }));
    const fetchWithPayment = wrapSellerFetch(buyer);
    const res = await fetchWithPayment("https://llm-agent.fretchen.eu");
    expect(res.status).toBe(200);
  });

  it("retries channel_busy with backoff and succeeds", async () => {
    let calls = 0;
    const buyer = fakeBuyer(async () => {
      calls++;
      if (calls <= 2) {
        return new Response(JSON.stringify({ error: "invalid_batch_settlement_evm_channel_busy" }), { status: 402 });
      }
      return json({ ok: true });
    });
    vi.useFakeTimers();
    try {
      const promise = wrapSellerFetch(buyer)("https://llm-agent.fretchen.eu");
      await vi.advanceTimersByTimeAsync(CHANNEL_BUSY_WAITS_MS[0]);
      await vi.advanceTimersByTimeAsync(CHANNEL_BUSY_WAITS_MS[1]);
      const res = await promise;
      expect(res.status).toBe(200);
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets the channel record ONCE on a stale cumulative_exceeds_balance, then retries", async () => {
    let calls = 0;
    const storage = new StoreChannelStorage(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { get: async () => null, put: async () => {}, delete: async () => {}, list: async () => [] } as any,
      USDC.address,
      "channels/",
    );
    const resetSpy = vi.spyOn(storage, "reset");
    const hydrateSpy = vi.spyOn(storage, "hydrate");
    const buyer = {
      fetchWithPayment: (async () => {
        calls++;
        if (calls === 1) {
          return new Response(JSON.stringify({ error: "invalid_batch_settlement_evm_cumulative_exceeds_balance" }), {
            status: 402,
          });
        }
        return json({ ok: true });
      }) as never,
      address: "0xbuyer",
      token: USDC,
      storage,
    };
    const res = await wrapSellerFetch(buyer)("https://llm-agent.fretchen.eu");
    expect(res.status).toBe(200);
    expect(calls).toBe(2);
    expect(resetSpy).toHaveBeenCalledTimes(1); // exactly one reset, then the retry succeeds
    expect(hydrateSpy).toHaveBeenCalledTimes(1);
  });

  it("resyncs the channel context ONCE on a cumulative_amount_mismatch, then retries", async () => {
    // The 2027-01-01 OT/FI collision: the second buyer's in-memory context lagged the
    // shared record. The resync re-reads the authoritative store (no reset — the record
    // is healthy) and the retry goes through.
    const hydrateSpy = vi.fn();
    let calls = 0;
    const buyer = fakeBuyer(async () => {
      calls++;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: "invalid_batch_settlement_evm_cumulative_amount_mismatch" }), {
          status: 402,
        });
      }
      return json({ ok: true });
    });
    buyer.storage.hydrate = hydrateSpy;
    const res = await wrapSellerFetch(buyer)("https://llm-agent.fretchen.eu");
    expect(res.status).toBe(200);
    expect(calls).toBe(2);
    expect(hydrateSpy).toHaveBeenCalledTimes(1);
  });

  it("a mismatch that survives the resync passes through — bounded, no second resync", async () => {
    const hydrateSpy = vi.fn();
    const buyer = fakeBuyer(
      (async () =>
        new Response(JSON.stringify({ error: "invalid_batch_settlement_evm_cumulative_amount_mismatch" }), {
          status: 402,
        })) as unknown as () => Promise<Response>,
    );
    buyer.storage.hydrate = hydrateSpy;
    const fetchWithPayment = wrapSellerFetch(buyer);
    // first call: resync + retry -> still the mismatch -> returned as-is for the caller to floor
    const res = await fetchWithPayment("https://llm-agent.fretchen.eu");
    expect(res.status).toBe(402);
    expect(hydrateSpy).toHaveBeenCalledTimes(1);
    // second call: the bounded flag holds — no more resyncs, no reset, just the 402
    const res2 = await fetchWithPayment("https://llm-agent.fretchen.eu");
    expect(res2.status).toBe(402);
    expect(hydrateSpy).toHaveBeenCalledTimes(1);
  });

  it("a persistent stale cumulative 402 (after the one reset) surfaces", async () => {
    const buyer = fakeBuyer(
      (async () =>
        new Response(JSON.stringify({ error: "invalid_batch_settlement_evm_cumulative_exceeds_balance" }), {
          status: 402,
        })) as unknown as () => Promise<Response>,
    );
    const fetchWithPayment = wrapSellerFetch(buyer);
    // first call: reset + retry -> still 402 -> returned as-is (the caller's chat maps the error)
    const res = await fetchWithPayment("https://llm-agent.fretchen.eu");
    expect(res.status).toBe(402);
    // second call: no more resets — the same 402 returns without another reset attempt
    const res2 = await fetchWithPayment("https://llm-agent.fretchen.eu");
    expect(res2.status).toBe(402);
  });
});

describe("makeLlmChat", () => {
  const ledger = { record: vi.fn() };
  const chatMessage = [{ role: "user" as const, content: "hi" }];
  const assistantMsg = { role: "assistant" as const, content: "hello" };

  it("posts the chat completion and returns choices[0].message", async () => {
    const fetchWithPayment = vi.fn(async () => json({ choices: [{ message: assistantMsg }] })) as never;
    const chat = makeLlmChat({
      sellerUrl: "https://llm-agent.fretchen.eu",
      model: "mistral-large-latest",
      fetchWithPayment,
      ledger,
    });
    const msg = await chat(chatMessage, undefined);
    expect(msg.content).toBe("hello");
    expect(ledger.record).toHaveBeenCalledWith("llm hop", expect.anything());
  });

  it("sends tools only when defined (tools: [] is NOT 'no tools')", async () => {
    const calls: unknown[] = [];
    const fetchWithPayment = vi.fn(async (_input: string, init?: RequestInit) => {
      calls.push(JSON.parse(String(init?.body)));
      return json({ choices: [{ message: assistantMsg }] });
    }) as never;
    const chat = makeLlmChat({ sellerUrl: "https://llm-agent.fretchen.eu", model: "m", fetchWithPayment, ledger });
    await chat(chatMessage, undefined);
    expect(calls[0]).not.toHaveProperty("tools");
  });

  it("never touches the ledger for failed hops (a 402/5xx settled nothing)", async () => {
    // The 2027-01-01 accounting bug: record ran before the ok check, so a failed 402
    // incremented paidCalls and its fallback delta could attribute another process's
    // charges to this run (both digests share one channel record).
    const ledgerFailed = { record: vi.fn() };
    const fetchWithPayment = vi.fn(async () => new Response("upstream 520", { status: 502 })) as never;
    const chat = makeLlmChat({ sellerUrl: "https://s", model: "m", fetchWithPayment, ledger: ledgerFailed });
    await expect(chat(chatMessage, undefined)).rejects.toThrow(/HTTP 502/);
    expect(ledgerFailed.record).not.toHaveBeenCalled();

    const ledger402 = { record: vi.fn() };
    const fetchWithPayment402 = vi.fn(
      async () => new Response(JSON.stringify({ error: "invalid_batch_settlement_evm_channel_busy" }), { status: 402 }),
    ) as never;
    const chat402 = makeLlmChat({
      sellerUrl: "https://s",
      model: "m",
      fetchWithPayment: fetchWithPayment402,
      ledger: ledger402,
    });
    await expect(chat402(chatMessage, undefined)).rejects.toThrow(/channel_busy persists/);
    expect(ledger402.record).not.toHaveBeenCalled();
  });

  it("retries a 5xx once (free), then succeeds", async () => {
    let calls = 0;
    const fetchWithPayment = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        return new Response("upstream 520", { status: 502 });
      }
      return json({ choices: [{ message: assistantMsg }] });
    }) as never;
    const chat = makeLlmChat({ sellerUrl: "https://s", model: "m", fetchWithPayment, ledger });
    expect((await chat(chatMessage, undefined)).content).toBe("hello");
    expect(calls).toBe(2);
  });

  it("retries a network-level throw (no HTTP status) once, then succeeds", async () => {
    let calls = 0;
    const fetchWithPayment = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        throw new Error("fetch failed");
      }
      return json({ choices: [{ message: assistantMsg }] });
    }) as never;
    const chat = makeLlmChat({ sellerUrl: "https://s", model: "m", fetchWithPayment, ledger });
    expect((await chat(chatMessage, undefined)).content).toBe("hello");
    expect(calls).toBe(2);
  });

  it("surfaces a network-level throw that persists past the one retry", async () => {
    const fetchWithPayment = vi.fn(async () => {
      throw new Error("fetch failed");
    }) as never;
    const chat = makeLlmChat({ sellerUrl: "https://s", model: "m", fetchWithPayment, ledger });
    await expect(chat(chatMessage, undefined)).rejects.toThrow("fetch failed");
  });

  it("maps a cumulative_exceeds_balance 402 to the fund-the-wallet message", async () => {
    const fetchWithPayment = vi.fn(
      (async () =>
        new Response(JSON.stringify({ error: "invalid_batch_settlement_evm_cumulative_exceeds_balance" }), {
          status: 402,
        })) as unknown as () => Promise<Response>,
    ) as never;
    const chat = makeLlmChat({ sellerUrl: "https://s", model: "m", fetchWithPayment, ledger });
    await expect(chat(chatMessage, undefined)).rejects.toThrow(/cumulative_exceeds_balance.*fund the buyer wallet/s);
  });

  it("maps a persistent channel_busy 402 to the retry-later message", async () => {
    const fetchWithPayment = vi.fn(
      (async () =>
        new Response(JSON.stringify({ error: "invalid_batch_settlement_evm_channel_busy" }), {
          status: 402,
        })) as unknown as () => Promise<Response>,
    ) as never;
    const chat = makeLlmChat({ sellerUrl: "https://s", model: "m", fetchWithPayment, ledger });
    await expect(chat(chatMessage, undefined)).rejects.toThrow(
      new RegExp(`channel_busy persists after ${CHANNEL_BUSY_WAITS_MS.length} retries.*retry the run`),
    );
  });

  it("throws when the response has no choices[0].message", async () => {
    const fetchWithPayment = vi.fn(async () => json({ id: "x" })) as never;
    const chat = makeLlmChat({ sellerUrl: "https://s", model: "m", fetchWithPayment, ledger });
    await expect(chat(chatMessage, undefined)).rejects.toThrow(/no choices\[0\]\.message/);
  });

  it("NETWORK stays Base mainnet (the sellers' settlement network)", () => {
    expect(NETWORK).toBe("eip155:8453");
  });
});
