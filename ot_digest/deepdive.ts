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
import { createMemoryTool, loadMemory, memoryKey, renderMemory, saveMemory, type MemoryDoc } from "@fretchen/agent-kit";
import type { Finding as NoteFinding } from "@fretchen/notes";
import { isFlooredRun, runDigest, type MemoryBinding, type RunDigestResult } from "./digest.js";
import type { Buyer } from "./buyer.js";
import { otConfig, type DigestConfig } from "./digest-config.js";
import {
  defaultStore,
  loadStore,
  storeKeys,
  STORE_PUT_OPTS,
  type DigestArtifact,
  type DigestFinding,
  type KeyValueStore,
  type OtLatest,
  type OtStore,
} from "./store.js";
import { VENDOR_DEEPDIVE_PROMPT_MD } from "./vendor-deepdive-prompt.generated.js";
import { fetchVendorCves, renderCandidates, type VendorCve } from "./vendor-cves.js";
import { fillPrompt } from "./prompt.js";
import { vendorSlug } from "./vendors.js";

/** The deep-dive's memory payload — ot_digest-local shape (the kit stays agent-agnostic). */
export interface VendorMemory {
  sourcesChecked: string[];
  queriesTried: string[];
  openThreads: string[];
  facts: string[];
  candidatesDone: string[];
  /** Seed paging: how many remaining seed CVEs were already offered to the agent (in pages of
   *  SEED_PAGE_SIZE) — a noisy vendor seed can be thousands of CVEs, far beyond one prompt. */
  seedOffset?: number;
  seedTotal?: number;
}

/** How many seed candidates one deep-dive round gets — bounded so the task message stays far
 *  under the seller's ~196 KB conversation cap even for huge seeds. */
export const SEED_PAGE_SIZE = 80;

const union = (a: string[] = [], b: string[] = []): string[] => [...new Set([...a, ...b])];

/** Merge an update_memory call into the vendor memory: arrays union, facts append. */
export function mergeVendorMemory(prev: VendorMemory, update: unknown): VendorMemory {
  const u = update as Partial<VendorMemory>;
  if (typeof u !== "object" || u === null) {
    throw new Error("update must be an object");
  }
  return {
    ...prev,
    sourcesChecked: union(prev.sourcesChecked, u.sourcesChecked),
    queriesTried: union(prev.queriesTried, u.queriesTried),
    openThreads: union(prev.openThreads, u.openThreads),
    facts: [...(prev.facts ?? []), ...(u.facts ?? [])],
    candidatesDone: union(prev.candidatesDone, u.candidatesDone),
    seedOffset: u.seedOffset ?? prev.seedOffset,
    seedTotal: u.seedTotal ?? prev.seedTotal,
  };
}

/** The vendor's slug — the dossier's S3 folder name (`ot/deepdives/<slug>/`). Single source:
 *  `vendorSlug` in vendors.ts; the website mirrors the rule (website/utils/otApi.ts slugify). */
export const slug = vendorSlug;

/** One entry of the public deep-dive index (`ot/deepdives/index.json`) — anonymous bucket
 *  listing is disabled, so this pointer is how a reader finds the dossiers. */
export interface DeepdiveIndexEntry {
  slug: string;
  vendor: string;
  lastRun: string;
  /** IEC 62443 SL-C level (1-4) — the realistic defense capability with this vendor,
   *  editorially assessed in the deep-dive run (risky-bits-atlas DATA-CONTRACT.md). Optional:
   *  a run without an assessment keeps the vendor's previous level (a renarrate never wipes
   *  the meter); the UI hides the meter when absent. */
  level?: 1 | 2 | 3 | 4;
  /** The ONE cited sentence justifying the level, emitted in the same final answer as the
   *  level so the pair never drifts (risky-bits-atlas DATA-CONTRACT.md). Pair-bound to
   *  `level`: a re-run WITH a level overwrites both (an absent reason is a wipe, never a new
   *  level with the old reason); a re-run WITHOUT one keeps both. Capped at 300 chars at
   *  ingest, like the finding fields. */
  levelReason?: string;
}

export const DEEPDIVES_INDEX_KEY = "ot/deepdives/index.json";

