/**
 * Manual vendor deep-dive: `npm run deepdive -- <vendor>` (file store) /
 * `npm run deepdive:live -- <vendor>` (real S3). NOT a cron — run by hand.
 *
 * A deep-dive shares the OT digest's catalog (`ot/findings.json` — dedupe by CVE id/url makes
 * the overlap safe, `firstSeen` survives) but writes its own artifacts under
 * `ot/deepdives/<vendor>/` and never touches `ot/latest.json`. Findings are stamped
 * `scope: "deepdive"` so readers can keep the 14-day view clean. The run carries a persistent
 * memory doc (`ot-internal/deepdives/vendor:<vendor>/memory.json`, via the agent kit's
 * memory module) so repeated rounds continue where the last one stopped instead of re-searching.
 */
import { createMemoryTool, loadMemory, memoryKey, renderMemory, type MemoryDoc } from "@fretchen/agent-kit";
import { runDigest, type MemoryBinding, type RunDigestResult } from "./digest.js";
import type { Buyer } from "./buyer.js";
import { otConfig, type DigestConfig } from "./digest-config.js";
import { defaultStore, loadStore, storeKeys, type KeyValueStore, type OtStore } from "./store.js";
import { VENDOR_DEEPDIVE_PROMPT_MD } from "./vendor-deepdive-prompt.generated.js";
import { fetchVendorCves, renderCandidates, type VendorCve } from "./vendor-cves.js";
import { fillPrompt } from "./prompt.js";

/** The deep-dive's memory payload — ot_digest-local shape (the kit stays agent-agnostic). */
export interface VendorMemory {
  sourcesChecked: string[];
  queriesTried: string[];
  openThreads: string[];
  facts: string[];
  candidatesDone: string[];
}

const union = (a: string[] = [], b: string[] = []): string[] => [...new Set([...a, ...b])];

/** Merge an update_memory call into the vendor memory: arrays union, facts append. */
export function mergeVendorMemory(prev: VendorMemory, update: unknown): VendorMemory {
  const u = update as Partial<VendorMemory>;
  if (typeof u !== "object" || u === null) {
    throw new Error("update must be an object");
  }
  return {
    sourcesChecked: union(prev.sourcesChecked, u.sourcesChecked),
    queriesTried: union(prev.queriesTried, u.queriesTried),
    openThreads: union(prev.openThreads, u.openThreads),
    facts: [...(prev.facts ?? []), ...(u.facts ?? [])],
    candidatesDone: union(prev.candidatesDone, u.candidatesDone),
  };
}

const slug = (vendor: string): string => vendor.toLowerCase().replace(/[^a-z0-9]+/g, "-");

/** The deep-dive config: same OT finding contract, all-time dossier task, deepdive scope. */
export function deepdiveConfig(vendor: string): DigestConfig {
  return {
    ...otConfig,
    id: "ot",
    title: `Vendor Deep-Dive: ${vendor}`,
    windowDays: 0, // all-time — the task message carries the real instruction
    scope: "deepdive",
    fillPrompt: (today, known, memory) => fillPrompt(VENDOR_DEEPDIVE_PROMPT_MD, today, 0, known, memory),
    taskMessage: (asOf, { candidates }) =>
      `Compile the all-time (2019–${asOf}) security dossier of the PV vendor ${vendor}. ` +
      `Work through the seed CVE candidates below (oldest first), verify each, report verified findings with report_finding, ` +
      `and research non-CVE sources (research labs, CERTs, vendor PSIRT) for ${vendor}. ` +
      `Seed candidates not yet in the catalog:\n${candidates ?? "none"}`,
  };
}

export interface DeepdiveOpts {
  privateKey?: string;
  buyer?: Buyer;
  store?: KeyValueStore;
  now?: Date;
  asOf?: string;
  /** Skip the NVD seed fetch (tests). */
  seedCves?: VendorCve[];
}

export async function runDeepdive(vendor: string, opts: DeepdiveOpts = {}): Promise<RunDigestResult> {
  const store = opts.store ?? defaultStore;
  const otKeys = storeKeys("ot");
  const vendorSlug = slug(vendor);
  const deepKeys = {
    storeKey: otKeys.storeKey, // the SHARED catalog
    latestKey: `ot/deepdives/${vendorSlug}/latest.json`,
    digestJsonKey: (runAt: string) => `ot/deepdives/${vendorSlug}/${runAt.replaceAll(":", "-")}.json`,
    digestMdKey: (runAt: string) => `ot/deepdives/${vendorSlug}/${runAt.replaceAll(":", "-")}.md`,
  };

  const prev: OtStore = await loadStore(store, otKeys.storeKey);

  // Persistent memory: load, bind the free update_memory tool (WAL via the kit), render for ${MEMORY}.
  const memKey = memoryKey("ot-internal/deepdives/", `vendor:${vendorSlug}`);
  const prevMem = await loadMemory<VendorMemory>(store, memKey);
  const { tool, commit } = createMemoryTool<VendorMemory>({
    store,
    key: memKey,
    entity: `vendor:${vendorSlug}`,
    now: () => (opts.now ?? new Date()).toISOString(),
    merge: mergeVendorMemory,
    description:
      `Update the persistent deep-dive memory for ${vendor} (sourcesChecked, queriesTried, openThreads, facts, candidatesDone). ` +
      "Written through immediately and read back on the next deep-dive round — free.",
  });
  const memory: MemoryBinding = { tool, commit, rendered: renderMemory(prevMem) };

  // Seed: deterministic NVD backbone since 2019, minus what the catalog already knows.
  const seed = opts.seedCves ?? (await fetchVendorCves(vendor));
  const knownIds = new Set(
    prev.findings
      .filter((f) => (f.vendor ?? "").toLowerCase().includes(vendor.toLowerCase()))
      .flatMap((f) => f.cveIds ?? []),
  );
  const remaining = seed.filter((c) => !knownIds.has(c.id));
  const candidates = renderCandidates(remaining);

  console.log(
    `deepdive ${vendorSlug}: seed ${seed.length} CVEs, ${remaining.length} remaining after catalog, memory rounds ${prevMem?.rounds ?? 0}`,
  );
  return runDigest(
    prev,
    {
      ...opts,
      store,
      keys: deepKeys,
      memory,
      candidates,
      knownVendor: vendor,
    },
    deepdiveConfig(vendor),
  );
}

export type { MemoryDoc };
