import { describe, test, expect } from "vitest";
import { loadPrivateKey, getRpcUrl, redactRpcUrl } from "../src/env-utils";

const VALID_HEX = "a".repeat(64);
const KEY = "TEST_PRIVATE_KEY";

function withEnv(value: string | undefined, fn: () => void) {
  const old = process.env[KEY];
  if (value === undefined) delete process.env[KEY];
  else process.env[KEY] = value;
  try {
    fn();
  } finally {
    if (old === undefined) delete process.env[KEY];
    else process.env[KEY] = old;
  }
}

describe("loadPrivateKey", () => {
  test("returns 0x-prefixed key from bare 64-char hex", () => {
    withEnv(VALID_HEX, () => {
      expect(loadPrivateKey(KEY)).toBe(`0x${VALID_HEX}`);
    });
  });

  test("strips existing 0x prefix before returning", () => {
    withEnv(`0x${VALID_HEX}`, () => {
      expect(loadPrivateKey(KEY)).toBe(`0x${VALID_HEX}`);
    });
  });

  test("strips existing 0X prefix (uppercase) before returning", () => {
    withEnv(`0X${VALID_HEX}`, () => {
      expect(loadPrivateKey(KEY)).toBe(`0x${VALID_HEX}`);
    });
  });

  test("throws when env var is absent", () => {
    withEnv(undefined, () => {
      expect(() => loadPrivateKey(KEY)).toThrow(`${KEY} not configured`);
    });
  });

  test("throws when env var is empty string", () => {
    withEnv("", () => {
      expect(() => loadPrivateKey(KEY)).toThrow(`${KEY} not configured`);
    });
  });

  test("throws for a 63-char key (too short)", () => {
    withEnv("a".repeat(63), () => {
      expect(() => loadPrivateKey(KEY)).toThrow(`${KEY} invalid: must be 64 hex characters`);
    });
  });

  test("throws for a 65-char key (too long)", () => {
    withEnv("a".repeat(65), () => {
      expect(() => loadPrivateKey(KEY)).toThrow(`${KEY} invalid: must be 64 hex characters`);
    });
  });

  test("throws for a key containing non-hex characters", () => {
    withEnv("z".repeat(64), () => {
      expect(() => loadPrivateKey(KEY)).toThrow(`${KEY} invalid: must be 64 hex characters`);
    });
  });

  // Whitespace trimming — keys from Scaleway secrets often arrive with trailing \n
  test("accepts key with leading whitespace", () => {
    withEnv(`  ${VALID_HEX}`, () => {
      expect(loadPrivateKey(KEY)).toBe(`0x${VALID_HEX}`);
    });
  });

  test("accepts key with trailing newline (Scaleway secret format)", () => {
    withEnv(`${VALID_HEX}\n`, () => {
      expect(loadPrivateKey(KEY)).toBe(`0x${VALID_HEX}`);
    });
  });

  test("accepts key with whitespace around 0x-prefixed value", () => {
    withEnv(` 0x${VALID_HEX} `, () => {
      expect(loadPrivateKey(KEY)).toBe(`0x${VALID_HEX}`);
    });
  });

  test("throws when env var is only whitespace", () => {
    withEnv("   ", () => {
      expect(() => loadPrivateKey(KEY)).toThrow(`${KEY} not configured`);
    });
  });

  test("error message names the correct env var", () => {
    const OTHER = "FACILITATOR_WALLET_PRIVATE_KEY";
    const oldVal = process.env[OTHER];
    delete process.env[OTHER];
    try {
      expect(() => loadPrivateKey(OTHER)).toThrow(`${OTHER} not configured`);
    } finally {
      if (oldVal !== undefined) process.env[OTHER] = oldVal;
    }
  });
});

function withRpcEnv(key: string, value: string | undefined, fn: () => void) {
  const old = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    fn();
  } finally {
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
  }
}