/** Upsert one vendor's entry into the public index — fresh read-modify-write (WAL-style). The
 *  assessment PAIR moves together: a run WITHOUT a valid level keeps the vendor's previous
 *  pair (a renarrate never wipes the meter or its reason); a run WITH one supersedes the
 *  pair, an absent reason being a wipe. */
export async function upsertDeepdiveIndex(
  store: KeyValueStore,
  entry: DeepdiveIndexEntry,
): Promise<DeepdiveIndexEntry[]> {
  const raw = await store.get(DEEPDIVES_INDEX_KEY);
  let index: DeepdiveIndexEntry[] = [];
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (Array.isArray(parsed)) {
      index = parsed as DeepdiveIndexEntry[];
    }
  } catch {
    index = [];
  }
  const prior = index.find((e) => e.slug === entry.slug);
  const effective =
    entry.level === undefined && prior?.level !== undefined
      ? { ...entry, level: prior.level, levelReason: prior.levelReason }
      : entry;
  const next = [effective, ...index.filter((e) => e.slug !== entry.slug)].sort((a, b) =>
    b.lastRun.localeCompare(a.lastRun),
  );
  await store.put(DEEPDIVES_INDEX_KEY, JSON.stringify(next, null, 2) + "\n", STORE_PUT_OPTS);
  return next;
}