describe("getRpcUrl", () => {
  test("maps a CAIP-2 network to RPC_URL_<NETWORK>", () => {
    withRpcEnv("RPC_URL_EIP155_8453", "https://base-mainnet.example/v2/key", () => {
      expect(getRpcUrl("eip155:8453")).toBe("https://base-mainnet.example/v2/key");
    });
  });

  test("degrades to the network's publicnode fallback when unset — never viem's public default", () => {
    // mainnet.base.org rate-limits reads AND filters eth_sendTransaction ("rejected due
    // to request filter settings", 2027-01-01); publicnode accepts both. Unset env must
    // land on the latter, so a forgotten config can never silently pick the former.
    withRpcEnv("RPC_URL_EIP155_10", undefined, () => {
      expect(getRpcUrl("eip155:10")).toBe("https://optimism-rpc.publicnode.com");
    });
    withRpcEnv("RPC_URL_EIP155_8453", undefined, () => {
      expect(getRpcUrl("eip155:8453")).toBe("https://base-rpc.publicnode.com");
    });
    withRpcEnv("RPC_URL_EIP155_84532", undefined, () => {
      expect(getRpcUrl("eip155:84532")).toBe("https://base-sepolia-rpc.publicnode.com");
    });
    withRpcEnv("RPC_URL_EIP155_11155420", undefined, () => {
      expect(getRpcUrl("eip155:11155420")).toBe("https://optimism-sepolia-rpc.publicnode.com");
    });
  });

  // An empty env var is treated as unset (viem would treat a "" as an invalid URL),
  // so it too lands on the publicnode fallback.
  test("treats an empty env var as unset and falls back", () => {
    withRpcEnv("RPC_URL_EIP155_8453", "", () => {
      expect(getRpcUrl("eip155:8453")).toBe("https://base-rpc.publicnode.com");
    });
  });

  test("unknown networks stay undefined (no invented endpoint)", () => {
    expect(getRpcUrl("eip155:999")).toBeUndefined();
  });

  test("uppercases and replaces separators (testnet ids keep their digits)", () => {
    withRpcEnv("RPC_URL_EIP155_11155420", "https://op-sepolia.example", () => {
      expect(getRpcUrl("eip155:11155420")).toBe("https://op-sepolia.example");
    });
  });

  test("does not leak one network's configured endpoint to another", () => {
    withRpcEnv("RPC_URL_EIP155_8453", "https://base-only.example", () => {
      // Falls back to its own network's publicnode, never the configured Base mainnet URL.
      expect(getRpcUrl("eip155:84532")).toBe("https://base-sepolia-rpc.publicnode.com");
    });
  });
});

describe("redactRpcUrl", () => {
  // The 2027-01-02 feedback failure printed viem's full error — URL with the live
  // Alchemy key included — into the logs (CWE-532). The redaction is the pin.
  const viemShapedError = (url: string) =>
    `HTTP request failed.\n\nRequest body: {"method":"eth_sendRawTransaction"}\n\nURL: ${url}\nVersion: viem@2.58.14`;

  test("strips the CONFIGURED endpoint (and its embedded credential) from a log-bound message", () => {
    withRpcEnv("RPC_URL_EIP155_8453", "https://base-mainnet.g.alchemy.com/v2/HYPEMc-SECRET", () => {
      const redacted = redactRpcUrl(
        viemShapedError("https://base-mainnet.g.alchemy.com/v2/HYPEMc-SECRET"),
        "eip155:8453"
      );
      expect(redacted).not.toContain("HYPEMc-SECRET");
      expect(redacted).toContain("URL: [rpc-url]");
    });
  });

  test("strips the FALLBACK endpoint too (publicnode carries no credential, but stays consistent)", () => {
    const redacted = redactRpcUrl(
      viemShapedError("https://base-rpc.publicnode.com"),
      "eip155:8453"
    );
    expect(redacted).toContain("URL: [rpc-url]");
  });

  test("replaces every occurrence, and leaves unknown networks' text untouched", () => {
    withRpcEnv("RPC_URL_EIP155_8453", "https://base.example", () => {
      expect(redactRpcUrl("a https://base.example b https://base.example c", "eip155:8453")).toBe(
        "a [rpc-url] b [rpc-url] c"
      );
      expect(redactRpcUrl("https://other.example", "eip155:999")).toBe("https://other.example");
    });
  });
});