/** The deep-dive config: same OT finding contract, all-time dossier task, deepdive scope. */
export function deepdiveConfig(vendor: string): DigestConfig {
  return {
    ...otConfig,
    id: "ot",
    title: `Vendor Deep-Dive: ${vendor}`,
    windowDays: 0, // all-time — the task message carries the real instruction
    scope: "deepdive",
    vendor, // stamped at commit — the dossier slug and the website's vendor view derive from it
    fillPrompt: (today, known, memory) => fillPrompt(VENDOR_DEEPDIVE_PROMPT_MD, today, 0, known, memory, vendor),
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
  /** Narrative-only rerun (`npm run renarrate -- deepdive <vendor>`): no research, no seed —
   *  formulate from the latest stored dossier run's notes + findings. */
  narrateOnly?: boolean;
}

export async function runDeepdive(vendor: string, opts: DeepdiveOpts = {}): Promise<RunDigestResult> {
  // split the deep-dive-only flags off the forwarded run opts (narrateOnly there is the state object)
  const { narrateOnly: narrateFlag, seedCves, ...runOpts } = opts;
  const store = runOpts.store ?? defaultStore;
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
    now: () => (runOpts.now ?? new Date()).toISOString(),
    merge: mergeVendorMemory,
    description:
      `Update the persistent deep-dive memory for ${vendor} (sourcesChecked, queriesTried, openThreads, facts, candidatesDone). ` +
      "Written through immediately and read back on the next deep-dive round — free.",
  });
  const memory: MemoryBinding = { tool, commit, rendered: renderMemory(prevMem) };

  // Seed: deterministic NVD backbone since 2019, minus what the catalog already knows.
  // (narrateOnly: no seed — the wrap-up formulates from the stored run, no research.)
  const seed = narrateFlag ? [] : (seedCves ?? (await fetchVendorCves(vendor)));
  const knownIds = new Set(
    prev.findings
      .filter((f) => (f.vendor ?? "").toLowerCase().includes(vendor.toLowerCase()))
      .flatMap((f) => f.cveIds ?? []),
  );
  const remaining = seed.filter((c) => !knownIds.has(c.id));
  // Page the seed by position in the FULL seed list (wrapping at the end): only
  // SEED_PAGE_SIZE candidates go into this round's task message, already-known ones filtered
  // out — the offset is persisted in the memory doc after the run, so the next round continues.
  const seedOffset = (prevMem?.data.seedOffset ?? 0) % Math.max(seed.length, 1);
  const page = seed.slice(seedOffset, seedOffset + SEED_PAGE_SIZE).filter((c) => !knownIds.has(c.id));
  const candidates =
    renderCandidates(page) +
    `\n(seed page: ${page.length} shown of ${remaining.length} remaining, offset ${seedOffset} — the next round continues after this page)`;

  console.log(
    `deepdive ${vendorSlug}: seed ${seed.length} CVEs, ${remaining.length} remaining after catalog, memory rounds ${prevMem?.rounds ?? 0}${narrateFlag ? " — NARRATE-ONLY (no research)" : ""}`,
  );
  // Narrative-only rerun: formulate from the latest stored dossier run's notes + findings.
  let narrateOnly: { notes: NoteFinding[]; findings: DigestFinding[] } | undefined;
  if (narrateFlag) {
    const latestRaw = await store.get(`ot/deepdives/${vendorSlug}/latest.json`);
    if (!latestRaw) {
      throw new Error(`no stored deep-dive run for "${vendorSlug}" — run deepdive first`);
    }
    const latest = JSON.parse(latestRaw) as OtLatest;
    const artifactRaw = await store.get(latest.digestJson);
    if (!artifactRaw) {
      throw new Error(`dossier artifact ${latest.digestJson} missing`);
    }
    const prevArtifact = JSON.parse(artifactRaw) as DigestArtifact;
    narrateOnly = { notes: prevArtifact.notes, findings: prevArtifact.findings };
  }
  const result = await runDigest(
    prev,
    {
      ...runOpts,
      store,
      keys: deepKeys,
      memory,
      candidates,
      knownVendor: vendor,
      narrateOnly,
    },
    deepdiveConfig(vendor),
  );
  // The SL-C assessment PAIR from the final answer (risky-bits-atlas DATA-CONTRACT.md):
  // tolerate the string form models emit for the level, reject everything else. The pair
  // moves together — a valid level supersedes the previous pair (an absent or invalid reason
  // is a wipe, never a new level with the old reason); a run without a valid level keeps the
  // vendor's previous pair (a renarrate never wipes the meter); a lone reason without a
  // level is ignored — a reason without a level is meaningless.
  const answer = result.answer as { level?: unknown; levelReason?: unknown };
  const level = ([1, 2, 3, 4] as const).find((n) => answer.level === n || answer.level === String(n));
  const levelReason =
    typeof answer.levelReason === "string" && answer.levelReason.trim().length > 0
      ? answer.levelReason.trim().slice(0, 300)
      : undefined;
  if (answer.level !== undefined && level === undefined) {
    console.warn(`deep-dive level ${JSON.stringify(answer.level).slice(0, 20)} is not 1-4 — assessment ignored`);
  }
  if (level === undefined && answer.levelReason !== undefined) {
    console.warn("deep-dive levelReason without a valid level — ignored");
  }
  // Same publication rule as latest.json: a floored run (seller died during the wrap-up)
  // never touches the index — lastRun, level and levelReason keep the last published run.
  if (isFlooredRun(result.artifact.stoppedAt)) {
    console.warn(
      `deep-dive run floored (${result.artifact.stoppedAt}) — index entry NOT updated, previous public state kept`,
    );
  } else {
    await upsertDeepdiveIndex(store, {
      slug: vendorSlug,
      vendor,
      lastRun: result.artifact.runAt,
      ...(level !== undefined ? { level, levelReason } : {}),
    });
  }
  // The key output's fate, always one line in the run log.
  console.log(
    `deep-dive assessment: ${
      level !== undefined
        ? `SL-C ${level} — ${levelReason}`
        : isFlooredRun(result.artifact.stoppedAt)
          ? `none (run ${result.artifact.stoppedAt} — previous kept)`
          : "none emitted (model omitted it — previous kept)"
    }`,
  );
  if (narrateFlag) {
    return result; // no research happened — the seed page must not advance
  }
  // Advance the seed page in the memory doc (fresh read-modify-write — the agent's own
  // update_memory commits during the run must not be clobbered).
  const memAfter: MemoryDoc<VendorMemory> =
    (await loadMemory<VendorMemory>(store, memKey)) ?? ((await memory.commit({})) as MemoryDoc<VendorMemory>);
  memAfter.data.seedOffset = seedOffset + page.length; // wraps at the next run
  memAfter.data.seedTotal = seed.length;
  await saveMemory(store, memKey, memAfter);
  return result;
}

export type { MemoryDoc };
